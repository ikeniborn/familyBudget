"""Pure calculation and Telegram HTML formatting for weekly budget reports.

This module uses only Python standard library types so all financial proration,
period calculations, escaping, and Telegram 4096-character guards remain
deterministic and directly testable without database or framework dependencies.
"""
from __future__ import annotations

import calendar
import html
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal

MAX_TELEGRAM_MESSAGE_LEN = 4096
DEFAULT_TOP_CATEGORIES = 5
DEFAULT_MAX_ACCOUNTS = 10
MAX_LABEL_LEN = 48

_MONTHS_NOMINATIVE = (
    "",
    "Январь",
    "Февраль",
    "Март",
    "Апрель",
    "Май",
    "Июнь",
    "Июль",
    "Август",
    "Сентябрь",
    "Октябрь",
    "Ноябрь",
    "Декабрь",
)

_MONTHS_GENITIVE = (
    "",
    "января",
    "февраля",
    "марта",
    "апреля",
    "мая",
    "июня",
    "июля",
    "августа",
    "сентября",
    "октября",
    "ноября",
    "декабря",
)


@dataclass(frozen=True)
class CategorySpending:
    """Aggregated expense spending for one budget category."""

    article_id: int
    name: str
    amount: int


@dataclass(frozen=True)
class AccountBalanceItem:
    """Snapshot balance for one active financial center."""

    id: int
    name: str
    balance: int
    is_negative: bool


@dataclass(frozen=True)
class WeeklyReportData:
    """Structured financial data for a weekly Telegram budget report."""

    week_start: date
    week_end: date
    prev_week_start: date
    prev_week_end: date
    mtd_start: date
    mtd_end: date
    as_of: datetime
    week_expense_fact: int
    prev_week_expense_fact: int
    week_expense_count: int
    week_income_fact: int
    week_income_count: int
    daily_average_expense: int
    expense_wow_delta: int
    expense_wow_percent: int | None
    top_expense_categories: list[CategorySpending]
    week_expense_plan: int
    week_expense_plan_percent: int | None
    week_income_plan: int
    week_income_plan_percent: int | None
    mtd_expense_fact: int
    mtd_expense_plan: int
    mtd_expense_schedule_plan: int
    mtd_income_fact: int
    mtd_income_plan: int
    mtd_income_schedule_plan: int
    accounts: list[AccountBalanceItem]
    total_balance: int


def round_rubles(value: Decimal) -> int:
    """Round a Decimal ruble amount to nearest integer using ROUND_HALF_UP."""
    return int(value.quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def get_previous_week_bounds(reference_date: date) -> tuple[date, date]:
    """Return (monday, sunday) for the calendar week immediately preceding reference_date."""
    days_since_monday = reference_date.weekday()
    last_monday = reference_date - timedelta(days=days_since_monday + 7)
    last_sunday = last_monday + timedelta(days=6)
    return last_monday, last_sunday


def get_overlapping_months(start_date: date, end_date: date) -> list[tuple[int, int, int, int]]:
    """Return (year, month, overlap_days, days_in_month) for each month intersecting [start_date, end_date]."""
    if start_date > end_date:
        raise ValueError("start_date must be <= end_date")

    months: list[tuple[int, int, int, int]] = []
    year, month = start_date.year, start_date.month

    while (year, month) <= (end_date.year, end_date.month):
        days_in_month = calendar.monthrange(year, month)[1]
        month_first = date(year, month, 1)
        month_last = date(year, month, days_in_month)

        overlap_start = max(start_date, month_first)
        overlap_end = min(end_date, month_last)
        overlap_days = (overlap_end - overlap_start).days + 1

        months.append((year, month, overlap_days, days_in_month))

        if month == 12:
            year += 1
            month = 1
        else:
            month += 1

    return months


def compute_prorated_plan(
    monthly_plans: dict[tuple[int, int], Decimal | int],
    start_date: date,
    end_date: date,
) -> int:
    """Prorate monthly plans across calendar days of each overlapping month.

    Formula: sum(P_m * overlapping_days_m / calendar_days_in_month_m),
    summed in exact Decimal arithmetic and rounded once at the end.
    """
    total = Decimal("0")
    for year, month, overlap_days, days_in_month in get_overlapping_months(start_date, end_date):
        month_plan = monthly_plans.get((year, month), 0)
        if month_plan:
            total += Decimal(month_plan) * Decimal(overlap_days) / Decimal(days_in_month)
    return round_rubles(total)


def compute_mtd_schedule_plan(
    month_plan: Decimal | int,
    as_of_day: int,
    days_in_month: int,
) -> int:
    """Compute the month-to-date schedule target proportionally across calendar days."""
    if month_plan <= 0 or as_of_day <= 0 or days_in_month <= 0:
        return 0
    clamped_day = min(as_of_day, days_in_month)
    return round_rubles(Decimal(month_plan) * Decimal(clamped_day) / Decimal(days_in_month))


def compute_percent(actual: int, base: int) -> int | None:
    """Return rounded integer percentage actual / base * 100, or None when base <= 0."""
    if base <= 0:
        return None
    return round_rubles(Decimal(actual) * Decimal(100) / Decimal(base))


def compute_wow_percent(current: int, previous: int) -> int | None:
    """Return rounded integer week-over-week percent change, or None when previous <= 0."""
    if previous <= 0:
        return None
    return round_rubles(Decimal(current - previous) * Decimal(100) / Decimal(previous))


def compute_daily_average(total: int, period_days: int) -> int:
    """Return rounded integer daily average for the given period length."""
    if period_days <= 0:
        return 0
    return round_rubles(Decimal(total) / Decimal(period_days))


def format_rubles(amount: int) -> str:
    """Format an integer ruble amount with spaces as thousands separators."""
    return f"{amount:,}".replace(",", " ")


def format_signed_rubles(amount: int) -> str:
    """Format a signed integer ruble delta (e.g. +1 400, -500, 0)."""
    if amount > 0:
        return f"+{format_rubles(amount)}"
    return format_rubles(amount)


def format_period_label(start_date: date, end_date: date) -> str:
    """Format a date range as a readable Russian period label."""
    if start_date == end_date:
        return f"{start_date.day} {_MONTHS_GENITIVE[start_date.month]} {start_date.year}"
    if start_date.year == end_date.year and start_date.month == end_date.month:
        return (
            f"{start_date.day}–{end_date.day} "
            f"{_MONTHS_GENITIVE[end_date.month]} {end_date.year}"
        )
    if start_date.year == end_date.year:
        return (
            f"{start_date.day} {_MONTHS_GENITIVE[start_date.month]} — "
            f"{end_date.day} {_MONTHS_GENITIVE[end_date.month]} {end_date.year}"
        )
    return (
        f"{start_date.day} {_MONTHS_GENITIVE[start_date.month]} {start_date.year} — "
        f"{end_date.day} {_MONTHS_GENITIVE[end_date.month]} {end_date.year}"
    )


def _pluralize_accounts(count: int) -> str:
    """Return Russian plural form of 'счёт' for a non-negative account count."""
    mod100 = abs(count) % 100
    mod10 = abs(count) % 10
    if 11 <= mod100 <= 14:
        return "счетов"
    if mod10 == 1:
        return "счёт"
    if 2 <= mod10 <= 4:
        return "счёта"
    return "счетов"


def _safe_label(raw: str, max_len: int = MAX_LABEL_LEN) -> str:
    """Normalize whitespace, truncate with ellipsis, and HTML-escape a dynamic label."""
    normalized = " ".join(raw.split())
    if len(normalized) > max_len:
        normalized = normalized[: max(1, max_len - 1)].rstrip() + "…"
    return html.escape(normalized, quote=True)


def _format_wow_line(report: WeeklyReportData) -> str:
    """Format the main weekly expenses + WoW comparison line."""
    expense_str = f"<b>{format_rubles(report.week_expense_fact)} ₽</b>"
    delta = report.expense_wow_delta
    wow_pct = report.expense_wow_percent

    if wow_pct is None:
        if report.week_expense_fact == 0:
            return f"{expense_str} · без изменений к пред. неделе"
        return f"{expense_str} · {format_signed_rubles(delta)} ₽ (на пред. неделе 0 ₽)"

    if delta > 0:
        arrow = "↑"
    elif delta < 0:
        arrow = "↓"
    else:
        return f"{expense_str} · 0% (без изменений к пред. неделе)"

    return (
        f"{expense_str} · {arrow} {abs(wow_pct)}% "
        f"({format_signed_rubles(delta)} ₽ к пред. неделе)"
    )


def _format_plan_fact_line(label: str, fact: int, plan: int, percent: int | None) -> str:
    """Format a weekly Fact / Plan line."""
    if plan <= 0 or percent is None:
        return f"{label}: {format_rubles(fact)} ₽ (без плана)"
    return f"{label}: {format_rubles(fact)} / {format_rubles(plan)} ₽ ({percent}%)"


def _format_mtd_line(label: str, fact: int, month_plan: int, schedule_plan: int) -> str:
    """Format a month-to-date Fact / Plan line with schedule target."""
    if month_plan <= 0:
        return f"{label}: {format_rubles(fact)} ₽ (без плана)"
    return (
        f"{label}: {format_rubles(fact)} / {format_rubles(month_plan)} ₽ "
        f"(по графику {format_rubles(schedule_plan)} ₽)"
    )


def _render_report_sections(
    report: WeeklyReportData,
    categories_limit: int,
    accounts_limit: int,
    label_len: int = MAX_LABEL_LEN,
) -> str:
    """Render the full HTML message with bounded category and account lists."""
    sections: list[str] = []

    # 1. Header
    sections.append(
        "\n".join(
            [
                "📊 <b>Семейный бюджет</b>",
                format_period_label(report.week_start, report.week_end),
            ]
        )
    )

    # 2. Weekly expenses + WoW dynamics
    sections.append(
        "\n".join(
            [
                "💸 <b>Расходы за неделю</b>",
                _format_wow_line(report),
                f"В среднем {format_rubles(report.daily_average_expense)} ₽/день",
            ]
        )
    )

    # 3. Top expense categories
    if report.top_expense_categories and categories_limit > 0:
        shown_cats = report.top_expense_categories[:categories_limit]
        cat_lines = ["🏆 <b>Основные расходы</b>"]
        for item in shown_cats:
            cat_lines.append(f"{_safe_label(item.name, label_len)} — {format_rubles(item.amount)} ₽")
        sections.append("\n".join(cat_lines))

    # 4. Weekly Plan / Fact
    sections.append(
        "\n".join(
            [
                "🎯 <b>Неделя · Факт / План</b>",
                _format_plan_fact_line(
                    "Расходы",
                    report.week_expense_fact,
                    report.week_expense_plan,
                    report.week_expense_plan_percent,
                ),
                _format_plan_fact_line(
                    "Доходы",
                    report.week_income_fact,
                    report.week_income_plan,
                    report.week_income_plan_percent,
                ),
            ]
        )
    )

    # 5. Month-to-date (MTD)
    mtd_month_nom = _MONTHS_NOMINATIVE[report.mtd_end.month]
    mtd_month_gen = _MONTHS_GENITIVE[report.mtd_end.month]
    mtd_days_label = (
        f"1 {mtd_month_gen}"
        if report.mtd_end.day == 1
        else f"1–{report.mtd_end.day} {mtd_month_gen}"
    )
    sections.append(
        "\n".join(
            [
                f"📅 <b>{mtd_month_nom} · {mtd_days_label} (с начала месяца)</b>",
                _format_mtd_line(
                    "Расходы",
                    report.mtd_expense_fact,
                    report.mtd_expense_plan,
                    report.mtd_expense_schedule_plan,
                ),
                _format_mtd_line(
                    "Доходы",
                    report.mtd_income_fact,
                    report.mtd_income_plan,
                    report.mtd_income_schedule_plan,
                ),
            ]
        )
    )

    # 6. Account balances snapshot
    snapshot_label = report.as_of.strftime("%d.%m, %H:%M")
    balance_lines = [f"🏦 <b>Остатки на {snapshot_label}</b>"]
    if not report.accounts:
        balance_lines.append("Нет активных счетов")
    else:
        shown_accounts = report.accounts[:accounts_limit]
        hidden_accounts = report.accounts[accounts_limit:]
        for acc in shown_accounts:
            balance_lines.append(
                f"{_safe_label(acc.name, label_len)} — {format_rubles(acc.balance)} ₽"
            )
        if hidden_accounts:
            hidden_sum = sum(acc.balance for acc in hidden_accounts)
            hidden_count = len(hidden_accounts)
            balance_lines.append(
                f"<i>…и ещё {hidden_count} {_pluralize_accounts(hidden_count)} "
                f"на {format_rubles(hidden_sum)} ₽</i>"
            )
        balance_lines.append(f"<b>Итого: {format_rubles(report.total_balance)} ₽</b>")
    sections.append("\n".join(balance_lines))

    return "\n\n".join(sections)


def format_weekly_report_html(
    report: WeeklyReportData,
    max_accounts: int = DEFAULT_MAX_ACCOUNTS,
    max_length: int = MAX_TELEGRAM_MESSAGE_LEN,
) -> str:
    """Format a weekly budget report as Telegram HTML guaranteed to fit within max_length."""
    accounts_limit = max(0, min(max_accounts, len(report.accounts)))
    categories_limit = len(report.top_expense_categories)
    label_len = MAX_LABEL_LEN

    message = _render_report_sections(report, categories_limit, accounts_limit, label_len)
    if len(message) <= max_length:
        return message

    # Step 1: Progressively fold tail accounts while keeping the total intact.
    while len(message) > max_length and accounts_limit > 0:
        accounts_limit -= 1
        message = _render_report_sections(report, categories_limit, accounts_limit, label_len)

    # Step 2: Reduce top categories if still too long.
    while len(message) > max_length and categories_limit > 0:
        categories_limit -= 1
        message = _render_report_sections(report, categories_limit, accounts_limit, label_len)

    # Step 3: Shorten labels if still over limit.
    if len(message) > max_length:
        message = _render_report_sections(report, 0, 0, label_len=16)

    # Step 4: Last-resort safe fallback (line-level drop, never splits an HTML tag).
    if len(message) > max_length:
        kept_lines: list[str] = []
        current_len = 0
        for line in message.splitlines():
            addition = len(line) + (1 if kept_lines else 0)
            if current_len + addition > max_length:
                break
            kept_lines.append(line)
            current_len += addition
        message = "\n".join(kept_lines)

    return message

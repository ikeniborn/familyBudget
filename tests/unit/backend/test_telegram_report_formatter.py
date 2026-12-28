"""Unit tests for pure Telegram weekly budget report calculations and HTML formatting.

Uses unittest.TestCase so tests run cleanly under both stdlib `python3 -m unittest`
and `pytest` without requiring external dependencies.
"""
from __future__ import annotations

import importlib.util
import re
import sys
import unittest
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

try:
    from backend.app.services import telegram_report_formatter as _fmt
except ModuleNotFoundError:
    _module_path = (
        Path(__file__).resolve().parents[3]
        / "backend"
        / "app"
        / "services"
        / "telegram_report_formatter.py"
    )
    _spec = importlib.util.spec_from_file_location("telegram_report_formatter", _module_path)
    assert _spec is not None and _spec.loader is not None
    _fmt = importlib.util.module_from_spec(_spec)
    sys.modules[_spec.name] = _fmt
    _spec.loader.exec_module(_fmt)

MAX_TELEGRAM_MESSAGE_LEN = _fmt.MAX_TELEGRAM_MESSAGE_LEN
AccountBalanceItem = _fmt.AccountBalanceItem
CategorySpending = _fmt.CategorySpending
WeeklyReportData = _fmt.WeeklyReportData
compute_daily_average = _fmt.compute_daily_average
compute_mtd_schedule_plan = _fmt.compute_mtd_schedule_plan
compute_percent = _fmt.compute_percent
compute_prorated_plan = _fmt.compute_prorated_plan
compute_wow_percent = _fmt.compute_wow_percent
format_period_label = _fmt.format_period_label
format_rubles = _fmt.format_rubles
format_signed_rubles = _fmt.format_signed_rubles
format_weekly_report_html = _fmt.format_weekly_report_html
get_overlapping_months = _fmt.get_overlapping_months
get_previous_week_bounds = _fmt.get_previous_week_bounds
round_rubles = _fmt.round_rubles


def _make_sample_report(**overrides: object) -> WeeklyReportData:
    """Build a valid WeeklyReportData fixture with optional field overrides."""
    base: dict[str, object] = {
        "week_start": date(2026, 4, 27),
        "week_end": date(2026, 5, 3),
        "prev_week_start": date(2026, 4, 20),
        "prev_week_end": date(2026, 4, 26),
        "mtd_start": date(2026, 5, 1),
        "mtd_end": date(2026, 5, 3),
        "as_of": datetime(2026, 5, 4, 9, 0),
        "week_expense_fact": 8400,
        "prev_week_expense_fact": 7000,
        "week_expense_count": 12,
        "week_income_fact": 17000,
        "week_income_count": 2,
        "daily_average_expense": 1200,
        "expense_wow_delta": 1400,
        "expense_wow_percent": 20,
        "top_expense_categories": [
            CategorySpending(article_id=1, name="Продукты", amount=4000),
            CategorySpending(article_id=2, name="Транспорт", amount=2100),
            CategorySpending(article_id=3, name="Кафе", amount=1300),
        ],
        "week_expense_plan": 10000,
        "week_expense_plan_percent": 84,
        "week_income_plan": 17000,
        "week_income_plan_percent": 100,
        "mtd_expense_fact": 3600,
        "mtd_expense_plan": 62000,
        "mtd_expense_schedule_plan": 6000,
        "mtd_income_fact": 9000,
        "mtd_income_plan": 93000,
        "mtd_income_schedule_plan": 9000,
        "accounts": [
            AccountBalanceItem(id=1, name="Карта", balance=26000, is_negative=False),
            AccountBalanceItem(id=2, name="Наличные", balance=4000, is_negative=False),
        ],
        "total_balance": 30000,
    }
    base.update(overrides)
    return WeeklyReportData(**base)  # type: ignore[arg-type]


class TestTelegramReportCalculations(unittest.TestCase):
    """Test calendar proration, date bounds, MTD schedule, and WoW helpers."""

    def test_previous_week_bounds_regular_monday(self) -> None:
        start, end = get_previous_week_bounds(date(2026, 5, 4))
        self.assertEqual((start, end), (date(2026, 4, 27), date(2026, 5, 3)))

    def test_previous_week_bounds_midweek_and_sunday(self) -> None:
        self.assertEqual(
            get_previous_week_bounds(date(2026, 5, 6)),
            (date(2026, 4, 27), date(2026, 5, 3)),
        )
        self.assertEqual(
            get_previous_week_bounds(date(2026, 5, 10)),
            (date(2026, 4, 27), date(2026, 5, 3)),
        )

    def test_previous_week_bounds_cross_year(self) -> None:
        self.assertEqual(
            get_previous_week_bounds(date(2026, 1, 5)),
            (date(2025, 12, 29), date(2026, 1, 4)),
        )

    def test_overlapping_months_single_and_multi(self) -> None:
        self.assertEqual(
            get_overlapping_months(date(2026, 4, 6), date(2026, 4, 12)),
            [(2026, 4, 7, 30)],
        )
        self.assertEqual(
            get_overlapping_months(date(2026, 4, 27), date(2026, 5, 3)),
            [(2026, 4, 4, 30), (2026, 5, 3, 31)],
        )
        self.assertEqual(
            get_overlapping_months(date(2025, 12, 29), date(2026, 1, 4)),
            [(2025, 12, 3, 31), (2026, 1, 4, 31)],
        )

    def test_overlapping_months_leap_vs_non_leap_february(self) -> None:
        self.assertEqual(
            get_overlapping_months(date(2024, 2, 26), date(2024, 3, 3)),
            [(2024, 2, 4, 29), (2024, 3, 3, 31)],
        )
        self.assertEqual(
            get_overlapping_months(date(2025, 2, 24), date(2025, 3, 2)),
            [(2025, 2, 5, 28), (2025, 3, 2, 31)],
        )

    def test_overlapping_months_rejects_inverted_range(self) -> None:
        with self.assertRaises(ValueError):
            get_overlapping_months(date(2026, 5, 5), date(2026, 5, 1))

    def test_prorated_plan_cross_month_exact(self) -> None:
        # 30000 * 4/30 + 62000 * 3/31 = 4000 + 6000 = 10000
        result = compute_prorated_plan(
            {(2026, 4): Decimal("30000"), (2026, 5): Decimal("62000")},
            date(2026, 4, 27),
            date(2026, 5, 3),
        )
        self.assertEqual(result, 10000)

    def test_prorated_plan_leap_and_non_leap_february(self) -> None:
        leap_result = compute_prorated_plan(
            {(2024, 2): 29000, (2024, 3): 31000},
            date(2024, 2, 26),
            date(2024, 3, 3),
        )
        self.assertEqual(leap_result, 7000)

        non_leap_result = compute_prorated_plan(
            {(2025, 2): 28000, (2025, 3): 31000},
            date(2025, 2, 24),
            date(2025, 3, 2),
        )
        self.assertEqual(non_leap_result, 7000)

    def test_prorated_plan_cross_year_and_missing_months(self) -> None:
        cross_year = compute_prorated_plan(
            {(2025, 12): 31000, (2026, 1): 62000},
            date(2025, 12, 29),
            date(2026, 1, 4),
        )
        # 31000 * 3/31 + 62000 * 4/31 = 3000 + 8000 = 11000
        self.assertEqual(cross_year, 11000)

        partial_only = compute_prorated_plan(
            {(2026, 4): 30000},
            date(2026, 4, 27),
            date(2026, 5, 3),
        )
        self.assertEqual(partial_only, 4000)
        self.assertEqual(compute_prorated_plan({}, date(2026, 4, 27), date(2026, 5, 3)), 0)

    def test_prorated_plan_rounds_once_in_decimal(self) -> None:
        # 100 * 4/30 = 13.333..., 100 * 3/31 = 9.677... -> sum = 23.0107... -> 23
        result = compute_prorated_plan(
            {(2026, 4): 100, (2026, 5): 100},
            date(2026, 4, 27),
            date(2026, 5, 3),
        )
        self.assertEqual(result, 23)
        self.assertEqual(round_rubles(Decimal("2.5")), 3)

    def test_mtd_schedule_and_ratios(self) -> None:
        self.assertEqual(compute_mtd_schedule_plan(62000, 3, 31), 6000)
        self.assertEqual(compute_mtd_schedule_plan(29000, 15, 29), 15000)
        self.assertEqual(compute_mtd_schedule_plan(0, 15, 30), 0)
        self.assertEqual(compute_mtd_schedule_plan(30000, 35, 30), 30000)

        self.assertIsNone(compute_percent(5000, 0))
        self.assertEqual(compute_percent(8400, 10000), 84)

        self.assertIsNone(compute_wow_percent(5000, 0))
        self.assertEqual(compute_wow_percent(8400, 7000), 20)
        self.assertEqual(compute_wow_percent(5600, 7000), -20)
        self.assertEqual(compute_wow_percent(7000, 7000), 0)

        self.assertEqual(compute_daily_average(8400, 7), 1200)
        self.assertEqual(compute_daily_average(8400, 0), 0)

    def test_number_and_period_formatters(self) -> None:
        self.assertEqual(format_rubles(1234567), "1 234 567")
        self.assertEqual(format_rubles(-4500), "-4 500")
        self.assertEqual(format_signed_rubles(1400), "+1 400")
        self.assertEqual(format_signed_rubles(-500), "-500")
        self.assertEqual(format_signed_rubles(0), "0")

        self.assertEqual(
            format_period_label(date(2026, 5, 1), date(2026, 5, 1)),
            "1 мая 2026",
        )
        self.assertEqual(
            format_period_label(date(2026, 5, 4), date(2026, 5, 10)),
            "4–10 мая 2026",
        )
        self.assertEqual(
            format_period_label(date(2026, 4, 27), date(2026, 5, 3)),
            "27 апреля — 3 мая 2026",
        )
        self.assertEqual(
            format_period_label(date(2025, 12, 29), date(2026, 1, 4)),
            "29 декабря 2025 — 4 января 2026",
        )


class TestTelegramReportHtmlFormatting(unittest.TestCase):
    """Test HTML rendering, escaping, folding, and Telegram 4096-char invariant."""

    def test_standard_report_layout_and_no_dead_commands(self) -> None:
        msg = format_weekly_report_html(_make_sample_report())

        self.assertLessEqual(len(msg), MAX_TELEGRAM_MESSAGE_LEN)
        self.assertIn("📊 <b>Семейный бюджет</b>", msg)
        self.assertIn("27 апреля — 3 мая 2026", msg)
        self.assertIn("<b>8 400 ₽</b> · ↑ 20% (+1 400 ₽ к пред. неделе)", msg)
        self.assertIn("В среднем 1 200 ₽/день", msg)
        self.assertIn("Продукты — 4 000 ₽", msg)
        self.assertIn("Расходы: 8 400 / 10 000 ₽ (84%)", msg)
        self.assertIn("Доходы: 17 000 / 17 000 ₽ (100%)", msg)
        self.assertIn("📅 <b>Май · 1–3 мая (с начала месяца)</b>", msg)
        self.assertIn("Расходы: 3 600 / 62 000 ₽ (по графику 6 000 ₽)", msg)
        self.assertIn("🏦 <b>Остатки на 04.05, 09:00</b>", msg)
        self.assertIn("<b>Итого: 30 000 ₽</b>", msg)
        self.assertNotIn("/add", msg)
        self.assertNotIn("/stats", msg)

    def test_zero_plan_zero_previous_week_and_empty_accounts(self) -> None:
        report = _make_sample_report(
            week_expense_fact=3500,
            prev_week_expense_fact=0,
            expense_wow_delta=3500,
            expense_wow_percent=None,
            top_expense_categories=[],
            week_expense_plan=0,
            week_expense_plan_percent=None,
            week_income_fact=0,
            week_income_plan=0,
            week_income_plan_percent=None,
            mtd_expense_plan=0,
            mtd_expense_schedule_plan=0,
            mtd_income_plan=0,
            mtd_income_schedule_plan=0,
            accounts=[],
            total_balance=0,
        )
        msg = format_weekly_report_html(report)
        self.assertIn("на пред. неделе 0 ₽", msg)
        self.assertIn("Расходы: 3 500 ₽ (без плана)", msg)
        self.assertIn("Доходы: 0 ₽ (без плана)", msg)
        self.assertIn("Нет активных счетов", msg)
        self.assertNotIn("🏆", msg)

    def test_zero_expenses_both_weeks_and_negative_wow(self) -> None:
        zero_both = format_weekly_report_html(
            _make_sample_report(
                week_expense_fact=0,
                prev_week_expense_fact=0,
                expense_wow_delta=0,
                expense_wow_percent=None,
            )
        )
        self.assertIn("без изменений к пред. неделе", zero_both)

        decreased = format_weekly_report_html(
            _make_sample_report(
                week_expense_fact=5600,
                prev_week_expense_fact=7000,
                expense_wow_delta=-1400,
                expense_wow_percent=-20,
            )
        )
        self.assertIn("↓ 20% (-1 400 ₽ к пред. неделе)", decreased)

    def test_html_escaping_prevents_tag_injection(self) -> None:
        report = _make_sample_report(
            top_expense_categories=[
                CategorySpending(article_id=1, name='<script>alert("x")</script> & Кофе', amount=1500),
            ],
            accounts=[
                AccountBalanceItem(id=1, name='Карта <A & "B">', balance=-500, is_negative=True),
            ],
            total_balance=-500,
        )
        msg = format_weekly_report_html(report)
        self.assertNotIn("<script>", msg)
        self.assertIn("&lt;script&gt;", msg)
        self.assertIn("&amp;", msg)
        self.assertIn("&quot;B&quot;", msg)
        self.assertIn("-500 ₽", msg)

    def test_many_accounts_fold_tail_and_respect_4096_limit(self) -> None:
        accounts = [
            AccountBalanceItem(
                id=i,
                name=f"Очень длинное название счёта номер {i} с <описанием> и деталями банка",
                balance=1000 * i,
                is_negative=False,
            )
            for i in range(1, 51)
        ]
        total = sum(a.balance for a in accounts)
        report = _make_sample_report(accounts=accounts, total_balance=total)
        msg = format_weekly_report_html(report)

        self.assertLessEqual(len(msg), MAX_TELEGRAM_MESSAGE_LEN)
        self.assertIn("и ещё 40 счетов", msg)
        self.assertIn(f"<b>Итого: {format_rubles(total)} ₽</b>", msg)

    def test_folded_accounts_russian_pluralization(self) -> None:
        cases = [
            (11, "и ещё 1 счёт"),
            (12, "и ещё 2 счёта"),
            (14, "и ещё 4 счёта"),
            (15, "и ещё 5 счетов"),
            (21, "и ещё 11 счетов"),
            (24, "и ещё 14 счетов"),
            (31, "и ещё 21 счёт"),
            (32, "и ещё 22 счёта"),
            (35, "и ещё 25 счетов"),
        ]
        for total_accounts, expected_fragment in cases:
            accounts = [
                AccountBalanceItem(id=i, name=f"Счёт {i}", balance=100, is_negative=False)
                for i in range(1, total_accounts + 1)
            ]
            msg = format_weekly_report_html(
                _make_sample_report(accounts=accounts, total_balance=total_accounts * 100)
            )
            self.assertIn(expected_fragment, msg, f"Failed for {total_accounts} accounts")

    def test_strict_tight_max_length_never_breaks_html_tags(self) -> None:
        accounts = [
            AccountBalanceItem(id=i, name=f"Счёт {i} " + ("X" * 60), balance=500, is_negative=False)
            for i in range(1, 101)
        ]
        categories = [
            CategorySpending(article_id=i, name=f"Категория {i} " + ("Y" * 60), amount=1000 * i)
            for i in range(1, 15)
        ]
        report = _make_sample_report(
            accounts=accounts,
            top_expense_categories=categories,
            total_balance=50000,
        )

        for limit in (4096, 1024, 512, 256):
            msg = format_weekly_report_html(report, max_length=limit)
            self.assertLessEqual(len(msg), limit)
            # Every opened <b> or <i> tag must be cleanly closed.
            self.assertEqual(len(re.findall(r"<b>", msg)), len(re.findall(r"</b>", msg)))
            self.assertEqual(len(re.findall(r"<i>", msg)), len(re.findall(r"</i>", msg)))


if __name__ == "__main__":
    unittest.main()

"""Backend service assembling weekly Telegram budget report data from PostgreSQL."""
from __future__ import annotations

import calendar
from datetime import date, datetime, timedelta
from decimal import Decimal

from sqlalchemy import extract
from sqlmodel import func, select
from sqlmodel.ext.asyncio.session import AsyncSession

from backend.app.models.article import Article
from backend.app.models.fact import BudgetFact
from backend.app.services.balance_aggregation_service import get_account_balances
from backend.app.services.telegram_report_formatter import (
    DEFAULT_TOP_CATEGORIES,
    AccountBalanceItem,
    CategorySpending,
    WeeklyReportData,
    compute_daily_average,
    compute_mtd_schedule_plan,
    compute_percent,
    compute_prorated_plan,
    compute_wow_percent,
    get_previous_week_bounds,
    round_rubles,
)
from backend.app.utils.timezone import now_local

_REPORT_ARTICLE_TYPES = ("expense", "income")


async def _query_fact_totals(
    session: AsyncSession,
    start_date: date,
    end_date: date,
) -> dict[str, tuple[int, int]]:
    """Return {article_type: (sum_amount, count)} for real facts excluding transfers."""
    stmt = (
        select(
            Article.type,
            func.coalesce(func.sum(BudgetFact.amount), 0).label("total"),
            func.count(BudgetFact.id).label("cnt"),
        )
        .select_from(BudgetFact)
        .join(Article, BudgetFact.article_id == Article.id)
        .where(
            BudgetFact.record_type == "fact",
            BudgetFact.transfer_id.is_(None),
            Article.type.in_(_REPORT_ARTICLE_TYPES),
            BudgetFact.fact_date >= start_date,
            BudgetFact.fact_date <= end_date,
        )
        .group_by(Article.type)
    )
    result = await session.execute(stmt)
    totals: dict[str, tuple[int, int]] = {"expense": (0, 0), "income": (0, 0)}
    for row in result.all():
        article_type = str(row.type)
        totals[article_type] = (int(row.total or 0), int(row.cnt or 0))
    return totals


async def _query_top_expense_categories(
    session: AsyncSession,
    start_date: date,
    end_date: date,
    limit: int,
) -> list[CategorySpending]:
    """Return top expense categories grouped by article_id (including archived articles)."""
    if limit <= 0:
        return []

    total_expr = func.coalesce(func.sum(BudgetFact.amount), 0).label("total")
    stmt = (
        select(
            Article.id,
            Article.name,
            total_expr,
        )
        .select_from(BudgetFact)
        .join(Article, BudgetFact.article_id == Article.id)
        .where(
            BudgetFact.record_type == "fact",
            BudgetFact.transfer_id.is_(None),
            Article.type == "expense",
            BudgetFact.fact_date >= start_date,
            BudgetFact.fact_date <= end_date,
        )
        .group_by(Article.id, Article.name)
        .order_by(total_expr.desc(), Article.id.asc())
        .limit(limit)
    )
    result = await session.execute(stmt)
    return [
        CategorySpending(
            article_id=int(row.id),
            name=str(row.name),
            amount=int(row.total or 0),
        )
        for row in result.all()
        if int(row.total or 0) > 0
    ]


async def _query_monthly_plans(
    session: AsyncSession,
    start_date: date,
    end_date: date,
) -> tuple[dict[tuple[int, int], Decimal], dict[tuple[int, int], Decimal]]:
    """Load full-month expense and income plan pools for every month intersecting [start_date, end_date]."""
    first_month_start = date(start_date.year, start_date.month, 1)
    last_month_days = calendar.monthrange(end_date.year, end_date.month)[1]
    last_month_end = date(end_date.year, end_date.month, last_month_days)

    year_expr = extract("year", BudgetFact.fact_date).label("yr")
    month_expr = extract("month", BudgetFact.fact_date).label("mo")
    stmt = (
        select(
            year_expr,
            month_expr,
            Article.type,
            func.coalesce(func.sum(BudgetFact.amount), 0).label("total"),
        )
        .select_from(BudgetFact)
        .join(Article, BudgetFact.article_id == Article.id)
        .where(
            BudgetFact.record_type == "plan",
            BudgetFact.transfer_id.is_(None),
            Article.type.in_(_REPORT_ARTICLE_TYPES),
            BudgetFact.fact_date >= first_month_start,
            BudgetFact.fact_date <= last_month_end,
        )
        .group_by(year_expr, month_expr, Article.type)
    )
    result = await session.execute(stmt)

    expense_plans: dict[tuple[int, int], Decimal] = {}
    income_plans: dict[tuple[int, int], Decimal] = {}
    for row in result.all():
        key = (int(row.yr), int(row.mo))
        amount = Decimal(str(row.total or 0))
        if row.type == "expense":
            expense_plans[key] = amount
        elif row.type == "income":
            income_plans[key] = amount
    return expense_plans, income_plans


async def build_weekly_report(
    session: AsyncSession,
    week_start: date | None = None,
    week_end: date | None = None,
    as_of_dt: datetime | None = None,
    top_categories_limit: int = DEFAULT_TOP_CATEGORIES,
) -> WeeklyReportData:
    """Assemble weekly budget report metrics, prorated plans, MTD figures, and account balances."""
    resolved_as_of = as_of_dt or now_local()

    if (week_start is None) != (week_end is None):
        raise ValueError("Both week_start and week_end must be provided together")

    if week_start is None or week_end is None:
        resolved_start, resolved_end = get_previous_week_bounds(resolved_as_of.date())
    else:
        if week_start > week_end:
            raise ValueError("week_start must be <= week_end")
        resolved_start, resolved_end = week_start, week_end

    period_days = (resolved_end - resolved_start).days + 1
    prev_end = resolved_start - timedelta(days=1)
    prev_start = prev_end - timedelta(days=period_days - 1)

    mtd_start = date(resolved_end.year, resolved_end.month, 1)
    mtd_end = resolved_end
    mtd_days_in_month = calendar.monthrange(resolved_end.year, resolved_end.month)[1]

    # Sequential queries on the same AsyncSession (SQLAlchemy async sessions do not
    # support concurrent operations on a single connection).
    week_totals = await _query_fact_totals(session, resolved_start, resolved_end)
    prev_totals = await _query_fact_totals(session, prev_start, prev_end)
    mtd_totals = await _query_fact_totals(session, mtd_start, mtd_end)
    top_categories = await _query_top_expense_categories(
        session, resolved_start, resolved_end, top_categories_limit
    )
    expense_plans, income_plans = await _query_monthly_plans(session, resolved_start, resolved_end)
    raw_balances = await get_account_balances(session, as_of=resolved_as_of.date())

    week_expense_fact, week_expense_count = week_totals["expense"]
    week_income_fact, week_income_count = week_totals["income"]
    prev_week_expense_fact, _ = prev_totals["expense"]
    mtd_expense_fact, _ = mtd_totals["expense"]
    mtd_income_fact, _ = mtd_totals["income"]

    week_expense_plan = compute_prorated_plan(expense_plans, resolved_start, resolved_end)
    week_income_plan = compute_prorated_plan(income_plans, resolved_start, resolved_end)

    mtd_month_key = (resolved_end.year, resolved_end.month)
    mtd_expense_month_plan = round_rubles(expense_plans.get(mtd_month_key, Decimal("0")))
    mtd_income_month_plan = round_rubles(income_plans.get(mtd_month_key, Decimal("0")))

    mtd_expense_schedule_plan = compute_mtd_schedule_plan(
        mtd_expense_month_plan, resolved_end.day, mtd_days_in_month
    )
    mtd_income_schedule_plan = compute_mtd_schedule_plan(
        mtd_income_month_plan, resolved_end.day, mtd_days_in_month
    )

    accounts = [
        AccountBalanceItem(
            id=bal.id,
            name=bal.name,
            balance=round_rubles(bal.current_balance),
            is_negative=bal.is_negative,
        )
        for bal in raw_balances
    ]
    total_balance = sum(item.balance for item in accounts)

    return WeeklyReportData(
        week_start=resolved_start,
        week_end=resolved_end,
        prev_week_start=prev_start,
        prev_week_end=prev_end,
        mtd_start=mtd_start,
        mtd_end=mtd_end,
        as_of=resolved_as_of,
        week_expense_fact=week_expense_fact,
        prev_week_expense_fact=prev_week_expense_fact,
        week_expense_count=week_expense_count,
        week_income_fact=week_income_fact,
        week_income_count=week_income_count,
        daily_average_expense=compute_daily_average(week_expense_fact, period_days),
        expense_wow_delta=week_expense_fact - prev_week_expense_fact,
        expense_wow_percent=compute_wow_percent(week_expense_fact, prev_week_expense_fact),
        top_expense_categories=top_categories,
        week_expense_plan=week_expense_plan,
        week_expense_plan_percent=compute_percent(week_expense_fact, week_expense_plan),
        week_income_plan=week_income_plan,
        week_income_plan_percent=compute_percent(week_income_fact, week_income_plan),
        mtd_expense_fact=mtd_expense_fact,
        mtd_expense_plan=mtd_expense_month_plan,
        mtd_expense_schedule_plan=mtd_expense_schedule_plan,
        mtd_income_fact=mtd_income_fact,
        mtd_income_plan=mtd_income_month_plan,
        mtd_income_schedule_plan=mtd_income_schedule_plan,
        accounts=accounts,
        total_balance=total_balance,
    )

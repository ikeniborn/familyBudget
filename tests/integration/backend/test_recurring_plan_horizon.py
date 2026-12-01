"""Regression tests for finite recurring schedules and the active-plan list."""

from datetime import date, datetime, timedelta
from unittest.mock import AsyncMock

import pytest
from sqlmodel import select

from backend.app.models.article import Article
from backend.app.models.fact import BudgetFact
from backend.app.models.financial_center import FinancialCenter
from backend.app.models.scheduled_reminder import ScheduledReminder
from backend.app.schemas.recurring_plan import RecurringPlanCreate, RecurringPlanUpdate
from backend.app.services.cache_service import CacheService
from backend.app.services.recurring_plan_service import RecurringPlanService


@pytest.fixture
async def plan_entities(db_session, test_user):
    article = Article(name="Subscription", type="expense", user_id=test_user.id)
    account = FinancialCenter(name="Test account", user_id=test_user.id)
    db_session.add_all([article, account])
    await db_session.flush()
    return article, account


async def test_detail_reflects_committed_changes_with_legacy_cache_entry(
    authenticated_client, plan_entities, monkeypatch
):
    article, account = plan_entities
    response = await authenticated_client.post(
        "/api/v1/recurring-plans/",
        json={
            "article_id": article.id,
            "financial_center_id": account.id,
            "frequency_type": "monthly",
            "frequency_value": 1,
            "start_date": (date.today() + timedelta(days=120)).replace(day=1).isoformat(),
            "amount": 10,
            "occurrences_count": 12,
        },
    )
    assert response.status_code == 201
    plan_id = response.json()["id"]
    url = f"/api/v1/recurring-plans/{plan_id}"
    first = await authenticated_client.get(url)
    assert first.status_code == 200
    original = first.json()
    assert original["is_active"]

    # An unexpired entry left by version 0.8.85 can still exist after deployment.
    legacy_key = f"cache:recurring_plans:{plan_id}"
    monkeypatch.setattr(
        CacheService, "get", AsyncMock(side_effect=lambda key: original if str(key) == legacy_key else None)
    )
    assert (await authenticated_client.delete(url)).status_code == 204
    disabled = await authenticated_client.get(url)
    assert disabled.status_code == 200
    assert disabled.json()["is_active"] is False
    assert disabled.json()["next_generation_date"] is None

    assert (await authenticated_client.put(url, json={"amount": 20})).status_code == 200
    assert (await authenticated_client.post(f"{url}/activate")).status_code == 200
    updated = await authenticated_client.get(url)
    assert updated.status_code == 200
    assert updated.json()["is_active"] is True
    assert updated.json()["amount"] == 20


@pytest.mark.asyncio
@pytest.mark.parametrize("duration", ["count", "end_date"])
async def test_finite_plan_uses_rolling_horizon(db_session, test_user, plan_entities, monkeypatch, duration):
    session = db_session
    article, account = plan_entities
    service = RecurringPlanService()
    year = date.today().year - 1
    dates = [date(year, month, 1) for month in range(1, 13)]
    today = dates[0] - timedelta(days=91)
    monkeypatch.setattr(
        "backend.app.services.recurring_plan_service.now_local",
        lambda: datetime.combine(today, datetime.min.time()),
    )
    bounds = {"occurrences_count": 12} if duration == "count" else {"end_date": dates[-1]}
    data = RecurringPlanCreate(
        article_id=article.id,
        financial_center_id=account.id,
        frequency_type="monthly",
        frequency_value=1,
        start_date=dates[0],
        amount=1,
        enable_reminder=True,
        reminder_hour=12,
        reminder_minute=0,
        **bounds,
    )
    plan = await service.create_recurring_plan(session, data, test_user.id)

    assert plan.is_active and plan.occurrences_generated == 0
    assert plan.next_generation_date == dates[0]

    # A delayed job can bring several payments into the window at once.
    for index in range(2, len(dates)):
        today = dates[index] - timedelta(days=90)
        result = await service.generate_pending_facts(session)
        expected_new = 3 if index == 2 else 1
        assert result["facts_created"] == expected_new
        assert result["reminders_created"] == expected_new
        assert plan.occurrences_generated == index + 1
        assert plan.next_generation_date == (dates[index + 1] if index < 11 else None)
        assert (await service.generate_pending_facts(session))["facts_created"] == 0

    assert not plan.is_active
    actual = await session.scalars(
        select(BudgetFact.fact_date).where(BudgetFact.recurring_plan_id == plan.id).order_by(BudgetFact.fact_date)
    )
    assert list(actual) == dates


@pytest.mark.parametrize("send_active", [True, False])
@pytest.mark.parametrize("edit_on_second_payment", [True, False])
async def test_edit_preserves_twelve_payments_and_reminders(
    db_session, test_user, plan_entities, monkeypatch, send_active, edit_on_second_payment
):
    year = date.today().year - 1
    today = date(year, 1, 1)
    monkeypatch.setattr(
        "backend.app.services.recurring_plan_service.now_local",
        lambda: datetime.combine(today, datetime.min.time()),
    )
    article, account = plan_entities
    service = RecurringPlanService()
    dates = [date(year, month, 15) for month in range(1, 13)]
    data = RecurringPlanCreate(
        article_id=article.id,
        financial_center_id=account.id,
        frequency_type="monthly",
        frequency_value=15,
        start_date=dates[0],
        amount=10,
        occurrences_count=12,
        enable_reminder=True,
        reminder_hour=12,
        reminder_minute=0,
    )
    plan = await service.create_recurring_plan(db_session, data, test_user.id)
    assert plan.occurrences_generated == 3
    if edit_on_second_payment:
        today = dates[1]
    edited_on = today
    update = RecurringPlanUpdate(amount=20, is_active=True if send_active else None)
    await service.update_recurring_plan(db_session, plan.id, update, test_user.id, regenerate_future=True)
    within_window = sum(due <= edited_on + timedelta(days=90) for due in dates)
    assert plan.occurrences_generated == within_window
    assert plan.next_generation_date == dates[within_window]

    items, _ = await service.list_recurring_plans(db_session, test_user.id, is_active=True)
    assert items[0]["next_payment_date"] == next(due for due in dates if due >= edited_on)

    for due in dates[within_window:]:
        today = due - timedelta(days=90)
        await service.generate_pending_facts(db_session)
    assert not plan.is_active
    assert plan.occurrences_generated == 12
    facts = (
        await db_session.scalars(
            select(BudgetFact).where(BudgetFact.recurring_plan_id == plan.id).order_by(BudgetFact.fact_date)
        )
    ).all()
    assert [fact.fact_date for fact in facts] == dates
    assert [fact.amount for fact in facts] == [10 if due <= edited_on else 20 for due in dates]
    reminders = (await db_session.scalars(select(ScheduledReminder.fact_id))).all()
    assert sorted(reminders) == sorted(fact.id for fact in facts)


async def test_reactivation_respects_future_start(db_session, test_user, plan_entities, monkeypatch):
    year = date.today().year - 1
    monkeypatch.setattr("backend.app.services.recurring_plan_service.now_local", lambda: datetime(year, 1, 1))
    article, account = plan_entities
    start = date(year, 10, 15)
    data = RecurringPlanCreate(
        article_id=article.id,
        financial_center_id=account.id,
        frequency_type="monthly",
        frequency_value=15,
        start_date=start,
        amount=10,
        occurrences_count=12,
    )
    service = RecurringPlanService()
    plan = await service.create_recurring_plan(db_session, data, test_user.id)
    await service.deactivate_recurring_plan(db_session, plan.id, test_user.id)
    await service.update_recurring_plan(
        db_session, plan.id, RecurringPlanUpdate(is_active=True), test_user.id, regenerate_future=True
    )
    assert plan.is_active
    assert plan.occurrences_generated == 0
    assert plan.next_generation_date == start
    items, _ = await service.list_recurring_plans(db_session, test_user.id, is_active=True)
    assert items[0]["next_payment_date"] == start

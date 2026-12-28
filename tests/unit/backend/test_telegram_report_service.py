"""Unit tests for NotificationService weekly report delivery, deduplication, and scheduler timezones."""
from __future__ import annotations

from datetime import date, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from apscheduler.triggers.cron import CronTrigger
from sqlalchemy.exc import IntegrityError

from backend.app.services.notification_service import NotificationService
from backend.app.services.telegram_report_formatter import (
    AccountBalanceItem,
    CategorySpending,
    WeeklyReportData,
)
from backend.app.services.telegram_report_service import build_weekly_report


def _dummy_settings() -> SimpleNamespace:
    return SimpleNamespace(
        TELEGRAM_BOT_TOKEN="123456:TESTTOKEN",
        API_INTERNAL_KEY="internal-key",
        SYSTEM_TIMEZONE="Europe/Moscow",
    )


def _sample_report() -> WeeklyReportData:
    return WeeklyReportData(
        week_start=date(2026, 4, 27),
        week_end=date(2026, 5, 3),
        prev_week_start=date(2026, 4, 20),
        prev_week_end=date(2026, 4, 26),
        mtd_start=date(2026, 5, 1),
        mtd_end=date(2026, 5, 3),
        as_of=datetime(2026, 5, 4, 9, 0),
        week_expense_fact=8400,
        prev_week_expense_fact=7000,
        week_expense_count=5,
        week_income_fact=17000,
        week_income_count=1,
        daily_average_expense=1200,
        expense_wow_delta=1400,
        expense_wow_percent=20,
        top_expense_categories=[CategorySpending(article_id=1, name="Продукты", amount=4000)],
        week_expense_plan=10000,
        week_expense_plan_percent=84,
        week_income_plan=17000,
        week_income_plan_percent=100,
        mtd_expense_fact=3600,
        mtd_expense_plan=62000,
        mtd_expense_schedule_plan=6000,
        mtd_income_fact=9000,
        mtd_income_plan=93000,
        mtd_income_schedule_plan=9000,
        accounts=[AccountBalanceItem(id=1, name="Карта", balance=26000, is_negative=False)],
        total_balance=26000,
    )


def _mock_session_context(session: AsyncMock) -> MagicMock:
    cm = MagicMock()
    cm.__aenter__ = AsyncMock(return_value=session)
    cm.__aexit__ = AsyncMock(return_value=False)
    return cm


@pytest.mark.asyncio
async def test_send_weekly_reports_deduplicates_and_uses_html():
    service = NotificationService(_dummy_settings())  # type: ignore[arg-type]
    session = AsyncMock()
    users = [
        SimpleNamespace(id=1, telegram_id=1001, enable_telegram_notifications=True),
        SimpleNamespace(id=2, telegram_id=1002, enable_telegram_notifications=True),
        SimpleNamespace(id=3, telegram_id=1003, enable_telegram_notifications=False),
        SimpleNamespace(id=4, telegram_id=None, enable_telegram_notifications=True),
    ]

    with (
        patch("backend.app.services.notification_service.get_session_context", return_value=_mock_session_context(session)),
        patch("backend.app.services.notification_service.now_local", return_value=datetime(2026, 5, 4, 9, 0)),
        patch.object(service, "get_active_users", AsyncMock(return_value=users)),
        patch.object(service, "get_sent_weekly_report_user_ids", AsyncMock(return_value={1})),
        patch.object(service, "send_telegram_message", AsyncMock(return_value=True)) as mock_send,
        patch.object(service, "record_weekly_report_sent", AsyncMock(return_value=True)) as mock_record,
        patch("backend.app.services.notification_service.build_weekly_report", AsyncMock(return_value=_sample_report())) as mock_build,
    ):
        sent = await service.send_weekly_reports()

    assert sent == 1
    mock_build.assert_awaited_once()
    mock_send.assert_awaited_once()
    send_kwargs = mock_send.await_args.kwargs
    assert send_kwargs["telegram_id"] == 1002
    assert send_kwargs["parse_mode"] == "HTML"
    assert "<b>Семейный бюджет</b>" in send_kwargs["message"]

    mock_record.assert_awaited_once()
    rec_kwargs = mock_record.await_args.kwargs
    assert rec_kwargs["user_id"] == 2
    assert rec_kwargs["period_start"] == date(2026, 4, 27)
    assert rec_kwargs["period_end"] == date(2026, 5, 3)


@pytest.mark.asyncio
async def test_send_weekly_reports_skips_build_when_all_already_delivered():
    service = NotificationService(_dummy_settings())  # type: ignore[arg-type]
    session = AsyncMock()
    users = [
        SimpleNamespace(id=1, telegram_id=1001, enable_telegram_notifications=True),
    ]

    with (
        patch("backend.app.services.notification_service.get_session_context", return_value=_mock_session_context(session)),
        patch("backend.app.services.notification_service.now_local", return_value=datetime(2026, 5, 4, 9, 0)),
        patch.object(service, "get_active_users", AsyncMock(return_value=users)),
        patch.object(service, "get_sent_weekly_report_user_ids", AsyncMock(return_value={1})),
        patch("backend.app.services.notification_service.build_weekly_report", AsyncMock()) as mock_build,
    ):
        sent = await service.send_weekly_reports()

    assert sent == 0
    mock_build.assert_not_awaited()


@pytest.mark.asyncio
async def test_send_weekly_reports_partial_failure_records_only_succeeded_user():
    service = NotificationService(_dummy_settings())  # type: ignore[arg-type]
    session = AsyncMock()
    users = [
        SimpleNamespace(id=1, telegram_id=1001, enable_telegram_notifications=True),
        SimpleNamespace(id=2, telegram_id=1002, enable_telegram_notifications=True),
    ]
    recorded_ids: set[int] = set()

    async def fake_send(*, telegram_id: int, message: str, parse_mode: str = "Markdown") -> bool:
        return telegram_id == 1001

    async def fake_record(**kwargs: object) -> bool:
        recorded_ids.add(int(kwargs["user_id"]))  # type: ignore[arg-type]
        return True

    with (
        patch("backend.app.services.notification_service.get_session_context", return_value=_mock_session_context(session)),
        patch("backend.app.services.notification_service.now_local", return_value=datetime(2026, 5, 4, 9, 0)),
        patch.object(service, "get_active_users", AsyncMock(return_value=users)),
        patch.object(service, "get_sent_weekly_report_user_ids", AsyncMock(side_effect=lambda **_: set(recorded_ids))),
        patch.object(service, "send_telegram_message", AsyncMock(side_effect=fake_send)) as mock_send_first,
        patch.object(service, "record_weekly_report_sent", AsyncMock(side_effect=fake_record)),
        patch("backend.app.services.notification_service.build_weekly_report", AsyncMock(return_value=_sample_report())),
    ):
        first_sent = await service.send_weekly_reports()
        assert first_sent == 1
        assert recorded_ids == {1}
        assert mock_send_first.await_count == 2

    # Retry run: Telegram succeeds for user 2, user 1 is skipped via dedup.
    with (
        patch("backend.app.services.notification_service.get_session_context", return_value=_mock_session_context(session)),
        patch("backend.app.services.notification_service.now_local", return_value=datetime(2026, 5, 4, 9, 5)),
        patch.object(service, "get_active_users", AsyncMock(return_value=users)),
        patch.object(service, "get_sent_weekly_report_user_ids", AsyncMock(side_effect=lambda **_: set(recorded_ids))),
        patch.object(service, "send_telegram_message", AsyncMock(return_value=True)) as mock_send_retry,
        patch.object(service, "record_weekly_report_sent", AsyncMock(side_effect=fake_record)),
        patch("backend.app.services.notification_service.build_weekly_report", AsyncMock(return_value=_sample_report())),
    ):
        retry_sent = await service.send_weekly_reports()
        assert retry_sent == 1
        assert recorded_ids == {1, 2}
        mock_send_retry.assert_awaited_once()
        assert mock_send_retry.await_args.kwargs["telegram_id"] == 1002


@pytest.mark.asyncio
async def test_record_weekly_report_sent_handles_integrity_error():
    service = NotificationService(_dummy_settings())  # type: ignore[arg-type]
    session = AsyncMock()
    session.add = MagicMock()
    session.commit = AsyncMock(side_effect=IntegrityError("INSERT", {}, Exception("duplicate key")))
    session.rollback = AsyncMock()

    created = await service.record_weekly_report_sent(
        session=session,
        user_id=7,
        period_start=date(2026, 4, 27),
        period_end=date(2026, 5, 3),
        plan_amount=10000,
        actual_amount=8400,
        threshold_percent=84,
    )

    assert created is False
    session.rollback.assert_awaited_once()


@pytest.mark.asyncio
async def test_build_weekly_report_validates_period_arguments():
    session = AsyncMock()

    with pytest.raises(ValueError, match="provided together"):
        await build_weekly_report(session, week_start=date(2026, 5, 1), week_end=None)

    with pytest.raises(ValueError, match="week_start must be <="):
        await build_weekly_report(
            session,
            week_start=date(2026, 5, 10),
            week_end=date(2026, 5, 1),
        )


def test_init_scheduler_sets_explicit_timezone_on_all_cron_triggers():
    from backend.app.scheduler import init_scheduler, settings

    scheduler = init_scheduler()
    jobs = scheduler.get_jobs()
    assert len(jobs) == 10

    expected_tz = settings.SYSTEM_TIMEZONE
    for job in jobs:
        assert isinstance(job.trigger, CronTrigger), f"Job {job.id} does not use CronTrigger"
        assert str(job.trigger.timezone) == expected_tz, (
            f"Job {job.id} has timezone {job.trigger.timezone!r}, expected {expected_tz!r}"
        )

"""Integration tests for Telegram weekly report API, /facts/summary fix, and weekly dedup constraint."""
from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import UTC, date, datetime
from types import SimpleNamespace

import pytest
from apscheduler.triggers.cron import CronTrigger
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app import scheduler as scheduler_module
from backend.app.models.article import Article
from backend.app.models.fact import BudgetFact
from backend.app.models.financial_center import FinancialCenter
from backend.app.models.user import User
from backend.app.services import notification_service as notification_service_module
from backend.app.services.notification_service import NotificationService


@pytest.mark.integration
@pytest.mark.backend
class TestTelegramReportAPI:
    """End-to-end PostgreSQL verification for /analytics/telegram-report and /facts/summary."""

    async def test_telegram_report_metrics_plans_transfers_archived_and_balances(
        self,
        authenticated_client: AsyncClient,
        db_session: AsyncSession,
        test_user: User,
    ):
        fc_card = FinancialCenter(user_id=test_user.id, name='Карта <Основная>', is_active=True)
        fc_cash = FinancialCenter(user_id=test_user.id, name="Наличные", is_active=True)
        fc_closed = FinancialCenter(user_id=test_user.id, name="Закрытый счёт", is_active=False)
        db_session.add_all([fc_card, fc_cash, fc_closed])
        await db_session.flush()

        art_food = Article(user_id=test_user.id, name="Продукты & <Кафе>", type="expense", is_active=True)
        art_archived = Article(user_id=test_user.id, name="Старая категория", type="expense", is_active=False)
        art_salary = Article(user_id=test_user.id, name="Зарплата", type="income", is_active=True)
        art_debit = Article(user_id=test_user.id, name="Перевод расход", type="debit", is_active=True)
        art_credit = Article(user_id=test_user.id, name="Перевод приход", type="credit", is_active=True)
        db_session.add_all([art_food, art_archived, art_salary, art_debit, art_credit])
        await db_session.flush()

        # November 2025 has 30 days:
        # - Target week: 2025-11-10..2025-11-16 (7 days)
        # - Previous week: 2025-11-03..2025-11-09 (7 days)
        # - MTD: 2025-11-01..2025-11-16 (16 days)
        facts = [
            # Earlier in November (MTD only)
            BudgetFact(
                user_id=test_user.id,
                article_id=art_food.id,
                financial_center_id=fc_card.id,
                fact_date=date(2025, 11, 1),
                amount=1000,
                record_type="fact",
            ),
            BudgetFact(
                user_id=test_user.id,
                article_id=art_salary.id,
                financial_center_id=fc_card.id,
                fact_date=date(2025, 11, 1),
                amount=5000,
                record_type="fact",
            ),
            # Previous week expense
            BudgetFact(
                user_id=test_user.id,
                article_id=art_food.id,
                financial_center_id=fc_card.id,
                fact_date=date(2025, 11, 5),
                amount=5000,
                record_type="fact",
            ),
            # Target week facts: active expense, archived expense, income
            BudgetFact(
                user_id=test_user.id,
                article_id=art_food.id,
                financial_center_id=fc_card.id,
                fact_date=date(2025, 11, 11),
                amount=4000,
                record_type="fact",
            ),
            BudgetFact(
                user_id=test_user.id,
                article_id=art_archived.id,
                financial_center_id=fc_card.id,
                fact_date=date(2025, 11, 12),
                amount=2000,
                record_type="fact",
            ),
            BudgetFact(
                user_id=test_user.id,
                article_id=art_salary.id,
                financial_center_id=fc_card.id,
                fact_date=date(2025, 11, 13),
                amount=20000,
                record_type="fact",
            ),
            # Internal transfer (debit/credit + transfer_id): excluded from P&L, included in balances
            BudgetFact(
                user_id=test_user.id,
                article_id=art_debit.id,
                financial_center_id=fc_card.id,
                fact_date=date(2025, 11, 14),
                amount=10000,
                record_type="fact",
                transfer_id=999001,
            ),
            BudgetFact(
                user_id=test_user.id,
                article_id=art_credit.id,
                financial_center_id=fc_cash.id,
                fact_date=date(2025, 11, 14),
                amount=10000,
                record_type="fact",
                transfer_id=999001,
            ),
            # Legacy expense with transfer_id: excluded from P&L
            BudgetFact(
                user_id=test_user.id,
                article_id=art_food.id,
                financial_center_id=fc_closed.id,
                fact_date=date(2025, 11, 15),
                amount=1500,
                record_type="fact",
                transfer_id=999002,
            ),
            # Monthly plans stored on 1st of November (30 days)
            BudgetFact(
                user_id=test_user.id,
                article_id=art_food.id,
                financial_center_id=fc_card.id,
                fact_date=date(2025, 11, 1),
                amount=30000,
                record_type="plan",
            ),
            BudgetFact(
                user_id=test_user.id,
                article_id=art_salary.id,
                financial_center_id=fc_card.id,
                fact_date=date(2025, 11, 1),
                amount=60000,
                record_type="plan",
            ),
        ]
        db_session.add_all(facts)
        await db_session.commit()

        resp = await authenticated_client.get(
            "/api/v1/analytics/telegram-report",
            params={"week_start": "2025-11-10", "week_end": "2025-11-16"},
        )
        assert resp.status_code == 200, resp.text
        data = resp.json()

        assert data["week_start"] == "2025-11-10"
        assert data["week_end"] == "2025-11-16"
        assert data["week_expense_fact"] == 6000
        assert data["prev_week_expense_fact"] == 5000
        assert data["expense_wow_delta"] == 1000
        assert data["expense_wow_percent"] == 20
        assert data["week_expense_count"] == 2
        assert data["week_income_fact"] == 20000
        assert data["week_income_count"] == 1

        # Prorated plans: 30000 * 7/30 = 7000; 60000 * 7/30 = 14000
        assert data["week_expense_plan"] == 7000
        assert data["week_expense_plan_percent"] == 86
        assert data["week_income_plan"] == 14000
        assert data["week_income_plan_percent"] == 143

        # MTD (Nov 1..16): expenses = 1000 + 5000 + 4000 + 2000 = 12000
        assert data["mtd_start"] == "2025-11-01"
        assert data["mtd_end"] == "2025-11-16"
        assert data["mtd_expense_fact"] == 12000
        assert data["mtd_expense_plan"] == 30000
        assert data["mtd_expense_schedule_plan"] == 16000
        assert data["mtd_income_fact"] == 25000
        assert data["mtd_income_plan"] == 60000
        assert data["mtd_income_schedule_plan"] == 32000

        # Archived category preserved in top categories, grouped by article_id
        top_cats = [(c["article_id"], c["amount"]) for c in data["top_expense_categories"]]
        assert top_cats == [(art_food.id, 4000), (art_archived.id, 2000)]

        # Account balances include transfers and exclude inactive accounts
        accounts_by_id = {acc["id"]: acc for acc in data["accounts"]}
        assert fc_closed.id not in accounts_by_id
        # fc_card: +5000 +20000 -1000 -5000 -4000 -2000 -10000(debit) = +3000
        assert accounts_by_id[fc_card.id]["balance"] == 3000
        # fc_cash: +10000(credit) = +10000
        assert accounts_by_id[fc_cash.id]["balance"] == 10000

        html_msg = data["html_message"]
        assert len(html_msg) <= 4096
        assert "&lt;Кафе&gt;" in html_msg
        assert "&amp;" in html_msg
        assert "&lt;Основная&gt;" in html_msg
        assert "/add" not in html_msg
        assert "/stats" not in html_msg

    async def test_telegram_report_cross_month_proration(
        self,
        authenticated_client: AsyncClient,
        db_session: AsyncSession,
        test_user: User,
    ):
        fc = FinancialCenter(user_id=test_user.id, name="Основная", is_active=True)
        art_exp = Article(user_id=test_user.id, name="Еда", type="expense", is_active=True)
        db_session.add_all([fc, art_exp])
        await db_session.flush()

        # Week 2025-10-27..2025-11-02: 5 days in Oct (31 days) + 2 days in Nov (30 days)
        db_session.add_all(
            [
                BudgetFact(
                    user_id=test_user.id,
                    article_id=art_exp.id,
                    financial_center_id=fc.id,
                    fact_date=date(2025, 10, 1),
                    amount=31000,
                    record_type="plan",
                ),
                BudgetFact(
                    user_id=test_user.id,
                    article_id=art_exp.id,
                    financial_center_id=fc.id,
                    fact_date=date(2025, 11, 1),
                    amount=30000,
                    record_type="plan",
                ),
                BudgetFact(
                    user_id=test_user.id,
                    article_id=art_exp.id,
                    financial_center_id=fc.id,
                    fact_date=date(2025, 11, 1),
                    amount=1500,
                    record_type="fact",
                ),
            ]
        )
        await db_session.commit()

        resp = await authenticated_client.get(
            "/api/v1/analytics/telegram-report",
            params={"week_start": "2025-10-27", "week_end": "2025-11-02"},
        )
        assert resp.status_code == 200, resp.text
        data = resp.json()
        # 31000 * 5/31 + 30000 * 2/30 = 5000 + 2000 = 7000
        assert data["week_expense_plan"] == 7000
        assert data["mtd_start"] == "2025-11-01"
        assert data["mtd_end"] == "2025-11-02"
        assert data["mtd_expense_fact"] == 1500
        assert data["mtd_expense_plan"] == 30000
        assert data["mtd_expense_schedule_plan"] == 2000

    async def test_telegram_report_validation_errors(self, authenticated_client: AsyncClient):
        r1 = await authenticated_client.get(
            "/api/v1/analytics/telegram-report",
            params={"week_start": "2025-11-10"},
        )
        assert r1.status_code == 422

        r2 = await authenticated_client.get(
            "/api/v1/analytics/telegram-report",
            params={"week_start": "2025-11-16", "week_end": "2025-11-10"},
        )
        assert r2.status_code == 422

        r3 = await authenticated_client.get(
            "/api/v1/analytics/telegram-report",
            params={"week_start": "2025-01-01", "week_end": "2026-06-01"},
        )
        assert r3.status_code == 422

    async def test_facts_summary_excludes_plans_and_transfers(
        self,
        authenticated_client: AsyncClient,
        db_session: AsyncSession,
        test_user: User,
    ):
        fc = FinancialCenter(user_id=test_user.id, name="Карта", is_active=True)
        art_inc = Article(user_id=test_user.id, name="Доход", type="income", is_active=True)
        art_exp = Article(user_id=test_user.id, name="Расход", type="expense", is_active=True)
        art_deb = Article(user_id=test_user.id, name="Перевод -", type="debit", is_active=True)
        art_crd = Article(user_id=test_user.id, name="Перевод +", type="credit", is_active=True)
        db_session.add_all([fc, art_inc, art_exp, art_deb, art_crd])
        await db_session.flush()

        db_session.add_all(
            [
                BudgetFact(
                    user_id=test_user.id,
                    article_id=art_inc.id,
                    financial_center_id=fc.id,
                    fact_date=date(2025, 11, 12),
                    amount=10000,
                    record_type="fact",
                ),
                BudgetFact(
                    user_id=test_user.id,
                    article_id=art_exp.id,
                    financial_center_id=fc.id,
                    fact_date=date(2025, 11, 13),
                    amount=3000,
                    record_type="fact",
                ),
                BudgetFact(
                    user_id=test_user.id,
                    article_id=art_exp.id,
                    financial_center_id=fc.id,
                    fact_date=date(2025, 11, 13),
                    amount=50000,
                    record_type="plan",
                ),
                BudgetFact(
                    user_id=test_user.id,
                    article_id=art_deb.id,
                    financial_center_id=fc.id,
                    fact_date=date(2025, 11, 14),
                    amount=4000,
                    record_type="fact",
                    transfer_id=777001,
                ),
                BudgetFact(
                    user_id=test_user.id,
                    article_id=art_crd.id,
                    financial_center_id=fc.id,
                    fact_date=date(2025, 11, 14),
                    amount=4000,
                    record_type="fact",
                    transfer_id=777001,
                ),
                BudgetFact(
                    user_id=test_user.id,
                    article_id=art_exp.id,
                    financial_center_id=fc.id,
                    fact_date=date(2025, 11, 15),
                    amount=2000,
                    record_type="fact",
                    transfer_id=777002,
                ),
            ]
        )
        await db_session.commit()

        resp = await authenticated_client.get(
            "/api/v1/facts/summary",
            params={"date_from": "2025-11-10", "date_to": "2025-11-16"},
        )
        assert resp.status_code == 200, resp.text
        summary = resp.json()
        assert summary["total_income"] == 10000
        assert summary["total_expense"] == 3000
        assert summary["balance"] == 7000
        assert summary["count_income"] == 1
        assert summary["count_expense"] == 1
        assert summary["date_from"] == "2025-11-10"
        assert summary["date_to"] == "2025-11-16"

    async def test_weekly_report_notification_dedup_constraint_and_list_api(
        self,
        authenticated_client: AsyncClient,
        db_session: AsyncSession,
        test_user: User,
    ):
        service = NotificationService(
            SimpleNamespace(TELEGRAM_BOT_TOKEN="0:TEST", API_INTERNAL_KEY="k")  # type: ignore[arg-type]
        )
        period_start = date(2025, 11, 10)
        period_end = date(2025, 11, 16)

        first = await service.record_weekly_report_sent(
            session=db_session,
            user_id=test_user.id,
            period_start=period_start,
            period_end=period_end,
            plan_amount=7000,
            actual_amount=6000,
            threshold_percent=86,
        )
        assert first is True

        sent_ids = await service.get_sent_weekly_report_user_ids(
            session=db_session,
            period_start=period_start,
            period_end=period_end,
        )
        assert test_user.id in sent_ids

        # Listing notifications must serialize nullable article_id cleanly
        list_resp = await authenticated_client.get(
            "/api/v1/notifications",
            params={"notification_type": "weekly_report"},
        )
        assert list_resp.status_code == 200, list_resp.text
        items = list_resp.json()["items"]
        matching = [item for item in items if item["user_id"] == test_user.id and item["article_id"] is None]
        assert len(matching) == 1
        assert matching[0]["article_name"] is None

        # Duplicate insert for same (user_id, weekly_report, period_start, period_end) hits partial unique index
        second = await service.record_weekly_report_sent(
            session=db_session,
            user_id=test_user.id,
            period_start=period_start,
            period_end=period_end,
            plan_amount=7000,
            actual_amount=6000,
            threshold_percent=86,
        )
        assert second is False

    async def test_send_weekly_reports_end_to_end_dedup_and_partial_retry(
        self,
        db_session: AsyncSession,
        test_user: User,
        monkeypatch: pytest.MonkeyPatch,
    ):
        user2 = User(
            telegram_id=222333444,
            username="seconduser",
            first_name="Second",
            is_admin=False,
            is_active=True,
            enable_telegram_notifications=True,
        )
        user_opt_out = User(
            telegram_id=333444555,
            username="optoutuser",
            first_name="OptOut",
            is_admin=False,
            is_active=True,
            enable_telegram_notifications=False,
        )
        fc = FinancialCenter(user_id=test_user.id, name="Основная карта", is_active=True)
        art_exp = Article(user_id=test_user.id, name="Продукты", type="expense", is_active=True)
        db_session.add_all([user2, user_opt_out, fc, art_exp])
        await db_session.flush()

        db_session.add(
            BudgetFact(
                user_id=test_user.id,
                article_id=art_exp.id,
                financial_center_id=fc.id,
                fact_date=date(2025, 11, 12),
                amount=4500,
                record_type="fact",
            )
        )
        await db_session.commit()

        assert test_user.id is not None and test_user.telegram_id is not None
        assert user2.id is not None and user2.telegram_id is not None
        assert user_opt_out.telegram_id is not None
        user1_id, user1_tg = test_user.id, test_user.telegram_id
        user2_id, user2_tg = user2.id, user2.telegram_id
        optout_tg = user_opt_out.telegram_id

        @asynccontextmanager
        async def _fake_session_context():
            yield db_session

        current_time = [datetime(2025, 11, 17, 9, 0, tzinfo=UTC)]
        monkeypatch.setattr(notification_service_module, "get_session_context", _fake_session_context)
        monkeypatch.setattr(notification_service_module, "now_local", lambda _tz=None: current_time[0])

        service = NotificationService(
            SimpleNamespace(TELEGRAM_BOT_TOKEN="0:TEST", API_INTERNAL_KEY="k")  # type: ignore[arg-type]
        )
        deliveries: list[tuple[int, str, str]] = []
        fail_for: set[int] = {user2_tg}

        async def _fake_send(telegram_id: int, message: str, parse_mode: str = "Markdown") -> bool:
            deliveries.append((telegram_id, parse_mode, message))
            return telegram_id not in fail_for

        monkeypatch.setattr(service, "send_telegram_message", _fake_send)

        # Run 1: user1 succeeds, user2 fails transiently, opt-out user is skipped
        sent_first = await service.send_weekly_reports()
        assert sent_first == 1
        assert {tg_id for tg_id, _, _ in deliveries} == {user1_tg, user2_tg}
        assert optout_tg not in {tg_id for tg_id, _, _ in deliveries}
        for _, parse_mode, msg in deliveries:
            assert parse_mode == "HTML"
            assert len(msg) <= 4096
            assert "Семейный бюджет" in msg

        sent_ids_after_first = await service.get_sent_weekly_report_user_ids(
            session=db_session,
            period_start=date(2025, 11, 10),
            period_end=date(2025, 11, 16),
        )
        assert user1_id in sent_ids_after_first
        assert user2_id not in sent_ids_after_first

        # Run 2: partial retry sends only to user2; user1 is skipped by dedup
        deliveries.clear()
        fail_for.clear()
        sent_second = await service.send_weekly_reports()
        assert sent_second == 1
        assert [tg_id for tg_id, _, _ in deliveries] == [user2_tg]

        sent_ids_after_second = await service.get_sent_weekly_report_user_ids(
            session=db_session,
            period_start=date(2025, 11, 10),
            period_end=date(2025, 11, 16),
        )
        assert {user1_id, user2_id}.issubset(sent_ids_after_second)

        # Run 3: fully idempotent re-run sends nothing
        deliveries.clear()
        sent_third = await service.send_weekly_reports()
        assert sent_third == 0
        assert deliveries == []

        # Run 4 (ORM rollback safety): simulate concurrent insert on user1 triggering
        # IntegrityError + session.rollback() mid-loop and verify user2 still succeeds cleanly.
        current_time[0] = datetime(2025, 11, 24, 9, 0, tzinfo=UTC)
        week2_start, week2_end = date(2025, 11, 17), date(2025, 11, 23)
        recorded = await service.record_weekly_report_sent(
            session=db_session,
            user_id=user1_id,
            period_start=week2_start,
            period_end=week2_end,
            plan_amount=0,
            actual_amount=0,
            threshold_percent=0,
        )
        assert recorded is True

        async def _empty_sent_ids(**_kwargs) -> set[int]:
            return set()

        monkeypatch.setattr(service, "get_sent_weekly_report_user_ids", _empty_sent_ids)
        deliveries.clear()
        sent_race = await service.send_weekly_reports()
        assert sent_race == 2

        verifier = NotificationService(
            SimpleNamespace(TELEGRAM_BOT_TOKEN="0:TEST", API_INTERNAL_KEY="k")  # type: ignore[arg-type]
        )
        sent_ids_week2 = await verifier.get_sent_weekly_report_user_ids(
            session=db_session,
            period_start=week2_start,
            period_end=week2_end,
        )
        assert {user1_id, user2_id}.issubset(sent_ids_week2)

    def test_scheduler_cron_triggers_use_system_timezone(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ):
        monkeypatch.setattr(scheduler_module, "scheduler", None)
        monkeypatch.setattr(
            scheduler_module,
            "get_settings",
            lambda: SimpleNamespace(SYSTEM_TIMEZONE="Europe/Moscow"),
        )

        sched = scheduler_module.init_scheduler()
        assert str(sched.timezone) == "Europe/Moscow"

        weekly_job = sched.get_job("send_weekly_reports")
        assert weekly_job is not None
        assert isinstance(weekly_job.trigger, CronTrigger)
        assert str(weekly_job.trigger.timezone) == "Europe/Moscow"

        cron_jobs = [job for job in sched.get_jobs() if isinstance(job.trigger, CronTrigger)]
        assert len(cron_jobs) >= 10
        for job in cron_jobs:
            assert str(job.trigger.timezone) == "Europe/Moscow", f"Job {job.id} wrong timezone"

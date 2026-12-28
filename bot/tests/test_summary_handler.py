"""Report command and preference contracts, without a live Telegram connection."""
from datetime import date
from unittest.mock import AsyncMock

import httpx
import pytest

from bot.handlers import settings, summary
from bot.handlers.balance import balance_handler
from bot.handlers.today import today_handler
from bot.utils.api_client import api_client
from bot.utils.session import SessionManager

pytestmark = pytest.mark.asyncio


@pytest.fixture
def session(mock_update, mock_context, monkeypatch):
    mock_update.effective_chat.type = "private"
    SessionManager.set_session(mock_context, "personal", {})
    requests = []
    replies = {}

    def respond(request):
        requests.append(request)
        assert request.headers["Authorization"] == "Bearer personal"
        assert "cookie" not in request.headers
        status, kwargs = replies[request.url.path]
        return httpx.Response(status, **kwargs)

    client = httpx.AsyncClient(base_url="https://test/api/v1", transport=httpx.MockTransport(respond),
                               cookies={"access_token": "other"}, event_hooks=api_client.client.event_hooks)
    monkeypatch.setattr(api_client, "client", client)
    mock_update.callback_query = AsyncMock()
    return requests, replies


REPORT = "/api/v1/analytics/telegram-report"


async def test_manual_report(session, mock_update, mock_context):
    requests, replies = session
    replies[REPORT] = (200, {"json": {"html_message": "<b>Отчёт</b>"}})
    await summary.report_handler(mock_update, mock_context)
    assert not requests[0].url.params
    mock_update.message.reply_text.assert_awaited_once_with("<b>Отчёт</b>", parse_mode="HTML")


async def test_period_summary(session, mock_update, mock_context):
    requests, replies = session
    await summary.summary_command(mock_update, mock_context)
    assert mock_update.message.reply_text.await_args.kwargs["reply_markup"]
    mock_update.callback_query.data = "summary_period:month"
    replies[REPORT] = (200, {"json": {
        "week_income_fact": 400, "week_income_plan": 0, "week_income_plan_percent": None,
        "week_expense_fact": 60, "week_expense_plan": 100, "week_expense_plan_percent": 60,
        "top_expense_categories": [{"name": "Архив <&>", "amount": 60}],
    }})
    await summary.period_selected(mock_update, mock_context)
    start, end = summary.get_period_dates("month")
    assert dict(requests[0].url.params) == {"week_start": str(start), "week_end": str(end)}
    msg = mock_update.callback_query.edit_message_text.await_args.args[0]
    assert "60%" in msg and "без плана" in msg and "Архив &lt;&amp;&gt;" in msg


async def test_balance(session, mock_update, mock_context):
    _, replies = session
    replies[REPORT] = (200, {"json": {"accounts": [{"name": "<Visa>", "balance": -1200}]*150,
                                      "total_balance": -180000, "as_of": "2026-12-28T12:00:00+03:00"}})
    await balance_handler(mock_update, mock_context)
    msg = mock_update.message.reply_text.await_args.args[0]
    assert "&lt;Visa&gt;" in msg and "-180 000" in msg and len(msg) <= 4096


async def test_today(session, mock_update, mock_context):
    requests, replies = session
    replies["/api/v1/facts/summary"] = (200, {"json": dict(total_income=0, total_expense=30,
                                                              balance=-30, count_expense=1, count_income=0)})
    row = dict(record_type="fact", article_type="expense", amount=30, article_name="A&B", description="<x>")
    replies["/api/v1/facts"] = (200, {"json": {"facts": [
        row, dict(row, record_type="plan", article_name="plan"), dict(row, article_type="credit", article_name="transfer")]}})
    await today_handler(mock_update, mock_context)
    assert requests[1].url.params["record_type"] == "fact"
    assert requests[1].url.params["date_from"] == str(date.today())
    msg = mock_update.message.reply_text.await_args.args[0]
    assert "A&amp;B" in msg and "&lt;x&gt;" in msg and "plan" not in msg and "transfer" not in msg


async def test_settings(session, mock_update, mock_context):
    requests, replies = session
    replies["/api/v1/users/me"] = (200, {"json": {"enable_telegram_notifications": False}})
    await settings.settings_handler(mock_update, mock_context)
    assert mock_context.user_data[settings.KEY_NOTIFICATIONS] is False
    mock_update.callback_query.data = "setting:notifications"
    await settings.setting_selected(mock_update, mock_context)
    assert "выключены" in mock_update.callback_query.edit_message_text.await_args.args[0]
    mock_update.callback_query.data = "set:notifications:on"
    path = "/api/v1/users/me/notification-preferences"
    replies[path] = (503, {"json": {}})
    await settings.setting_value_selected(mock_update, mock_context)
    assert mock_context.user_data[settings.KEY_NOTIFICATIONS] is False
    replies[path] = (200, {"json": {"enable_telegram_notifications": True}})
    await settings.setting_value_selected(mock_update, mock_context)
    assert requests[-1].method == "PATCH"
    assert dict(requests[-1].url.params) == {"enable_telegram": "true"}
    assert mock_context.user_data[settings.KEY_NOTIFICATIONS] is True
    mock_update.callback_query.data = "set:notifications:off"
    replies[path] = (200, {"json": {"enable_telegram_notifications": False}})
    await settings.setting_value_selected(mock_update, mock_context)
    assert dict(requests[-1].url.params) == {"enable_telegram": "false"}
    assert mock_context.user_data[settings.KEY_NOTIFICATIONS] is False


async def test_unauthenticated(session, mock_update, mock_context):
    mock_context.user_data.clear()
    await summary.summary_command(mock_update, mock_context)
    assert "/start" in mock_update.message.reply_text.await_args.args[0]
    assert not session[0]


@pytest.mark.parametrize("handler", [summary.report_handler, summary.summary_command,
                                     today_handler, balance_handler, settings.settings_handler])
async def test_no_group_budget_data(handler, session, mock_update, mock_context):
    mock_update.effective_chat.type = "group"
    await handler(mock_update, mock_context)
    assert not session[0]


async def test_expired_callback(session, mock_update, mock_context):
    mock_context.user_data.clear()
    mock_update.callback_query.data = "summary_period:year"
    await summary.period_selected(mock_update, mock_context)
    mock_update.callback_query.data = "set:notifications:on"
    await settings.setting_value_selected(mock_update, mock_context)
    assert not session[0]


async def test_failed_report(session, mock_update, mock_context):
    session[1][REPORT] = (401, {"json": {"detail": "private error"}})
    await summary.report_handler(mock_update, mock_context)
    text = mock_update.message.reply_text.await_args.args[0]
    assert "/start" in text and "private error" not in text


async def test_empty_summary_and_cancel(session, mock_update, mock_context):
    requests, replies = session
    mock_update.callback_query.data = "summary_cancel"
    await summary.period_selected(mock_update, mock_context)
    assert not requests
    mock_update.callback_query.data = "summary_period:today"
    replies[REPORT] = (200, {"json": {
        "week_income_fact": 0, "week_income_plan": 0, "week_income_plan_percent": None,
        "week_expense_fact": 0, "week_expense_plan": 0, "week_expense_plan_percent": None,
        "top_expense_categories": [],
    }})
    await summary.period_selected(mock_update, mock_context)
    assert mock_update.callback_query.edit_message_text.await_args.args[0].count("без плана") == 2


async def test_long_daily_details_keep_totals(session, mock_update, mock_context):
    _, replies = session
    replies["/api/v1/facts/summary"] = (200, {"json": dict(total_income=3000, total_expense=0,
                                                              balance=3000, count_expense=0, count_income=100)})
    row = dict(record_type="fact", article_type="income", amount=30, article_name="A&B", description="<" * 300)
    replies["/api/v1/facts"] = (200, {"json": {"facts": [row] * 100}})
    await today_handler(mock_update, mock_context)
    msg = mock_update.message.reply_text.await_args.args[0]
    assert len(msg) <= 4096 and "3 000" in msg and msg.endswith("не все строки")
    assert "&lt;" in msg and "<<" not in msg


async def test_empty_accounts(session, mock_update, mock_context):
    session[1][REPORT] = (200, {"json": {"accounts": [], "total_balance": 0, "as_of": "2026-12-28T12:00:00Z"}})
    await balance_handler(mock_update, mock_context)
    assert "Нет активных счетов" in mock_update.message.reply_text.await_args.args[0]

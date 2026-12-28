"""Display the backend's current balances across active accounts."""
from datetime import datetime

from httpx import HTTPError

from bot.handlers.reports import ERROR, LOGIN, label, report_token, with_rows
from bot.utils.api_client import get_api_client
from bot.utils.validators import format_amount


async def balance_handler(update, context):
    token = report_token(update, context)
    if not token:
        return await update.message.reply_text(LOGIN)
    try:
        client = await get_api_client()
        report = await client.telegram_report(token)
        stamp = datetime.fromisoformat(report["as_of"])
        header = f"🏦 <b>Остатки на {stamp:%d.%m.%Y, %H:%M}</b>"
        rows = [f"{label(a['name'])} — {format_amount(a['balance'])} ₽" for a in report["accounts"]]
        footer = f"\n<b>Итого: {format_amount(report['total_balance'])} ₽</b>"
        message = with_rows(header, rows or ["Нет активных счетов"], footer)
    except (KeyError, ValueError, TypeError, HTTPError):
        return await update.message.reply_text(ERROR)
    await update.message.reply_text(message, parse_mode="HTML")

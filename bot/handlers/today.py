"""Daily totals and a bounded list of actual income and expense entries."""
from datetime import date

from httpx import HTTPError

from bot.handlers.reports import ERROR, LOGIN, label, report_token, with_rows
from bot.utils.api_client import get_api_client
from bot.utils.validators import format_amount


async def today_handler(update, context):
    token = report_token(update, context)
    if not token:
        return await update.message.reply_text(LOGIN)
    today = date.today()
    try:
        client = await get_api_client()
        day = today.isoformat()
        totals = await client.get_facts_summary(token, date_from=day, date_to=day)
        data = await client.list_facts(token, date_from=day, date_to=day, record_type="fact")
        header = (
            f"📊 <b>Сегодня · {today:%d.%m.%Y}</b>\n"
            f"Доходы: {format_amount(totals['total_income'])} ₽ ({totals['count_income']} шт.)\n"
            f"Расходы: {format_amount(totals['total_expense'])} ₽ ({totals['count_expense']} шт.)\n"
            f"Баланс: {format_amount(totals['balance'])} ₽\n"
        )
        rows = []
        for fact in data["facts"]:
            kind = fact["article_type"]
            if fact["record_type"] != "fact" or kind not in ("income", "expense"):
                continue
            sign = "+" if kind == "income" else "−"
            row = f"{sign}{format_amount(fact['amount'])} ₽ · {label(fact['article_name'])}"
            if fact.get("description"):
                row += " — " + label(fact["description"])
            rows.append(row)
        if len(rows) < totals["count_income"] + totals["count_expense"]:
            rows.append("… Показаны не все операции")
        message = with_rows(header, rows or ["Сегодня операций нет"])
    except (KeyError, ValueError, TypeError, HTTPError):
        return await update.message.reply_text(ERROR)
    await update.message.reply_text(message, parse_mode="HTML")

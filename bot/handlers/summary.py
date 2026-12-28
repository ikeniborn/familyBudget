"""
/summary command handler for displaying plan vs fact comparison.

Shows budget plan compared to actual spending/income for selected periods.
Includes period selection via inline keyboard.
"""
import warnings

# Suppress PTBUserWarning for per_message=False with CallbackQueryHandler
warnings.filterwarnings("ignore", message=".*per_message.*CallbackQueryHandler.*", category=UserWarning)

from datetime import date, timedelta
from typing import Tuple

from httpx import HTTPError
from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.ext import CallbackQueryHandler, CommandHandler, ContextTypes, ConversationHandler

from bot.handlers.reports import ERROR, LOGIN, label, report_token, with_rows
from bot.utils.api_client import get_api_client
from bot.utils.validators import format_amount, format_date

# Conversation states
SELECTING_PERIOD = 1


def get_period_dates(period_key: str) -> Tuple[date, date]:
    """
    Calculate date range for given period.

    Args:
        period_key: Period identifier ('today', 'week', 'month', 'year')

    Returns:
        Tuple of (start_date, end_date)
    """
    today = date.today()

    if period_key == "today":
        return today, today

    elif period_key == "week":
        # Current week (Monday to Sunday)
        start_of_week = today - timedelta(days=today.weekday())
        end_of_week = start_of_week + timedelta(days=6)
        return start_of_week, end_of_week

    elif period_key == "month":
        # Current month
        start_of_month = date(today.year, today.month, 1)
        if today.month == 12:
            end_of_month = date(today.year + 1, 1, 1) - timedelta(days=1)
        else:
            end_of_month = date(today.year, today.month + 1, 1) - timedelta(days=1)
        return start_of_month, end_of_month

    elif period_key == "year":
        # Current year
        start_of_year = date(today.year, 1, 1)
        end_of_year = date(today.year, 12, 31)
        return start_of_year, end_of_year

    else:
        # Default to current month
        return get_period_dates("month")


def build_period_keyboard() -> InlineKeyboardMarkup:
    """
    Build inline keyboard with period selection options.

    Returns:
        InlineKeyboardMarkup with period buttons
    """
    keyboard = [
        [
            InlineKeyboardButton("📅 Сегодня", callback_data="summary_period:today"),
            InlineKeyboardButton("📅 Неделя", callback_data="summary_period:week"),
        ],
        [
            InlineKeyboardButton("📅 Месяц", callback_data="summary_period:month"),
            InlineKeyboardButton("📅 Год", callback_data="summary_period:year"),
        ],
        [InlineKeyboardButton("❌ Отмена", callback_data="summary_cancel")],
    ]

    return InlineKeyboardMarkup(keyboard)


async def report_handler(update, context):
    """Preview the previous full week without recording a scheduled delivery."""
    token = report_token(update, context)
    if not token:
        return await update.message.reply_text(LOGIN)
    try:
        client = await get_api_client()
        report = await client.telegram_report(token)
        message = report["html_message"]
        if not isinstance(message, str) or not message or len(message) > 4096:
            raise ValueError("Invalid report length")
    except (HTTPError, KeyError, ValueError, TypeError):
        return await update.message.reply_text(ERROR)
    await update.message.reply_text(message, parse_mode="HTML")


async def summary_command(update, context):
    if not report_token(update, context):
        await update.message.reply_text(LOGIN)
        return ConversationHandler.END
    await update.message.reply_text(
        "📊 <b>Сводка · Факт / План</b>\nВыберите период:",
        reply_markup=build_period_keyboard(),
        parse_mode="HTML",
    )
    return SELECTING_PERIOD


async def period_selected(update, context):
    query = update.callback_query
    await query.answer()
    token = report_token(update, context)
    if query.data == "summary_cancel":
        await query.edit_message_text("❌ Отменено")
        return ConversationHandler.END
    if not token:
        await query.edit_message_text(LOGIN)
        return ConversationHandler.END
    period = query.data.removeprefix("summary_period:")
    if period not in {"today", "week", "month", "year"}:
        await query.edit_message_text("Неизвестный период")
        return ConversationHandler.END
    start, end = get_period_dates(period)
    try:
        client = await get_api_client()
        report = await client.telegram_report(token, start, end)
        lines = [f"📊 <b>Факт / План · {format_date(start)} — {format_date(end)}</b>"]
        for key, title in (("expense", "Расходы"), ("income", "Доходы")):
            fact = format_amount(report[f"week_{key}_fact"])
            plan = report[f"week_{key}_plan"]
            percent = report[f"week_{key}_plan_percent"]
            value = f"{fact} / {format_amount(plan)} ₽ ({percent}%)" if plan else f"{fact} ₽ (без плана)"
            lines.append(f"{title}: {value}")
        rows = [f"{label(c['name'])} — {format_amount(c['amount'])} ₽"
                for c in report["top_expense_categories"]]
        if rows:
            lines.append("\n🏆 <b>Основные расходы</b>")
        message = with_rows("\n".join(lines), rows)
    except (HTTPError, KeyError, ValueError, TypeError):
        message = ERROR
    await query.edit_message_text(message, parse_mode="HTML")
    return ConversationHandler.END


async def cancel_summary(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """
    Handle /cancel command to exit summary conversation.

    Args:
        update: Telegram update
        context: Bot context

    Returns:
        ConversationHandler.END
    """
    await update.message.reply_text("❌ Просмотр сводки отменен")
    return ConversationHandler.END


summary_conversation_handler = ConversationHandler(
    entry_points=[CommandHandler("summary", summary_command)],
    states={
        SELECTING_PERIOD: [
            CallbackQueryHandler(period_selected, pattern="^summary_"),
        ],
    },
    fallbacks=[CommandHandler("cancel", cancel_summary)],
)

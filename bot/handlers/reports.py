"""Common presentation rules for private budget reports."""
from html import escape

from bot.utils.session import SessionManager

LOGIN = "Откройте личный чат с ботом и войдите через /start."
ERROR = "❌ Не удалось загрузить отчёт. Повторите позже или войдите через /start."


def report_token(update, context):
    if update.effective_chat.type == "private" and SessionManager.is_authenticated(context):
        return SessionManager.get_access_token(context)
    return None


def label(value):
    text = " ".join(value.split())
    return escape(text if len(text) <= 120 else text[:119] + "…")


def with_rows(header, rows, footer=""):
    """Keep complete HTML rows and preserve totals even when details overflow."""
    message = header
    notice = "\n… Показаны не все строки"
    limit = 4096 - len(footer) - len(notice)
    for row in rows:
        if len(message) + len(row) + 1 > limit:
            message += notice
            break
        message += "\n" + row
    return message + footer

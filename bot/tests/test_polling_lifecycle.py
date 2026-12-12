"""Exercise the polling handoff without contacting Telegram."""

import asyncio
import signal
from unittest.mock import AsyncMock, MagicMock

import pytest
from telegram.error import InvalidToken

from bot import bot, main


@pytest.mark.asyncio
async def test_restart_keeps_pending_updates():
    pending = ["queued while stopped"]
    received = []

    async def poll(**kwargs):
        if kwargs["drop_pending_updates"]:
            pending.clear()
        received.extend(pending)

    app = bot.BotApplication()
    app.application = AsyncMock()
    app.application.updater.start_polling.side_effect = poll
    await app.start_polling()
    assert received == ["queued while stopped"]
    assert app.application.updater.start_polling.await_args.kwargs["drop_pending_updates"] is False


def test_blocking_polling_keeps_pending_updates():
    app = bot.BotApplication()
    app.application = MagicMock()
    app.run()
    assert app.application.run_polling.call_args.kwargs["drop_pending_updates"] is False


@pytest.mark.asyncio
async def test_shutdown_waits_for_handlers_once_and_returns(monkeypatch):
    callbacks = {}
    ready = asyncio.Event()
    draining = asyncio.Event()
    finished = asyncio.Event()
    calls = []

    async def drain_handlers():
        draining.set()
        await finished.wait()
        calls.append("handlers finished")

    app = bot.BotApplication()
    app.application = AsyncMock()
    app.start = AsyncMock(side_effect=ready.set)
    app.application.updater.stop.side_effect = lambda: calls.append("stop polling")
    app.application.stop.side_effect = drain_handlers
    app.application.shutdown.side_effect = lambda: calls.append("shutdown")
    client = AsyncMock()
    client.close.side_effect = lambda: calls.append("close API")
    monkeypatch.setattr(main.settings, "TELEGRAM_BOT_TOKEN", "123:test")
    monkeypatch.setattr(main, "get_bot_app", lambda: app)
    monkeypatch.setattr(main, "get_api_client", AsyncMock(return_value=client))
    monkeypatch.setattr(asyncio.get_running_loop(), "add_signal_handler", callbacks.__setitem__)
    task = asyncio.create_task(main.main())
    await asyncio.wait_for(ready.wait(), timeout=2)
    callbacks[signal.SIGTERM]()
    await asyncio.wait_for(draining.wait(), timeout=2)
    assert not task.done()
    callbacks[signal.SIGINT]()
    finished.set()
    await asyncio.wait_for(task, timeout=1)
    assert calls == ["stop polling", "handlers finished", "shutdown", "close API"]


def test_proxy_covers_requests_and_polling_without_logging_credentials(monkeypatch, caplog):
    endpoint = "http://operator:private-marker@proxy.example:18888"
    app = bot.BotApplication()
    monkeypatch.setattr(app.settings, "TELEGRAM_BOT_TOKEN", "123:test")
    monkeypatch.setattr(app.settings, "TELEGRAM_PROXY_URL", endpoint)
    monkeypatch.setattr(app, "register_handlers", lambda: None)
    builder = MagicMock()
    factory = MagicMock()
    factory.return_value.token.return_value = builder
    builder.proxy.return_value = builder
    builder.get_updates_proxy.return_value = builder
    monkeypatch.setattr(bot, "ApplicationBuilder", factory)
    app.build_application()
    builder.proxy.assert_called_once_with(endpoint)
    builder.get_updates_proxy.assert_called_once_with(endpoint)
    assert "private-marker" not in caplog.text


@pytest.mark.asyncio
async def test_startup_error_does_not_log_token(monkeypatch, caplog):
    monkeypatch.setattr(main.settings, "TELEGRAM_BOT_TOKEN", "123:test")
    app = AsyncMock()
    app.start.side_effect = InvalidToken("secret-marker")
    monkeypatch.setattr(main, "get_bot_app", lambda: app)
    monkeypatch.setattr(asyncio.get_running_loop(), "add_signal_handler", MagicMock())
    with pytest.raises(SystemExit) as exc:
        await main.main()
    assert exc.value.code == 1
    assert "secret-marker" not in caplog.text
    assert "InvalidToken" in caplog.text


@pytest.mark.asyncio
async def test_bot_api_errors_do_not_log_token(caplog):
    app = bot.BotApplication()
    app.application = AsyncMock()
    failure = InvalidToken("secret-marker")
    app.application.bot.set_chat_menu_button.side_effect = failure
    await app.setup_menu_button()
    await app.error_handler(None, MagicMock(error=failure))
    assert "secret-marker" not in caplog.text
    assert caplog.text.count("InvalidToken") == 2

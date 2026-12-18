"""Check the analytics scope and answer on the provider wire."""

import json
from datetime import date
from unittest.mock import AsyncMock

import httpx
import pytest

from backend.app.models.ai_settings import AISettings
from backend.app.services import ai_analytics_service as analytics
from backend.app.services.ai_provider_client import AIProviderClient


@pytest.mark.unit
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("model", "json_mode"),
    [
        ("qwen4-35b-a3b-dflash2-256k", False),
        ("gufo-qwen4-35b-a3b-udq4kxl-mmbf16", False),
        ("other-model", True),
    ],
)
async def test_scope_request_format(monkeypatch, model, json_mode):
    requests = []
    scope = {"period_start": "2026-04-01", "period_end": "2026-04-30", "article_ids": [7, 99]}

    def respond(request):
        body = json.loads(request.content)
        requests.append(body)
        if not json_mode and "response_format" in body:
            return httpx.Response(400, json={"error": {"code": "unsupported_model_capability"}})
        content = json.dumps(scope) if len(requests) == 1 else "Total: 42"
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})

    client = AIProviderClient("https://gpu.test/v1", transport=httpx.MockTransport(respond))
    monkeypatch.setattr(analytics, "AIProviderClient", lambda *args: client)
    articles = [{"id": 7, "path": "Food", "type": "expense"}]
    monkeypatch.setattr(analytics, "get_article_candidates", AsyncMock(return_value=articles))
    monkeypatch.setattr(analytics, "get_financial_centers", AsyncMock(return_value=[]))
    monkeypatch.setattr(analytics, "get_cost_centers", AsyncMock(return_value=[]))
    totals = dict(period_start="2026-04-01", period_end="2026-04-30", expense_total=42, income_total=0)
    aggregate = AsyncMock(return_value=totals)
    monkeypatch.setattr(analytics, "_aggregate", aggregate)

    result = await analytics.answer_question(None, AISettings(model_text=model), "Food in April?")

    extract, answer = requests
    assert extract["model"] == answer["model"] == model
    assert "JSON" in extract["messages"][0]["content"]
    if json_mode:
        assert extract["response_format"] == {"type": "json_object"}
    else:
        assert "response_format" not in extract
    assert "response_format" not in answer
    aggregate.assert_awaited_once_with(
        None, date(2026, 4, 1), date(2026, 4, 30), [7], "fact", None, None
    )
    assert result["answer"] == "Total: 42"

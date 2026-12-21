# -*- coding: utf-8 -*-
"""llm(): Ollama Cloud přednostně, OpenRouter jako záloha. Síť je nahrazená falešným requests.post."""
import hashlib
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import rag  # noqa: E402


class FakeResp:
    status_code = 200
    headers = {"content-type": "application/json"}
    text = ""

    def json(self):
        return {"choices": [{"message": {"content": " ahoj "}}], "usage": {"total_tokens": 5}}

    def raise_for_status(self):
        pass


@pytest.fixture
def net(monkeypatch, tmp_path):
    import requests
    calls = []
    monkeypatch.setattr(requests, "post", lambda url, **kw: calls.append((url, kw)) or FakeResp())
    monkeypatch.setattr(rag, "ROOT", tmp_path)                    # load_dotenv nenajde skutečný .env
    monkeypatch.setattr(rag, "LLM_CACHE", tmp_path / "llm_cache.json")
    monkeypatch.setattr(rag, "_llm_cache", {})
    monkeypatch.setenv("RAG_OFFLINE", "0")
    return calls


def test_ollama_is_preferred_and_maps_model_names(net, monkeypatch):
    monkeypatch.setenv("OLLAMA_API_KEY", "test-key")
    monkeypatch.setenv("OPENROUTER_API_KEY", "other-key")
    assert rag.llm("s", "u", rag.ANSWER_MODEL, reasoning=False)[0] == "ahoj"
    url, kw = net[0]
    assert url == "https://ollama.com/v1/chat/completions"
    assert kw["headers"]["Authorization"] == "Bearer test-key"
    assert kw["json"]["model"] == "deepseek-v4-pro:0813"
    assert kw["json"]["reasoning_effort"] == "none" and "reasoning" not in kw["json"]
    assert kw["json"]["max_tokens"] > 0


def test_ollama_reasoning_on_has_no_switch_and_bigger_cap(net, monkeypatch):
    monkeypatch.setenv("OLLAMA_API_KEY", "test-key")
    rag.llm("s", "u", reasoning=True)
    body = net[0][1]["json"]
    assert body["model"] == "deepseek-v4.1-flash" and "reasoning_effort" not in body
    assert body["max_tokens"] >= 8000


def test_openrouter_is_fallback_without_ollama_key(net, monkeypatch):
    monkeypatch.delenv("OLLAMA_API_KEY", raising=False)
    monkeypatch.setenv("OPENROUTER_API_KEY", "other-key")
    rag.llm("s", "u", reasoning=False)
    url, kw = net[0]
    assert url == "https://openrouter.ai/api/v1/chat/completions"
    assert kw["json"]["model"] == "deepseek/deepseek-v4.1-flash"
    assert kw["json"]["reasoning"] == {"enabled": False} and "max_tokens" in kw["json"]


def test_cache_key_does_not_depend_on_provider(net, monkeypatch):
    monkeypatch.setenv("OLLAMA_API_KEY", "test-key")
    rag.llm("s", "u", reasoning=False)
    key = hashlib.sha256("deepseek/deepseek-v4.1-flash|s|u|False|noreason".encode()).hexdigest()
    assert key in rag._llm_cache

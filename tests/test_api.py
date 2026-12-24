# -*- coding: utf-8 -*-
"""REST API (tools/api.py): úspěch, špatný vstup, chybějící klíč, výpadek a pomalý poskytovatel. Bez sítě, z cache."""
import asyncio
import json
import sys
import time
from pathlib import Path
from urllib.parse import quote

import pytest
import requests

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

import api  # noqa: E402
import datasets  # noqa: E402
import rag  # noqa: E402
import service  # noqa: E402

KEY = {"X-API-Key": "test-key"}
Q4 = next(q["q"] for q in datasets.questions() if q["id"] == 4)
client = TestClient(api.app, raise_server_exceptions=False)


@pytest.fixture(autouse=True)
def api_keys(monkeypatch):
    monkeypatch.setenv("RAG_API_KEYS", "other-key, test-key")


def assert_error(r, status, code):
    assert r.status_code == status, r.text
    body = r.json()["error"]
    assert body["code"] == code and body["message"] and body["request_id"] == r.headers["X-Request-ID"]


# ---------- úspěch ----------
def test_health_without_key():
    r = client.get("/health")
    assert r.status_code == 200 and r.json()["passages"] == 2475


def test_search_ok():
    r = client.post("/api/v1/search", headers=KEY, json={"query": Q4, "k": 3})
    assert r.status_code == 200
    body = r.json()
    assert body["mode"] == "fast" and len(body["passages"]) == 3
    assert body["passages"][0]["id"] == "ZP § 51 odst. 2" and body["passages"][0]["source_url"].startswith("https://")


def test_search_full_mode_same_as_service():
    r = client.post("/api/v1/search", headers=KEY, json={"query": Q4, "mode": "full"})
    assert [p["id"] for p in r.json()["passages"]] == [p.id for p in service.search(Q4, mode="full").passages]


def test_ask_ok_with_citations():
    r = client.post("/api/v1/ask", headers=KEY, json={"question": Q4})
    assert r.status_code == 200
    body = r.json()
    assert body["evidence_status"] == "sufficient" and body["citations"]
    assert {"marker", "id", "excerpt", "source_url"} <= set(body["citations"][0])


def test_document_ok_url_encoded():
    r = client.get("/api/v1/documents/" + quote("ZP § 51 odst. 2"), headers=KEY)
    assert r.status_code == 200 and r.json()["law_number"] == "262/2006 Sb."


def test_request_id_is_echoed():
    r = client.post("/api/v1/search", headers={**KEY, "X-Request-ID": "abc-123"}, json={"query": Q4})
    assert r.headers["X-Request-ID"] == "abc-123"


def test_openapi_lists_endpoints():
    paths = client.get("/openapi.json").json()["paths"]
    assert {"/api/v1/search", "/api/v1/ask", "/api/v1/documents/{doc_id}", "/health"} <= set(paths)


# ---------- klíč ----------
@pytest.mark.parametrize("headers", [{}, {"X-API-Key": "wrong"}, {"X-API-Key": ""}])
def test_unauthorized(headers):
    assert_error(client.post("/api/v1/search", headers=headers, json={"query": Q4}), 401, "unauthorized")


@pytest.mark.parametrize("raw", ["klíč".encode("latin-1", "ignore"), bytes([0xE9]), bytes([0xFF, 0xFE])])
def test_non_ascii_key_is_401_not_500(raw):
    """RT-RAG-01: str s ne-ASCII znakem shodil secrets.compare_digest na TypeError -> HTTP 500."""
    assert_error(client.get("/api/v1/documents/x", headers={"X-API-Key": raw}), 401, "unauthorized")


def test_non_ascii_key_can_still_be_valid(monkeypatch):
    monkeypatch.setenv("RAG_API_KEYS", "kléé")
    assert client.get("/api/v1/documents/ZP%20%C2%A7%2051%20odst.%202", headers={"X-API-Key": "kléé".encode("utf-8")}).status_code != 401


def test_no_keys_configured_rejects_everyone(monkeypatch):
    monkeypatch.setenv("RAG_API_KEYS", "")
    assert_error(client.get("/api/v1/documents/x", headers=KEY), 401, "unauthorized")


# ---------- špatný vstup ----------
@pytest.mark.parametrize("body", [{}, {"query": "ab"}, {"query": "x" * 501}, {"query": Q4, "k": 0}, {"query": Q4, "k": 99},
                                  {"query": Q4, "mode": "slow"}, {"query": Q4, "laws": ["GDPR"]}, {"query": 42}])
def test_invalid_input(body):
    assert_error(client.post("/api/v1/search", headers=KEY, json=body), 422, "invalid_input")


def test_unknown_document_404_with_suggestions():
    r = client.get("/api/v1/documents/" + quote("ZP § 51"), headers=KEY)
    assert_error(r, 404, "not_found")
    assert "ZP § 51 odst. 1" in r.json()["error"]["details"]["suggestions"]


def test_body_too_large():
    r = client.post("/api/v1/search", headers={**KEY, "Content-Type": "application/json"}, content=b'{"query": "' + b"x" * 20000 + b'"}')
    assert_error(r, 413, "payload_too_large")


def test_unknown_route_has_same_error_format():
    assert_error(client.get("/api/v2/nothing"), 404, "not_found")


# ---------- poskytovatel modelů ----------
def test_provider_unavailable_503(monkeypatch):
    def down(*a, **kw):
        raise requests.ConnectionError("down")
    monkeypatch.setattr(rag, "search", down)
    assert_error(client.post("/api/v1/ask", headers=KEY, json={"question": Q4}), 503, "provider_unavailable")


def test_provider_timeout_504(monkeypatch):
    monkeypatch.setattr(rag, "search", lambda *a, **kw: time.sleep(1))
    monkeypatch.setattr(service, "TIMEOUT_S", 0.05)
    assert_error(client.post("/api/v1/search", headers=KEY, json={"query": Q4}), 504, "provider_timeout")


def test_offline_cache_miss_503():
    r = client.post("/api/v1/search", headers=KEY, json={"query": "Otázka, která v cache určitě není: kolik stojí rohlík?"})
    assert_error(r, 503, "provider_unavailable")


def test_unexpected_error_hides_details(monkeypatch):
    def boom(*a, **kw):
        raise ZeroDivisionError("secret internals")
    monkeypatch.setattr(rag, "search", boom)
    r = client.post("/api/v1/search", headers=KEY, json={"query": Q4})
    assert_error(r, 500, "internal_error")
    assert "secret" not in r.text


# ---------- velikost těla a placené dotazy ----------
def send_chunked(headers, chunks, size):
    """Tělo po částech bez Content-Length. Vrací (kolik bajtů server přijal, stav, tělo odpovědi)."""
    taken, sent = 0, []

    async def receive():
        nonlocal taken
        taken += 1
        return {"type": "http.request", "body": b" " * size, "more_body": taken < chunks}

    async def send(message):
        sent.append(message)

    asyncio.run(api.app({"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST", "scheme": "http", "path": "/api/v1/search",
                         "raw_path": b"/api/v1/search", "query_string": b"", "client": ("10.0.0.7", 1), "server": ("t", 80),
                         "headers": [(b"transfer-encoding", b"chunked"), (b"content-type", b"application/json"), *headers]}, receive, send))
    return taken * size, sent[0]["status"], json.loads(b"".join(m.get("body", b"") for m in sent[1:]))


@pytest.mark.parametrize("headers", [[], [(b"x-api-key", b"test-key")]])
def test_chunked_body_is_stopped_at_the_limit(headers):
    taken, status, body = send_chunked(headers, chunks=40, size=4096)
    assert taken <= api.MAX_BODY_BYTES + 4096
    assert status == 413 and body["error"]["code"] == "payload_too_large" and body["error"]["request_id"]


def test_small_chunked_body_still_works():
    r = client.post("/api/v1/search", headers={**KEY, "Content-Type": "application/json"}, content=iter([json.dumps({"query": Q4}).encode()]))
    assert "content-length" not in r.request.headers and r.status_code == 200


def test_live_queries_have_a_daily_limit_per_key(monkeypatch):
    calls = []
    found = service.search(Q4)
    monkeypatch.setattr(service, "search", lambda *a, **k: calls.append(1) or found)
    monkeypatch.setenv("RAG_OFFLINE", "0")
    monkeypatch.setenv("RAG_PER_KEY_PER_DAY", "3")
    api._used.clear()
    ask = lambda key: client.post("/api/v1/search", headers={"X-API-Key": key}, json={"query": Q4})     # noqa: E731
    assert [ask("test-key").status_code for _ in range(4)] == [200, 200, 200, 429]
    assert_error(ask("test-key"), 429, "rate_limited")
    assert ask("wrong").status_code == 401 and ask("other-key").status_code == 200 and len(calls) == 4
    api._used.clear()


def test_offline_queries_are_not_counted(monkeypatch):
    monkeypatch.setenv("RAG_PER_KEY_PER_DAY", "1")
    api._used.clear()
    assert [client.post("/api/v1/search", headers=KEY, json={"query": Q4}).status_code for _ in range(3)] == [200] * 3
    assert not api._used

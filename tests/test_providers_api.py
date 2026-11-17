"""Direct provider endpoints + fallback chains."""
from __future__ import annotations

import pytest

from tests.conftest import FakeSTT, FakeTTS, FakeLLM, install_fakes


def test_direct_stt_endpoint(client):
    install_fakes(stt=FakeSTT(text="parsed words"))
    files = {"audio": ("a.webm", b"xyz", "audio/webm")}
    r = client.post("/api/stt?device=dev", files=files)
    assert r.status_code == 200
    assert r.json() ["text"] == "parsed words"
    assert r.json()["model"] == "fake-whisper"


def test_direct_stt_not_configured(client):
    r = client.post("/api/stt?device=dev", files={"audio": ("a.webm", b"xyz", "audio/webm")})
    assert r.status_code == 501


def test_tts_chain_walks_preference_order(client):
    unhealthy = FakeTTS(label="qwen", healthy=False)
    healthy = FakeTTS(label="fish")
    install_fakes(tts_chain=[("qwen", unhealthy), ("fish", healthy)])
    r = client.post("/api/tts?device=dev", json={"text": "say this"})
    assert r.status_code == 200
    assert r.headers["x-tts-provider"] == "fish"
    assert unhealthy.requests == [] and healthy.requests == [("say this", "default")]


def test_tts_all_unhealthy_503(client):
    install_fakes(tts_chain=[("qwen", FakeTTS(healthy=False))])
    r = client.post("/api/tts?device=dev", json={"text": "hi"})
    assert r.status_code == 503


def test_chat_and_history(client):
    llm = FakeLLM(reply="second reply")
    install_fakes(llm=llm)
    r = client.post("/api/chat?device=dev", json={"text": "hello"})
    assert r.status_code == 200
    sid = r.json()["session_id"]
    r2 = client.post("/api/chat?device=dev", json={"text": "again", "session_id": sid})
    assert r2.status_code == 200
    # second call carried the first exchange as history
    msgs = llm.stream_calls  # complete() not recorded; check session directly
    from gateway.sessions import get_sessions
    hist = [m.text for m in get_sessions().get_session(sid).history]
    assert "hello" in hist and "second reply" in hist


def test_chat_unknown_session_404(client):
    install_fakes(llm=FakeLLM())
    r = client.post("/api/chat?device=dev", json={"text": "x", "session_id": "sess_nope"})
    assert r.status_code == 404


def test_gateway_rollback_frontend_served(client):
    """v0.1 avatar still served by the gateway (rollback path)."""
    r = client.get("/")
    assert r.status_code == 200 and b"AI Companion" in r.content

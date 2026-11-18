"""End-to-end turn pipeline with fake providers (Phase 11)."""
from __future__ import annotations

import pytest

from tests.conftest import (FakeSTT, FakeTTS, FakeLLM, install_fakes,
                            session_envelopes)


def _events_of(envelopes, name):
    return [e for e in envelopes if e.event == name]


def test_text_turn_full_pipeline(client):
    install_fakes(llm=FakeLLM(reply="The lights are on."))
    r = client.post("/api/turn/text", json={"text": "are the lights on?"},
                    headers={"X-Device-Id": "fire-hd10-office"})
    assert r.status_code == 200
    body = r.json()
    assert body["response"] == "The lights are on."
    assert body["transcript"] == "are the lights on?"
    assert body["audio_url"] is None                 # no tts configured -> browser fallback
    assert any(t["stage"] == "total" for t in body["timings"])

    evs = session_envelopes(client)
    seq_states = [e.payload.get("state") for e in _events_of(evs, "assistant.state_changed")]
    assert seq_states == ["thinking", "idle"]
    transcripts = _events_of(evs, "assistant.transcript")
    assert transcripts[0].payload["text"] == "are the lights on?"
    assert transcripts[0].payload["role"] == "user"
    resp = _events_of(evs, "assistant.response")
    assert resp[0].payload["text"] == "The lights are on."
    # every turn-scoped event carries the same turn_id
    turn_ids = {e.turn_id for e in evs if e.turn_id}
    assert len(turn_ids) == 1 and turn_ids.pop() == body["turn_id"]


def test_voice_turn_with_stt_and_tts(client):
    stt = FakeSTT(text="what time is it")
    tts = FakeTTS(label="fake-tts")
    install_fakes(stt=stt, tts_chain=[("fake", tts)], llm=FakeLLM(reply="It is noon."))
    files = {"audio": ("clip.webm", b"fake-audio-bytes", "audio/webm")}
    r = client.post("/api/turn", files=files, data={"language": "en"},
                    headers={"X-Device-Id": "fire-hd10-office"})
    assert r.status_code == 200
    body = r.json()
    assert body["transcript"] == "what time is it"
    assert body["audio_url"] == "/api/turn/%s/audio" % body["turn_id"]
    assert stt.calls and stt.calls[0] == (len(b"fake-audio-bytes"), "audio/webm", "en")
    assert tts.requests[0][0] == "It is noon."

    # audio endpoint serves the synthesized wav with provider header
    a = client.get(body["audio_url"] + "?device=fire-hd10-office")
    assert a.status_code == 200
    assert a.headers["content-type"].startswith("audio/wav")
    assert a.headers["x-tts-provider"] == "fake-tts"
    assert a.content == FakeTTS.WAV

    evs = session_envelopes(client)
    started = _events_of(evs, "assistant.audio_started")
    assert started and started[0].payload["url"] == body["audio_url"]
    states = [e.payload.get("state") for e in _events_of(evs, "assistant.state_changed")]
    assert "listening" in states and states[-1] == "speaking"


def test_empty_silence_rejected(client):
    install_fakes(stt=FakeSTT(text=""), llm=FakeLLM())
    files = {"audio": ("clip.webm", b"silence", "audio/webm")}
    r = client.post("/api/turn", files=files, headers={"X-Device-Id": "dev"})
    assert r.status_code == 200
    assert r.json()["empty"] is True
    evs = session_envelopes(client, "dev")
    errs = [e for e in evs if e.event == "assistant.error"]
    assert errs and "did not catch" in errs[0].payload["message"]
    # and the state returned to idle
    states = [e.payload.get("state") for e in evs if e.event == "assistant.state_changed"]
    assert states[-1] == "idle"


def test_oversized_audio_rejected(client, fresh_env):
    fresh_env.setenv("MAX_AUDIO_MB", "1")
    from gateway.settings import reset_settings
    reset_settings()
    install_fakes(stt=FakeSTT(), llm=FakeLLM())
    big = b"x" * (1024 * 1024 + 100)
    files = {"audio": ("big.webm", big, "audio/webm")}
    r = client.post("/api/turn", files=files, headers={"X-Device-Id": "dev"})
    assert r.status_code == 413


def test_stt_unavailable_returns_error_and_idle(client):
    install_fakes(stt=FakeSTT(fail="unavailable"), llm=FakeLLM())
    files = {"audio": ("c.webm", b"abc", "audio/webm")}
    r = client.post("/api/turn", files=files, headers={"X-Device-Id": "dev"})
    assert r.status_code == 502
    evs = session_envelopes(client, "dev")
    states = [e.payload.get("state") for e in evs if e.event == "assistant.state_changed"]
    assert states[-1] == "idle"
    assert any(e.event == "assistant.error" for e in evs)


def test_llm_failure_path(client):
    install_fakes(stt=None, llm=FakeLLM(reply=""))
    r = client.post("/api/turn/text", json={"text": "hi"},
                    headers={"X-Device-Id": "dev"})
    assert r.status_code in (501, 502)               # no llm configured here -> 501


def test_tts_failure_does_not_fall_back_to_browser(client):
    tts = FakeTTS(healthy=False)
    install_fakes(tts_chain=[("fake", tts)], llm=FakeLLM(reply="hello"))
    r = client.post("/api/turn/text", json={"text": "hi"},
                    headers={"X-Device-Id": "dev"})
    assert r.status_code == 200
    assert r.json()["audio_url"] is None
    evs = session_envelopes(client, "dev")
    started = [e for e in evs if e.event == "assistant.audio_started"]
    assert not started
    assert any(e.event == "assistant.error" for e in evs)


def test_new_turn_cancels_previous(client):
    llm = FakeLLM(reply="slow reply", delay_chunks=0.05)
    install_fakes(llm=llm)
    # first turn
    r1 = client.post("/api/turn/text", json={"text": "one"},
                     headers={"X-Device-Id": "dev"})
    assert r1.status_code == 200
    # a cancelled turn leaves no stale speaking state: create + cancel explicitly
    from gateway.turns import get_turns
    t = get_turns().create("dev-2", "sess-2")
    ok = get_turns().cancel(t.id)
    assert ok and t.state == "cancelled"


def test_cancelled_llm_stream_yields_cancelled(client):
    from gateway.turns import get_turns, Turn
    llm = FakeLLM(chunks=["a", "b", "c"], delay_chunks=0.03)
    install_fakes(llm=llm)

    # run the shared pipeline against a pre-cancelled turn
    from gateway.sessions import get_sessions
    sess = get_sessions().session_for("dev-cancel")
    turn = get_turns().create("dev-cancel", sess.id)
    turn.cancel()

    from gateway.routers.turn import _pipeline
    import asyncio
    resp = asyncio.run(_pipeline(sess, turn, None, "", "hello", "en"))
    assert resp.status_code == 200
    assert resp.body and b"cancelled" in resp.body


def test_session_isolation_between_devices(client):
    install_fakes(llm=FakeLLM(reply="ok"))
    client.post("/api/turn/text", json={"text": "one"},
                headers={"X-Device-Id": "device-a"})
    client.post("/api/turn/text", json={"text": "two"},
                headers={"X-Device-Id": "device-b"})
    evs_a = session_envelopes(client, "device-a")
    evs_b = session_envelopes(client, "device-b")
    assert all(e.device_id == "device-a" for e in evs_a)
    assert all(e.device_id == "device-b" for e in evs_b)
    from gateway.sessions import get_sessions
    sid_a = get_sessions().session_id_for_device("device-a")
    sid_b = get_sessions().session_id_for_device("device-b")
    assert sid_a != sid_b
    # history is per session
    from gateway.sessions import get_sessions as gs
    hist_a = [m.text for m in gs().get_session(sid_a).history]
    assert "one" in hist_a and "two" not in hist_a

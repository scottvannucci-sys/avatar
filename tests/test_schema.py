"""Event schema + session/turn unit tests."""
from __future__ import annotations

import pytest

from gateway.events import Envelope, ClientFrame, ALL_EVENTS
from gateway.turns import TurnManager


def test_envelope_rejects_unknown_event():
    with pytest.raises(Exception):
        Envelope(event="not.an.event", device_id="d1")


def test_envelope_defaults_and_views():
    e = Envelope(event="assistant.connected", device_id="d1", payload={"a": 1})
    assert e.id.startswith("evt_") and e.ts.endswith("Z")
    assert e.seq == 0 and e.payload == {"a": 1}
    assert e.event in ALL_EVENTS
    view = e.client_view()
    assert set(view.keys()) == {"id", "seq", "ts", "event", "device_id",
                                "session_id", "turn_id", "payload"}


def test_client_frame_validation():
    assert ClientFrame(type="ping").type == "ping"
    with pytest.raises(Exception):
        ClientFrame(type="assistant.connected")     # clients never emit assistant.*
    with pytest.raises(Exception):
        ClientFrame(type="explode")


def test_session_replay_and_seq(fresh_env):
    from gateway.sessions import get_sessions
    from gateway.hub import hub

    sess = get_sessions().session_for("dev-a")
    hub.emit(sess, "assistant.connected", {})
    hub.emit(sess, "assistant.state_changed", {"state": "idle"})
    seqs = [e.seq for e in sess.replay]
    assert seqs == [1, 2]
    missed = sess.replay_after(1)
    assert len(missed) == 1 and missed[0].event == "assistant.state_changed"
    assert missed[0].session_id == sess.id


def test_session_history_bounds_and_retention(fresh_env):
    fresh_env.setenv("MAX_HISTORY_TURNS", "2")
    from gateway.settings import reset_settings, get_settings
    reset_settings()
    from gateway.sessions import get_sessions, reset_sessions
    reset_sessions()

    sess = get_sessions().session_for("dev-a")
    for i in range(10):
        sess.add_history("user", "u%d" % i)
        sess.add_history("assistant", "a%d" % i)
    msgs = sess.llm_messages("")
    # 2 turns * 2 messages bound
    assert len(msgs) == 4 and msgs[-1]["content"] == "a9"


def test_retention_none_drops_history(fresh_env):
    fresh_env.setenv("TRANSCRIPT_RETENTION", "none")
    from gateway.settings import reset_settings
    reset_settings()
    from gateway.sessions import get_sessions, reset_sessions
    reset_sessions()
    sess = get_sessions().session_for("dev-a")
    sess.add_history("user", "secret")
    assert sess.llm_messages("") == []


def test_turn_auto_cancel_per_device():
    tm = TurnManager()
    t1 = tm.create("dev", "sess")
    t2 = tm.create("dev", "sess")
    assert t1.is_cancelled and t1.state == "cancelled"
    assert not t2.is_cancelled and tm.active_for("dev") is t2


def test_turn_cancel_and_gc():
    import time
    tm = TurnManager()
    t = tm.create("dev", "sess")
    assert tm.cancel(t.id) is True
    assert tm.cancel(t.id) is False           # already cancelled
    t.created -= 7200                          # age it
    assert tm.gc(max_age_s=3600) >= 1
    assert tm.get(t.id) is None

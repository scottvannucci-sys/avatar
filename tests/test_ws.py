"""WebSocket protocol tests: handshake, frames, replay, auth."""
from __future__ import annotations

import pytest


def test_ws_connect_hello_and_ping(client):
    with client.websocket_connect("/ws?device=fire-hd10-office&name=Office&room=office") as ws:
        hello = ws.receive_json()
        assert hello["event"] == "assistant.connected"
        assert hello["device_id"] == "fire-hd10-office"
        assert hello["id"].startswith("evt_") and hello["seq"] >= 1
        state = ws.receive_json()
        assert state["event"] == "assistant.state_changed"

        ws.send_json({"type": "ping"})
        # pong is a control reply, not an envelope
        pong = ws.receive_json()
        assert pong["type"] == "pong"

        ws.send_json({"type": "bad-type"})
        err = ws.receive_json()
        assert err.get("error") == "bad frame"


def test_ws_hint_mute_and_disconnect_event(client):
    with client.websocket_connect("/ws?device=dev-mute") as ws:
        ws.receive_json()          # connected
        ws.receive_json()          # state idle
        ws.send_json({"type": "hint", "hint": {"muted": True}})
        got = ws.receive_json()
        assert got["event"] == "assistant.state_changed"
        assert got["payload"]["state"] == "muted"
    # after close, the disconnect event goes to the (now empty) session buffer
    from gateway.sessions import get_sessions
    sid = get_sessions().session_id_for_device("dev-mute")
    evs = [e.event for e in get_sessions().get_session(sid).replay]
    assert "assistant.disconnected" in evs


def test_ws_replay_after_reconnect(client):
    # first connection generates events, then drops
    with client.websocket_connect("/ws?device=dev-rep") as ws:
        ws.receive_json()
        ws.receive_json()
        last_seq = 1
    # a turn while nobody is listening still lands in the replay buffer
    from tests.conftest import install_fakes, FakeLLM
    install_fakes(llm=FakeLLM(reply="cached reply"))
    client.post("/api/turn/text", json={"text": "hi"}, headers={"X-Device-Id": "dev-rep"})

    # reconnect and replay from last_seq
    with client.websocket_connect("/ws?device=dev-rep") as ws:
        ws.receive_json()                       # fresh connected
        ws.receive_json()                       # fresh idle
        ws.send_json({"type": "hello", "last_seq": last_seq})
        seen = []
        from gateway.sessions import get_sessions
        expected = [e.seq for e in get_sessions().get_session(
            get_sessions().session_id_for_device("dev-rep")).replay if e.seq > last_seq]
        for _ in expected:
            seen.append(ws.receive_json())
        assert [e["seq"] for e in seen] == expected
        assert any(e["event"] == "assistant.response" for e in seen)


def test_ws_auth_enforced(client, fresh_env):
    fresh_env.setenv("AUTH_TOKENS", "fire-hd10-office:tok1")
    from gateway.settings import reset_settings
    reset_settings()
    from starlette.websockets import WebSocketDisconnect
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws?device=fire-hd10-office") as ws:
            ws.receive_json()
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws?device=fire-hd10-office&token=wrong") as ws:
            ws.receive_json()

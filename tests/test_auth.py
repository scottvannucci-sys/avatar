"""Authentication, CORS/origin policy, and rate limiting."""
from __future__ import annotations

import pytest


def test_auth_disabled_by_default_is_dev_mode(client):
    r = client.get("/api/devices")            # no auth headers at all
    assert r.status_code == 200


def test_auth_required_when_tokens_set(client, fresh_env):
    fresh_env.setenv("AUTH_TOKENS", "fire-hd10-office:tok1,wall-pi:tok2")
    from gateway.settings import reset_settings
    reset_settings()

    r = client.get("/api/devices", headers={"X-Device-Id": "fire-hd10-office"})
    assert r.status_code == 401                          # missing token
    r = client.get("/api/devices", headers={"X-Device-Id": "fire-hd10-office",
                                            "Authorization": "Bearer wrong"})
    assert r.status_code == 401
    r = client.get("/api/devices", headers={"X-Device-Id": "unknown-device",
                                            "Authorization": "Bearer tok1"})
    assert r.status_code == 401                          # unknown device
    r = client.get("/api/devices", headers={"X-Device-Id": "fire-hd10-office",
                                            "Authorization": "Bearer tok1"})
    assert r.status_code == 200
    r = client.get("/api/devices?device=wall-pi&token=tok2")
    assert r.status_code == 200                          # query-param form


def test_turn_requires_auth_when_enabled(client, fresh_env):
    fresh_env.setenv("AUTH_TOKENS", "fire-hd10-office:tok1")
    from gateway.settings import reset_settings
    reset_settings()
    r = client.post("/api/turn/text", json={"text": "hi"},
                    headers={"X-Device-Id": "fire-hd10-office"})
    assert r.status_code == 401
    r = client.post("/api/turn/text", json={"text": "hi"},
                    headers={"X-Device-Id": "fire-hd10-office",
                             "Authorization": "Bearer tok1"})
    assert r.status_code in (200, 501, 502)              # auth passed; llm not configured here


def test_origin_policy(fresh_env):
    from gateway.auth import origin_allowed
    fresh_env.setenv("ALLOWED_ORIGINS", "https://home.local:8090")
    from gateway.settings import reset_settings
    reset_settings()
    assert origin_allowed("https://home.local:8090")
    assert origin_allowed("https://home.local:8090/")    # trailing slash tolerated
    assert not origin_allowed("https://evil.example")
    assert not origin_allowed(None)                      # browsers must send Origin


def test_rate_limit(client, fresh_env):
    fresh_env.setenv("RATE_LIMIT_PER_MIN", "2")
    from gateway.settings import reset_settings
    reset_settings()
    from tests.conftest import FakeLLM, install_fakes
    install_fakes(llm=FakeLLM(reply="ok"))
    for _ in range(2):
        r = client.post("/api/turn/text", json={"text": "x"},
                        headers={"X-Device-Id": "dev-rl"})
        assert r.status_code == 200
    r = client.post("/api/turn/text", json={"text": "x"},
                    headers={"X-Device-Id": "dev-rl"})
    assert r.status_code == 429

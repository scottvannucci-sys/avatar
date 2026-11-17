"""Gateway launcher: plain HTTP by default, HTTPS when certs are provided.

    GATEWAY_TLS_CERT=/certs/cert.pem  GATEWAY_TLS_KEY=/certs/key.pem

Used as the container entrypoint so TLS is pure configuration:

    python -m gateway.run
"""
from __future__ import annotations

import os

import uvicorn

from gateway.settings import get_settings


def main() -> None:
    s = get_settings()
    kwargs = {
        "host": s.host,
        "port": s.port,
        "log_level": os.environ.get("LOG_LEVEL", "info").lower(),
    }
    cert = os.environ.get("GATEWAY_TLS_CERT", "")
    key = os.environ.get("GATEWAY_TLS_KEY", "")
    if cert and key:
        kwargs["ssl_certfile"] = cert
        kwargs["ssl_keyfile"] = key
        print("[gateway] TLS enabled: %s" % cert, flush=True)
    elif cert or key:
        print("[gateway] WARNING: only one of GATEWAY_TLS_CERT/"
              "GATEWAY_TLS_KEY set — starting WITHOUT TLS", flush=True)
    uvicorn.run("gateway.main:app", **kwargs)


if __name__ == "__main__":
    main()

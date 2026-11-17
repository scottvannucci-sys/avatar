"""TLS-aware container healthcheck.

Serves https when GATEWAY_TLS_CERT is set, http otherwise; the cert is
self-signed so verification is always skipped for the loopback probe.

    python /app/gateway/healthcheck.py   -> exit 0 healthy, 1 not
"""
from __future__ import annotations

import os
import ssl
import sys
import urllib.request


def main() -> int:
    port = os.environ.get("GATEWAY_PORT", "8090")
    tls = bool(os.environ.get("GATEWAY_TLS_CERT"))
    scheme = "https" if tls else "http"
    url = "http://127.0.0.1:%s/healthz" % port if not tls else \
          "https://127.0.0.1:%s/healthz" % port
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        with urllib.request.urlopen(url, timeout=3, context=ctx) as r:
            return 0 if r.status == 200 else 1
    except Exception:
        # fallback: try the other scheme (covers mixed deployments)
        other = ("http" if tls else "https") + url[url.index(":"):] \
            if ":" in url else url
        try:
            with urllib.request.urlopen(other, timeout=3, context=ctx) as r:
                return 0 if r.status == 200 else 1
        except Exception:
            return 1


if __name__ == "__main__":
    sys.exit(main())

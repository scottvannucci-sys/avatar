"""Minimal JSON-lines logging (structured, stdout)."""
from __future__ import annotations

import json
import logging
import sys
from typing import Any

_STD_FIELDS = ("name", "msg", "args", "levelname", "levelno", "pathname",
               "filename", "module", "exc_info", "exc_text", "stack_info",
               "lineno", "funcName", "created", "msecs", "relativeCreated",
               "thread", "threadName", "processName", "process", "taskName",
               "message", "asctime")


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        obj: dict = {
            "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S"),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        for k, v in record.__dict__.items():
            if k not in _STD_FIELDS and not k.startswith("_"):
                try:
                    json.dumps(v)
                    obj[k] = v
                except (TypeError, ValueError):
                    obj[k] = repr(v)
        if record.exc_info:
            obj["exc"] = self.formatException(record.exc_info)
        return json.dumps(obj, ensure_ascii=False)


def setup_logging(level: str = "INFO") -> None:
    root = logging.getLogger()
    root.setLevel(level.upper() if level else "INFO")
    for h in list(root.handlers):
        root.removeHandler(h)
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    root.addHandler(handler)


def log(logger: logging.Logger, level: str, msg: str, **fields: Any) -> None:
    logger.log(getattr(logging, level.upper(), logging.INFO), msg, extra=fields)

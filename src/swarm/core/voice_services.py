"""Probe-free service inventory for three independent voice workflows.

Configuration is not reachability or a working realtime transport. In particular,
Pipecat is optional and is never a prerequisite for microphone dictation or TTS.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from urllib.parse import urlsplit

PIPECAT_BASE_URL_ENV = "SPEECH_PIPECAT_BASE_URL"


def _realtime_service(environ: Mapping[str, str]) -> dict:
    raw = environ.get(PIPECAT_BASE_URL_ENV, "").strip()
    result = {
        "provider": "pipecat",
        "configured": bool(raw),
        "base_url": "",
        "status": "unknown" if raw else "off",
        "health_checked": False,
        # A service address alone does not implement a browser session adapter.
        "session_supported": False,
        "detail": "Configured; reachability and session support have not been verified."
        if raw
        else "Optional realtime conversation service is not configured.",
    }
    if not raw:
        return result
    try:
        parsed = urlsplit(raw)
        valid = (
            parsed.scheme in {"http", "https"}
            and bool(parsed.hostname)
            and "%" not in parsed.netloc
            and parsed.username is None
            and parsed.password is None
            and not parsed.query
            and not parsed.fragment
            and not any(
                character.isspace() or ord(character) < 32 or ord(character) == 127
                for character in raw
            )
            and "\\" not in raw
        )
        # Force validation of malformed and out-of-range ports.
        _ = parsed.port
    except ValueError:
        valid = False
    if not valid:
        result["status"] = "invalid"
        # Do not echo the rejected value: it may contain a pasted credential.
        result["detail"] = (
            "Set a valid HTTP(S) base URL without credentials, query, or fragment."
        )
        return result
    result["base_url"] = raw.rstrip("/")
    return result


def voice_services(environ: Mapping[str, str] | None = None) -> dict:
    """Return settings metadata without opening sockets or changing routing.

    Existing STT/TTS settings remain canonical; this describes workflow ownership,
    not a second endpoint registry. Even a failed external health check must not
    erase explicit configuration. No guessed local address is persisted here.
    """
    return {
        "transcription": {
            "settings_key": "stt",
            "interaction": "paste_text",
            "requires_realtime_service": False,
        },
        "read_aloud": {
            "settings_key": "tts",
            "interaction": "speak_text",
            "requires_realtime_service": False,
        },
        "realtime": _realtime_service(os.environ if environ is None else environ),
    }


def public_voice_services() -> dict:
    """Return the speech API inventory without private service addresses."""
    services = voice_services()
    realtime = services["realtime"]
    services["realtime"] = {
        field: realtime[field]
        for field in (
            "provider",
            "configured",
            "status",
            "health_checked",
            "session_supported",
        )
    }
    return services

"""No automatic dispatch through a known Grok/xAI route.

Read only routing metadata (provider/model/endpoint), never credential values.
Opaque provider aliases require independent native provenance; a model flag
alone is not evidence of the effective upstream. The application retains saved
configuration and historical transcripts without treating them as authorization.
"""
from __future__ import annotations

import re
from urllib.parse import urlsplit

MARKER = re.compile(r"(?:^|[/._:= -])(?:grok|xai|x-ai)(?:$|[/._:= -])", re.I)
MESSAGE = "Grok/xAI execution is disabled without explicit current authorization. Choose another provider; saved preferences and history do not authorize this turn."
BLOCKED_PROFILE = "none"


class GrokRouteRequiresExplicitSelection(ValueError):
    """The selected route may not be invoked automatically."""


def known_grok_route(*values: object) -> bool:
    for value in values:
        text = str(value or "").replace("\\", "/").replace('"', " ").replace("'", " ").strip()
        if MARKER.search(text) or re.search(r"(?:^|[./])x\.ai(?:$|[/:.?])", text, re.I):
            return True
        try:
            host = (urlsplit(text).hostname or "").lower().rstrip(".")
        except ValueError:
            host = ""
        if host == "x.ai" or host.endswith(".x.ai"):
            return True
    return False


def refuse_grok_api_route(*values: object) -> None:
    # There is no verified API per-turn approval token in this build; a saved
    # profile, environment variable or internal model argument is not approval.
    if known_grok_route(*values):
        raise GrokRouteRequiresExplicitSelection(MESSAGE)

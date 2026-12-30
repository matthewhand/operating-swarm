"""Human-readable status for typed API transport failures; never echo raw bodies."""
from __future__ import annotations


def api_transport_status(exc: Exception) -> str | None:
    """Return only stable, actionable facts from known SDK exception types.

    Unknown exceptions retain the caller's existing generic handling. This
    never classifies text authored by a model and never copies provider error
    bodies, exception strings, connection URLs or credentials into chat.
    """
    from openai import APIConnectionError, APIStatusError, APITimeoutError

    if isinstance(exc, (TimeoutError, APITimeoutError)):
        return "API provider request timed out. No model reply was received."
    if isinstance(exc, APIConnectionError):
        return "Could not connect to the API provider. No model reply was received."
    if not isinstance(exc, APIStatusError):
        return None
    code = exc.status_code
    if type(code) is not int or not 100 <= code <= 599:
        return "API provider rejected the request. No model reply was received."
    if code in (401, 403):
        return f"API provider authorization failed (HTTP {code}). Check the connection credentials. No model reply was received."
    if code == 429:
        return "API provider rate limit reached (HTTP 429). No model reply was received."
    if code in (400, 404, 422):
        return f"API provider rejected the request (HTTP {code}). Check the selected model and provider options. No model reply was received."
    return f"API provider could not complete the request (HTTP {code}). No model reply was received."

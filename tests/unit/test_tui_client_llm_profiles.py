"""``fetch_llm_profiles`` — the shared client's one GET for stored connections.

The persisted connection verdict lives in the ``health`` object that
``GET /v1/llm-profiles/`` publishes on every connection record, and this
function is how an unattended caller reaches it. So the properties pinned here
are the ones that make the number trustworthy rather than merely present:

* it asks the **registered** endpoint, on the origin the operator configured,
  with the **same** bearer resolution as every other command in this module;
* it returns the payload **unchanged**, so the JSON a script parses is the
  server's own row and not a re-shaped copy that could drift from it;
* a refusal arrives as an error that *carries its status* — an exit class is
  read off ``exc.status``, never off an error string — and a refusal message
  quotes neither the token nor the response body.

Every test here is transport-only: no Django, no provider, no live service.
"""

from __future__ import annotations

import httpx
import pytest

from swarm.tui.client import (
    LLM_PROFILES_PATH,
    SwarmApiError,
    SwarmApiStatusError,
    fetch_llm_profiles,
)

TOKEN = "fixture-token-not-a-secret"

PAYLOAD = {
    "object": "llm_profiles",
    "profiles": [
        {
            "id": "acme",
            "object": "llm_profile",
            "source": "config",
            "model": "acme-model",
            "base_url": "https://provider.example.test/v1",
            "enabled": True,
            "api_key_env": "ACME_API_KEY",
            "api_key_set": True,
            "removable": True,
            "health": {"state": "ok", "checked_at": 1758000000000, "reason": ""},
        },
        {
            # The catalog also lists each profile's model id as a row of its own.
            # One probe of a connection says nothing about that row, so it
            # publishes no verdict — and must not inherit one.
            "id": "acme/categorizer",
            "object": "llm_profile",
            "source": "config",
            "model": "acme-categorizer",
        },
    ],
    "disabled_profiles": [],
    "default_llm_profile": "acme",
}


def _response(status: int, payload=None, *, text: str | None = None) -> httpx.Response:
    request = httpx.Request("GET", "http://swarm-api.test/v1/llm-profiles/")
    if text is not None:
        return httpx.Response(status, text=text, request=request)
    return httpx.Response(status, json=payload, request=request)


@pytest.fixture(autouse=True)
def _no_operator_token(monkeypatch):
    """A host ``.env`` carrying a real token must not reach this assertion."""
    monkeypatch.delenv("API_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("SWARM_API_KEY", raising=False)
    monkeypatch.delenv("SWARM_API_BASE", raising=False)


def test_it_reads_the_registered_profiles_endpoint_on_the_configured_origin():
    seen: list[tuple[str, dict[str, str]]] = []

    def getter(url: str, headers: dict[str, str]) -> httpx.Response:
        seen.append((url, headers))
        return _response(200, PAYLOAD)

    fetch_llm_profiles(base_url="http://swarm-api.test:8000", getter=getter)

    assert seen[0][0] == "http://swarm-api.test:8000" + LLM_PROFILES_PATH


def test_the_payload_comes_back_unchanged():
    """Not a re-shaped copy. A second schema is a second thing to keep true."""
    fetch_llm_profiles(
        base_url="http://swarm-api.test",
        getter=lambda url, headers: _response(200, PAYLOAD),
    )

    assert fetch_llm_profiles(
        base_url="http://swarm-api.test",
        getter=lambda url, headers: _response(200, PAYLOAD),
    ) == PAYLOAD


def test_a_connection_record_keeps_the_verdict_the_endpoint_published():
    """The whole reason this function exists: the row's own health survives."""
    payload = fetch_llm_profiles(
        base_url="http://swarm-api.test",
        getter=lambda url, headers: _response(200, PAYLOAD),
    )

    row = next(row for row in payload["profiles"] if row["id"] == "acme")
    assert row["health"] == {"state": "ok", "checked_at": 1758000000000, "reason": ""}


def test_the_token_becomes_a_bearer_header(monkeypatch):
    monkeypatch.setenv("API_AUTH_TOKEN", TOKEN)
    seen: list[dict[str, str]] = []

    fetch_llm_profiles(
        base_url="http://swarm-api.test",
        getter=lambda url, headers: (seen.append(headers), _response(200, PAYLOAD))[1],
    )

    assert seen[0]["Authorization"] == f"Bearer {TOKEN}"


def test_no_authorization_header_is_sent_when_no_token_is_configured():
    seen: list[dict[str, str]] = []

    fetch_llm_profiles(
        base_url="http://swarm-api.test",
        getter=lambda url, headers: (seen.append(headers), _response(200, PAYLOAD))[1],
    )

    assert "Authorization" not in seen[0]


def test_a_refusal_carries_its_status_so_an_exit_class_is_not_guessed():
    with pytest.raises(SwarmApiStatusError) as caught:
        fetch_llm_profiles(
            base_url="http://swarm-api.test",
            getter=lambda url, headers: _response(503, {"error": "down"}),
        )

    assert caught.value.status == 503
    # Still the base class, so every existing handler keeps catching it.
    assert isinstance(caught.value, SwarmApiError)


def test_an_auth_refusal_names_the_variable_and_never_the_token(monkeypatch):
    monkeypatch.setenv("API_AUTH_TOKEN", TOKEN)

    with pytest.raises(SwarmApiError) as caught:
        fetch_llm_profiles(
            base_url="http://swarm-api.test",
            getter=lambda url, headers: _response(401, {"error": "bad token"}),
        )

    assert caught.value.status == 401
    message = str(caught.value)
    assert "API_AUTH_TOKEN" in message
    assert TOKEN not in message
    # The server's own body is not quoted back either.
    assert "bad token" not in message


def test_a_transport_failure_names_the_origin_and_the_environment_variable():
    def getter(url: str, headers: dict[str, str]) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    with pytest.raises(SwarmApiError) as caught:
        fetch_llm_profiles(base_url="http://swarm-api.test", getter=getter)

    assert "SWARM_API_BASE" in str(caught.value)


def test_an_answer_that_is_not_an_object_is_refused():
    """A login page served as HTML, or a JSON list, is not a profiles payload."""
    with pytest.raises(SwarmApiError) as caught:
        fetch_llm_profiles(
            base_url="http://swarm-api.test",
            getter=lambda url, headers: _response(200, [{"id": "acme"}]),
        )

    assert "non-object" in str(caught.value)


def test_an_answer_that_is_not_json_is_refused():
    with pytest.raises(SwarmApiError) as caught:
        fetch_llm_profiles(
            base_url="http://swarm-api.test",
            getter=lambda url, headers: _response(200, text="<html>login</html>"),
        )

    assert "non-JSON" in str(caught.value)


def test_the_environment_supplies_the_origin_when_no_flag_is_given(monkeypatch):
    monkeypatch.setenv("SWARM_API_BASE", "http://elsewhere.test:9/")
    seen: list[str] = []

    fetch_llm_profiles(
        getter=lambda url, headers: (seen.append(url), _response(200, PAYLOAD))[1]
    )

    assert seen[0] == "http://elsewhere.test:9" + LLM_PROFILES_PATH
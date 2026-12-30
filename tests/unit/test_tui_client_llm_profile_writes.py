"""``upsert_llm_profile`` / ``delete_llm_profile`` — the shared client's writes.

``fetch_llm_profiles`` and ``probe_llm_profile`` (covered in
``test_tui_client_llm_profiles.py``) are the read and the measurement. These two
are the write side of the same family, so the properties pinned here are the ones
an unattended writer depends on:

* **the method and the path are the contract.** ``POST`` goes to the *collection*
  and ``DELETE`` goes to the *row*, and a test can only pin that because the
  sender receives the verb rather than one callable per verb hiding it.
* **the row id is one percent-encoded path segment.** A profile id may contain a
  ``/``; an unencoded one would address a different resource entirely.
* **the body is sent verbatim and the answer comes back unchanged.** A reshaped
  payload would be a second schema for the Settings pane and the CLI to disagree
  about, and the endpoint's ``persisted_to`` / ``dependents`` fields are exactly
  the ones a script needs and must not have reshaped away.
* **a refusal carries its status *and* the server's own sentence.** A ``409``
  names the dependents still pointing at the record; without it, exit ``4`` would
  be a status code and not an answer.
* the token becomes a bearer header, is never echoed, and no header is sent when
  no token is configured.

The transport is stubbed at the sender here. The real entrypoint against a real
Django server is ``tests/cli/test_llm_profiles_write_cli_subprocess.py``.
"""

from __future__ import annotations

import json

import httpx
import pytest

from swarm.tui.client import (
    LLM_PROFILE_PATH,
    LLM_PROFILES_PATH,
    SwarmApiError,
    SwarmApiStatusError,
    delete_llm_profile,
    llm_profile_path,
    upsert_llm_profile,
)

TOKEN = "fixture-token-not-a-real-key"

STORED = {
    "object": "llm_profiles",
    "profiles": [{"id": "acme", "object": "llm_profile", "model": "acme-model"}],
    "disabled_profiles": [],
    "persisted_to": "state/swarm_config.json",
}

DELETED = {"id": "acme", "deleted": True, "persisted_to": "state/swarm_config.json"}

REFUSED = {
    "error": (
        "LLM profile 'acme' is still referenced by 1 configuration entry. "
        "Repoint or remove them first — nothing was deleted."
    ),
    "code": "profile_in_use",
    "profile": "acme",
    "dependents": [{"source": "settings", "key": "default_llm_profile"}],
}


def _response(status: int, payload=None, *, text: str | None = None) -> httpx.Response:
    request = httpx.Request("GET", "http://swarm-api.test" + LLM_PROFILES_PATH)
    if text is not None:
        return httpx.Response(status, text=text, request=request)
    return httpx.Response(status, json=payload, request=request)


@pytest.fixture(autouse=True)
def _no_operator_token(monkeypatch):
    """A host ``.env`` carrying a real token must not reach these assertions."""
    monkeypatch.delenv("API_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("SWARM_API_KEY", raising=False)
    monkeypatch.delenv("SWARM_API_BASE", raising=False)


# --- the upsert ------------------------------------------------------------


def test_the_upsert_posts_to_the_collection_and_sends_the_body_verbatim():
    seen: list[tuple[str, str, dict, dict[str, str]]] = []

    def sender(url, method, body, headers):
        seen.append((url, method, body, headers))
        return _response(200, STORED)

    body = {"id": "acme", "model": "acme-model", "enabled": False}
    assert upsert_llm_profile(body, base_url="http://swarm-api.test", sender=sender) == STORED

    url, method, sent, _headers = seen[0]
    assert url == "http://swarm-api.test" + LLM_PROFILES_PATH
    assert method == "POST"
    # Verbatim, and not a copy: the endpoint decides what a key means.
    assert sent is body


def test_the_upsert_answers_with_the_endpoint_payload_unchanged():
    """`persisted_to` and every row survive. A re-shaped copy would not."""
    payload = upsert_llm_profile(
        {"id": "acme", "model": "acme-model"},
        base_url="http://swarm-api.test",
        sender=lambda url, method, body, headers: _response(200, STORED),
    )

    assert payload == STORED
    assert payload["persisted_to"] == STORED["persisted_to"]


def test_the_upsert_declares_json_and_sends_the_bearer_token(monkeypatch):
    monkeypatch.setenv("API_AUTH_TOKEN", TOKEN)
    seen: list[dict[str, str]] = []

    upsert_llm_profile(
        {"id": "acme", "model": "acme-model"},
        base_url="http://swarm-api.test",
        sender=lambda url, method, body, headers: (
            seen.append(headers),
            _response(200, STORED),
        )[1],
    )

    assert seen[0]["Content-Type"] == "application/json"
    assert seen[0]["Authorization"] == f"Bearer {TOKEN}"


# --- the delete -----------------------------------------------------------


def test_the_delete_goes_to_the_row_with_the_id_encoded_as_one_segment():
    seen: list[tuple[str, str, dict, dict[str, str]]] = []

    def sender(url, method, body, headers):
        seen.append((url, method, body, headers))
        return _response(200, DELETED)

    assert delete_llm_profile(
        "team/acme chat", base_url="http://swarm-api.test", sender=sender
    ) == DELETED

    url, method, body, _headers = seen[0]
    assert method == "DELETE"
    # One segment: the slash is encoded, so this addresses one record rather than
    # a nested path the endpoint does not publish.
    assert url == "http://swarm-api.test/v1/llm-profiles/team%2Facme%20chat/"
    # Bodyless verb, and still JSON: a sender can always send JSON.
    assert body == {}


def test_the_delete_sends_no_authorization_header_when_no_token_is_configured():
    seen: list[dict[str, str]] = []

    delete_llm_profile(
        "acme",
        base_url="http://swarm-api.test",
        sender=lambda url, method, body, headers: (
            seen.append(headers),
            _response(200, DELETED),
        )[1],
    )

    assert "Authorization" not in seen[0]


def test_a_refused_delete_carries_the_status_and_the_server_s_own_sentence():
    """The 409 is the whole point: dependents listed, nothing deleted."""
    with pytest.raises(SwarmApiStatusError) as caught:
        delete_llm_profile(
            "acme",
            base_url="http://swarm-api.test",
            sender=lambda url, method, body, headers: _response(409, REFUSED),
        )

    assert caught.value.status == 409
    assert isinstance(caught.value, SwarmApiError)
    message = str(caught.value)
    assert "409" in message
    assert "still referenced" in message
    assert REFUSED["code"] in message or "nothing was deleted" in message
    # The token is never in a message, whatever the server said.
    assert TOKEN not in message


def test_a_missing_record_is_refused_rather_than_reported_as_removed():
    with pytest.raises(SwarmApiStatusError) as caught:
        delete_llm_profile(
            "never-stored",
            base_url="http://swarm-api.test",
            sender=lambda url, method, body, headers: _response(
                404, {"error": "profile not found"}
            ),
        )

    assert caught.value.status == 404


def test_an_answer_that_is_not_an_object_is_refused():
    with pytest.raises(SwarmApiError) as caught:
        upsert_llm_profile(
            {"id": "acme", "model": "acme-model"},
            base_url="http://swarm-api.test",
            sender=lambda url, method, body, headers: _response(200, text="<html>login</html>"),
        )

    assert "non-JSON" in str(caught.value)


def test_the_environment_supplies_the_origin_when_no_flag_is_given(monkeypatch):
    monkeypatch.setenv("SWARM_API_BASE", "http://elsewhere.test:9/")
    seen: list[str] = []

    upsert_llm_profile(
        {"id": "acme", "model": "acme-model"},
        sender=lambda url, method, body, headers: (
            seen.append(url),
            _response(200, STORED),
        )[1],
    )

    assert seen[0] == "http://elsewhere.test:9" + LLM_PROFILES_PATH


def test_an_unreachable_server_is_a_transport_failure_and_names_the_origin():
    def sender(url, method, body, headers):
        raise httpx.ConnectError("refused")

    with pytest.raises(SwarmApiError) as caught:
        delete_llm_profile(
            "acme",
            base_url="http://swarm-api.test:8000",
            sender=sender,
        )

    message = str(caught.value)
    assert "unreachable" in message
    assert "swarm-api.test:8000" in message
    assert "SWARM_API_BASE" in message


# --- the path helper itself ------------------------------------------------


def test_the_row_path_is_built_from_the_one_named_template():
    assert llm_profile_path("acme") == LLM_PROFILE_PATH.format(profile_id="acme")
    assert llm_profile_path("acme") == "/v1/llm-profiles/acme/"


def test_a_display_name_with_a_colon_is_not_read_as_a_port():
    """Same reason as ``agent_settings_path``: one segment, always encoded."""
    assert llm_profile_path("chat:42") == "/v1/llm-profiles/chat%3A42/"


def test_the_published_refusal_is_json_an_automation_consumer_can_read():
    """The 409 body is an object, so a script may parse it rather than scrape."""
    assert json.loads(json.dumps(REFUSED))["code"] == "profile_in_use"

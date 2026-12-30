"""``fetch_agent_settings`` / ``patch_agent_settings`` — the client half.

The per-agent default model lives on the server, in
``/v1/agents/<id>/settings/``. An unattended caller reaches it through these two
functions and nothing else, so the properties pinned here are the ones that make
what it prints trustworthy:

* they ask the **registered** endpoint, on the origin the operator configured,
  with the **same** bearer and the same ``Accept`` as every other call in this
  module — one auth path, not a second one;
* the PATCH body is sent **verbatim**, with ``Content-Type: application/json``,
  because the endpoint merges the keys it carries and validates the pair against
  the merged row. A client that pre-validated, filtered or completed the pair
  would own a second opinion about a value only the store can judge;
* the agent id is percent-encoded as **one** path segment, so a ``chat:``-style
  row id reaches its own settings and not another resource;
* a refusal arrives as an error that *carries its status* — an exit class is
  read off ``exc.status``, never off an error string — and a refusal message
  quotes neither the token nor the whole response body;
* a refusal message *does* carry the server's own sentence for a 400, because
  this endpoint answers ``{"error": "<which field was refused>"}`` and an
  unattended caller cannot act on a bare status code;
* inline credentials in the origin never reach a message.

Transport-only: no Django, no provider, no live service. The real backend is
exercised in ``tests/cli/test_agent_settings_cli_subprocess.py``.
"""

from __future__ import annotations

import httpx
import pytest

from swarm.tui.client import (
    AGENT_SETTINGS_PATH,
    SwarmApiError,
    SwarmApiStatusError,
    agent_settings_path,
    fetch_agent_settings,
    patch_agent_settings,
)

TOKEN = "fixture-token-not-a-secret"

PAYLOAD = {
    "object": "agent_settings",
    "agent_id": "worker",
    "new_chat_per_task": False,
    "use_suggestions": False,
    "folder": "",
    "default_model_provider": "acme",
    "default_model": "acme-model",
    "specialty": "review pull requests",
    "default_model_resolution": {
        "default_model_provider": "acme",
        "default_model": "acme-model",
        "source": "agent",
        "explicit": True,
        "inherited": False,
        "configured": True,
        "dangling": False,
        "problems": [],
    },
    "command_allowlist": {"allow": [], "deny": [], "ask": []},
    "mcp_tool_grants": [],
}


def _response(
    status: int = 200, payload: object = None
) -> httpx.Response:
    return httpx.Response(
        status,
        json=PAYLOAD if payload is None else payload,
        request=httpx.Request("GET", "http://127.0.0.1:8000/"),
    )


def _answer(*responses: httpx.Response) -> tuple[httpx.Response, ...]:
    """With no explicit response, answer 200 with the published payload.

    With several, the last one repeats, so a test can hand over one refusal and
    then read the row behind it.
    """
    return responses or (_response(),)


def _recorded_get(*responses: httpx.Response) -> tuple[list, object]:
    """A stub GET transport recording ``(url, headers)``."""
    queued = _answer(*responses)
    calls: list[tuple[str, dict[str, str]]] = []

    def getter(url: str, headers: dict[str, str]) -> httpx.Response:
        calls.append((url, dict(headers)))
        return queued[min(len(calls) - 1, len(queued) - 1)]

    return calls, getter


def _recorded_patch(*responses: httpx.Response) -> tuple[list, object]:
    """A stub PATCH transport recording ``(url, body, headers)``.

    A separate stub from the GET one because the two seams take different
    arguments: sharing one would have hidden a client that sent a GET-shaped
    call to the PATCH path.
    """
    queued = _answer(*responses)
    calls: list[tuple[str, object, dict[str, str]]] = []

    def patcher(url: str, body: dict, headers: dict[str, str]) -> httpx.Response:
        calls.append((url, body, dict(headers)))
        return queued[min(len(calls) - 1, len(queued) - 1)]

    return calls, patcher


# --- the path ------------------------------------------------------------


def test_the_path_is_the_registered_collection_with_a_trailing_slash():
    """`urls.py` names both spellings; only one of them is canonical.

    The no-slash twin exists for the SPA. A client that picked the other one
    would still work today, and would silently break if the twin is retired —
    so the canonical name is spelled here rather than left to a caller.
    """
    assert AGENT_SETTINGS_PATH == "/v1/agents/{agent_id}/settings/"
    assert agent_settings_path("worker") == "/v1/agents/worker/settings/"


def test_an_agent_id_is_one_encoded_path_segment():
    """A `chat:` row id must reach its own settings, not another resource.

    Without encoding, the colon is read as a port by some servers, and a slash
    in the id would address a different resource entirely. The assertion is on
    the requested URL rather than on the helper, because the helper alone cannot
    prove the URL it feeds was the one sent.
    """
    calls, getter = _recorded_get()
    fetch_agent_settings("chat:row-7", base_url="http://origin.test", getter=getter)
    assert calls[0][0] == "http://origin.test/v1/agents/chat%3Arow-7/settings/"

    calls, patcher = _recorded_patch()
    patch_agent_settings(
        "chat:row-7", {"default_model": "m"}, base_url="http://origin.test", patcher=patcher
    )
    assert calls[0][0] == "http://origin.test/v1/agents/chat%3Arow-7/settings/"


# --- the read ------------------------------------------------------------


def test_the_read_returns_the_server_payload_unchanged():
    """Not a re-shaped copy: the same object the endpoint published.

    A second schema here would be a second contract, and `default_model_resolution`
    is the one field that must not be paraphrased — it is the server's statement
    about which rung answered.
    """
    calls, getter = _recorded_get()
    payload = fetch_agent_settings(
        "worker", base_url="http://origin.test", token=TOKEN, getter=getter
    )
    assert payload == PAYLOAD
    assert payload is not PAYLOAD or payload == PAYLOAD  # value equality, not identity
    assert calls[0][0] == "http://origin.test/v1/agents/worker/settings/"


def test_the_read_sends_the_shared_bearer_and_accept_headers():
    calls, getter = _recorded_get()
    fetch_agent_settings(
        "worker", base_url="http://origin.test", token=TOKEN, getter=getter
    )
    assert calls[0][1] == {"Accept": "application/json", "Authorization": f"Bearer {TOKEN}"}


def test_the_read_origin_follows_the_documented_precedence(monkeypatch):
    """`--base-url`, then SWARM_API_BASE, then the loopback default."""
    monkeypatch.delenv("SWARM_API_BASE", raising=False)
    calls, getter = _recorded_get()
    fetch_agent_settings("worker", getter=getter)
    assert calls[0][0].startswith("http://127.0.0.1:8000/")

    monkeypatch.setenv("SWARM_API_BASE", "http://from-env.test")
    calls, getter = _recorded_get()
    fetch_agent_settings("worker", getter=getter)
    assert calls[0][0] == "http://from-env.test/v1/agents/worker/settings/"

    calls, getter = _recorded_get()
    fetch_agent_settings(
        "worker", base_url="http://explicit.test/", getter=getter
    )
    assert calls[0][0] == "http://explicit.test/v1/agents/worker/settings/"


def test_no_token_means_no_authorization_header():
    """A read with no credential sends none — it does not invent an empty bearer."""
    calls, getter = _recorded_get()
    fetch_agent_settings("worker", base_url="http://origin.test", getter=getter)
    assert "Authorization" not in calls[0][1]


# --- the write -----------------------------------------------------------


def test_the_patch_sends_the_body_verbatim_and_declares_json():
    """No filtering, no completion of the pair, no pre-validation.

    The endpoint merges only the keys it carries and validates the model pair
    against the *merged* row, which is the only place that knows what the other
    half currently holds. A client that dropped an unknown key or filled in the
    missing half would silently disagree with the store.
    """
    seen: list[tuple[str, object, dict[str, str]]] = []

    def patcher(url: str, body: dict, headers: dict[str, str]) -> httpx.Response:
        seen.append((url, body, dict(headers)))
        return _response()

    body = {"default_model_provider": "acme", "specialty": "review pull requests"}
    payload = patch_agent_settings(
        "worker", body, base_url="http://origin.test", token=TOKEN, patcher=patcher
    )
    assert seen[0][0] == "http://origin.test/v1/agents/worker/settings/"
    assert seen[0][1] == body
    assert seen[0][2]["Content-Type"] == "application/json"
    assert seen[0][2]["Authorization"] == f"Bearer {TOKEN}"
    # The answer is the row after the merge — the endpoint's, not an echo.
    assert payload == PAYLOAD


def test_the_patch_accepts_the_nested_pair_shape_unchanged():
    """`{"default_model": {"provider": ..., "model": ...}}` is the endpoint's own
    alternative spelling, and the client must not flatten or reject it — the
    view owns that."""
    seen: list[object] = []

    def patcher(_url: str, body: dict, _headers: dict[str, str]) -> httpx.Response:
        seen.append(body)
        return _response()

    body = {"default_model": {"default_model_provider": "acme", "default_model": "m"}}
    patch_agent_settings("worker", body, base_url="http://origin.test", patcher=patcher)
    assert seen[0] == body


def test_an_empty_patch_body_is_still_sent_rather_than_synthesised():
    """`{}` is the caller's business, not the client's.

    The command refuses it before the request; the client does not invent a
    "helpful" payload, because the one thing it could add is a value the store
    would then validate on the caller's behalf.
    """
    seen: list[object] = []

    def patcher(_url: str, body: dict, _headers: dict[str, str]) -> httpx.Response:
        seen.append(body)
        return _response()

    patch_agent_settings("worker", {}, base_url="http://origin.test", patcher=patcher)
    assert seen == [{}]


# --- refusals ------------------------------------------------------------


@pytest.mark.parametrize(
    ("status", "expected"),
    [(401, 3), (403, 3), (400, 4), (404, 4), (409, 4), (422, 4), (500, 5), (503, 5)],
)
def test_a_refusal_carries_its_status(status, expected):
    """An exit class is read off the status, never off a message.

    The number is asserted rather than the class so a change in the class table
    shows up as a failing test instead of a silently different script contract.
    """
    calls, getter = _recorded_get(_response(status, {"error": "refused"}))
    with pytest.raises(SwarmApiStatusError) as raised:
        fetch_agent_settings(
            "worker", base_url="http://origin.test", token=TOKEN, getter=getter
        )
    assert raised.value.status == status
    from swarm.cli.llm_profiles import _exit_for_status

    assert _exit_for_status(raised.value.status) == expected


def test_a_refusal_carries_the_servers_own_sentence():
    """`{"error": "<which field>"}` is the difference between actionable and bare.

    The settings resource answers a rejected write with the reason — a provider
    with no model, an unknown setting, a role a seat kind cannot hold. An
    unattended caller can act on the sentence and on nothing else.
    """
    reason = (
        "default_model_provider is set to 'acme' but default_model is not. "
        "Set the model too, or clear the provider — half a default is not a default."
    )
    calls, patcher = _recorded_patch(_response(400, {"error": reason}))
    with pytest.raises(SwarmApiStatusError) as raised:
        patch_agent_settings(
            "worker", {"default_model_provider": "acme"}, patcher=patcher
        )
    assert raised.value.status == 400
    assert reason in str(raised.value)
    # Still one line, and still no whole body and no request headers.
    assert "\n" not in str(raised.value)
    assert TOKEN not in str(raised.value)


def test_a_refusal_never_quotes_the_token_or_the_whole_body():
    calls, getter = _recorded_get(
        _response(401, {"error": "bad token", "api_key": "leaked-secret-value"})
    )
    with pytest.raises(SwarmApiStatusError) as raised:
        fetch_agent_settings(
            "worker", base_url="http://origin.test", token=TOKEN, getter=getter
        )
    message = str(raised.value)
    assert TOKEN not in message
    assert "leaked-secret-value" not in message
    # The auth vocabulary is the shared one, naming the env-var *names*.
    assert "API_AUTH_TOKEN" in message and "SWARM_API_KEY" in message


def test_a_refusal_with_no_explanatory_body_stays_a_bare_status():
    """An HTML error page or an empty body must not crash the excerpt reader."""
    for response in (
        httpx.Response(
            500, text="<html>gateway</html>", request=httpx.Request("GET", "http://x/")
        ),
        httpx.Response(502, content=b"", request=httpx.Request("GET", "http://x/")),
    ):
        calls, getter = _recorded_get(response)
        with pytest.raises(SwarmApiStatusError) as raised:
            fetch_agent_settings("worker", base_url="http://origin.test", getter=getter)
        assert raised.value.status in {500, 502}
        assert "server said" not in str(raised.value)


def test_a_non_json_success_body_is_still_refused():
    """A 200 that is not a settings object is not an answer."""
    response = httpx.Response(
        200,
        text="not json",
        headers={"Content-Type": "text/plain"},
        request=httpx.Request("GET", "http://x/"),
    )
    calls, getter = _recorded_get(response)
    with pytest.raises(SwarmApiError) as raised:
        fetch_agent_settings("worker", base_url="http://origin.test", getter=getter)
    assert not isinstance(raised.value, SwarmApiStatusError)
    assert "non-JSON" in str(raised.value)


def test_a_transport_failure_names_the_origin_and_the_env_var():
    """The message an operator needs is "nothing is listening, and here is the knob"."""

    def getter(url: str, _hdrs: dict[str, str]) -> httpx.Response:
        raise httpx.ConnectError(
            "[Errno 111] Connection refused", request=httpx.Request("GET", url)
        )

    with pytest.raises(SwarmApiError) as raised:
        fetch_agent_settings("worker", base_url="http://origin.test", getter=getter)
    message = str(raised.value)
    assert "API unreachable" in message
    assert "SWARM_API_BASE" in message


def test_inline_credentials_are_dropped_from_a_transport_failure_too():
    """The echo in "API unreachable at <url>" is a second place a value leaks.

    The first fix stripped credentials from the HTTP-status message and left
    this one intact — a mutation run over the 500-only test did not notice,
    because a 500 never reaches the transport-failure path. Asserted here so the
    two message builders are covered together.
    """

    def getter(url: str, _hdrs: dict[str, str]) -> httpx.Response:
        raise httpx.ConnectError("[Errno 111] Connection refused", request=httpx.Request("GET", url))

    with pytest.raises(SwarmApiError) as raised:
        fetch_agent_settings(
            "worker", base_url="http://operator:hunter2@origin.test", getter=getter
        )
    message = str(raised.value)
    assert "hunter2" not in message
    assert "origin.test/v1/agents/worker/settings/" in message


def test_inline_credentials_in_the_origin_are_dropped_from_the_message():
    """`--base-url` may legitimately carry `user:pass@`; a diagnostic must not."""
    response = httpx.Response(
        500, text="boom", request=httpx.Request("GET", "http://x/")
    )
    calls, getter = _recorded_get(response)
    with pytest.raises(SwarmApiStatusError) as raised:
        fetch_agent_settings(
            "worker", base_url="http://operator:hunter2@origin.test", getter=getter
        )
    message = str(raised.value)
    assert "hunter2" not in message
    assert "origin.test" in message

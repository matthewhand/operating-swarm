"""``fetch_routines`` … ``run_now_routine`` — the client half of the routines
resource.

Every routine operation an unattended caller can perform goes through exactly
these seven functions, so the properties pinned here are the ones that make what
they print trustworthy:

* each asks the **registered** endpoint on the operator's configured origin, with
  the same bearer, the same ``Accept`` and the same origin precedence as every
  other call in this module — one auth path, not a second one;
* the **method** reaches the wire. The dry run must be a POST to ``test-run/``
  and the live fire a POST to ``run-now/``, and a client that answered a write
  with GET would satisfy a per-verb seam while being wrong on the wire;
* the body is sent **verbatim** with ``Content-Type: application/json``, because
  the store validates it — a client that filtered an unknown key or completed a
  trigger could only disagree with it;
* both identifiers are percent-encoded as **one** path segment each, so a
  ``chat:``-style seat id reaches its own routines;
* a refusal arrives as an error that *carries its status* — an exit class is
  read off ``exc.status``, never off an error string — and its message quotes
  neither the token nor the whole response body, while *does* carry the server's
  own sentence for a 400;
* ``DELETE`` is answered ``204 No Content``, so the bodyless success must be
  accepted while a 404 still raises. A client that parsed the body unconditionally
  would report "could not delete" for a delete that happened.

Transport-only: no Django, no store, no live service. The real backend is
exercised in ``tests/cli/test_routines_cli_subprocess.py``.
"""

from __future__ import annotations

import httpx
import pytest

from swarm.tui.client import (
    ROUTINES_PATH,
    SwarmApiError,
    SwarmApiStatusError,
    create_routine,
    delete_routine,
    fetch_routine,
    fetch_routines,
    patch_routine,
    routine_path,
    routine_run_now_path,
    routine_test_run_path,
    run_now_routine,
    routines_path,
    # ``test_run_routine`` keeps the endpoint's own ``test-run`` action name and
    # the owner's (``core.routines.test_run``). It is aliased here because pytest
    # collects any module-level name starting with ``test``: imported unaliased
    # into a ``test_*.py`` it would be collected as a test function and fail on a
    # missing fixture. Recorded rather than renamed, because a rename would hide
    # the endpoint it binds.
    test_run_routine as post_dry_run,
)

TOKEN = "fixture-token-not-a-real-key"

SEAT = "worker"
RID = "r-1"

ROW = {
    "object": "routine",
    "agent_id": SEAT,
    "id": RID,
    "name": "Nightly triage",
    "active": True,
    "pending_fill": False,
    "trigger": {"kind": "github_pr_merged", "owner_repo": "", "event": "merged", "actor": "anyone"},
    "history": [],
    "when_to_run": "When a PR merges in a GitHub repo…",
}

COLLECTION = {"object": "routine_list", "agent_id": SEAT, "routines": [ROW]}


_UNSET = object()


def _response(
    status: int = 200, payload: object = _UNSET, *, method: str = "GET"
) -> httpx.Response:
    """A real response: a 204 genuinely carries no body, everything else JSON.

    The sentinel matters. A ``payload=None`` default would make "no payload given"
    and "the server answered ``null``" the same value, and the second is a case
    the client is supposed to reject.
    """
    request = httpx.Request(method, "http://127.0.0.1:8000/")
    if status == 204:
        return httpx.Response(204, request=request)
    body = ROW if payload is _UNSET else payload
    return httpx.Response(status, json=body, request=request)


def _sender(*responses: httpx.Response):
    """A stub transport recording ``(url, method, body, headers)``.

    One seam for all four verbs, deliberately: the property that matters is the
    **method on the wire**, which a per-verb seam could hide.
    """
    queued = responses or (_response(),)
    calls: list[tuple[str, str, object, dict[str, str]]] = []

    def sender(
        url: str, method: str, body: dict, headers: dict[str, str]
    ) -> httpx.Response:
        calls.append((url, method, body, dict(headers)))
        return queued[min(len(calls) - 1, len(queued) - 1)]

    return calls, sender


# --- the paths ---------------------------------------------------------------


def test_the_collection_path_is_the_registered_one_with_a_trailing_slash():
    """`urls.py` names both spellings; only one is canonical. The no-slash twin
    exists for the SPA, and a client that picked the other one would silently
    break if the twin is retired."""
    assert ROUTINES_PATH == "/v1/agents/{agent_id}/routines/"
    assert routines_path(SEAT) == "/v1/agents/worker/routines/"
    assert routine_path(SEAT, RID) == "/v1/agents/worker/routines/r-1/"


def test_the_dry_run_and_the_live_fire_are_one_segment_apart_not_one_letter():
    """They differ in every way that matters to a script — one is side-effect
    free, one spends a turn — so the client must spell them as two names rather
    than composing one from the other."""
    assert routine_test_run_path(SEAT, RID) == "/v1/agents/worker/routines/r-1/test-run/"
    assert routine_run_now_path(SEAT, RID) == "/v1/agents/worker/routines/r-1/run-now/"


@pytest.mark.parametrize(
    ("agent_id", "routine_id", "expected"),
    [
        ("chat:row-7", "r-1", "http://origin.test/v1/agents/chat%3Arow-7/routines/r-1/"),
        ("worker", "a/b", "http://origin.test/v1/agents/worker/routines/a%2Fb/"),
        ("worker", "r 1", "http://origin.test/v1/agents/worker/routines/r%201/"),
    ],
)
def test_both_identifiers_are_one_encoded_path_segment_each(
    agent_id, routine_id, expected
):
    """Without encoding a colon is read as a port by some servers and a slash
    addresses a different resource entirely. Asserted on the requested URL,
    because the helpers alone cannot prove the URL they feed was the one sent."""
    calls, sender = _sender()
    fetch_routine(agent_id, routine_id, base_url="http://origin.test", sender=sender)
    assert calls[0][0] == expected


# --- the read ----------------------------------------------------------------


def test_the_list_returns_the_collection_wrapper_unchanged():
    """Not a bare array: the endpoint publishes ``object``/``agent_id``/``routines``
    and per-row ``when_to_run``. Dropping the wrapper would be a second schema."""
    calls, sender = _sender(_response(payload=COLLECTION))
    payload = fetch_routines(SEAT, base_url="http://origin.test", token=TOKEN, sender=sender)
    assert payload == COLLECTION
    assert calls[0][0] == "http://origin.test/v1/agents/worker/routines/"
    assert calls[0][1] == "GET"


def test_the_read_returns_the_row_unchanged():
    calls, sender = _sender()
    payload = fetch_routine(SEAT, RID, base_url="http://origin.test", token=TOKEN, sender=sender)
    assert payload == ROW
    assert calls[0][0] == "http://origin.test/v1/agents/worker/routines/r-1/"


def test_every_operation_sends_the_shared_bearer_and_accept_headers():
    """One auth path: the same ``Accept``, the same bearer, the same origin
    resolution as the rest of the module."""
    for call in (
        lambda s: fetch_routines(SEAT, base_url="http://origin.test", token=TOKEN, sender=s),
        lambda s: fetch_routine(SEAT, RID, base_url="http://origin.test", token=TOKEN, sender=s),
        lambda s: create_routine(SEAT, {"name": "n"}, base_url="http://origin.test", token=TOKEN, sender=s),
        lambda s: patch_routine(SEAT, RID, {"active": False}, base_url="http://origin.test", token=TOKEN, sender=s),
        lambda s: post_dry_run(SEAT, RID, base_url="http://origin.test", token=TOKEN, sender=s),
        lambda s: run_now_routine(SEAT, RID, base_url="http://origin.test", token=TOKEN, sender=s),
    ):
        calls, sender = _sender()
        call(sender)
        assert calls[0][3]["Accept"] == "application/json", calls[0][0]
        assert calls[0][3]["Authorization"] == f"Bearer {TOKEN}", calls[0][0]


def test_the_origin_follows_the_documented_precedence(monkeypatch):
    """`--base-url`, then SWARM_API_BASE, then the loopback default."""
    monkeypatch.delenv("SWARM_API_BASE", raising=False)
    calls, sender = _sender()
    fetch_routines(SEAT, sender=sender)
    assert calls[0][0].startswith("http://127.0.0.1:8000/")

    monkeypatch.setenv("SWARM_API_BASE", "http://from-env.test")
    calls, sender = _sender()
    fetch_routines(SEAT, sender=sender)
    assert calls[0][0] == "http://from-env.test/v1/agents/worker/routines/"


def test_no_token_means_no_authorization_header():
    """A read with no credential sends none — it does not invent an empty bearer."""
    calls, sender = _sender()
    fetch_routines(SEAT, base_url="http://origin.test", sender=sender)
    assert "Authorization" not in calls[0][3]


# --- the writes --------------------------------------------------------------


@pytest.mark.parametrize(
    ("operation", "method", "expected_path"),
    [
        (lambda s: create_routine(SEAT, {"name": "n"}, sender=s), "POST", "/v1/agents/worker/routines/"),
        (lambda s: patch_routine(SEAT, RID, {"active": False}, sender=s), "PATCH", "/v1/agents/worker/routines/r-1/"),
        (lambda s: post_dry_run(SEAT, RID, sender=s), "POST", "/v1/agents/worker/routines/r-1/test-run/"),
        (lambda s: run_now_routine(SEAT, RID, sender=s), "POST", "/v1/agents/worker/routines/r-1/run-now/"),
    ],
)
def test_the_method_reaches_the_wire(operation, method, expected_path):
    """The verb is the contract. A client that answered a write with GET, or sent
    the dry run to ``run-now/``, would spend a real turn on a preview."""
    calls, sender = _sender()
    operation(sender)
    assert calls[0][1] == method
    assert calls[0][0].endswith(expected_path)


def test_the_write_body_is_sent_verbatim_and_declares_json():
    """No filtering and no pre-validation: the store owns the trigger grammar and
    the field whitelist, and a client that dropped an unknown key could only
    disagree with it."""
    calls, sender = _sender()
    body = {
        "name": "Sweep",
        "trigger": {"kind": "interval", "every_seconds": 900},
        "allow_duplicate": True,
    }
    create_routine(SEAT, body, base_url="http://origin.test", token=TOKEN, sender=sender)
    assert calls[0][2] == body
    assert calls[0][3]["Content-Type"] == "application/json"


def test_a_bodyless_verb_sends_an_empty_object_not_none():
    """``POST .../test-run/`` and ``POST .../run-now/`` take no fields. An empty
    object is what the endpoint expects; ``None`` would be a different request."""
    for operation in (post_dry_run, run_now_routine):
        calls, sender = _sender()
        operation(SEAT, RID, base_url="http://origin.test", sender=sender)
        assert calls[0][2] == {}


def test_the_patch_returns_the_row_as_stored_after_the_merge():
    """The endpoint's answer, not an echo of what was asked for — which is what
    makes ``update`` then ``show`` a real round trip."""
    merged = {**ROW, "name": "Renamed"}
    calls, sender = _sender(_response(payload=merged))
    payload = patch_routine(SEAT, RID, {"name": "Renamed"}, base_url="http://origin.test", sender=sender)
    assert payload == merged
    assert payload["name"] == "Renamed"


# --- the delete --------------------------------------------------------------


def test_a_bodyless_204_delete_is_accepted_and_returns_none():
    """``AgentRoutineDetailAPIView.delete`` answers ``204 No Content``. Parsing it
    as JSON would report a failure for a delete that happened."""
    calls, sender = _sender(_response(204, method="DELETE"))
    assert delete_routine(SEAT, RID, base_url="http://origin.test", token=TOKEN, sender=sender) is None
    assert calls[0][1] == "DELETE"
    assert calls[0][0].endswith("/v1/agents/worker/routines/r-1/")


def test_a_delete_that_was_refused_raises_rather_than_reporting_success():
    """"already gone" and "never existed" are different answers, and a delete
    that quietly succeeded on nothing would be the second reported as the first."""
    calls, sender = _sender(_response(404, {"error": "Routine not found."}, method="DELETE"))
    with pytest.raises(SwarmApiStatusError) as caught:
        delete_routine(SEAT, RID, base_url="http://origin.test", sender=sender)
    assert caught.value.status == 404
    assert "Routine not found." in str(caught.value)


# --- refusals ----------------------------------------------------------------


@pytest.mark.parametrize("status", [400, 404, 409, 500])
def test_a_refusal_carries_its_status_so_an_exit_class_can_be_read_off_it(status):
    """The status is the part an unattended caller needs. Matching on an error
    *string* is the one thing an error message must never be asked to do."""
    for operation in (
        lambda s: fetch_routine(SEAT, RID, sender=s),
        lambda s: create_routine(SEAT, {"name": "n"}, sender=s),
        lambda s: patch_routine(SEAT, RID, {"active": True}, sender=s),
        lambda s: post_dry_run(SEAT, RID, sender=s),
        lambda s: delete_routine(SEAT, RID, sender=s),
    ):
        calls, sender = _sender(_response(status, {"error": "no"}))
        with pytest.raises(SwarmApiStatusError) as caught:
            operation(sender)
        assert caught.value.status == status


@pytest.mark.parametrize("status", [401, 403])
def test_an_auth_failure_names_the_cause_and_never_the_credential(status):
    """No token sent and a token refused are different problems with different
    fixes, so they are told apart — using the env-var *names* only."""
    calls, sender = _sender(_response(status, {"detail": "Invalid API Key."}))
    with pytest.raises(SwarmApiStatusError) as caught:
        fetch_routines(SEAT, base_url="http://origin.test", token=TOKEN, sender=sender)
    message = str(caught.value)
    assert caught.value.status == status
    assert "API_AUTH_TOKEN" in message
    assert TOKEN not in message
    # The credential *was* sent, so this must be the "rejected" wording.
    assert "not accepted" in message

    calls, sender = _sender(_response(status, {"detail": "Invalid API Key."}))
    with pytest.raises(SwarmApiStatusError) as caught:
        fetch_routines(SEAT, base_url="http://origin.test", sender=sender)
    assert "sets no API_AUTH_TOKEN" in str(caught.value)


def test_a_refusal_carries_the_servers_own_sentence_but_not_the_whole_body():
    """The store answers ``{"error": "<which field was refused>"}``. An unattended
    caller can act on that sentence and not on a bare status — but quoting the
    whole body would put an instruction and a memory document into a transcript."""
    calls, sender = _sender(
        _response(
            400,
            {
                "error": "Cannot enable while fill-ins remain: owner_repo.",
                "instruction": "an operator's private instruction",
            },
        )
    )
    with pytest.raises(SwarmApiStatusError) as caught:
        patch_routine(SEAT, RID, {"active": True}, base_url="http://origin.test", sender=sender)
    message = str(caught.value)
    assert "Cannot enable while fill-ins remain: owner_repo." in message
    assert "an operator's private instruction" not in message


def test_an_echoed_refusal_stays_one_line():
    """A CLI diagnostic is not a transcript. A multi-line server message would be
    split across a caller's log lines for no gain."""
    calls, sender = _sender(
        _response(400, {"error": "line one\nline two\nline three " + "x" * 900})
    )
    with pytest.raises(SwarmApiStatusError) as caught:
        create_routine(SEAT, {"name": "n"}, base_url="http://origin.test", sender=sender)
    assert "\n" not in str(caught.value)
    assert len(str(caught.value)) < 700


def test_a_non_json_answer_is_not_treated_as_a_payload():
    """A login page or a proxy's HTML error body is not a routine list. Failing
    loudly is what stops a caller parsing a string."""
    calls, sender = _sender(
        httpx.Response(
            200,
            text="<html>login</html>",
            request=httpx.Request("GET", "http://127.0.0.1:8000/"),
        )
    )
    with pytest.raises(SwarmApiError):
        fetch_routines(SEAT, base_url="http://origin.test", sender=sender)


def test_inline_credentials_in_the_origin_never_reach_a_message():
    """``--base-url`` may legitimately carry ``user:pass@``, and every message
    quotes the origin back so an operator can see which server answered."""
    calls, sender = _sender(_response(500, {"error": "boom"}))
    with pytest.raises(SwarmApiStatusError) as caught:
        fetch_routines(SEAT, base_url="http://user:hunter2@origin.test", sender=sender)
    assert "hunter2" not in str(caught.value)
    assert "user" not in str(caught.value).split("origin.test")[0]


def test_a_transport_failure_names_the_origin_and_how_to_point_elsewhere():
    calls = 0

    def sender(url, method, body, headers):
        nonlocal calls
        calls += 1
        raise httpx.ConnectError("connection refused")

    with pytest.raises(SwarmApiError) as caught:
        fetch_routines(SEAT, base_url="http://origin.test", sender=sender)
    assert "SWARM_API_BASE" in str(caught.value)
    assert "origin.test" in str(caught.value)

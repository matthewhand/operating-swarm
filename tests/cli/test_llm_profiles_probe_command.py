"""``os-cli llm-profiles test`` — the unattended write side of the stored verdict.

``llm-profiles list`` reads what ``POST /v1/llm-profiles/test/`` wrote, so the
parity leg was half-delivered until this verb existed: an operator could read
the answer but not cause it. This file pins the half that was missing.

What is proved here, and what each shape can honestly claim:

* **The exit class is the load-bearing part.** A failed probe answers HTTP 200
  with ``ok: false``, so it is not a refusal. Collapsing it into ``4`` would
  make "the swarm-api is broken" and "this provider key is wrong"
  indistinguishable at the exit status — the exact failure automation cannot
  recover from. It is ``6``.
* **The id is all that travels.** The request body is ``{"profile_id": ...}``
  and nothing else: no base URL, no credential, no model. The server resolves
  the stored record itself, which is what makes the CLI and the Settings row
  button run identical code against identical inputs.
* **Persistence is a separate fact from success.** The payload publishes
  ``health_persisted``; a check that passed but was not stored must not read
  as remembered.
* **The health identity is the endpoint + the credential *reference* + the
  model.** Changing any one of those must stop the old verdict reading as
  current, and an unknown or stale verdict must stay *neutral* — never a
  failure, and never the previous verdict's state.
* **Round trip over the same owner.** In the subprocess section the child
  process checks the connection and then lists it, against a payload produced
  by the **real** endpoint over the **real** store, so "it persisted" is read
  back through the same reader the WebUI uses rather than asserted against a
  constant.

Limits, stated here so nothing above over-claims:

* the provider's HTTP call is **stubbed** in every test. What is proven is the
  CLI, the transport, the request body, the server's resolution, the write and
  the read-back — never that a real provider answered;
* the transport hop is a **disposable loopback fixture** on an ephemeral port,
  bound and torn down by the test. It is not a deployed service, and no review
  instance is contacted;
* no live deployment, no paid model call, no credential is used or printed
  anywhere in this file. The only bearer is the literal fixture value
  ``fixture-token-not-a-secret``.
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest
from rest_framework.test import APIClient
from typer.testing import CliRunner

from swarm.cli import llm_profiles as module
from swarm.core import llm_task_routing as routing
from swarm.core.llm_profile_probe import (
    configuration_fingerprint,
    resolve_profile_health,
)
from swarm.core.remotes import HttpResult
from swarm.core.swarm_cli import app
from swarm.tui.client import (
    LLM_PROFILE_PROBE_PATH,
    SwarmApiError,
    SwarmApiStatusError,
    probe_llm_profile,
)

runner = CliRunner()

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC = REPO_ROOT / "src"

TOKEN = "fixture-token-not-a-secret"

CONNECTION = {
    "provider": "acme",
    "model": "acme-model",
    "base_url": "https://provider.example.test/v1",
    "api_key": "${ACME_API_KEY}",
}

CHECKED_AT = 1758000000000


def _probe_payload(
    *,
    ok: bool = True,
    state: str = "ok",
    error_class: str = "",
    hint: str = "",
    health_persisted: bool | None = True,
    checked_at: int = CHECKED_AT,
) -> dict:
    """One probe answer in the endpoint's own shape (``_result``'s keys)."""
    payload: dict = {
        "object": "llm_profile_probe",
        "ok": ok,
        "latency_ms": 12,
        "error_class": error_class or None,
        "hint": hint,
        "state": state,
        "action": "test",
        "checked_at": checked_at,
        "broken": state == "error",
    }
    if health_persisted is not None:
        payload["health_persisted"] = health_persisted
    return payload


@pytest.fixture
def served(monkeypatch):
    """Answer ``test`` from a fixed payload, or with a fixed failure."""
    calls: list[dict] = []

    def install(payload=None, error=None):
        def fake_probe(profile_id, **kwargs):
            calls.append({"profile_id": profile_id, **kwargs})
            if error is not None:
                raise error
            return payload if payload is not None else _probe_payload()

        monkeypatch.setattr(module, "probe_llm_profile", fake_probe)
        return calls

    return install


def _run(args: list[str], **kwargs):
    return runner.invoke(app, ["llm-profiles", "test", *args], **kwargs)


# --- registration: the dispatcher, not a grep -------------------------------


def test_the_probe_verb_is_registered_on_the_resource_group():
    """The falsifier for "I added a function somewhere".

    Read off the real top-level dispatcher, because a command that is defined
    but never registered is the exact way a lane reports parity it does not
    have.
    """
    result = runner.invoke(app, ["--help"])
    assert result.exit_code == 0
    assert "llm-profiles" in result.stdout

    group = runner.invoke(app, ["llm-profiles", "--help"])
    assert group.exit_code == 0, group.stderr
    assert "list" in group.stdout
    assert "test" in group.stdout


def test_the_group_does_not_also_register_a_second_spelling_of_the_probe():
    """One verb, not ``probe`` as well.

    Two names for one request is two contracts, and a script would have to guess
    which one the exit classes belong to.
    """
    group = runner.invoke(app, ["llm-profiles", "--help"])
    body = group.stdout
    assert "probe  " not in body
    assert "check  " not in body


# --- exit classes ----------------------------------------------------------


def test_a_passed_check_exits_zero(served):
    served()
    result = _run(["acme", "--json", "--no-input"])
    assert result.exit_code == 0, result.stderr
    assert result.stderr == ""


def test_a_failed_check_is_its_own_class_and_not_a_refusal(served):
    """The falsifier this command exists for.

    Before: a failed probe could only ever be reported as exit 0 (a lie) or as
    exit 4 (a different lie — "the server refused", when the server measured
    the connection and answered).
    """
    served(_probe_payload(ok=False, state="error", error_class="auth", hint="check key"))
    result = _run(["acme", "--json", "--no-input"])
    assert result.exit_code == module.EXIT_NOT_SUCCEEDED
    assert result.exit_code == 6
    assert result.exit_code != module.EXIT_REJECTED


def test_a_failed_check_still_prints_the_measurement_it_got(served):
    """Exit status alone loses the answer.

    Throwing the payload away to print a code would leave the caller with "6"
    and nothing about *why*. The measurement is the result of the command, so
    stdout carries it even on the nonzero exit.
    """
    payload = _probe_payload(
        ok=False, state="error", error_class="auth", hint="check key"
    )
    served(payload)
    result = _run(["acme", "--json", "--no-input"])
    assert result.exit_code == module.EXIT_NOT_SUCCEEDED
    assert json.loads(result.stdout) == payload


def test_a_reachable_but_model_missing_connection_still_passes(served):
    """``warn`` is not a failure.

    ``llm_profile_probe._result`` sets ``ok: True`` for
    ``ERROR_MODEL_MISSING``: the host answered, so the *connection* is fine and
    the verdict is ``warn``. A CLI that exited 6 here would report a working
    connection as broken.
    """
    served(_probe_payload(ok=True, state="warn", error_class="model_missing"))
    result = _run(["acme", "--json", "--no-input"])
    assert result.exit_code == 0, result.stderr
    assert json.loads(result.stdout)["state"] == "warn"


def test_an_answer_the_server_did_not_label_is_not_a_pass(served):
    """Absent ``ok`` is unknown, and unknown is not success.

    A script asking "is this healthy" and getting something unreadable must not
    be handed exit 0. This is the whole reason the class exists, so it is
    pinned rather than assumed.
    """
    served({"object": "llm_profile_probe", "state": "ok"})
    result = _run(["acme", "--json", "--no-input"])
    assert result.exit_code == module.EXIT_NOT_SUCCEEDED


def test_an_unknown_profile_is_a_refusal_not_a_failed_check(served):
    """404 is the server declining the request — exit 4.

    The endpoint answers a profile it does not have with 404 and a
    ``code: unknown_profile`` body. Nothing was measured, so 6 would be wrong:
    there is no measurement to report.
    """
    served(
        error=SwarmApiStatusError(
            "API error 404 at http://127.0.0.1:8000/v1/llm-profiles/test/ — "
            "server said: No such LLM profile.",
            status=404,
        )
    )
    result = _run(["nope", "--json", "--no-input"])
    assert result.exit_code == module.EXIT_REJECTED
    assert result.exit_code == 4
    assert "No such LLM profile." in result.stderr
    assert result.stdout == ""


@pytest.mark.parametrize(
    ("status", "expected"),
    [(401, module.EXIT_AUTH), (403, module.EXIT_AUTH), (400, module.EXIT_REJECTED), (503, module.EXIT_UNAVAILABLE)],
)
def test_a_refusal_is_mapped_off_the_status_not_off_the_text(served, status, expected):
    served(error=SwarmApiStatusError(f"API error {status} at x", status=status))
    result = _run(["acme", "--json", "--no-input"])
    assert result.exit_code == expected
    assert result.stdout == ""


def test_no_credentials_is_its_own_class_and_not_a_rejection(served):
    """The exit class comes off the status; the wording belongs to the client.

    Only the class is asserted here, because the sentence that names
    ``API_AUTH_TOKEN`` is produced by ``swarm.tui.client`` and is pinned in the
    client tests and end-to-end in ``test_a_child_with_no_credentials_exits_three``.
    Asserting the stub's own wording here would have tested my stub.
    """
    served(error=SwarmApiStatusError("API auth required (401) at x", status=401))
    result = _run(["acme", "--json", "--no-input"])
    assert result.exit_code == module.EXIT_AUTH
    assert result.exit_code == 3
    assert result.stdout == ""
    assert "exit 3: auth" in result.stderr


def test_an_unreachable_server_is_unavailable_not_rejected(served):
    served(error=SwarmApiError("API unreachable at http://127.0.0.1:1/: [Errno 111]"))
    result = _run(["acme", "--json", "--no-input"])
    assert result.exit_code == module.EXIT_UNAVAILABLE


# --- malformed input, and never reading stdin ------------------------------


def test_the_id_is_required():
    result = _run(["--json", "--no-input"])
    assert result.exit_code == module.EXIT_USAGE
    assert result.exit_code == 2


def test_an_empty_id_is_a_usage_error_before_any_request(served):
    """A defect this test found, and the falsifier for the fix.

    Measured on the command before the guard: ``llm-profiles test ""`` made a
    request with ``profile_id: ""``. The endpoint reads that as *no stored id*,
    takes its unsaved branch, probes nothing that was configured and answers
    **HTTP 200** with ``ok: false, error_class: invalid, "base URL is
    required"`` — so a blank argument surfaced as exit 6 blaming the operator's
    connection for a base URL they never sent. It must be refused as usage,
    with no request at all.
    """
    calls = served()
    result = _run(["", "--json", "--no-input"])
    assert result.exit_code == module.EXIT_USAGE
    assert result.exit_code == 2
    assert calls == [], "no request may be made for a command line that is wrong"
    assert "PROFILE_ID is empty" in result.stderr
    # And it must not borrow the *server's* wording for a client-side problem.
    assert "base URL is required" not in result.stderr


def test_a_whitespace_only_id_is_refused_the_same_way(served):
    """A blank id that survived ``.strip()`` would be the same bug again."""
    calls = served()
    result = _run(["   ", "--json", "--no-input"])
    assert result.exit_code == module.EXIT_USAGE
    assert calls == []


def test_an_unknown_flag_is_refused_rather_than_ignored(served):
    """A typo must fail loudly.

    Silently dropping an unrecognised flag is how a script ends up believing it
    asked for something it did not.
    """
    calls = served()
    result = _run(["acme", "--jsno", "--no-input"])
    assert result.exit_code == module.EXIT_USAGE
    assert calls == []


def test_stdin_is_never_read_even_when_it_is_open_and_full_of_junk(served):
    served()
    result = _run(["acme", "--json", "--no-input"], input='{"profile_id": "other"}\n')
    assert result.exit_code == 0, result.stderr
    assert result.exception is None


def test_the_base_url_option_defaults_to_empty_not_to_its_own_flag_name(served):
    """The regression that made every request address ``--base-url/v1/...``.

    ``typer.Option("--base-url", ...)`` with no explicit default sets the flag's
    own spelling as the default, which is truthy and therefore beats
    ``SWARM_API_BASE``. Kept as a test because it is invisible to every other
    assertion here: the stub never looks at the origin.
    """
    calls = served()
    _run(["acme", "--json", "--no-input"])
    assert calls[0]["base_url"] is None


# --- the request body carries the id and nothing else ----------------------


def test_only_the_record_id_travels(served):
    """No base URL, no credential, no model.

    The server resolves the stored record itself. A client that sent a
    connection instead would be measuring something the operator did not
    configure, and the persisted verdict would describe the wrong thing.
    """
    calls = served()
    _run(["acme", "--json", "--no-input"])
    assert calls[0]["profile_id"] == "acme"
    assert set(kwargs for kwargs in calls[0] if kwargs not in {"profile_id"}) == {
        "base_url",
        "timeout",
    }


def test_no_action_field_is_sent_so_the_server_owns_that_vocabulary(monkeypatch):
    """One spelling of "check this connection", and it is the server's.

    Only ``action: test`` persists a verdict. A client-sent ``action`` could ask
    for a ``list_models`` measurement that asserts nothing, or invent a third
    spelling. The key is simply absent.
    """
    seen: dict = {}

    def fake_post(url, body, headers):
        seen["body"] = body
        return httpx.Response(200, json=_probe_payload(), request=httpx.Request("POST", url))

    probe_llm_profile("acme", base_url="http://127.0.0.1:9", token="t", poster=fake_post)
    assert seen["body"] == {"profile_id": "acme"}
    assert "action" not in seen["body"]


# --- output contract -------------------------------------------------------


def test_json_is_the_server_payload_verbatim(served):
    payload = _probe_payload()
    served(payload)
    result = _run(["acme", "--json", "--no-input"])
    assert json.loads(result.stdout) == payload
    # Not a re-shape: every key the endpoint published is still there.
    assert set(json.loads(result.stdout)) == set(payload)


def test_human_output_says_whether_the_verdict_was_stored(served):
    """Persistence is a different fact from success and needs its own line.

    A reader who sees ``health_persisted: false`` and nothing else cannot tell
    whether the measurement above is real.
    """
    served(_probe_payload(health_persisted=False))
    result = _run(["acme", "--no-input"])
    assert result.exit_code == 0
    assert "remembered    no" in result.stdout
    assert "still real" in result.stdout


def test_human_output_reports_an_unknown_persistence_flag_as_unknown(served):
    """The third state is stated, not guessed either way.

    A server that stops publishing the flag must not be read as "not stored"
    (which would send the operator round the loop) or "stored" (which would let
    them trust a verdict that is not there).
    """
    served(_probe_payload(health_persisted=None))
    result = _run(["acme", "--no-input"])
    assert "remembered    unknown" in result.stdout


def test_human_output_reports_a_stored_verdict_as_remembered(served):
    served(_probe_payload(health_persisted=True))
    result = _run(["acme", "--no-input"])
    assert "remembered    yes" in result.stdout
    assert "llm-profiles list" in result.stdout


def test_the_human_table_reads_the_servers_vocabulary_without_renaming_it(served):
    served(_probe_payload(ok=False, state="error", error_class="auth", hint="check key"))
    result = _run(["acme", "--no-input"])
    assert "state         error" in result.stdout
    assert "auth" in result.stdout
    # The state names the server uses, never a synonym of this module's own.
    for invented in ("unhealthy", "failed", "broken_connection", "down"):
        assert invented not in result.stdout


def test_help_publishes_the_exit_classes_and_the_distinction_from_4(served):
    served()
    result = _run(["--help"])
    assert result.exit_code == 0
    for code in (0, 2, 3, 4, 5, 6):
        assert f"{code}  " in result.stdout
    assert "exit 6, not 4" in result.stdout


def test_the_agent_settings_help_does_not_advertise_a_class_it_cannot_return():
    """``6`` is ``test``'s. ``agent-settings`` cannot produce it.

    Its epilog is generated from the shared table, so adding 6 there would have
    printed an exit code no ``show``/``update`` run could ever yield. A
    documented code that never appears is worse than an undocumented one.
    """
    result = runner.invoke(app, ["agent-settings", "show", "--help"])
    assert result.exit_code == 0
    assert "  3  " in result.stdout
    assert "  6  " not in result.stdout


# --- the health identity: endpoint + credential REFERENCE + model -----------


def _record(**overrides) -> dict:
    record = dict(CONNECTION)
    record.update(overrides)
    return record


def test_the_health_identity_is_the_endpoint_the_credential_reference_and_the_model():
    """One digest, three inputs, and it is read off the *reference*.

    The credential's **name** is an input; its value is not in the record and
    must not be derivable from the digest, so a rotated secret does not read as
    a changed configuration.
    """
    baseline = configuration_fingerprint(_record())
    assert baseline == configuration_fingerprint(_record())
    # Same endpoint and reference, different model: a different question.
    assert configuration_fingerprint(_record(model="other-model")) != baseline
    # Same everything, different endpoint: a different host to reach.
    assert configuration_fingerprint(_record(base_url="https://other.example.test/v1")) != baseline
    # Same everything, different credential reference: a different secret to present.
    assert configuration_fingerprint(_record(api_key="${OTHER_API_KEY}")) != baseline


def test_a_rotated_credential_value_does_not_invalidate_the_verdict(monkeypatch):
    """The reference is the identity, on purpose.

    Rotating a secret at the same variable name changes nothing about *which*
    connection was probed, so a fresh verdict must not be told the
    configuration moved. This is also why the value cannot be hashed: the
    fingerprint is published in the payload.
    """
    monkeypatch.setenv("ACME_API_KEY", "fixture-secret-not-real")
    baseline = configuration_fingerprint(_record())
    monkeypatch.setenv("ACME_API_KEY", "a-different-fixture-secret")
    assert configuration_fingerprint(_record()) == baseline


def test_a_provider_label_or_a_chat_categorizer_flip_does_not_invalidate():
    """Neither reaches the probe.

    A fingerprint that fired on ``provider`` or ``model_type`` would teach the
    operator that "stale" means nothing.
    """
    baseline = configuration_fingerprint(_record())
    assert configuration_fingerprint(_record(provider="other")) == baseline
    assert configuration_fingerprint(_record(model_type="categorizer")) == baseline
    assert configuration_fingerprint(_record(enabled=False)) == baseline


def test_an_unknown_verdict_reads_neutral_and_never_as_the_previous_state():
    """No stored verdict means ``not_checked`` — not ``ok``, not ``error``.

    An empty state and a failed state must never be confused: one means nobody
    has asked, the other means somebody asked and it failed.
    """
    assert resolve_profile_health(_record()) == {"state": "not_checked"}


def test_a_hand_written_verdict_is_dropped_rather_than_honoured():
    """Only a well-formed, fingerprinted verdict is read.

    ``resolve_profile_health`` must not raise or propagate nonsense from a
    truncated or hand-edited record: it runs while the whole list is being
    built, so a bad verdict may degrade one row's wording and nothing more.
    """
    broken = _record(
        probe_health={"status": "ok", "checked_at": 0, "reason": "", "fingerprint": ""}
    )
    assert resolve_profile_health(broken)["state"] == "not_checked"

    bogus_state = _record(
        probe_health={
            "status": "excellent",
            "checked_at": CHECKED_AT,
            "reason": "",
            "fingerprint": configuration_fingerprint(_record()),
        }
    )
    assert resolve_profile_health(bogus_state)["state"] == "not_checked"


def test_a_verdict_for_a_different_identity_is_stale_and_carries_no_reason():
    """Stale is neutral, and repeats no fault.

    The stored ``reason`` described a configuration that no longer exists, so
    attaching it to the current one would accuse the wrong thing. And stale is
    not ``error`` — it is the absence of a current answer.
    """
    record = _record(
        probe_health={
            "status": "error",
            "checked_at": CHECKED_AT,
            "reason": "auth",
            "fingerprint": "sha256:0000",
        }
    )
    health = resolve_profile_health(record)
    assert health["state"] == "stale"
    assert health.get("reason") in (None, "")
    assert health.get("broken") in (None, False)


# --- the client transport --------------------------------------------------


def test_the_client_posts_to_the_registered_route_with_the_shared_bearer():
    seen: dict = {}

    def fake_post(url, body, headers):
        seen["url"] = url
        seen["body"] = body
        seen["headers"] = dict(headers)
        return httpx.Response(200, json=_probe_payload(), request=httpx.Request("POST", url))

    out = probe_llm_profile(
        "acme", base_url="http://127.0.0.1:8123", token="t", poster=fake_post
    )
    assert seen["url"] == f"http://127.0.0.1:8123{LLM_PROFILE_PROBE_PATH}"
    assert seen["body"] == {"profile_id": "acme"}
    assert seen["headers"]["Authorization"] == "Bearer t"
    assert seen["headers"]["Content-Type"] == "application/json"
    assert out["object"] == "llm_profile_probe"


def test_the_client_rejects_a_non_object_answer():
    """A list where an object belongs is not an answer.

    It would silently satisfy ``payload.get("ok") is True`` … no: it would
    satisfy nothing, and the CLI would then report the run as not succeeded.
    The refusal is here so the cause is named.
    """
    def fake_post(url, body, headers):
        return httpx.Response(200, json=[1, 2], request=httpx.Request("POST", url))

    with pytest.raises(SwarmApiError):
        probe_llm_profile("acme", base_url="http://h", token="t", poster=fake_post)


def test_a_refusal_keeps_the_servers_own_sentence():
    """A bare status code is not actionable.

    The endpoint answers a refusal with ``{"error": ...}`` naming what it
    refused; an unattended caller needs that sentence. The endpoint's separate
    ``code`` field is *not* surfaced — ``_server_excerpt`` reads only the keys
    an API uses for prose — so the assertion is on the sentence, not the code.
    """
    def fake_post(url, body, headers):
        return httpx.Response(
            404,
            json={"error": "LLM profile 'nope' is not configured.", "code": "unknown_profile"},
            request=httpx.Request("POST", url),
        )

    with pytest.raises(SwarmApiStatusError) as caught:
        probe_llm_profile("nope", base_url="http://h", token="t", poster=fake_post)
    assert caught.value.status == 404
    assert "LLM profile 'nope' is not configured." in str(caught.value)


def test_inline_credentials_in_the_origin_never_reach_a_message():
    """The credential-stripping guard, on the POST path too.

    ``--base-url`` may carry ``user:pass@``, and every message in this module
    quotes the origin back. A failure here would print it to stderr and into any
    transcript pasted from it.
    """
    def fake_post(url, body, headers):
        return httpx.Response(500, json={}, request=httpx.Request("POST", url))

    with pytest.raises(SwarmApiStatusError) as caught:
        probe_llm_profile(
            "acme",
            base_url="http://operator:hunter2@127.0.0.1:8123",
            token="t",
            poster=fake_post,
        )
    assert "hunter2" not in str(caught.value)


def test_a_transport_failure_names_the_origin_and_the_env_var_not_the_token():
    secret = "fixture-bearer-not-a-secret"

    def fake_post(url, body, headers):
        raise httpx.ConnectError("[Errno 111] Connection refused")

    with pytest.raises(SwarmApiError) as caught:
        probe_llm_profile("acme", base_url="http://127.0.0.1:1", token=secret, poster=fake_post)
    message = str(caught.value)
    assert "SWARM_API_BASE" in message
    assert "/v1/llm-profiles/test/" in message
    assert secret not in message
    assert "Bearer" not in message


# --- real subprocess, real backend, real store -----------------------------


@pytest.fixture(autouse=True)
def _disable_api_auth(settings):
    """The in-process calls go through DRF's test client.

    A host ``.env`` carrying a real ``API_AUTH_TOKEN`` would flip
    ``ENABLE_API_AUTH`` on and 403 them; the CLI's own authentication is
    exercised against the fixture origin instead, where the refusal is
    deliberate.
    """
    settings.ENABLE_API_AUTH = False


@pytest.fixture
def config_path(tmp_path: Path) -> Path:
    path = tmp_path / "operator" / "swarm_config.json"
    routing.persist_named_llm_profile(
        profile_id="acme", spec=dict(CONNECTION), config_path=path
    )
    return path


@pytest.fixture(autouse=True)
def _config_from_disk(config_path: Path):
    """Point every reader *and* writer at this test's file.

    A real ``load_raw_config`` would resolve the operator's own
    ``~/.config/swarm/swarm_config.json``: reading it would make the test assert
    on somebody's machine, writing it would be worse.
    """

    def _load(_config_path=None):
        return json.loads(config_path.read_text(encoding="utf-8")), config_path

    with patch("swarm.core.remotes.load_raw_config", side_effect=_load):
        yield config_path


def _provider_answers(status=200, body=None):
    return HttpResult(
        status=status,
        body=body,
        text="",
        error="",
        url="https://provider.example.test/v1/models",
        latency_ms=9,
    )


def _check_via_the_real_view(provider_status: int = 200) -> dict:
    """POST the real endpoint. Returns its answer, and writes the verdict."""
    with patch(
        "swarm.core.llm_profile_probe.http_json",
        return_value=_provider_answers(
            status=provider_status,
            body={"data": [{"id": "acme-model"}]} if provider_status == 200 else None,
        ),
    ):
        response = APIClient().post("/v1/llm-profiles/test/", {"profile_id": "acme"}, format="json")
    assert response.status_code in (200, 404), response.content
    return response.json()


def _published_payload() -> dict:
    """What the real ``GET /v1/llm-profiles/`` publishes, right now."""
    response = APIClient().get("/v1/llm-profiles/")
    assert response.status_code == 200, response.content
    return response.json()


def _row(payload: dict, profile_id: str = "acme") -> dict:
    rows = [
        row
        for key in ("profiles", "disabled_profiles")
        for row in payload.get(key) or []
        if isinstance(row, dict) and row.get("id") == profile_id
    ]
    assert rows, f"no row for {profile_id}"
    return rows[0]


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _send(self, status: int, payload: object) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802 — BaseHTTPRequestHandler's spelling
        self.server.requests.append(  # type: ignore[attr-defined]
            {"method": "GET", "path": self.path, "authorization": self.headers.get("Authorization")}
        )
        if self._refused():
            return
        self._send(self.server.status, self.server.payload)  # type: ignore[attr-defined]

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        self.server.requests.append(  # type: ignore[attr-defined]
            {
                "method": "POST",
                "path": self.path,
                "authorization": self.headers.get("Authorization"),
                "body": json.loads(raw or b"{}"),
            }
        )
        if self._refused():
            return
        self._send(self.server.status, self.server.payload)  # type: ignore[attr-defined]

    def _refused(self) -> bool:
        required = self.server.token  # type: ignore[attr-defined]
        if required and self.headers.get("Authorization") != f"Bearer {required}":
            self._send(401, {"error": "API auth required"})
            return True
        return False

    def log_message(self, *args):
        pass


@contextmanager
def _serving(payload: object, *, status: int = 200, token: str | None = TOKEN):
    """A throwaway HTTP origin on an ephemeral loopback port."""
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    server.payload = payload  # type: ignore[attr-defined]
    server.status = status  # type: ignore[attr-defined]
    server.token = token  # type: ignore[attr-defined]
    server.requests = []  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address[0], server.server_address[1]
    try:
        yield f"http://{host}:{port}", server.requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=10)


def _closed_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _run_cli(args: list[str], *, home: Path, env_extra: dict[str, str]):
    """The real entrypoint as a child process: stdin closed, no TTY."""
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home),
        **__import__("tests.helpers.swarm_subprocess", fromlist=["windows_swarm_paths"]).windows_swarm_paths(home),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "SWARM_SKIP_DOTENV": "1",
        "PYTHONPATH": str(SRC),
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUTF8": "1",
        "NO_COLOR": "1",
        "TERM": "dumb",
        "COLUMNS": "100",
    }
    env.update(env_extra)
    return subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", *args],
        capture_output=True,
        timeout=120,
        stdin=subprocess.DEVNULL,
        cwd=str(REPO_ROOT),
        env=env,
        text=True,
        encoding="utf-8",
        errors="replace",
    )


@pytest.fixture
def child_home(tmp_path: Path) -> Path:
    home = tmp_path / "child-home"
    home.mkdir()
    return home


def test_the_real_child_checks_the_connection_and_the_record_remembers_it(
    config_path: Path, child_home: Path
):
    """The round trip a script actually performs.

    The verdict is written by the **real** endpoint over the **real** store, the
    child reads it back through ``list``, and the value it prints is compared
    with the record on disk — so a CLI that echoed a constant, or an endpoint
    that reported a verdict it did not write, both fail.
    """
    measured = _check_via_the_real_view()
    assert measured["ok"] is True
    assert measured["health_persisted"] is True
    assert measured["action"] == "test"
    assert TOKEN not in json.dumps(measured)

    persisted = json.loads(config_path.read_text(encoding="utf-8"))["llm"]["acme"]
    assert persisted["probe_health"]["status"] == "ok"

    # The child POSTs, then GETs. Both responses are the payloads the real views
    # produced in this process — the fixture replays them and computes nothing.
    with _serving(measured) as (probe_origin, probe_requests):
        wrote = _run_cli(
            ["llm-profiles", "test", "acme", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": probe_origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert wrote.returncode == 0, wrote.stderr
    assert wrote.stderr == ""
    assert json.loads(wrote.stdout) == measured
    assert [r["method"] for r in probe_requests] == ["POST"]
    assert probe_requests[0]["path"] == LLM_PROFILE_PROBE_PATH
    assert probe_requests[0]["body"] == {"profile_id": "acme"}
    assert probe_requests[0]["authorization"] == f"Bearer {TOKEN}"

    payload = _published_payload()
    assert _row(payload)["health"]["state"] == "ok"
    with _serving(payload) as (list_origin, list_requests):
        read = _run_cli(
            ["llm-profiles", "list", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": list_origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert read.returncode == 0, read.stderr
    assert json.loads(read.stdout) == payload
    assert _row(json.loads(read.stdout))["health"]["state"] == "ok"
    assert [r["path"] for r in list_requests] == ["/v1/llm-profiles/"]


def test_a_child_that_checked_and_the_record_it_wrote_agree_on_the_verdict(
    config_path: Path, child_home: Path
):
    """Two readers, one stored fact.

    ``os-cli`` and ``GET /v1/llm-profiles/`` are different code paths. They must
    not be able to disagree about what the stored verdict is, which is the
    interface-parity "shared behaviour" clause.
    """
    measured = _check_via_the_real_view()
    payload = _published_payload()
    with _serving(measured) as (origin, _requests):
        child = _run_cli(
            ["llm-profiles", "test", "acme", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert child.returncode == 0, child.stderr
    on_disk = json.loads(config_path.read_text(encoding="utf-8"))["llm"]["acme"]["probe_health"]
    assert child.stdout and json.loads(child.stdout)["checked_at"] > 0
    assert on_disk["status"] == _row(payload)["health"]["state"]
    assert on_disk["fingerprint"] == configuration_fingerprint(
        json.loads(config_path.read_text(encoding="utf-8"))["llm"]["acme"]
    )


def test_a_child_checking_an_unknown_profile_exits_four_and_prints_nothing(
    child_home: Path
):
    """The real 404 shape the endpoint returns, through the real child."""
    unknown = _check_unknown_via_the_real_view()
    assert unknown["code"] == "unknown_profile"
    with _serving(unknown, status=404) as (origin, _requests):
        result = _run_cli(
            ["llm-profiles", "test", "no-such-profile", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 4
    assert result.stdout == ""
    assert "not configured" in result.stderr
    assert TOKEN not in result.stderr


def _check_unknown_via_the_real_view() -> dict:
    response = APIClient().post(
        "/v1/llm-profiles/test/", {"profile_id": "no-such-profile"}, format="json"
    )
    assert response.status_code == 404, response.content
    return response.json()


def test_a_child_with_no_credentials_exits_three(child_home: Path):
    measured = _check_via_the_real_view()
    with _serving(measured) as (origin, _requests):
        result = _run_cli(
            ["llm-profiles", "test", "acme", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin},
        )
    assert result.returncode == 3
    assert result.stdout == ""
    assert "API_AUTH_TOKEN" in result.stderr
    assert TOKEN not in result.stderr


def test_a_child_whose_server_is_gone_exits_five(child_home: Path):
    port = _closed_port()
    result = _run_cli(
        ["llm-profiles", "test", "acme", "--json", "--no-input"],
        home=child_home,
        env_extra={"SWARM_API_BASE": f"http://127.0.0.1:{port}", "API_AUTH_TOKEN": TOKEN},
    )
    assert result.returncode == 5
    assert result.stdout == ""
    assert "SWARM_API_BASE" in result.stderr


def test_a_child_that_times_out_exits_five_and_names_no_credential(child_home: Path):
    """The bounded wait, from the ``--timeout`` flag through to the exit class.

    A hung server must not hang an unattended caller: the flag the contract
    requires has to reach the transport, and the failure has to be the
    ``unavailable`` class rather than a hang or a traceback.
    """

    class _Stalled(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):  # noqa: N802
            import time

            time.sleep(30)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), _Stalled)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address[0], server.server_address[1]
    try:
        result = _run_cli(
            ["llm-profiles", "test", "acme", "--json", "--no-input", "--timeout", "2"],
            home=child_home,
            env_extra={"SWARM_API_BASE": f"http://{host}:{port}", "API_AUTH_TOKEN": TOKEN},
        )
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=10)
    assert result.returncode == 5
    assert result.stdout == ""
    assert TOKEN not in result.stderr


def test_a_failed_provider_check_persists_an_error_verdict_the_reader_honours(
    config_path: Path, child_home: Path
):
    """The negative verdict is the interesting one.

    A check that fails must be *remembered as failed* — otherwise the next
    ``list`` would report ``not_checked``, which reads as "nobody has asked" and
    would send an operator round the loop forever.
    """
    measured = _check_via_the_real_view(provider_status=401)
    assert measured["ok"] is False
    assert measured["state"] == "error"
    assert measured["error_class"] == "auth"
    assert measured["health_persisted"] is True
    assert TOKEN not in json.dumps(measured)

    persisted = json.loads(config_path.read_text(encoding="utf-8"))["llm"]["acme"]
    assert persisted["probe_health"]["status"] == "error"
    assert persisted["probe_health"]["reason"] == "auth"

    payload = _published_payload()
    assert _row(payload)["health"]["state"] == "error"
    with _serving(measured) as (origin, _requests):
        child = _run_cli(
            ["llm-profiles", "test", "acme", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    # A failed check is a *measurement*, so it exits 6 with the answer intact.
    assert child.returncode == 6
    assert json.loads(child.stdout) == measured


def test_editing_the_endpoint_makes_the_stored_verdict_neutral_again(
    config_path: Path, child_home: Path
):
    """Changing the identity invalidates the verdict, and neutrally.

    This is the property that makes a stored verdict mean anything: it describes
    the configuration that was probed, so moving the endpoint retires it — to
    ``stale``, which is not a failure and repeats no fault.
    """
    _check_via_the_real_view()
    assert _row(_published_payload())["health"]["state"] == "ok"

    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={**CONNECTION, "base_url": "https://moved.example.test/v1"},
        config_path=config_path,
    )
    row = _row(_published_payload())
    assert row["health"]["state"] == "stale"
    assert row["health"].get("reason") in (None, "")

    with _serving(_published_payload()) as (origin, _requests):
        result = _run_cli(
            ["llm-profiles", "list", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 0, result.stderr
    health = _row(json.loads(result.stdout))["health"]
    assert health["state"] == "stale"
    assert health.get("reason") in (None, "")
    # And the reader says so in words, not only in a field.
    with _serving(_published_payload()) as (origin2, _r2):
        human = _run_cli(
            ["llm-profiles", "list", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin2, "API_AUTH_TOKEN": TOKEN},
        )
    assert "stale" in human.stdout
    assert "the connection changed after that check" in human.stdout
    assert "auth" not in human.stdout

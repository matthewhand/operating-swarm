"""A remote that answers a credential-less probe must say so in its health row.

A green Settings row means two different things today: "this instance is
reachable and ours" and "this instance serves anyone who can reach it". The
second was silent, so a permissive remote was indistinguishable from a correctly
locked-down one. The prober now names the second case — and only the second.

The trigger is the request this process actually made, so these cases drive the
real ``_check_health_once`` over a patched transport and assert on the headers
that went out, rather than on the note alone.
"""

from __future__ import annotations

from unittest.mock import patch

import pytest

from swarm.core import remotes
from swarm.core.remotes import HttpResult, RemoteSpec

UP_DETAIL_PREFIX = "tcp 1.0ms · http 200 on /health"


def _spec(**kwargs) -> RemoteSpec:
    spec = RemoteSpec(
        id="probe-target",
        title="Probe target",
        host_label="instance.invalid",
        kind="trueforge",
        base_url="http://instance.invalid:1",
    )
    for key, value in kwargs.items():
        setattr(spec, key, value)
    return spec


def _probe(spec: RemoteSpec, *, status: int = 200):
    """Run the real prober with the transport patched; return (result, sent headers)."""
    sent: list[dict] = []

    def _json(method, url, *, headers=None, body=None, timeout=None):
        sent.append(dict(headers or {}))
        return HttpResult(status=status, body={"ok": True}, url=url, latency_ms=1)

    with patch.object(remotes, "http_json", _json), patch.object(
        remotes, "_tcp_probe", lambda host, port, timeout: 1.0
    ):
        result = remotes._check_health_once(spec, timeout=1)
    return result, (sent[0] if sent else {})


def test_a_remote_that_answers_without_a_credential_says_so():
    result, headers = _probe(_spec())
    assert result.state == "UP"
    assert "Authorization" not in headers and "Cookie" not in headers
    assert result.detail.startswith(UP_DETAIL_PREFIX)
    assert "no credential" in result.detail


def test_an_unresolved_env_placeholder_is_not_a_credential():
    """The TrueForge shape: ``${TRUEFORGE_API_KEY}`` with the var unset.

    The placeholder is deliberately never sent, so the instance answered an
    anonymous request and the row has to say that rather than read as configured.
    """
    result, headers = _probe(_spec(api_key="${TRUEFORGE_API_KEY}"))
    assert "Authorization" not in headers
    assert "no credential" in result.detail


def test_a_resolved_key_suppresses_the_note_because_one_was_sent():
    result, headers = _probe(_spec(api_key="a-real-key"))
    assert headers.get("Authorization") == "Bearer a-real-key"
    assert result.detail == UP_DETAIL_PREFIX


def test_a_cookie_is_a_credential_too():
    result, headers = _probe(_spec(cookie="sid=abc"))
    assert headers.get("Cookie") == "sid=abc"
    assert result.detail == UP_DETAIL_PREFIX


@pytest.mark.parametrize("status", [401, 403, 500, None])
def test_the_note_never_appears_on_a_verdict_that_is_not_up(status):
    """Only the UP row claims anonymous access.

    A ``401`` already becomes the named env-var remediation in
    ``remote_impls/trueforge.py``; adding this clause there would compete with
    the message that tells the operator what to do about it.
    """
    result, _headers = _probe(_spec(), status=status)
    assert "no credential" not in result.detail


def test_a_refused_answer_keeps_its_own_remedy_untouched():
    """A refusal already names the env var to export; it must not also claim the
    instance served the request anonymously."""
    result, _headers = _probe(_spec(), status=401)
    assert result.state == "UP"
    assert "auth required" in result.detail
    assert "no credential" not in result.detail
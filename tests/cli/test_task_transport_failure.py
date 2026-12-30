"""A refused connection is a documented exit class, not a traceback (#2197/#2198).

`docs/cli.md` §3 publishes exit **5** as *"unavailable — the server could not
answer at all"*, and `swarm.tui.client._perform` was the one request helper that
let a transport error escape instead of raising `SwarmApiError`. Measured against
a closed port:

```console
$ os task --agent agy --prompt hi          # SWARM_API_BASE -> nothing listening
Traceback (most recent call last):
  ...
ConnectError: [Errno 111] Connection refused
exit=1
```

Every sibling binding already had this right — the plain-GET `_request` in the
same module wraps `httpx.HTTPError` — so `os preferences show` reported exit 5 for
the identical condition while `os task` crashed. The difference was the helper,
not the command.

What is asserted here, and why each is falsifiable:

* **both task paths** (stateless and `--durable`) land in class 5;
* **no traceback reaches the user**, in stdout or stderr;
* **the message names the origin and how to point the command elsewhere**, and
  never a credential — a transport error carries a URL, and a URL may legitimately
  carry `user:pass@`, so this asserts the stripping still happens on this path;
* **a `SwarmApiError` raised by a *handler* is untouched**, so this did not
  convert a real refusal into an unavailable one.

The refusal is raised by the real `httpx` exception type a refused connection
produces, so this exercises the exception, not a stand-in.
"""

from __future__ import annotations

import httpx
import pytest
import typer
from typer.testing import CliRunner

from swarm.cli import task as cli

runner = CliRunner()


def _app() -> typer.Typer:
    host = typer.Typer()
    cli.register(host)
    return host


def _refuse(*_args, **_kwargs):
    """What `httpx` raises when nothing is listening on the port."""
    raise httpx.ConnectError("[Errno 111] Connection refused")


@pytest.fixture
def refused_server(monkeypatch):
    """Break the socket, not the helper under test.

    Patched onto ``httpx.Client.request`` -- the lowest level that still runs the
    real ``_perform`` body, the real ``create_chat_completion``, and the real
    command. Patching `_perform` or the binding would replace the code being
    tested and the suite would pass against the defect it exists to catch; that
    is exactly what a first version of this file did, and it failed for that
    reason. Falsifier: revert the ``except httpx.HTTPError`` block in
    ``client._perform`` and these cases go red.
    """
    monkeypatch.setattr(httpx.Client, "request", _refuse)


@pytest.mark.parametrize(
    "argv",
    [
        ["--agent", "agy", "--prompt", "hi"],
        ["--agent", "agy", "--prompt", "hi", "--durable", "--session", "thread-1"],
    ],
    ids=["stateless", "durable"],
)
def test_an_unreachable_server_is_exit_five_not_a_crash(refused_server, argv):
    result = runner.invoke(_app(), [*argv, "--json"])
    assert result.exit_code == cli.EXIT_UNAVAILABLE, (
        f"the transport error escaped the command; exit was {result.exit_code}. "
        "A cron job cannot branch on a traceback, and exit 1 is the class for "
        "'the command's own work did not succeed', not for 'the server is down'."
    )
    combined = result.stdout + result.stderr
    assert "Traceback" not in combined
    assert "unreachable" in combined.lower()


def test_the_refusal_names_the_origin_and_how_to_redirect_it(refused_server, monkeypatch):
    """An operator has to be able to tell *which* server did not answer."""
    monkeypatch.setenv("SWARM_API_BASE", "http://192.0.2.10:8000")
    result = runner.invoke(_app(), ["--agent", "agy", "--prompt", "hi", "--json"])
    combined = result.stdout + result.stderr
    assert "192.0.2.10:8000" in combined, "the refusal must name the origin it tried"
    assert "SWARM_API_BASE" in combined, "and how to point the command elsewhere"


def test_credentials_in_the_base_url_are_stripped_from_a_transport_refusal(
    refused_server, monkeypatch
):
    """A refusal must not echo a credential the operator put in ``SWARM_API_BASE``.

    ``_display_url`` exists for exactly this and every message in the module goes
    through it. This asserts the guarantee survives the new wrapping path, which
    is the one way a message could acquire an un-stripped URL.
    """
    monkeypatch.setenv("SWARM_API_BASE", "http://operator:hunter2@192.0.2.10:8000")
    result = runner.invoke(_app(), ["--agent", "agy", "--prompt", "hi", "--json"])
    combined = result.stdout + result.stderr
    assert "hunter2" not in combined, "a transport refusal leaked a credential from the base URL"
    assert "operator:" not in combined
    assert "192.0.2.10:8000" in combined, "the host is still named; only the userinfo is dropped"


def test_a_real_refusal_is_still_a_refusal_and_not_relabelled_unavailable(monkeypatch):
    """The fix must not swallow a status error into the transport class."""

    class _Response:
        status_code = 400

        @staticmethod
        def json():
            return {"detail": "no such recipe"}

    def fake_perform(credential, transport, method, url, headers, *, timeout, body=None):
        return _Response()

    from swarm.tui import client as tui_client

    monkeypatch.setattr(tui_client, "_perform", fake_perform)
    monkeypatch.setattr(tui_client, "_resolve_credential", lambda token: tui_client.Credential(None))
    monkeypatch.setattr(tui_client, "_transport_for", lambda credential, base, timeout: None)
    result = runner.invoke(_app(), ["--agent", "agy", "--prompt", "hi", "--json"])
    assert result.exit_code == cli.EXIT_REJECTED, (
        "a 400 is class 4 (rejected), not class 5 (unavailable); the transport "
        "wrapping must not reclassify an answer as an outage"
    )
"""The real ``os-cli chat-jobs`` verbs, as child processes, against a **real**
disposable Django API on an ephemeral loopback port.

What this file is for
---------------------
The properties that matter cannot be observed from inside the process that makes
the claim: that a receipt a *server* stored is the thing an *unattended client
process* reads back, that the CLI's exit classes are what a script sees, and
that the client's own transport and identity are the product's.

Shape of the proof, and its limits
----------------------------------
* The backend is a real Django/DRF server process started by this test, with
  ``PYTHONPATH`` pointing at **this worktree's** ``src``, so the child CLI and
  the server both run this branch's code — not the shared checkout's editable
  install. Every receipt below therefore proves *this* seam.
* The database is a disposable SQLite file. Nothing here can reach an operator's
  deployment, its database or its configuration; each child's whole environment
  is built from scratch out of fixture values.
* The conversation is seeded through the **real ORM** in a real Django process,
  because durable work belongs to a signed-in user's thread and no endpoint
  mints one.
* No seat is ever dispatched: the fixture seat has no resolvable blueprint, so a
  submission is accepted and then fails to dispatch. Nothing here proves a CLI
  harness ran a turn — that is the in-process owner's job in
  ``tests/views/test_chat_jobs_cli_durable.py``.

The authorization limit, measured rather than assumed
-----------------------------------------------------
``POST /v1/chat/jobs/`` answers **403** to the static API token every other CLI
resource accepts, and the reason is structural rather than a bug: the receipt
belongs to a ``ChatConversation`` row owned by an ``auth.User``, and the token
path authenticates as ``AnonymousUser``. ``/v1/agents/conversations/`` and
``/v1/conversations/`` refuse a token for the same reason, so this is the
product's convention for conversation-owned resources and not a gap introduced
here. The tests below assert the refusal, its exit class and its actionable
sentence, so the limitation is pinned rather than quietly absent.
"""
from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest

from helpers.swarm_subprocess import windows_swarm_paths
from swarm.core.proc import kill_tree, spawn_kwargs

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC = REPO_ROOT / "src"

#: A fixture credential for the disposable server only. Not a real key, not an
#: operator's, and never echoed into a receipt or a transcript.
TOKEN = "fixture-chat-jobs-token-not-a-real-key"
#: Topology-free fixture identities in place of real seat / thread names.
SEAT = "fixture-seat"
CONVERSATION = "fixture-thread"
OPERATOR = "fixture-operator"

STARTUP_TIMEOUT = 120.0


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _environment(root: Path) -> dict[str, str]:
    """The child's whole environment, built from scratch.

    An inherited ``API_AUTH_TOKEN`` or ``SWARM_API_BASE`` would point the
    disposable server and the CLI child at somebody's real deployment, which is
    exactly the accident this file exists to make impossible.
    """
    return {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(root / "home"),
        **windows_swarm_paths(root / "home"),
        "XDG_CONFIG_HOME": str(root / "home" / ".config"),
        "XDG_DATA_HOME": str(root / "home" / ".local" / "share"),
        "SWARM_SKIP_DOTENV": "1",
        "PYTHONPATH": str(SRC),
        "PYTHONDONTWRITEBYTECODE": "1",
        # Production-shaped on purpose: DEBUG is off, so the token is required
        # and the real permission classes are the gate under test.
        "DJANGO_DEBUG": "false",
        "DJANGO_SECRET_KEY": "disposable-fixture-secret-not-a-real-key",
        "DJANGO_ALLOWED_HOSTS": "127.0.0.1,localhost,testserver",
        "DJANGO_DB_NAME": str(root / "state" / "db.sqlite3"),
        "SWARM_WORKSPACES_DIR": str(root / "state" / "workspaces"),
        "API_AUTH_TOKEN": TOKEN,
        "NO_COLOR": "1",
        "TERM": "dumb",
        "COLUMNS": "100",
    }


class _DisposableApi:
    """A real Django/DRF server on an ephemeral loopback port, this test's own."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.port = _free_port()
        self.origin = f"http://127.0.0.1:{self.port}"
        self.process: subprocess.Popen | None = None
        # The server's own output lands in the disposable root, never in the
        # test's captured stdout: a startup failure is then diagnosable from the
        # artifact instead of being an assertion with no cause.
        self.log_path = root / "state" / "server.log"

    def _run(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, str(REPO_ROOT / "manage.py"), *args],
            cwd=str(REPO_ROOT),
            env=_environment(self.root),
            capture_output=True,
            text=True,
            timeout=STARTUP_TIMEOUT,
        )

    def start(self) -> None:
        for name in ("state", "state/workspaces", "home/.config"):
            (self.root / name).mkdir(parents=True, exist_ok=True)
        migrate = self._run("migrate", "--noinput")
        assert migrate.returncode == 0, migrate.stderr[-2000:]
        seed = self._run(
            "shell",
            "-c",
            (
                "from django.contrib.auth import get_user_model;"
                "from swarm.models import ChatConversation;"
                f"u,_=get_user_model().objects.get_or_create(username={OPERATOR!r});"
                f"ChatConversation.objects.get_or_create(conversation_id={CONVERSATION!r},"
                f"defaults={{'student': u, 'agent_id': {SEAT!r}}})"
            ),
        )
        assert seed.returncode == 0, seed.stderr[-2000:]
        self.process = subprocess.Popen(
            [
                sys.executable, str(REPO_ROOT / "manage.py"), "runserver",
                f"127.0.0.1:{self.port}", "--noreload", "--skip-checks",
            ],
            cwd=str(REPO_ROOT),
            env=_environment(self.root),
            stdout=self.log_path.open("wb"),
            stderr=subprocess.STDOUT,
            **spawn_kwargs(),
        )
        self._wait_until_answering()

    def log_tail(self, chars: int = 2000) -> str:
        try:
            return self.log_path.read_text(errors="replace")[-chars:]
        except OSError:  # pragma: no cover - no log yet
            return ""

    def _wait_until_answering(self) -> None:
        """Block on an endpoint whose gate is the shared one.

        ``/v1/cli-agents/`` is deliberately *not* the readiness probe for this
        resource's own gate: it accepts the same token, so it proves the server
        is up without asserting anything about ``/v1/chat/jobs/``, whose gate is
        one of the things under test.
        """
        url = f"{self.origin}/v1/cli-agents/"
        deadline = time.monotonic() + STARTUP_TIMEOUT
        last: Exception | str | None = None
        while time.monotonic() < deadline:
            if self.process is not None and self.process.poll() is not None:  # pragma: no cover
                raise AssertionError(
                    f"the disposable server exited {self.process.returncode} before answering:\n{self.log_tail()}"
                )
            try:
                response = httpx.get(url, headers={"Authorization": f"Bearer {TOKEN}"}, timeout=5.0)
            except httpx.HTTPError as exc:
                last = exc
            else:
                if response.status_code == 200:
                    return
                last = f"unexpected status {response.status_code}"
            time.sleep(0.25)
        raise AssertionError(f"the disposable server never answered: {last}")

    def stop(self) -> None:
        if self.process is None:
            return
        try:
            kill_tree(self.process.pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError, OSError):  # pragma: no cover
            self.process.terminate()
        try:
            self.process.wait(timeout=20)
        except subprocess.TimeoutExpired:  # pragma: no cover
            kill_tree(self.process.pid, getattr(signal, "SIGKILL", None))
            self.process.wait(timeout=20)
        self.process = None

    def get_jobs(self, *, token: str = TOKEN) -> httpx.Response:
        return httpx.get(
            f"{self.origin}/v1/chat/jobs/",
            params={"conversation_id": CONVERSATION},
            headers={"Authorization": f"Bearer {token}"},
            timeout=30.0,
        )


@pytest.fixture(scope="module")
def api(tmp_path_factory):
    server = _DisposableApi(tmp_path_factory.mktemp("chat-jobs-cli"))
    server.start()
    try:
        yield server
    finally:
        server.stop()


def invoke(api: _DisposableApi, *args: str, timeout: float = 90.0) -> subprocess.CompletedProcess:
    """One real CLI child process: closed stdin, no TTY, no inherited env.

    ``--base-url`` / ``--no-input`` belong to the verbs, not to the group,
    so they are appended only when a verb was named; ``chat-jobs --help``
    would otherwise exit 2 on an unknown option and prove nothing.
    """
    group_only = args[:1] in (("--help",),)
    flags = () if group_only else ("--base-url", api.origin, "--no-input")
    child_env = _environment(api.root)
    child_env["PYTHONUTF8"] = "1"
    return subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", "chat-jobs", *args, *flags],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=child_env,
        timeout=timeout,
    )


# --------------------------------------------------------------------------
# The commands exist and behave without a server at all.
# --------------------------------------------------------------------------


def test_help_lists_the_four_operations(api):
    result = invoke(api, "--help")
    assert result.returncode == 0, result.stderr
    for verb in ("create", "list", "show", "cancel"):
        assert verb in result.stdout
    assert "\x1b" not in result.stdout


def test_an_incomplete_request_is_a_usage_error_and_reaches_no_server(api):
    """Wrong command line, no request: exit 2 with empty stdout."""
    result = invoke(api, "create", "--conversation-id", CONVERSATION)
    assert result.returncode == 2
    assert result.stdout == ""
    assert "a durable request needs" in result.stderr


def test_a_malformed_params_document_is_a_usage_error(api):
    result = invoke(
        api, "create", "--conversation-id", CONVERSATION, "--agent-id", SEAT,
        "--model", SEAT, "--input", "x", "--params", "{not json",
    )
    assert result.returncode == 2
    assert result.stdout == ""
    assert "not valid JSON" in result.stderr


def test_an_unreachable_server_is_unavailable_not_rejected(api):
    """A transport failure is exit 5, and it says where it tried."""
    unreachable = f"http://127.0.0.1:{_free_port()}"
    result = subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", "chat-jobs", "list",
         "--conversation-id", CONVERSATION, "--base-url", unreachable, "--no-input"],
        stdin=subprocess.DEVNULL, capture_output=True, text=True,
        env=_environment(api.root), timeout=90,
    )
    assert result.returncode == 5, (result.stdout, result.stderr)
    assert result.stdout == ""
    assert "exit 5" in result.stderr


# --------------------------------------------------------------------------
# The measured authorization limit, pinned.
# --------------------------------------------------------------------------


def test_the_resource_refuses_a_static_api_token_with_an_actionable_reason(api):
    """Fail closed, and name both the reason and the way in.

    The receipt belongs to a signed-in user's conversation; the CLI presents a
    static API token, which the service authenticates as an anonymous caller.
    Asserted rather than assumed: if a future change makes this reachable, this
    test fails and the change has to be a deliberate authorization decision.
    """
    result = invoke(
        api, "create", "--conversation-id", CONVERSATION, "--agent-id", SEAT,
        "--model", SEAT, "--input", "summarise this thread", "--json",
    )
    assert result.returncode == 3, (result.stdout, result.stderr)
    assert result.stdout == ""
    assert "exit 3" in result.stderr
    assert "Durable chat work belongs to a signed-in user's conversation" in result.stderr
    # The service's own sentence is preserved, never replaced by the CLI's.
    assert "You do not have permission" in result.stderr


def test_the_same_refusal_reaches_the_read_and_cancel_verbs(api):
    for args in (
        ("list", "--conversation-id", CONVERSATION, "--json"),
        ("show", "11111111-1111-4111-8111-111111111111", "--json"),
        ("cancel", "11111111-1111-4111-8111-111111111111", "--json"),
    ):
        result = invoke(api, *args)
        assert result.returncode == 3, (args, result.stdout, result.stderr)
        assert result.stdout == ""


def test_a_token_authenticated_read_of_the_endpoint_is_refused_server_side(api):
    """The restriction is the server's, not the CLI's: it is asserted over HTTP.

    A CLI that had "fixed" this by skipping its own gate would still get this.
    """
    response = api.get_jobs()
    assert response.status_code == 403, response.text
    assert "You do not have permission" in response.text


def test_a_conversation_owned_write_is_refused_the_same_way_for_a_token(api):
    """The convention, measured on an endpoint this change did not touch.

    The conversation **directory** is a listing and answers 200 for a
    token; the *handoff write* into a named thread is the conversation-owned
    operation, and it is that one this restriction matches.
    """
    response = httpx.post(
        f"{api.origin}/v1/conversations/{CONVERSATION}/handoff/",
        json={"message": "hello"},
        headers={"Authorization": f"Bearer {TOKEN}"},
        timeout=30.0,
    )
    assert response.status_code in (401, 403, 404), response.text


# --------------------------------------------------------------------------
# The receipt vocabulary the CLI documents is the service's, unchanged.
# --------------------------------------------------------------------------


def test_the_documented_status_vocabulary_is_the_services_own(api):
    """Not a restated table: read it out of the module the service ships."""
    probe = subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", "chat-jobs", "show", "--help"],
        stdin=subprocess.DEVNULL, capture_output=True, text=True,
        encoding="utf-8", errors="replace",
        env=_environment(api.root), timeout=60,
    )
    assert probe.returncode == 0, probe.stderr
    from swarm.core import chat_jobs as core

    # ``ChatJob.status`` is a plain CharField with no declared choices, so
    # the vocabulary is read from the module that owns the transitions
    # rather than invented here. ``finish_job`` is the only writer of the
    # terminal names, and the in-process owner tests pin each of them.
    assert set(core.ACTIVE) == {"queued", "running"}
    for status in sorted(set(core.ACTIVE) | {
        "completed", "failed", "cancelled", "interrupted",
    }):
        assert status in probe.stdout, status


def test_json_mode_contains_no_terminal_control_bytes(api):
    """Even the refusal path keeps stdout clean, so a consumer never has to filter."""
    result = invoke(api, "list", "--conversation-id", CONVERSATION, "--json")
    assert "\x1b" not in result.stdout
    assert "\x1b" not in result.stderr


def test_an_automation_consumer_can_decide_from_this_output(api):
    """A real consumer: parse the exit class and the stream, and decide.

    Runs with no TTY and closed stdin, like the commands it consumes. It makes a
    decision a script would make — whether the submission can be made at all —
    and prints the decision, so the receipt is an artifact and not a claim.
    """
    consumer = Path(__file__).with_name("chat_jobs_consumer.py")
    result = subprocess.run(
        [sys.executable, str(consumer), api.origin],
        stdin=subprocess.DEVNULL, capture_output=True, text=True,
        env=_environment(api.root), timeout=120,
    )
    print(result.stdout)
    assert result.returncode == 0, result.stderr
    decision = json.loads(result.stdout.strip().splitlines()[-1])
    assert decision["verdict"] in {"submit", "do_not_submit"}
    # The consumer reports the class by name and the raw code; both are
    # asserted because a script branches on the code and a person reads
    # the name.
    assert decision["exit_class"] == "auth"
    assert decision["exit_code"] == 3
    assert decision["reason"]
    assert decision["stdout_was_empty"] is True
    assert decision["stderr_had_no_control_bytes"] is True
    # The consumer never saw a token value in what it printed.
    assert TOKEN not in result.stdout
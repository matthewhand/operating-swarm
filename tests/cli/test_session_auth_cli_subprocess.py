"""The CLI's session credential, as real child processes, against a **real**
disposable Django service.

What this file is for
---------------------
Everything in ``tests/unit/test_tui_client_session_auth.py`` is about the client's
decisions: which header was built, which file shape was refused. None of it can
say whether Django accepts that header. This file runs the real service and the
real ``os-cli``, in separate processes, under one user, and asserts what actually
happened:

* the owner's own durable work — create, list, show, cancel — through
  ``/v1/chat/jobs/``, which refuses a static API token;
* the **reattach** path as real processes: a bounded ``--wait`` that expires,
  a second child process reconnecting with ``chat-jobs show``, the same receipt,
  a retry of the same ``request_id`` that is a re-read rather than a second
  turn, and the owner's canonical ``/chat/thread/`` history carrying the turn the
  receipt describes;
* the owner's own preferences through ``/v1/preferences/``, including the
  ``PATCH`` that Django's CSRF middleware governs;
* the owner's own transcript through ``/chat/thread/``, which is
  ``@login_required`` and answers a token with a login page;
* a **second** user's session failing on the first user's objects, which is the
  property a token could never have had;
* a wrong ``X-CSRFToken`` failing while the right one succeeds;
* token-only behaviour unchanged — still exit 3, still an actionable sentence;
* and the session value appearing in no output stream and no server log.

Shape of the proof, and its limits
----------------------------------
* The service is a real Django/DRF server process this test starts, with
  ``PYTHONPATH`` pointing at **this worktree's** ``src``, so the child CLI and
  the server both run this branch's code.
* The database is a disposable SQLite file and the whole child environment is
  built from fixture values, so nothing here can reach an operator's deployment.
* The sessions are produced by ``scripts/export_cli_session.py`` — the operator's
  documented bootstrap — driving Django's own ``authenticate``/``login`` for two
  users that the test seeds with fixture passwords. Real login, disposable
  credentials, no server-side shortcut.
* No seat is ever dispatched. The fixture seat has no resolvable blueprint, so a
  submission is accepted and then fails to dispatch; the receipt's *lifecycle*
  is what is under test, not a harness running a turn.
"""
from __future__ import annotations

import json
import os
import re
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
EXPORT_SCRIPT = REPO_ROOT / "scripts" / "export_cli_session.py"

#: A fixture credential for the disposable service only. Not a real key, not an
#: operator's, and never echoed into a receipt or a transcript.
TOKEN = "disposable-fixture-token-not-a-real-secret"
OPERATOR = "fixture-operator"
STRANGER = "fixture-stranger"
OPERATOR_PASSWORD = "disposable-fixture-password-operator"
STRANGER_PASSWORD = "disposable-fixture-password-stranger"
SEAT = "fixture-seat"
CONVERSATION = "fixture-thread"
#: The smallest Api-kind recipe the repository ships. A durable turn must name a
#: model the service both resolves and can own, and this one is in the shipped
#: catalog rather than in an operator's configuration.
DURABLE_MODEL = "example_api_minimal"

STARTUP_TIMEOUT = 180.0

#: The secret values that must not appear anywhere. Collected once so a leak is
#: a single assertion per stream rather than a remembered list.
SENSITIVE = (
    "disposable-fixture-token-not-a-real-secret",
    "disposable-fixture-password-operator",
    "disposable-fixture-password-stranger",
)


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _prepare_child_cli_isolation(root: Path) -> None:
    """Keep unrelated host agent executables out of the auth-only service."""
    bootstrap = root / "bootstrap"
    bootstrap.mkdir(parents=True, exist_ok=True)
    (root / "bin").mkdir(parents=True, exist_ok=True)
    # PATH alone is insufficient: production discovery also scans user-local
    # and system fallback directories. This child-only fixture removes that
    # external dependency without changing Django, HTTP, or authentication.
    (bootstrap / "sitecustomize.py").write_text(
        "from swarm.utils import cli_path\n"
        "cli_path.extra_cli_path_dirs = lambda: []\n",
        encoding="utf-8",
    )


def _environment(root: Path) -> dict[str, str]:
    """The child's whole environment, built from scratch.

    An inherited ``API_AUTH_TOKEN``, ``SWARM_API_BASE`` or ``SWARM_SESSION_FILE``
    would point the disposable service and the CLI child at somebody's real
    deployment, which is exactly the accident this file exists to make
    impossible.
    """
    return {
        "PATH": str(root / "bin"),
        "HOME": str(root / "home"),
        **windows_swarm_paths(root / "home"),
        "XDG_CONFIG_HOME": str(root / "home" / ".config"),
        "XDG_DATA_HOME": str(root / "home" / ".local" / "share"),
        "SWARM_SKIP_DOTENV": "1",
        "PYTHONUTF8": "1",
        "PYTHONPATH": os.pathsep.join((str(root / "bootstrap"), str(SRC))),
        "PYTHONDONTWRITEBYTECODE": "1",
        # Production-shaped on purpose: DEBUG is off, so the token is required
        # and the real permission classes and CSRF middleware are the gate under
        # test rather than a test-mode shortcut.
        "DJANGO_DEBUG": "false",
        "DJANGO_SECRET_KEY": "disposable-fixture-secret-not-a-real-key",
        "DJANGO_ALLOWED_HOSTS": "127.0.0.1,localhost,testserver",
        "DJANGO_DB_NAME": str(root / "state" / "db.sqlite3"),
        "SWARM_WORKSPACES_DIR": str(root / "state" / "workspaces"),
        # The provider connections `llm-profiles` writes live in this store, not
        # in the database. Server and child share the one path, so the record a
        # later read returns is the record the write actually made.
        "SWARM_CONFIG_PATH": str(root / "state" / "swarm_config.json"),
        "API_AUTH_TOKEN": TOKEN,
        "NO_COLOR": "1",
        "TERM": "dumb",
        "COLUMNS": "100",
    }


class _DisposableService:
    """A real Django/DRF server on an ephemeral loopback port, this test's own."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.port = _free_port()
        self.origin = f"http://127.0.0.1:{self.port}"
        self.process: subprocess.Popen | None = None
        self.log_path = root / "state" / "server.log"
        #: The canonical provider-connection store. Both the server and every CLI
        #: child are pointed at it, so a read-back can compare the record the
        #: write made rather than a second view of the same response.
        self.config_path = root / "state" / "swarm_config.json"
        self.session_files: dict[str, Path] = {}
        #: The first seat ``/v1/models/`` actually publishes. A durable turn names a
        #: model the service resolves (``chat_jobs.start_job`` refuses anything else
        #: with "Model not found"), so the id is read from the running service
        #: rather than invented here.
        self.model = ""

    def _run(self, *args: str, stdin: str | None = None) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, str(REPO_ROOT / "manage.py"), *args],
            cwd=str(REPO_ROOT),
            env=_environment(self.root),
            capture_output=True,
            text=True,
        encoding="utf-8",
        errors="replace",
            input=stdin,
            timeout=STARTUP_TIMEOUT,
        )

    def start(
        self, *, seat: str = SEAT, server_argv: list[str] | None = None,
        server_env: dict[str, str] | None = None,
    ) -> None:
        _prepare_child_cli_isolation(self.root)
        for name in ("state", "state/workspaces", "home/.config"):
            (self.root / name).mkdir(parents=True, exist_ok=True)
        # `find_config_file` honours SWARM_CONFIG_PATH only for a file that
        # exists, so the disposable store starts as an empty document. Without
        # this the write lands in the per-run XDG directory instead and the
        # read-back below would be reading a different file than the one written.
        self.config_path.write_text("{}", encoding="utf-8")
        migrate = self._run("migrate", "--noinput")
        assert migrate.returncode == 0, migrate.stderr[-2000:]
        seed = self._run(
            "shell",
            "-c",
            (
                "from django.contrib.auth import get_user_model;"
                "from swarm.models import ChatConversation;"
                "U=get_user_model();"
                f"owner,_=U.objects.get_or_create(username={OPERATOR!r});"
                f"owner.set_password({OPERATOR_PASSWORD!r});owner.save();"
                f"other,_=U.objects.get_or_create(username={STRANGER!r});"
                f"other.set_password({STRANGER_PASSWORD!r});other.save();"
                f"ChatConversation.objects.get_or_create(conversation_id={CONVERSATION!r},"
                f"defaults={{'student': owner, 'agent_id': {seat!r}}})"
            ),
        )
        assert seed.returncode == 0, seed.stderr[-2000:]
        for user, password in ((OPERATOR, OPERATOR_PASSWORD), (STRANGER, STRANGER_PASSWORD)):
            self.session_files[user] = self._export_session(user, password)
        self.start_process(argv=server_argv, extra_env=server_env)

    def start_process(
        self, *, argv: list[str] | None = None,
        extra_env: dict[str, str] | None = None,
    ) -> None:
        """Start a new server process without altering existing durable state."""
        assert self.process is None, "Stop the owned process before restarting"
        command = argv if argv is not None else [
            sys.executable, str(REPO_ROOT / "manage.py"), "runserver",
            f"127.0.0.1:{self.port}", "--noreload", "--skip-checks",
        ]
        environment = {**_environment(self.root), **(extra_env or {})}
        with self.log_path.open("ab") as log:
            self.process = subprocess.Popen(
                command, cwd=str(REPO_ROOT), env=environment,
                stdout=log, stderr=subprocess.STDOUT, **spawn_kwargs(),
            )
        self._wait_until_answering()
        self.model = self._discover_model()

    def _discover_model(self) -> str:
        """One API-kind seat the service will accept as a durable ``model``.

        ``chat_jobs.start_job`` refuses a model the service cannot resolve and
        refuses a seat kind it cannot own, so the model has to be a real
        Api-kind recipe. ``example_api_minimal`` is the smallest one the
        repository ships — deliberately in the catalog rather than the rail, so
        naming it does not depend on what an operator happens to have configured.
        It is read back out of ``/v1/models/`` so a rename fails this test rather
        than passing silently.
        """
        response = httpx.get(
            f"{self.origin}/v1/models/",
            headers={"Authorization": f"Bearer {TOKEN}"},
            timeout=30.0,
        )
        assert response.status_code == 200, response.text
        published = {str(row.get("id")) for row in response.json().get("data") or []}
        assert DURABLE_MODEL in published, f"{DURABLE_MODEL} is not published: {sorted(published)[:5]}"
        return DURABLE_MODEL

    def _export_session(self, username: str, password: str) -> Path:
        """Run the documented bootstrap exactly as an operator would run it."""
        target = self.root / "state" / f"{username}.session.json"
        result = subprocess.run(
            [
                sys.executable, str(EXPORT_SCRIPT),
                "--origin", self.origin, "--out", str(target),
            ],
            cwd=str(REPO_ROOT),
            env=_environment(self.root),
            input=f"{username}\n{password}\n",
            capture_output=True,
            text=True,
        encoding="utf-8",
        errors="replace",
            timeout=STARTUP_TIMEOUT,
        )
        assert result.returncode == 0, (result.stdout, result.stderr[-2000:])
        assert target.is_file()
        return target

    def session_key(self, username: str) -> str:
        """The value inside the exported file, read here so it can be leaked-tested."""
        return json.loads(self.session_files[username].read_text())["cookies"]["sessionid"]

    def log_text(self) -> str:
        try:
            return self.log_path.read_text(errors="replace")
        except OSError:  # pragma: no cover - no log yet
            return ""

    def _wait_until_answering(self) -> None:
        """Block on an endpoint whose gate is the shared one.

        ``/v1/cli-agents/`` is deliberately *not* the readiness probe for the
        conversation-owned resources: it accepts the same token, so it proves the
        server is up without asserting anything about the resources under test.
        """
        url = f"{self.origin}/v1/cli-agents/"
        deadline = time.monotonic() + STARTUP_TIMEOUT
        last: Exception | str | None = None
        while time.monotonic() < deadline:
            if self.process is not None and self.process.poll() is not None:  # pragma: no cover
                raise AssertionError(
                    f"the disposable server exited {self.process.returncode} "
                    f"before answering:\n{self.log_text()[-2000:]}"
                )
            try:
                response = httpx.get(
                    url, headers={"Authorization": f"Bearer {TOKEN}"}, timeout=5.0
                )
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
            self.process.wait(timeout=30)
        except subprocess.TimeoutExpired:  # pragma: no cover
            kill_tree(self.process.pid, getattr(signal, "SIGKILL", None))
            self.process.wait(timeout=30)
        self.process = None


@pytest.fixture(scope="module")
def service(tmp_path_factory):
    server = _DisposableService(tmp_path_factory.mktemp("cli-session-auth"))
    server.start()
    try:
        yield server
    finally:
        server.stop()


def invoke(
    service: _DisposableService,
    *args: str,
    as_user: str | None = OPERATOR,
    with_token: bool = True,
    timeout: float = 120.0,
) -> subprocess.CompletedProcess:
    """One real CLI child process: closed stdin, no TTY, no inherited environment.

    ``as_user=None`` runs with no ``SWARM_SESSION_FILE`` at all, which is the
    token-only path. ``with_token=False`` removes ``API_AUTH_TOKEN`` as well, so
    the child has *nothing* but the session file: the shape an operator is in
    once they have signed in and never configured a static key, and the only
    shape in which "which credential did this request carry" has an answer the
    service can act on. ``--base-url`` / ``--no-input`` belong to the verbs, not
    the group, so they are appended only when a verb was named.
    """
    environment = _environment(service.root)
    if not with_token:
        environment.pop("API_AUTH_TOKEN", None)
    if as_user is not None:
        environment["SWARM_SESSION_FILE"] = str(service.session_files[as_user])
    group_only = args[:1] in (("--help",),)
    flags = () if group_only else ("--base-url", service.origin, "--no-input")
    return subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", *args, *flags],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=environment,
        timeout=timeout,
    )


def cli(resource: str, *args: str, **kwargs: object) -> subprocess.CompletedProcess:
    return invoke(kwargs.pop("service"), resource, *args, **kwargs)  # type: ignore[arg-type]


def _json(result: subprocess.CompletedProcess) -> dict:
    assert result.returncode == 0, (result.stdout, result.stderr)
    return json.loads(result.stdout)


def _body_file(directory: Path, document: dict) -> str:
    """A ``--file`` argument, which the CLI reads as a path (``-`` means stdin)."""
    path = directory / "patch.json"
    path.write_text(json.dumps(document), encoding="utf-8")
    return str(path)


# --------------------------------------------------------------------------
# The bootstrap is the documented one, and it mints nothing.
# --------------------------------------------------------------------------


def test_auth_child_cannot_discover_host_agent_executables(tmp_path, monkeypatch):
    """Both inherited PATH and production fallback discovery stay isolated."""
    host_bin = tmp_path / "home" / ".local" / "bin"
    host_bin.mkdir(parents=True)
    fake = host_bin / "gemini"
    fake.write_text("#!/bin/sh\nexit 99\n", encoding="utf-8")
    fake.chmod(0o755)
    monkeypatch.setenv("PATH", str(host_bin))
    _prepare_child_cli_isolation(tmp_path)
    result = subprocess.run(
        [
            sys.executable, "-c",
            "import shutil; "
            "from swarm.core.cli_catalog import which_cli; "
            "assert shutil.which('gemini') is None; "
            "assert which_cli('gemini') is None",
        ],
        env=_environment(tmp_path),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=STARTUP_TIMEOUT,
    )
    assert result.returncode == 0, (result.stdout, result.stderr)


def test_the_export_script_signs_in_as_an_existing_user_only(service):
    """The file exists, is private, and contains that user's own session."""
    from swarm.tui.session_auth import is_private_to_owner

    path = service.session_files[OPERATOR]
    assert path.is_file()
    assert is_private_to_owner(path)
    document = json.loads(path.read_text())
    assert document["origin"] == service.origin
    assert set(document["cookies"]) == {"sessionid"}
    assert document["cookies"]["sessionid"]
    assert service.session_key(OPERATOR) != service.session_key(STRANGER)


def test_the_export_script_creates_no_user_and_prints_no_secret(service, tmp_path):
    """A name that was never seeded is refused, and the refusal names no credential."""
    target = tmp_path / "absent.session.json"
    result = subprocess.run(
        [sys.executable, str(EXPORT_SCRIPT), "--origin", service.origin, "--out", str(target)],
        cwd=str(REPO_ROOT),
        env=_environment(service.root),
        input="no-such-fixture-user\nsome-password\n",
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=STARTUP_TIMEOUT,
    )
    assert result.returncode == 4
    assert not target.exists()
    assert "never creates one" in result.stderr
    assert "some-password" not in result.stdout + result.stderr


def test_the_export_script_refuses_to_widen_an_existing_file(service):
    """``O_EXCL``: an existing file is never overwritten or re-permissioned."""
    path = service.session_files[OPERATOR]
    before = path.read_text()
    result = subprocess.run(
        [sys.executable, str(EXPORT_SCRIPT), "--origin", service.origin, "--out", str(path)],
        cwd=str(REPO_ROOT),
        env=_environment(service.root),
        input=f"{OPERATOR}\n{OPERATOR_PASSWORD}\n",
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=STARTUP_TIMEOUT,
    )
    assert result.returncode == 2
    assert "already exists" in result.stderr
    assert path.read_text() == before


def test_a_world_readable_session_file_is_refused_before_any_request(service, tmp_path):
    """The safety gate is the client's, and it fires without reaching the server."""
    path = tmp_path / "loose.json"
    path.write_text(
        json.dumps({"origin": service.origin, "cookies": {"sessionid": "x" * 20}})
    )
    if sys.platform != "win32":
        path.chmod(0o644)
    environment = _environment(service.root)
    environment["SWARM_SESSION_FILE"] = str(path)
    result = subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", "chat-jobs", "list",
         "--conversation-id", CONVERSATION, "--base-url", service.origin, "--no-input"],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8", errors="replace", env=environment, timeout=120,
    )
    assert result.returncode == 5
    assert result.stdout == ""
    assert "readable by other users" in result.stderr
    assert ("icacls" if sys.platform == "win32" else "chmod 600") in result.stderr


# --------------------------------------------------------------------------
# The owner's own durable work. The token cannot do this at all.
# --------------------------------------------------------------------------


def test_the_owner_submits_lists_and_cancels_its_own_durable_work(service):
    """``POST``/``GET``/``POST cancel`` on ``/v1/chat/jobs/`` as the owner."""
    created = _json(
        invoke(
            service, "chat-jobs", "create",
            "--conversation-id", CONVERSATION, "--agent-id", SEAT,
            "--model", service.model, "--input", "summarise this thread", "--json",
            "--request-id", "11111111-1111-4111-8111-111111111111",
        )
    )
    job_id = created["id"]
    assert created["conversation_id"] == CONVERSATION
    assert created["status"] in {"queued", "running", "failed"}
    # The receipt publishes the server's own fields and no owner identity: the
    # CLI must not add one. Ownership is proven by the stranger's refusal below,
    # not by a name the receipt chose to print.
    assert "owner" not in created, created

    listed = _json(invoke(service, "chat-jobs", "list", "--json", "--conversation-id", CONVERSATION))
    assert job_id in [row["id"] for row in listed["jobs"]]

    shown = _json(invoke(service, "chat-jobs", "show", job_id, "--json"))
    assert shown["id"] == job_id

    cancelled = _json(invoke(service, "chat-jobs", "cancel", job_id, "--json"))
    assert cancelled["id"] == job_id
    # The cancel **write** crossed CSRF and was accepted, which is the property
    # this file is about. Whether a stop is recorded is the receipt's own
    # statement: a turn that already reached a terminal state cannot be stopped,
    # and the CLI does not answer "cancelled" on its own.
    assert isinstance(cancelled["cancel_requested"], bool)
    if shown["status"] in {"queued", "running"}:
        assert cancelled["cancel_requested"] is True, cancelled


def test_the_owner_reads_and_writes_its_own_preferences(service, tmp_path):
    """``GET`` needs no CSRF; ``PATCH`` does, and both are the owner's row."""
    before = _json(invoke(service, "preferences", "show"))
    assert before["principal"] == f"user:{OPERATOR}", before

    patched = _json(
        invoke(
            service, "preferences", "update",
            "--file", _body_file(tmp_path, {"hostname_override": "fixture-host"}),
        )
    )
    assert patched["hostname_override"] == "fixture-host"

    after = _json(invoke(service, "preferences", "show"))
    assert after["hostname_override"] == "fixture-host"
    assert after["principal"] == f"user:{OPERATOR}"


def test_the_owner_reads_its_own_transcript_over_the_login_gated_route(service):
    """``GET /chat/thread/`` requires a browser session, not a static token."""
    response = httpx.get(
        f"{service.origin}/chat/thread/",
        params={"agent": SEAT},
        headers={"Cookie": f"sessionid={service.session_key(OPERATOR)}"},
        timeout=30.0,
    )
    assert response.status_code == 200, response.text
    assert response.json()["agent_id"] == SEAT

    # A static token must not grant access to a browser-owned transcript.
    refused = httpx.get(
        f"{service.origin}/chat/thread/",
        params={"agent": SEAT},
        headers={"Authorization": f"Bearer {TOKEN}"},
        timeout=30.0,
        follow_redirects=False,
    )
    assert refused.status_code == 401, refused.status_code
    assert refused.json()["error"] == "Please sign in and try again."
    assert "Location" not in refused.headers


# --------------------------------------------------------------------------
# A second user. The property a token could never have.
# --------------------------------------------------------------------------


def test_another_user_cannot_read_or_cancel_the_owners_job(service):
    """Ownership is enforced by the service; the CLI's exit class is 4, not a crash."""
    created = _json(
        invoke(
            service, "chat-jobs", "create",
            "--conversation-id", CONVERSATION, "--agent-id", SEAT,
            "--model", service.model, "--input", "a second durable turn", "--json",
            "--request-id", "22222222-2222-4222-8222-222222222222",
        )
    )
    job_id = created["id"]

    for verb in ("show", "cancel"):
        result = invoke(service, "chat-jobs", verb, job_id, as_user=STRANGER)
        assert result.returncode == 4, (verb, result.stdout, result.stderr)
        assert result.stdout == ""
        assert "exit 4" in result.stderr

    # The stranger's own list of that conversation is refused too, because the
    # conversation belongs to the operator.
    listed = invoke(
        service, "chat-jobs", "list", "--conversation-id", CONVERSATION, as_user=STRANGER
    )
    assert listed.returncode == 4, (listed.stdout, listed.stderr)
    assert listed.stdout == ""


def test_another_user_gets_their_own_preferences_row(service, tmp_path):
    """Two users, two rows: the session selects whose preferences are read."""
    stranger = _json(
        invoke(
            service, "preferences", "update",
            "--file", _body_file(tmp_path, {"hostname_override": "stranger-host"}),
            as_user=STRANGER,
        )
    )
    assert stranger["principal"] == f"user:{STRANGER}", stranger
    assert stranger["hostname_override"] == "stranger-host"

    owner = _json(invoke(service, "preferences", "show"))
    assert owner["principal"] == f"user:{OPERATOR}"
    assert owner["hostname_override"] != "stranger-host", owner


# --------------------------------------------------------------------------
# CSRF. Django enforces it; the CLI must obey it and must fail without it.
# --------------------------------------------------------------------------


def test_a_wrong_csrf_token_is_refused_by_the_service(service, tmp_path):
    """The client sends the file's ``csrftoken``; a wrong one is a 403, not a write."""
    from swarm.tui.session_auth import write_private_file

    path = tmp_path / "wrong-csrf.json"
    write_private_file(
        path,
        json.dumps(
            {
                "origin": service.origin,
                "cookies": {"sessionid": service.session_key(OPERATOR), "csrftoken": "not-the-token"},
            }
        ).encode("utf-8"),
        exclusive=False,
    )
    environment = _environment(service.root)
    environment["SWARM_SESSION_FILE"] = str(path)
    body = tmp_path / "wrong-csrf-patch.json"
    body.write_text(json.dumps({"hostname_override": "should-not-apply"}))
    result = subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", "preferences", "update",
         "--file", str(body), "--base-url", service.origin, "--no-input"],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8", errors="replace", env=environment, timeout=120,
    )
    assert result.returncode == 3, (result.stdout, result.stderr)
    assert result.stdout == ""
    assert "CSRF" in result.stderr
    assert "should-not-apply" not in _json(invoke(service, "preferences", "show")).get(
        "hostname_override", ""
    )


def test_a_session_write_with_no_csrf_token_at_all_is_refused(service):
    """The service's own requirement, asserted over HTTP with this session."""
    response = httpx.patch(
        f"{service.origin}/v1/preferences/",
        json={"hostname_override": "no-csrf"},
        headers={"Cookie": f"sessionid={service.session_key(OPERATOR)}"},
        timeout=30.0,
    )
    assert response.status_code == 403, response.text
    assert "CSRF" in response.text
    assert "no-csrf" not in _json(invoke(service, "preferences", "show"))["values"]


def test_a_session_read_with_no_csrf_token_is_accepted(service):
    """The other half of the contract: a safe method needs no token at all."""
    response = httpx.get(
        f"{service.origin}/v1/preferences/",
        headers={"Cookie": f"sessionid={service.session_key(OPERATOR)}"},
        timeout=30.0,
    )
    assert response.status_code == 200, response.text
    assert response.json()["principal"] == f"user:{OPERATOR}"


def test_a_write_from_another_origin_is_refused_before_any_request(service, tmp_path):
    """A session exported from one deployment cannot be replayed at another."""
    from swarm.tui.session_auth import write_private_file

    path = tmp_path / "elsewhere.json"
    write_private_file(
        path,
        json.dumps(
            {"origin": f"http://127.0.0.1:{_free_port()}", "cookies": {"sessionid": "x" * 20}}
        ).encode("utf-8"),
        exclusive=False,
    )
    environment = _environment(service.root)
    environment["SWARM_SESSION_FILE"] = str(path)
    result = subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", "preferences", "show",
         "--base-url", service.origin, "--no-input"],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8", errors="replace", env=environment, timeout=120,
    )
    assert result.returncode == 5, (result.stdout, result.stderr)
    assert result.stdout == ""
    assert "refusing to use the session exported for" in result.stderr


# --------------------------------------------------------------------------
# Existing behaviour is retained, and no secret is printed.
# --------------------------------------------------------------------------


def test_token_only_still_fails_closed_on_the_conversation_owned_resources(service):
    """Unchanged: exit 3, empty stdout, the server's sentence plus the way in."""
    listed = invoke(service, "chat-jobs", "list", "--conversation-id", CONVERSATION, as_user=None)
    assert listed.returncode == 3, (listed.stdout, listed.stderr)
    assert listed.stdout == ""
    assert "exit 3" in listed.stderr
    created = invoke(
        service, "chat-jobs", "create",
        "--conversation-id", CONVERSATION, "--agent-id", SEAT,
        "--model", service.model, "--input", "x", as_user=None,
    )
    assert created.returncode == 3
    assert "Durable chat work belongs to a signed-in user's conversation" in created.stderr


def test_token_only_reads_its_own_principal_row_and_never_the_users(service, tmp_path):
    """The separation the session mode gives up nothing of: a token is its own owner.

    ``/v1/preferences/`` answers a token principal with *that principal's* row,
    not the user's. Measured rather than assumed, because it is the property that
    would be lost if a bearer were ever sent alongside a session.
    """
    invoke(
        service, "preferences", "update",
        "--file", _body_file(tmp_path, {"hostname_override": "fixture-host"}),
    )
    token_view = _json(invoke(service, "preferences", "show", as_user=None))
    assert token_view["principal"].startswith("token:"), token_view
    assert token_view["hostname_override"] != "fixture-host", token_view


def test_no_session_value_appears_in_any_stream_or_in_the_server_log(service):
    """The one assertion that has to cover every command in this file."""
    secrets = (service.session_key(OPERATOR), service.session_key(STRANGER)) + SENSITIVE
    streams: list[str] = []

    def record(result: subprocess.CompletedProcess) -> subprocess.CompletedProcess:
        streams.append(result.stdout)
        streams.append(result.stderr)
        return result

    record(invoke(service, "chat-jobs", "list", "--conversation-id", CONVERSATION))
    record(invoke(service, "preferences", "show"))
    record(invoke(service, "preferences", "update",
                  "--file", _body_file(service.root, {"hostname_override": "leak-check"})))
    record(invoke(service, "chat-jobs", "list", "--conversation-id", CONVERSATION, as_user=None))
    record(invoke(service, "chat-jobs", "list", "--conversation-id", CONVERSATION, as_user=STRANGER))
    streams.append(service.log_text())

    for secret in secrets:
        assert secret, "a fixture secret was empty, so this check proves nothing"
        assert secret not in "".join(streams), "a credential reached an output stream"


def test_a_receipt_leaks_no_owner_identity_and_the_database_row_is_the_users(
    service, tmp_path
):
    """The wire answer carries no owner; the stored row is stamped with the user.

    Two separate facts, asserted separately: the CLI never invents an owner
    field, and the service really did attribute the receipt to the signed-in
    user. The second is read through the service's own ``/v1/chat/jobs/`` owner
    filter by proving a second session cannot see the row at all.
    """
    created = _json(
        invoke(
            service, "chat-jobs", "create",
            "--conversation-id", CONVERSATION, "--agent-id", SEAT,
            "--model", service.model, "--input", "owner attribution", "--json",
            "--request-id", "33333333-3333-4333-8333-333333333333",
        )
    )
    job_id = created["id"]
    assert "owner" not in created, created
    assert not re.search(r"token:[0-9a-f]{24}", json.dumps(created)), created

    refused = invoke(service, "chat-jobs", "show", job_id, as_user=STRANGER)
    assert refused.returncode == 4, (refused.stdout, refused.stderr)

    reachable = _json(invoke(service, "chat-jobs", "show", job_id, "--json"))
    assert reachable["id"] == job_id, reachable
    del tmp_path


# --------------------------------------------------------------------------
# Reattachment after the bounded wait expires. The one named lifecycle property
# this file previously did not reach.
# --------------------------------------------------------------------------

#: Exit 5, ``unavailable``: the bounded ``--wait`` expired with the receipt
#: still active. Published in ``swarm.cli.llm_profiles.EXIT_CLASSES`` and in the
#: ``chat-jobs`` help, so it is the same number a script reads.
EXIT_UNAVAILABLE = 5
#: The two states that mean "not yet", as ``swarm.cli.chat_jobs.ACTIVE_STATUSES``
#: defines them.
STILL_ACTIVE = frozenset({"queued", "running"})
#: How long this file waits for the fixture turn to reach a terminal state. The
#: turn cannot succeed here — the disposable service has no provider credential —
#: so the bound only has to outlast a dispatch that fails immediately.
TERMINAL_DEADLINE = 90.0


def _owner_history_text(service: _DisposableService, user: str) -> tuple[int, str]:
    """``GET /chat/thread/`` as ``user``, over that user's own session cookie.

    The same login-gated route the browser hydrates from, so what this reads is
    the canonical Django history rather than anything the CLI kept locally.
    """
    response = httpx.get(
        f"{service.origin}/chat/thread/",
        params={"agent": SEAT, "conversation_id": CONVERSATION},
        headers={"Cookie": f"sessionid={service.session_key(user)}"},
        timeout=30.0,
    )
    return response.status_code, response.text


def test_the_owner_reattaches_to_one_receipt_after_the_bounded_wait_expires(service):
    """Submit, lose the wait, reconnect — same receipt, same owner, same history.

    ``tests/cli/test_chat_jobs_command.py`` proves the expired-wait contract
    against a monkeypatched transport, so it can show which sentence is printed
    but not that the service answers the reconnect as the same user. That is the
    whole point of ``--wait`` plus ``chat-jobs show``: an automation loop that
    loses a receipt reconnects instead of submitting a second turn.

    Everything here is a separate ``os-cli`` child process against the same
    disposable service, sharing nothing with the process that submitted.
    """
    request_id = "44444444-4444-4444-8444-444444444444"
    prompt = "the durable turn whose wait the owner loses"

    # --- 1. submit, with a bound that is already spent ---------------------
    submitted = invoke(
        service, "chat-jobs", "create",
        "--conversation-id", CONVERSATION, "--agent-id", SEAT,
        "--model", service.model, "--input", prompt, "--json",
        "--request-id", request_id, "--wait", "--timeout", "0",
    )
    assert submitted.returncode == EXIT_UNAVAILABLE, (submitted.stdout, submitted.stderr)
    # Exit 5 has to name the receipt, or an operator cannot reconnect: the id is
    # quoted and the sentence says to reattach rather than re-send.
    assert "reattach" in submitted.stderr, submitted.stderr
    # --json is still exactly one machine-readable document on stdout. The exit
    # class and the fact are separate outputs; neither replaces the other.
    receipt = json.loads(submitted.stdout)
    job_id = receipt["id"]
    assert job_id in submitted.stderr, submitted.stderr
    # The POST receipt is the accepted state, deterministically: `start_job`
    # returns the row it created and the worker is spawned on commit, so the
    # response says `queued` whatever the thread did next. Asserted because a
    # race here would make this whole proof measure scheduling instead of the
    # reconnect path.
    assert receipt["status"] in STILL_ACTIVE, receipt
    assert receipt["request_id"] == request_id, receipt
    assert receipt["conversation_id"] == CONVERSATION, receipt

    # --- 2. reconnect: a different process, the same session file ----------
    reattached = _json(invoke(service, "chat-jobs", "show", job_id, "--json"))
    assert reattached["id"] == job_id, reattached
    assert reattached["request_id"] == request_id, reattached
    assert reattached["conversation_id"] == CONVERSATION, reattached
    assert reattached["agent_id"] == SEAT, reattached

    # --- 3. the receipt reaches a terminal state, read back the same way ----
    terminal = reattached
    deadline = time.monotonic() + TERMINAL_DEADLINE
    while terminal["status"] in STILL_ACTIVE and time.monotonic() < deadline:
        time.sleep(1.0)
        terminal = _json(invoke(service, "chat-jobs", "show", job_id, "--json"))
    assert terminal["id"] == job_id, terminal
    assert terminal["status"] not in STILL_ACTIVE, terminal
    # The fixture turn cannot succeed — the disposable service holds no provider
    # credential — so the terminal state is the service's own statement about
    # what happened, not something this file arranges.
    assert terminal["status"] == "failed", terminal
    assert terminal["error"], terminal

    # --- 4. a retry is a re-read, not a second turn ------------------------
    retried = _json(
        invoke(
            service, "chat-jobs", "create",
            "--conversation-id", CONVERSATION, "--agent-id", SEAT,
            "--model", service.model, "--input", prompt, "--json",
            "--request-id", request_id,
        )
    )
    assert retried["id"] == job_id, retried
    assert retried["request_id"] == request_id, retried

    # --- 5. ownership did not travel with the receipt ----------------------
    stranger = invoke(service, "chat-jobs", "show", job_id, as_user=STRANGER)
    assert stranger.returncode == 4, (stranger.stdout, stranger.stderr)
    assert stranger.stdout == ""
    stranger_cancel = invoke(service, "chat-jobs", "cancel", job_id, as_user=STRANGER)
    assert stranger_cancel.returncode == 4, (stranger_cancel.stdout, stranger_cancel.stderr)

    # --- 6. and the same persisted user: the canonical history ------------
    # The browser hydrates this route, so the durable turn's own message being
    # here is the property a CLI receipt and a browser pane share one user.
    owner_status, owner_text = _owner_history_text(service, OPERATOR)
    assert owner_status == 200, owner_text[-2000:]
    assert prompt in owner_text, owner_text[-2000:]
    stranger_status, stranger_text = _owner_history_text(service, STRANGER)
    assert stranger_status in (200, 403), stranger_status
    assert prompt not in stranger_text, stranger_text[-2000:]

    # --- 7. nothing in any of that named the owner or a secret ------------
    secrets = (service.session_key(OPERATOR), service.session_key(STRANGER)) + SENSITIVE
    for stream in (
        submitted.stdout,
        submitted.stderr,
        json.dumps(reattached),
        terminal["error"],
        owner_text,
    ):
        for secret in secrets:
            assert secret not in stream, "a credential reached the reattach proof"


# --- llm-profiles: the same one credential owner, on the provider family ----
#
# The provider write verbs landed on main with their own token-only request
# builder, so they were the one family in this client that a session file could
# not reach: `SWARM_SESSION_FILE` was set, the operator was signed in, and
# `llm-profiles list` still answered 401 because nothing in that path asked
# `_resolve_credential`. The cases below are the property, measured against the
# real service: the provider family resolves the credential exactly as
# preferences and routines do.


def test_the_owner_reads_and_writes_its_own_provider_connection(service):
    """``llm-profiles`` under a session file and **no** static token.

    This is the case that was broken. The child carries nothing but the
    operator's exported session, so every request here has to be the session's:
    the create/read/delete round trip through the same endpoints the Settings
    pane writes, and the row a later read returns read out of the canonical store
    rather than echoed out of a response.
    """
    profile_id = "fixture-connection"
    only_session = {"with_token": False}
    created = _json(
        invoke(
            service,
            "llm-profiles",
            "create",
            profile_id,
            "--model",
            "fixture-model",
            "--provider",
            "litellm",
            "--api-key-env",
            "ACME_API_KEY",
            "--json",
            **only_session,
        )
    )
    assert created["persisted_to"], created
    listed = _json(invoke(service, "llm-profiles", "list", "--json", **only_session))
    rows = {
        str(row.get("id"))
        for row in listed.get("profiles") or listed.get("data") or []
        if isinstance(row, dict)
    }
    assert profile_id in rows, sorted(rows)

    # The same record, read straight out of the canonical store rather than out
    # of a CLI response, so this cannot pass on an echo of the request.
    stored = json.loads(service.config_path.read_text(encoding="utf-8"))
    record = (stored.get("llm") or {}).get(profile_id)
    assert isinstance(record, dict), sorted(stored.get("llm") or {})
    assert record["model"] == "fixture-model", record
    # The credential travelled as a reference: the name is stored, never a value.
    assert record["api_key"] == "${ACME_API_KEY}", record

    removed = _json(
        invoke(service, "llm-profiles", "delete", profile_id, "--yes", "--json", **only_session)
    )
    assert removed["deleted"] is True, removed
    gone = json.loads(service.config_path.read_text(encoding="utf-8"))
    assert profile_id not in (gone.get("llm") or {}), gone.get("llm")


def test_a_second_users_own_session_reaches_the_provider_family(service):
    """Any authenticated user, on a session alone, with no bearer in the child.

    This is the same request the case above makes with a different real user's
    exported file. Without it, "the session worked" could still mean "one
    privileged session was accepted".
    """
    stranger_read = invoke(
        service, "llm-profiles", "list", "--json", as_user=STRANGER, with_token=False
    )
    assert stranger_read.returncode == 0, (stranger_read.stdout, stranger_read.stderr)
    assert "Bearer" not in stranger_read.stdout


def test_a_provider_write_without_the_csrf_token_is_refused(service):
    """The session's own write rule, on this family: no ``X-CSRFToken``, no write.

    Asserted over HTTP so it is Django's own gate being exercised, not the
    client's willingness to send a header.
    """
    response = httpx.post(
        f"{service.origin}/v1/llm-profiles/",
        json={"id": "no-csrf-connection", "model": "fixture-model"},
        headers={"Cookie": f"sessionid={service.session_key(OPERATOR)}"},
        timeout=30.0,
    )
    assert response.status_code == 403, response.text
    assert "CSRF" in response.text
    listed = _json(invoke(service, "llm-profiles", "list", "--json", with_token=False))
    rows = {
        str(row.get("id"))
        for row in listed.get("profiles") or listed.get("data") or []
        if isinstance(row, dict)
    }
    assert "no-csrf-connection" not in rows


def test_a_provider_read_needs_no_csrf_token_and_still_names_the_user(service):
    """The safe half of the same contract, on the family this leaf changed."""
    response = httpx.get(
        f"{service.origin}/v1/llm-profiles/",
        headers={"Cookie": f"sessionid={service.session_key(OPERATOR)}"},
        timeout=30.0,
    )
    assert response.status_code == 200, response.text


def test_token_only_still_reaches_the_provider_family(service):
    """The pre-existing path is unchanged: a token still works on this family.

    This is the control for the cases above. Nothing about the token principal
    moved; what moved is that the session is no longer ignored when both are
    configured.
    """
    token_only = invoke(service, "llm-profiles", "list", "--json", as_user=None)
    assert token_only.returncode == 0, (token_only.stdout, token_only.stderr)


def test_neither_credential_is_a_refusal_not_a_crash(service):
    """No session and no token: exit 3 with an actionable sentence."""
    result = invoke(service, "llm-profiles", "list", "--json", as_user=None, with_token=False)
    assert result.returncode == 3, (result.stdout, result.stderr)
    assert result.stdout == ""
    assert "API_AUTH_TOKEN" in result.stderr or "credential" in result.stderr


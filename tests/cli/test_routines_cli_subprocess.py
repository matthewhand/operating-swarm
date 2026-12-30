"""The real ``os-cli routines`` verbs, as child processes, against a **real**
disposable Django API that persisted the rows itself.

The other two files in this area stub the transport or the command. This one
exists because the property that matters cannot be observed from inside the
process that made the claim: that a routine a *server* stored is the thing an
*unattended client process* reads back, changes, dry-runs and deletes, with the
same values, in the shape a script parses, under the same authorization.

Shape of the proof, and its limits
----------------------------------
* The backend is a **real Django/DRF server process** — ``manage.py runserver``
  on an ephemeral loopback port, this repository's own ``src``, launched by this
  test and torn down with it. It runs in the mode that matters: ``DJANGO_DEBUG``
  false, an ``API_AUTH_TOKEN`` set, so ``ENABLE_API_AUTH`` is on and
  ``HasValidTokenOrSession`` is the real gate. There is no stub, no mock and no
  replayed payload anywhere in this file.
* The rows are written by the **real** endpoints over HTTP: ``POST
  /v1/agents/<id>/routines/`` and ``PATCH .../<rid>/``, into the real
  ``core.routines`` store on a temporary file. ``SWARM_AGENT_ROUTINES_PATH``
  points that store at a per-test directory, so nothing here can read or write the
  operator's own routines file.
* The store is **file-backed, not model-backed**. A routine row is a JSON row in
  ``routines.json``, not a Django ORM model. So what this file proves is the REST
  contract, the store's validation, the authorization gate and the CLI binding.
  It does **not** prove anything about model inference: no seat was dispatched,
  no provider was contacted, and ``routines run`` was never invoked — it is the
  one command here that spends a real turn, so its *refusal without ``--yes``*
  is asserted and its execution is out of scope by construction.
* The CLI is the **real entrypoint** in a real child process with stdin closed
  and no TTY, with its own ``HOME``/``XDG_CONFIG_HOME``, so it cannot read or
  write the operator's real configuration, and ``SWARM_SKIP_DOTENV`` stops the
  developer's ``~/.config/swarm/.env`` leaking in.
* Cross-surface read-back is done twice, on purpose: once through the **REST
  endpoint the WebUI editor itself calls** (``GET .../routines/<rid>/``), and once
  against the **store file** the server wrote. A CLI that reshaped the payload,
  dropped a field or invented one fails; a CLI that wrote somewhere the WebUI does
  not read also fails.
* Everything about a live deployment — the review instances, their configuration
  and their database — is out of scope here and belongs to the integration lead's
  evidence.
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
from urllib.parse import quote

import httpx
import pytest

from helpers.swarm_subprocess import windows_swarm_paths
from swarm.core.proc import kill_tree, spawn_kwargs

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC = REPO_ROOT / "src"

#: A fixture credential. Not a real key, not an operator's, and never echoed.
TOKEN = "fixture-token-for-the-routines-parity-proof"

#: A topology-free fixture identity, used in place of a real seat name.
SEAT = "fixture-seat"
OTHER_SEAT = "other-fixture-seat"

STARTUP_TIMEOUT = 90.0
REQUEST_TIMEOUT = 30.0


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _wait_until_answering(origin: str, process: subprocess.Popen) -> None:
    """Block until the server answers the collection endpoint, or fail loudly.

    A server that never came up would otherwise surface as a connection error on
    the first CLI call, and the test would report a transport failure for what is
    actually a startup failure.
    """
    url = f"{origin}/v1/agents/{quote(SEAT, safe='')}/routines/"
    deadline = time.monotonic() + STARTUP_TIMEOUT
    last: Exception | None = None
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise AssertionError(
                f"the disposable server exited with {process.returncode} before answering"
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
            last = AssertionError(f"unexpected status {response.status_code}")
        time.sleep(0.25)
    raise AssertionError(f"the disposable server never answered: {last}")


class _DisposableApi:
    """A real Django/DRF server on an ephemeral loopback port, this test's own."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.port = _free_port()
        self.origin = f"http://127.0.0.1:{self.port}"
        self.routines_path = root / "state" / "routines.json"
        self.process: subprocess.Popen | None = None

    @property
    def env(self) -> dict[str, str]:
        """The child's whole environment.

        Built from scratch rather than inherited: an inherited
        ``API_AUTH_TOKEN`` or ``SWARM_API_BASE`` would point the disposable server
        and the CLI child at somebody's real deployment, which is exactly the
        accident this file exists to make impossible. Values are fixture values
        and a generated secret; no operator secret is read or echoed.
        """
        return {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(self.root / "home"),
            **windows_swarm_paths(self.root / "home"),
            "XDG_CONFIG_HOME": str(self.root / "home" / ".config"),
            "XDG_DATA_HOME": str(self.root / "home" / ".local" / "share"),
            "SWARM_SKIP_DOTENV": "1",
            "PYTHONPATH": str(SRC),
            "PYTHONDONTWRITEBYTECODE": "1",
            # Production-shaped on purpose: DEBUG is off, so the token is
            # required and the real permission class is the gate.
            "DJANGO_DEBUG": "false",
            "DJANGO_SECRET_KEY": "disposable-fixture-secret-not-a-real-key",
            "DJANGO_ALLOWED_HOSTS": "127.0.0.1,localhost,testserver",
            "DJANGO_DB_NAME": str(self.root / "state" / "db.sqlite3"),
            # The one store this server may touch. A disposable file, so the
            # operator's routines.json is unreachable from here.
            "SWARM_AGENT_ROUTINES_PATH": str(self.routines_path),
            "API_AUTH_TOKEN": TOKEN,
            "NO_COLOR": "1",
            "TERM": "dumb",
            "COLUMNS": "100",
        }

    def start(self) -> None:
        (self.root / "state").mkdir(parents=True, exist_ok=True)
        (self.root / "home" / ".config").mkdir(parents=True, exist_ok=True)
        env = self.env
        migrate = subprocess.run(
            [sys.executable, str(REPO_ROOT / "manage.py"), "migrate", "--noinput"],
            cwd=str(REPO_ROOT),
            env=env,
            capture_output=True,
            timeout=STARTUP_TIMEOUT,
        )
        if migrate.returncode != 0:  # pragma: no cover - startup failure
            raise AssertionError(
                f"migrate failed ({migrate.returncode}): {migrate.stderr.decode(errors='replace')[-2000:]}"
            )
        self.process = subprocess.Popen(
            [
                sys.executable,
                str(REPO_ROOT / "manage.py"),
                "runserver",
                f"127.0.0.1:{self.port}",
                "--noreload",
                "--skip-checks",
            ],
            cwd=str(REPO_ROOT),
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            **spawn_kwargs(),
        )
        _wait_until_answering(self.origin, self.process)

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

    # --- the cross-surface reads -------------------------------------------

    def _headers(self, token: str = TOKEN) -> dict[str, str]:
        return {"Authorization": f"Bearer {token}", "Accept": "application/json"}

    def rest_row(self, routine_id: str, *, token: str = TOKEN) -> dict:
        """``GET`` the endpoint the WebUI's editor opens with."""
        url = (
            f"{self.origin}/v1/agents/{quote(SEAT, safe='')}/routines/"
            f"{quote(routine_id, safe='')}/"
        )
        response = httpx.get(url, headers=self._headers(token), timeout=REQUEST_TIMEOUT)
        assert response.status_code == 200, response.text
        return response.json()

    def rest_collection(self) -> dict:
        url = f"{self.origin}/v1/agents/{quote(SEAT, safe='')}/routines/"
        response = httpx.get(url, headers=self._headers(), timeout=REQUEST_TIMEOUT)
        assert response.status_code == 200, response.text
        return response.json()

    def store_rows(self) -> list[dict]:
        """The rows on disk, as the server's own store file records them.

        Read directly rather than through the API: this is the canonical storage,
        so it answers "did the write actually land in the store" in a way a second
        read of the same view layer cannot.
        """
        if not self.routines_path.is_file():
            return []
        raw = json.loads(self.routines_path.read_text(encoding="utf-8"))
        rows = (raw.get("agents") or {}).get(SEAT) or []
        return [row for row in rows if isinstance(row, dict)]


@pytest.fixture
def api(tmp_path: Path):
    server = _DisposableApi(tmp_path)
    server.start()
    try:
        yield server
    finally:
        server.stop()


def _run_cli(
    api: _DisposableApi, args: list[str], *, token: str | None = TOKEN
) -> subprocess.CompletedProcess:
    """The real entrypoint, as a child process: stdin closed, no TTY.

    The child gets the disposable server's origin and its own ``HOME``; it does
    not inherit the developer's ``API_AUTH_TOKEN`` or ``SWARM_API_BASE``.
    """
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(api.root / "cli-home"),
        **windows_swarm_paths(api.root / "cli-home"),
        "XDG_CONFIG_HOME": str(api.root / "cli-home" / ".config"),
        "SWARM_SKIP_DOTENV": "1",
        "PYTHONPATH": str(SRC),
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUTF8": "1",
        "NO_COLOR": "1",
        "TERM": "dumb",
        "COLUMNS": "100",
        "SWARM_API_BASE": api.origin,
    }
    (api.root / "cli-home" / ".config").mkdir(parents=True, exist_ok=True)
    if token is not None:
        env["API_AUTH_TOKEN"] = token
    return subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", "routines", *args],
        capture_output=True,
        timeout=REQUEST_TIMEOUT * 4,
        stdin=subprocess.DEVNULL,
        cwd=str(REPO_ROOT),
        env=env,
    )


def _create(api: _DisposableApi, *args: str, token: str | None = TOKEN) -> dict:
    """Create through the CLI and return the row it printed."""
    result = _run_cli(api, ["create", SEAT, "--json", "--no-input", *args], token=token)
    assert result.returncode == 0, result.stderr.decode(errors="replace")
    assert result.stderr == b""
    return json.loads(result.stdout)


def _rid_of(row: dict) -> str:
    assert row["id"], row
    return str(row["id"])


# --- the write is the server's, and the CLI reads it back --------------------


def test_a_routine_created_by_the_cli_is_the_row_the_server_stored(api):
    """The falsifier this replaces: a payload assembled in the test and asserted
    against a constant. Here the value in the child's stdout is compared with the
    row the **real** endpoint persisted and with the row the **real** GET
    publishes — so a CLI that reshaped the payload, dropped a field or invented
    one fails.

    The trigger comes from a ``--file`` document, which is the contract's own
    answer to a nested request.
    """
    body = {
        "name": "Nightly triage",
        "description": "look at merged PRs",
        "instruction": "Review each merged PR and open a follow-up issue",
        "model": "",
        "trigger": {
            "kind": "github_pr_merged",
            "owner_repo": "acme/widgets",
            "event": "merged",
            "actor": "anyone",
        },
    }
    file_path = api.root / "create.json"
    file_path.write_text(json.dumps(body), encoding="utf-8")

    printed = _create(api, "--file", str(file_path))
    assert printed["object"] == "routine"
    assert printed["agent_id"] == SEAT
    assert printed["name"] == body["name"]
    assert printed["instruction"] == body["instruction"]
    assert printed["trigger"]["owner_repo"] == "acme/widgets"
    assert printed["when_to_run"]

    # Cross-surface read 1: the endpoint the WebUI editor opens with.
    rest = api.rest_row(_rid_of(printed))
    assert rest == printed

    # Cross-surface read 2: the canonical store file the server wrote.
    stored = [row for row in api.store_rows() if row["id"] == printed["id"]]
    assert len(stored) == 1, api.store_rows()
    assert stored[0]["name"] == body["name"]
    assert stored[0]["trigger"]["owner_repo"] == "acme/widgets"

    # And the collection the calendar's Routines tab lists contains it.
    assert printed["id"] in [row["id"] for row in api.rest_collection()["routines"]]


def test_list_json_is_byte_for_byte_the_servers_collection(api):
    """``--json`` is the payload unchanged. Compared against a fresh read of the
    same endpoint, not against a constant, so any reshaping fails."""
    _create(api, "--name", "One", "--instruction", "first")
    _create(api, "--name", "Two", "--instruction", "second")

    result = _run_cli(api, ["list", SEAT, "--json", "--no-input"])
    assert result.returncode == 0, result.stderr.decode(errors="replace")
    assert result.stderr == b""
    printed = json.loads(result.stdout)
    published = api.rest_collection()
    assert printed == published
    assert printed["object"] == "routine_list"
    assert sorted(row["name"] for row in printed["routines"]) == ["One", "Two"]


def test_the_read_verbs_never_write_a_routine_file_of_their_own(api):
    """No duplicate storage: a read's only effect is a GET, and the child must
    not resolve the operator's configuration into its own HOME either."""
    _create(api, "--name", "Readable", "--instruction", "read me")
    before = api.routines_path.read_bytes()

    for verb, extra in (("list", [SEAT]), ("show", None)):
        args = [verb, SEAT] if extra is None else [verb, *extra]
        if verb == "show":
            routine_id = api.rest_collection()["routines"][0]["id"]
            args += [routine_id]
        result = _run_cli(api, [*args, "--json", "--no-input"])
        assert result.returncode == 0, result.stderr.decode(errors="replace")

    assert api.routines_path.read_bytes() == before
    assert not (api.root / "cli-home" / ".config" / "swarm" / "swarm_config.json").exists()


# --- pause / resume are the server's two merges ------------------------------


def test_pause_then_resume_is_visible_from_the_endpoint_and_the_store(api):
    """The round trip an operator actually performs, checked on both surfaces.

    The intermediate pause is asserted through the **REST** read, so the claim
    "the CLI paused it" cannot be satisfied by the CLI agreeing with itself.
    """
    created = _create(api, "--name", "Switchable", "--instruction", "toggle me")
    routine_id = _rid_of(created)
    assert created["active"] is True

    paused = _run_cli(api, ["pause", SEAT, routine_id, "--json", "--no-input"])
    assert paused.returncode == 0, paused.stderr.decode(errors="replace")
    assert paused.stderr == b""
    assert json.loads(paused.stdout)["active"] is False
    assert api.rest_row(routine_id)["active"] is False
    stored = [row for row in api.store_rows() if row["id"] == routine_id][0]
    assert stored["active"] is False

    resumed = _run_cli(api, ["resume", SEAT, routine_id, "--json", "--no-input"])
    assert resumed.returncode == 0, resumed.stderr.decode(errors="replace")
    assert json.loads(resumed.stdout)["active"] is True
    assert api.rest_row(routine_id)["active"] is True


def test_a_pause_keeps_the_trigger_and_the_instruction(api):
    """Pausing must disarm, not delete: the fields that make ``resume`` a restore
    rather than a re-entry are still there afterwards."""
    created = _create(api, "--name", "Keeper", "--instruction", "keep this text")
    routine_id = _rid_of(created)
    assert _run_cli(api, ["pause", SEAT, routine_id, "--no-input"]).returncode == 0
    row = api.rest_row(routine_id)
    assert row["instruction"] == "keep this text"
    assert row["trigger"] == created["trigger"]


# --- the dry run is a dry run ----------------------------------------------


def test_the_dry_run_reports_what_it_would_send_and_changes_nothing(api):
    """The property that makes unattended use safe: ``test`` answers without
    running anything. Proven by the *absence* of a change — no history row, no
    instruction recorded — which is a stronger claim than a printed sentence.
    """
    created = _create(api, "--name", "Preview me", "--instruction", "do the thing")
    routine_id = _rid_of(created)
    before = api.routines_path.read_bytes()

    result = _run_cli(api, ["test", SEAT, routine_id, "--json", "--no-input"])
    assert result.returncode == 0, result.stderr.decode(errors="replace")
    assert result.stderr == b""
    printed = json.loads(result.stdout)

    # The server's own statement about side effects is present and is "none".
    assert printed["dry_run"] is True
    assert printed["preview"]["side_effects"] == "none"
    assert printed["preview"]["prompt"] == "do the thing"
    assert printed["preview"]["would_run_if_triggered"] is True

    # And nothing moved: same bytes, no history row, same stored row.
    assert api.routines_path.read_bytes() == before
    row = api.rest_row(routine_id)
    assert row["history"] == []
    assert api.store_rows()[0]["history"] == []


def test_the_dry_run_human_block_prints_the_servers_no_side_effects_sentence(api):
    created = _create(api, "--name", "Preview words", "--instruction", "say something")
    result = _run_cli(api, ["test", SEAT, _rid_of(created), "--no-input"])
    assert result.returncode == 0, result.stderr.decode(errors="replace")
    text = result.stdout.decode()
    assert "side_effects  none" in text
    assert "No messages sent, no PRs merged, instruction not executed." in text


# --- refusals ---------------------------------------------------------------


def test_a_run_with_no_credential_is_refused_by_the_real_permission_class(api):
    """``ENABLE_API_AUTH`` is on in this server, so the refusal is
    ``HasValidTokenOrSession``'s own — not a fixture's. Asserted on the exit
    class, on stdout staying empty, and on the token never appearing.
    """
    _create(api, "--name", "Guarded", "--instruction", "guarded")
    result = _run_cli(api, ["list", SEAT, "--json", "--no-input"], token=None)
    assert result.returncode == 3
    assert result.stdout == b""
    assert "exit 3: auth" in result.stderr.decode()
    assert TOKEN not in result.stderr.decode()
    assert "Traceback" not in result.stderr.decode()


def test_a_wrong_credential_is_refused_and_told_apart_from_a_missing_one(api):
    """Two different problems with two different fixes, so two different
    sentences — asserted by the difference between them, not by either alone."""
    _create(api, "--name", "Guarded twice", "--instruction", "guarded")
    wrong = _run_cli(api, ["list", SEAT, "--json", "--no-input"], token="not-the-token")
    missing = _run_cli(api, ["list", SEAT, "--json", "--no-input"], token=None)
    assert wrong.returncode == missing.returncode == 3
    assert "not accepted" in wrong.stderr.decode()
    assert "sets no API_AUTH_TOKEN" in missing.stderr.decode()
    assert wrong.stdout == missing.stdout == b""


def test_a_malformed_trigger_is_refused_by_the_store_with_its_own_reason(api):
    """The trigger grammar belongs to ``core.routines.public_trigger``. The
    refusal must reach the operator in the store's words, naming the kinds it
    accepts — a status code alone would not tell them what to fix."""
    file_path = api.root / "bad-trigger.json"
    file_path.write_text(
        json.dumps({"name": "Nope", "trigger": {"kind": "telepathy"}}),
        encoding="utf-8",
    )
    result = _run_cli(
        api, ["create", SEAT, "--file", str(file_path), "--no-input"]
    )
    assert result.returncode == 4
    assert result.stdout == b""
    message = result.stderr.decode()
    assert "exit 4: rejected" in message
    assert "Supported trigger kinds:" in message
    assert "github_pr_merged" in message
    # And nothing was written by the refused create.
    assert api.store_rows() == []


def test_an_absent_routine_is_reported_rather_than_treated_as_done(api):
    """"Never existed" and "already deleted" are different answers, and a
    delete that quietly succeeded on nothing would be the second reported as the
    first."""
    result = _run_cli(api, ["show", SEAT, "no-such-routine", "--no-input"])
    assert result.returncode == 4
    assert result.stdout == b""
    assert "Routine not found." in result.stderr.decode()

    removed = _create(api, "--name", "Temporary", "--instruction", "remove me")
    routine_id = _rid_of(removed)
    assert _run_cli(api, ["delete", SEAT, routine_id, "--yes", "--no-input"]).returncode == 0
    again = _run_cli(api, ["delete", SEAT, routine_id, "--yes", "--no-input"])
    assert again.returncode == 4
    assert "Routine not found." in again.stderr.decode()


def test_a_stale_row_is_refused_rather_than_silently_merged(api):
    """A routine that still carries an unfilled ``{{fill_in}}`` cannot be armed.
    This is the staleness case with teeth: the row on disk has not caught up with
    what the operator asked for, and the server says so instead of arming a
    routine that would fire a placeholder."""
    body = {
        "name": "Needs a repo",
        "instruction": "open a PR in {{owner_repo}}",
        "trigger": {"kind": "github_pr_merged", "owner_repo": "{{owner_repo}}"},
        "active": False,
    }
    file_path = api.root / "pending.json"
    file_path.write_text(json.dumps(body), encoding="utf-8")
    created = _create(api, "--file", str(file_path))
    routine_id = _rid_of(created)
    assert created["active"] is False
    assert created["pending_fill"] is True
    assert created["fill_in_keys"] == ["owner_repo"]

    # The human block names the slot, so an operator does not have to run --json
    # to learn what is blocking the arm.
    listed = _run_cli(api, ["list", SEAT, "--no-input"])
    assert "unfilled: owner_repo" in listed.stdout.decode()

    refused = _run_cli(api, ["resume", SEAT, routine_id, "--no-input"])
    assert refused.returncode == 4
    assert refused.stdout == b""
    message = refused.stderr.decode()
    assert "Cannot enable while fill-ins remain: owner_repo." in message
    assert "exit 4: rejected" in message

    # Unchanged on every surface: the refusal really wrote nothing.
    assert api.rest_row(routine_id)["active"] is False
    stored = [row for row in api.store_rows() if row["id"] == routine_id][0]
    assert stored["active"] is False


def test_a_duplicate_create_is_refused_with_the_existing_routines_id(api):
    """``DuplicateRoutineError`` carries the id of the row that already exists,
    which is the one thing an operator needs to go and open it. A client that
    pre-checked for duplicates would race the store; surfacing the 409 is both
    simpler and more accurate."""
    first = _create(api, "--name", "Twin", "--instruction", "same body")
    refused = _run_cli(
        api,
        ["create", SEAT, "--name", "Twin", "--instruction", "same body", "--no-input"],
    )
    assert refused.returncode == 4
    assert refused.stdout == b""
    assert _rid_of(first) in refused.stderr.decode()

    # And the documented way to insist works.
    second = _create(
        api, "--name", "Twin", "--instruction", "same body", "--allow-duplicate"
    )
    assert _rid_of(second) != _rid_of(first)
    assert len(api.store_rows()) == 2


def test_a_saved_routines_seat_cannot_be_retargeted_through_the_cli(api):
    """A-060's read-only seat, proven against the real store: ``agent_id`` is not
    in the PATCH whitelist, so the server refuses it. No create-then-delete
    workaround is offered either, because that would discard the run history."""
    created = _create(api, "--name", "Bound to a seat", "--instruction", "stay put")
    routine_id = _rid_of(created)
    file_path = api.root / "move.json"
    file_path.write_text(json.dumps({"agent_id": OTHER_SEAT}), encoding="utf-8")

    refused = _run_cli(
        api, ["update", SEAT, routine_id, "--file", str(file_path), "--no-input"]
    )
    assert refused.returncode == 4
    assert refused.stdout == b""
    assert "Unknown routine field(s): agent_id." in refused.stderr.decode()

    # The row is untouched, and it did not reappear under the other seat.
    assert api.rest_row(routine_id)["agent_id"] == SEAT
    assert len(api.store_rows()) == 1
    other_rows = (api.routines_path.read_text(encoding="utf-8")).count(OTHER_SEAT)
    assert other_rows == 0


def test_the_live_fire_is_refused_without_yes_and_never_reaches_the_store(api):
    """``run`` is the one command here that spends a real model turn, so the
    refusal has to happen in the client before any request. Asserted on the
    store as well as the exit code: no history row appeared.
    """
    created = _create(api, "--name", "Live", "--instruction", "would cost a turn")
    routine_id = _rid_of(created)
    before = api.routines_path.read_bytes()

    result = _run_cli(api, ["run", SEAT, routine_id, "--no-input"])
    assert result.returncode == 2
    assert result.stdout == b""
    message = result.stderr.decode()
    assert "Pass --yes to confirm" in message
    assert "routines test" in message
    assert api.routines_path.read_bytes() == before


def test_delete_is_refused_without_yes_and_the_row_survives(api):
    """It takes the row's ``history`` with it and there is no undelete."""
    created = _create(api, "--name", "Precious", "--instruction", "history matters")
    routine_id = _rid_of(created)

    refused = _run_cli(api, ["delete", SEAT, routine_id, "--no-input"])
    assert refused.returncode == 2
    assert refused.stdout == b""
    assert "recorded history" in refused.stderr.decode()
    assert api.rest_row(routine_id)["id"] == routine_id


def test_a_wrong_command_line_is_a_usage_error_before_any_request(api):
    """A bad flag never becomes a request, so a typo cannot half-apply a write.

    The store already holds a row here, so "unchanged" is a comparison of real
    bytes rather than the absence of a file — the store file is only published on
    a write, and comparing two absences would prove nothing.
    """
    created = _create(api, "--name", "Untouched", "--instruction", "stay exactly")
    before = api.routines_path.read_bytes()
    assert before

    result = _run_cli(api, ["update", SEAT, _rid_of(created), "--seat", OTHER_SEAT, "--no-input"])
    assert result.returncode == 2
    assert result.stdout == b""
    assert "No such option" in result.stderr.decode()
    assert api.routines_path.read_bytes() == before

    empty = _run_cli(api, ["update", SEAT, _rid_of(created), "--no-input"])
    assert empty.returncode == 2
    assert "nothing to change" in empty.stderr.decode()
    assert api.routines_path.read_bytes() == before


def test_a_server_that_cannot_answer_is_the_unavailable_class(api, tmp_path):
    """Pointed at a loopback port with nothing listening, the client has to say
    the server did not answer — not that the routine is missing."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        dead_port = probe.getsockname()[1]
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(tmp_path / "dead-home"),
        **windows_swarm_paths(tmp_path / "dead-home"),
        "SWARM_SKIP_DOTENV": "1",
        "PYTHONPATH": str(SRC),
        "NO_COLOR": "1",
        "TERM": "dumb",
        "COLUMNS": "100",
        "SWARM_API_BASE": f"http://127.0.0.1:{dead_port}",
        "API_AUTH_TOKEN": TOKEN,
    }
    result = subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", "routines", "list", SEAT, "--json"],
        capture_output=True,
        timeout=60,
        stdin=subprocess.DEVNULL,
        cwd=str(REPO_ROOT),
        env=env,
    )
    assert result.returncode == 5
    assert result.stdout == b""
    message = result.stderr.decode()
    assert "exit 5: unavailable" in message
    assert "SWARM_API_BASE" in message


# --- a real automation consumer ---------------------------------------------


def test_a_real_consumer_parses_the_output_and_decides_from_it(api, tmp_path: Path):
    """An automation consumer, run the way automation runs it: no TTY, closed
    stdin, its own script file, and a decision made from the CLI's fields.

    The point is the *decision*. A consumer has to be able to tell an armed
    routine from a paused one, and a dry-run preview from a completed execution —
    otherwise the script is guessing, which is the gap this increment exists to
    close. The failed branch is run too, because a consumer that only ever sees
    the happy path has not been shown it can fail.
    """
    consumer = tmp_path / "consumer.py"
    consumer.write_text(
        """
import json
import subprocess
import sys

origin, seat, token = sys.argv[1], sys.argv[2], sys.argv[3]


def call(*args):
    done = subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", "routines", *args],
        capture_output=True,
        stdin=subprocess.DEVNULL,
        text=True,
    )
    return done


listed = call("list", seat, "--json", "--no-input")
if listed.returncode != 0:
    print(json.dumps({"ok": False, "why": listed.stderr.strip()}))
    raise SystemExit(1)

rows = json.loads(listed.stdout)["routines"]
armed = sorted(row["name"] for row in rows if row["active"] == True)
paused = sorted(row["name"] for row in rows if row["active"] == False)
print(json.dumps({"ok": True, "armed": armed, "paused": paused, "count": len(rows)}))
""".strip()
        + "\n",
        encoding="utf-8",
    )

    _create(api, "--name", "Armed one", "--instruction", "a")
    _create(api, "--name", "Paused one", "--instruction", "b", "--paused")

    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(tmp_path / "consumer-home"),
        **windows_swarm_paths(tmp_path / "consumer-home"),
        "SWARM_SKIP_DOTENV": "1",
        "PYTHONPATH": str(SRC),
        "NO_COLOR": "1",
        "TERM": "dumb",
        "COLUMNS": "100",
        "SWARM_API_BASE": api.origin,
        "API_AUTH_TOKEN": TOKEN,
    }
    (tmp_path / "consumer-home").mkdir(parents=True, exist_ok=True)
    decided = subprocess.run(
        [sys.executable, str(consumer), api.origin, SEAT, TOKEN],
        capture_output=True,
        timeout=120,
        stdin=subprocess.DEVNULL,
        cwd=str(REPO_ROOT),
        env=env,
    )
    assert decided.returncode == 0, decided.stderr.decode(errors="replace")
    decision = json.loads(decided.stdout)
    assert decision == {
        "ok": True,
        "armed": ["Armed one"],
        "paused": ["Paused one"],
        "count": 2,
    }

    # The failing branch, with its own nonzero exit: a consumer that only ever
    # sees the happy path has not been shown it can fail.
    (tmp_path / "consumer-home" / ".config").mkdir(parents=True, exist_ok=True)
    refused_env = dict(env)
    del refused_env["API_AUTH_TOKEN"]
    refused = subprocess.run(
        [sys.executable, str(consumer), api.origin, SEAT, TOKEN],
        capture_output=True,
        timeout=120,
        stdin=subprocess.DEVNULL,
        cwd=str(REPO_ROOT),
        env=refused_env,
    )
    assert refused.returncode == 1
    failure = json.loads(refused.stdout)
    assert failure["ok"] is False
    assert "exit 3: auth" in failure["why"]

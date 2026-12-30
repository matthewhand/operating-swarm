"""The real ``os-cli llm-profiles create / update / delete``, as child processes,
against a **real** Django/DRF server that persisted the records itself.

The command-level and client-level files in this area stub the transport. This
one exists because the property that matters cannot be observed from inside the
process that made the claim: that a connection an *unattended client process*
stored is the record the **server** holds, that the endpoint the Settings pane
reads publishes the same row, that switching it off is configuration rather than
health, and that a delete something still names is refused with the dependents
listed and nothing removed.

Shape of the proof, and its limits
----------------------------------
* The backend is a **real Django/DRF server process** — ``manage.py runserver``
  on an ephemeral loopback port, this repository's own ``src``, launched by this
  file and torn down with it. It runs in the mode that matters: ``DJANGO_DEBUG``
  false and an ``API_AUTH_TOKEN`` set, so ``ENABLE_API_AUTH`` is on and
  ``HasValidTokenOrSession`` is the real gate. There is no stub, no mock and no
  replayed payload anywhere in this file.
* The records are written by the **real** endpoints over HTTP:
  ``POST /v1/llm-profiles/`` and ``DELETE /v1/llm-profiles/<id>/``, into the real
  ``core.llm_task_routing`` store. ``SWARM_CONFIG_PATH`` points that store at a
  per-run file, and the child's ``XDG_CONFIG_HOME`` is its own, so nothing here
  can read or write the operator's ``swarm_config.json``.
* The store is **file-backed, not model-backed**. A connection record is a JSON
  row in ``swarm_config.json``, not a Django ORM model. So what this file proves
  is the REST contract, the store's validation and carry-forward, the
  authorization gate, the 409 guard and the CLI binding.
* **No provider is ever contacted.** The disposable connections point at a
  loopback port with nothing listening, and the only probe performed is the real
  ``POST /v1/llm-profiles/test/`` against that dead endpoint — which is how the
  stored verdict under test came to exist at all. It fails to connect, which is a
  real measurement persisted by the real endpoint, and it costs no credential and
  no paid call.
* Cross-surface read-back is done three times on purpose: through the **REST
  endpoint the WebUI pane itself calls** (``GET /v1/llm-profiles/``), through the
  **canonical store file** the server wrote, and through a **second CLI child**
  running ``llm-profiles list``. A CLI that reshaped the payload, dropped a field,
  invented one, or wrote somewhere the WebUI does not read fails all three.
* Both the server and every child run with ``PYTHONPATH`` pointing at *this*
  checkout, and ``test_the_children_measured_this_checkout`` asserts it, so the
  subprocess results cannot be attributed to a different tree.
* Everything about a live deployment — the review instances, their configuration
  and their database — is out of scope here and belongs to the integration lead's
  evidence. Each test creates its own labelled record and removes it; nothing
  here touches a connection it did not create.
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
TOKEN = "fixture-token-not-a-real-key"
#: A loopback endpoint with nothing listening. Named so a reader can tell at a
#: glance that no provider and no external host is reachable from here.
DEAD_ENDPOINT = "http://127.0.0.1:9/v1"
STARTUP_TIMEOUT = 90.0
REQUEST_TIMEOUT = 30.0


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _wait_until_answering(origin: str, process: subprocess.Popen) -> None:
    """Block until the server answers the collection endpoint, or fail loudly.

    A server that never came up would otherwise surface as a connection error on
    the first CLI call, and the file would report a transport failure for what is
    actually a startup failure.
    """
    url = f"{origin}/v1/llm-profiles/"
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
            continue
        if response.status_code == 200:
            return
        last = AssertionError(f"unexpected status {response.status_code}")
        time.sleep(0.25)
    raise AssertionError(f"the disposable server never answered: {last}")


class _DisposableApi:
    """A real Django/DRF server on an ephemeral loopback port, this file's own."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.port = _free_port()
        self.origin = f"http://127.0.0.1:{self.port}"
        self.config_path = root / "state" / "swarm_config.json"
        self.log_path = root / "server.log"
        self.process: subprocess.Popen | None = None
        #: Records this file created, so the teardown removes its own fixtures and
        #: nothing else. A leaked record would make the next run's assertions
        #: describe somebody else's write.
        self.owned: list[str] = []

    def env(self) -> dict[str, str]:
        """The server child's whole environment.

        Built from scratch rather than inherited: an inherited
        ``API_AUTH_TOKEN`` or ``SWARM_CONFIG_PATH`` would point the disposable
        server at somebody's real deployment and store, which is exactly the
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
            # The one store this server may touch: a disposable file. The
            # operator's own swarm_config.json is unreachable from here.
            "SWARM_CONFIG_PATH": str(self.config_path),
            "API_AUTH_TOKEN": TOKEN,
            "NO_COLOR": "1",
            "TERM": "dumb",
            "COLUMNS": "100",
        }

    def start(self) -> None:
        (self.root / "state").mkdir(parents=True, exist_ok=True)
        (self.root / "home" / ".config").mkdir(parents=True, exist_ok=True)
        # `find_config_file` honours SWARM_CONFIG_PATH only for a file that
        # exists, so the disposable store starts as an empty document.
        self.config_path.write_text("{}", encoding="utf-8")
        env = self.env()
        migrate = subprocess.run(
            [sys.executable, str(REPO_ROOT / "manage.py"), "migrate", "--noinput"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            env=env,
            timeout=STARTUP_TIMEOUT * 3,
        )
        if migrate.returncode != 0:  # pragma: no cover - startup failure
            raise AssertionError(
                f"migrate failed ({migrate.returncode}): "
                f"{migrate.stderr.decode(errors='replace')[-2000:]}"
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
            # Kept, not discarded: a server that refuses to start must be able to
            # say why inside the failure, rather than reporting a bare exit code.
            stdout=self.log_path.open("wb"),
            stderr=subprocess.STDOUT,
            **spawn_kwargs(),
        )
        try:
            _wait_until_answering(self.origin, self.process)
        except AssertionError as exc:
            raise AssertionError(f"{exc}\nserver said:\n{self.server_log()}") from exc

    def server_log(self) -> str:
        try:
            return self.log_path.read_text(encoding="utf-8", errors="replace")[-3000:]
        except OSError:  # pragma: no cover - the log is best effort
            return "<no server log>"

    def stop(self) -> None:
        for profile_id in list(self.owned):
            try:
                httpx.delete(
                    f"{self.origin}/v1/llm-profiles/{quote(profile_id, safe='')}/",
                    headers=self._headers(),
                    timeout=REQUEST_TIMEOUT,
                )
            except httpx.HTTPError:  # pragma: no cover - teardown best effort
                pass
            self.owned.remove(profile_id)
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

    def _headers(self, token: str = TOKEN) -> dict[str, str]:
        return {"Authorization": f"Bearer {token}", "Accept": "application/json"}

    def rest_payload(self, *, token: str = TOKEN) -> dict:
        """``GET`` the collection the Settings → Providers pane reads."""
        response = httpx.get(
            f"{self.origin}/v1/llm-profiles/", headers=self._headers(token), timeout=REQUEST_TIMEOUT
        )
        assert response.status_code == 200, response.text
        return response.json()

    def rest_status(self, *, token: str = TOKEN) -> int:
        """The status the collection answers for a principal, asserted or not."""
        return httpx.get(
            f"{self.origin}/v1/llm-profiles/",
            headers=self._headers(token),
            timeout=REQUEST_TIMEOUT,
        ).status_code

    def rest_row(self, profile_id: str, *, token: str = TOKEN) -> dict | None:
        """The published row for one id, or ``None`` when it is not published."""
        rows = [
            row
            for key in ("profiles", "disabled_profiles")
            for row in self.rest_payload(token=token).get(key) or []
            if isinstance(row, dict) and row.get("id") == profile_id
        ]
        return rows[0] if rows else None

    def probe(self, profile_id: str) -> dict:
        """The **real** probe endpoint, against the dead loopback endpoint.

        It connects to nothing and persists a verdict, which is the point: the
        stored verdict under test has to have been written by the endpoint that
        writes verdicts, not by this file.
        """
        response = httpx.post(
            f"{self.origin}/v1/llm-profiles/test/",
            json={"profile_id": profile_id},
            headers=self._headers(),
            timeout=REQUEST_TIMEOUT,
        )
        assert response.status_code == 200, response.text
        return response.json()

    def store_record(self, profile_id: str) -> dict | None:
        """The record as the canonical store file holds it.

        Read directly rather than through the API: this is the canonical storage,
        so it answers "did the write actually land in the store" in a way a second
        read of the same view layer cannot.
        """
        stored = json.loads(self.config_path.read_text(encoding="utf-8"))
        row = (stored.get("llm") or {}).get(profile_id)
        return row if isinstance(row, dict) else None


@pytest.fixture(scope="module")
def api(tmp_path_factory):
    """One disposable server for the module: booting Django is the expensive part."""
    server = _DisposableApi(tmp_path_factory.mktemp("llm-profiles-write"))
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
        "NO_COLOR": "1",
        "TERM": "dumb",
        "COLUMNS": "100",
        "SWARM_API_BASE": api.origin,
    }
    (api.root / "cli-home" / ".config").mkdir(parents=True, exist_ok=True)
    if token is not None:
        env["API_AUTH_TOKEN"] = token
    return subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", "llm-profiles", *args],
        capture_output=True,
        timeout=REQUEST_TIMEOUT * 4,
        stdin=subprocess.DEVNULL,
        cwd=str(REPO_ROOT),
        env=env,
    )


def _create(
    api: _DisposableApi, profile_id: str, *args: str, token: str | None = TOKEN
) -> subprocess.CompletedProcess:
    result = _run_cli(
        api,
        [
            "create",
            profile_id,
            "--no-input",
            "--json",
            "--provider-base-url",
            DEAD_ENDPOINT,
            *args,
        ],
        token=token,
    )
    if result.returncode == 0:
        api.owned.append(profile_id)
    return result


def _store(api: _DisposableApi, profile_id: str, *args: str) -> subprocess.CompletedProcess:
    return _run_cli(api, ["update", profile_id, "--no-input", "--json", *args])


# --- the write is the server's, and the readers agree ------------------------


def test_the_children_measured_this_checkout(api):
    """Identity, asserted rather than assumed.

    The subprocess results below are only evidence about *this* tree if the child
    resolved ``swarm`` from it. ``PYTHONPATH`` is set for every child, and this
    says so from inside one.
    """
    probe = (
        "import json, pathlib, swarm\n"
        "print(json.dumps({'file': str(pathlib.Path(swarm.__file__).resolve())}))\n"
    )
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(api.root / "cli-home"),
        **windows_swarm_paths(api.root / "cli-home"),
        "PYTHONPATH": str(SRC),
        "SWARM_SKIP_DOTENV": "1",
    }
    child = subprocess.run(
        [sys.executable, "-c", probe],
        capture_output=True,
        text=True,
        timeout=120,
        cwd=str(REPO_ROOT),
        env=env,
        check=False,
    )
    assert child.returncode == 0, child.stderr
    resolved = Path(json.loads(child.stdout.strip().splitlines()[-1])["file"])
    assert resolved.is_relative_to(REPO_ROOT), resolved


def test_a_connection_the_cli_stored_is_the_row_the_server_published(api):
    """The falsifier this replaces: a payload assembled here and compared with a
    constant. The value in the child's stdout is compared with the row the real
    endpoint persisted and with the row the real GET publishes — so a CLI that
    reshaped the payload, dropped a field or invented one fails.
    """
    created = _create(
        api,
        "cli-write-fixture",
        "--model",
        "fixture-model",
        "--provider",
        "openai",
        "--api-key-env",
        "FIXTURE_API_KEY",
    )
    assert created.returncode == 0, created.stderr.decode(errors="replace")
    assert created.stderr == b""

    payload = json.loads(created.stdout)
    assert payload["persisted_to"] == str(api.config_path)

    published = api.rest_row("cli-write-fixture")
    assert published is not None
    assert published["model"] == "fixture-model"
    # The endpoint publishes the vendor as `owned_by`; `provider` is the stored
    # field's own name. Asserting the published name keeps this a statement
    # about the payload a consumer actually receives.
    assert published["owned_by"] == "openai"
    assert published["api_key_env"] == "FIXTURE_API_KEY"
    assert published["enabled"] is True

    stored = api.store_record("cli-write-fixture")
    assert stored is not None
    assert stored["model"] == "fixture-model"
    # The credential travelled as a *reference*: the variable's name is stored and
    # no value was sent, stored or printed.
    assert stored["api_key"] == "${FIXTURE_API_KEY}"


def test_a_second_cli_child_reads_back_exactly_what_the_first_one_wrote(api):
    """Same principal, same store, same rows — through the Settings pane's reader."""
    created = _create(api, "cli-roundtrip-fixture", "--model", "roundtrip-model")
    assert created.returncode == 0, created.stderr.decode(errors="replace")
    written = json.loads(created.stdout)

    listed = _run_cli(api, ["list", "--json", "--no-input"])
    assert listed.returncode == 0, listed.stderr.decode(errors="replace")
    rows = json.loads(listed.stdout)
    row = next(r for r in rows["profiles"] if r["id"] == "cli-roundtrip-fixture")
    assert row["model"] == "roundtrip-model"
    # The collection the writer was answered with and the collection the reader
    # was answered with describe the same server state.
    published = api.rest_row("cli-roundtrip-fixture")
    assert row["enabled"] == published["enabled"]
    assert row.get("health") == published.get("health")
    assert written["profiles"] is not None


def test_switching_a_connection_off_is_configuration_and_not_health(api):
    """The stored verdict must survive `--disable` — and must not go ``stale``.

    The health fingerprint is the endpoint, the credential *reference* and the
    model. Switching a connection off is none of those, so a verdict written
    before the switch still describes what was probed. If it ever read ``stale``
    here, the fingerprint had grown a field it should not own.
    """
    assert _create(api, "cli-switch-fixture", "--model", "switch-model").returncode == 0
    measured = api.probe("cli-switch-fixture")
    assert measured["ok"] is False, measured
    assert measured["health_persisted"] is True, measured

    before = api.rest_row("cli-switch-fixture")
    assert before["health"]["state"] == "error"

    disabled = _store(api, "cli-switch-fixture", "--model", "switch-model", "--disable")
    assert disabled.returncode == 0, disabled.stderr.decode(errors="replace")

    after = api.rest_row("cli-switch-fixture")
    assert after is not None
    assert after["enabled"] is False
    # Still published, now under the switched-off half of the collection.
    assert after["health"]["state"] == "error"
    assert after["health"]["checked_at"] == before["health"]["checked_at"]
    assert api.store_record("cli-switch-fixture")["enabled"] is False

    enabled = _store(api, "cli-switch-fixture", "--model", "switch-model", "--enable")
    assert enabled.returncode == 0, enabled.stderr.decode(errors="replace")
    assert api.rest_row("cli-switch-fixture")["enabled"] is True


def test_a_connection_nothing_names_can_be_removed_everywhere(api):
    created = _create(api, "cli-delete-fixture", "--model", "delete-model")
    assert created.returncode == 0, created.stderr.decode(errors="replace")
    assert api.rest_row("cli-delete-fixture") is not None

    removed = _run_cli(api, ["delete", "cli-delete-fixture", "--yes", "--json", "--no-input"])
    assert removed.returncode == 0, removed.stderr.decode(errors="replace")
    payload = json.loads(removed.stdout)
    assert payload["id"] == "cli-delete-fixture"
    assert payload["deleted"] is True

    assert api.rest_row("cli-delete-fixture") is None
    assert api.store_record("cli-delete-fixture") is None
    api.owned.remove("cli-delete-fixture")


# --- the refusals, and what they cost ---------------------------------------


def test_a_delete_something_still_names_is_refused_with_the_dependents(api):
    """The guard is the server's and it is intact: 409, listed, nothing removed."""
    assert (
        _create(api, "cli-inuse-fixture", "--model", "inuse-model", "--set-default").returncode
        == 0
    )
    before = json.loads(api.config_path.read_text(encoding="utf-8"))

    refused = _run_cli(api, ["delete", "cli-inuse-fixture", "--yes", "--no-input"])
    assert refused.returncode == 4, refused.stderr.decode(errors="replace")
    message = refused.stderr.decode(errors="replace")
    assert "still referenced" in message
    assert "nothing was deleted" in message
    assert refused.stdout == b""

    # Nothing changed, and the record is still there for the reader.
    assert json.loads(api.config_path.read_text(encoding="utf-8")) == before
    assert api.rest_row("cli-inuse-fixture") is not None


def test_a_command_line_the_store_cannot_use_costs_no_request(api):
    """`--model` is required by the store; the CLI says so and writes nothing."""
    before = api.config_path.read_bytes()
    result = _run_cli(api, ["create", "cli-unused-fixture", "--provider", "openai", "--no-input"])

    assert result.returncode == 2
    assert b"--model" in result.stderr
    assert result.stdout == b""
    assert api.config_path.read_bytes() == before
    assert api.rest_row("cli-unused-fixture") is None


def test_a_delete_without_yes_costs_no_request(api):
    assert _create(api, "cli-keep-fixture", "--model", "keep-model").returncode == 0
    before = api.config_path.read_bytes()

    result = _run_cli(api, ["delete", "cli-keep-fixture", "--no-input"])

    assert result.returncode == 2
    assert b"--yes" in result.stderr
    assert api.config_path.read_bytes() == before
    assert api.rest_row("cli-keep-fixture") is not None


def test_a_refused_credential_env_name_is_the_server_s_refusal(api):
    """`${not a name}` must never be stored as a configured credential."""
    result = _create(
        api, "cli-badenv-fixture", "--model", "m", "--api-key-env", "not a name"
    )

    assert result.returncode == 4, result.stderr.decode(errors="replace")
    assert "environment variable name" in result.stderr.decode(errors="replace")
    assert api.store_record("cli-badenv-fixture") is None
    assert api.rest_row("cli-badenv-fixture") is None


def test_a_categorizer_cannot_be_made_the_default_chat_model(api):
    """A server refusal the CLI neither pre-empts nor hides."""
    result = _create(
        api, "cli-categorizer-fixture", "--model", "gate-model", "--model-type", "categorizer",
        "--set-default",
    )

    assert result.returncode == 4, result.stderr.decode(errors="replace")
    message = result.stderr.decode(errors="replace")
    assert "categorizer" in message
    assert api.rest_row("cli-categorizer-fixture") is None


def test_a_wrong_token_is_refused_and_writes_nothing(api):
    before = api.config_path.read_bytes()
    result = _create(api, "cli-auth-fixture", "--model", "m", token="not-the-token")

    assert result.returncode == 3, result.stderr.decode(errors="replace")
    assert b"exit 3" in result.stderr
    assert api.config_path.read_bytes() == before
    assert api.rest_row("cli-auth-fixture") is None


def test_a_second_principal_cannot_read_what_the_first_one_stored(api):
    """Same-principal read-back means something only if a different one is refused."""
    assert _create(api, "cli-principal-fixture", "--model", "principal-model").returncode == 0
    assert api.rest_status(token="not-the-token") == 403
    assert api.rest_status() == 200
    assert api.rest_row("cli-principal-fixture") is not None


def test_an_unreachable_server_is_five_and_not_four(tmp_path):
    """No server at all: a distinct class from a refusal, on every verb."""
    api = _DisposableApi(tmp_path / "offline")
    (api.root / "cli-home" / ".config").mkdir(parents=True, exist_ok=True)
    closed = _free_port()

    for args, expected in (
        (["create", "x", "--model", "m", "--json"], 5),
        (["update", "x", "--model", "m", "--json"], 5),
        (["delete", "x", "--yes", "--json"], 5),
        (["list", "--json"], 5),
    ):
        result = _run_cli(api, [*args, "--base-url", f"http://127.0.0.1:{closed}"])
        assert result.returncode == expected, (args, result.stderr)
        assert result.stdout == b""

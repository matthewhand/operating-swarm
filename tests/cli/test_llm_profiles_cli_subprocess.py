"""The real ``os-cli llm-profiles list``, as a child process, over a verdict the
real backend persisted.

The other two test files in this area stub the transport or the command. This
one exists because the property that matters cannot be observed from inside the
process that made the claim: that the persisted connection verdict a *server*
wrote is the thing an *unattended client process* reads back, with the same
value, in the shape a script parses.

Shape of the proof, and its limits:

* the verdict is written by the **real** endpoint, ``POST /v1/llm-profiles/test/``
  with a stored ``profile_id``, which persists onto a real config file this test
  wrote. The provider's HTTP call is stubbed — no paid provider, no live
  service — so what is proven is the *persistence and read-back* path, not that
  a provider answered;
* the payload served over HTTP is the one the **real** ``GET
  /v1/llm-profiles/`` view produced in the same process, byte-for-byte;
* the transport hop is a **disposable localhost fixture** on an ephemeral port,
  bound by this test and torn down with it. It replays that payload and demands
  the Bearer header, so the child is exercised through a real socket, real
  auth refusal and real exit statuses without a deployed service;
* the CLI is the **real entrypoint** in a real child process with stdin closed
  and no TTY, with its own ``HOME``/``XDG_CONFIG_HOME`` so it cannot read or
  write the operator's real configuration.

Everything about a live deployment — the actual review instances, their
configuration and their database — is out of scope here and belongs to the
integration lead's evidence.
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

import pytest

from helpers.swarm_subprocess import windows_swarm_paths
from rest_framework.test import APIClient

from swarm.core import llm_task_routing as routing
from swarm.core.remotes import HttpResult

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC = REPO_ROOT / "src"

TOKEN = "fixture-token-not-a-secret"

CONNECTION = {
    "provider": "acme",
    "model": "acme-model",
    "base_url": "https://provider.example.test/v1",
    "api_key": "${ACME_API_KEY}",
}


# --- the real backend --------------------------------------------------------


@pytest.fixture(autouse=True)
def _disable_api_auth(settings):
    """The in-process calls go through DRF's test client. A host ``.env``
    carrying a real ``API_AUTH_TOKEN`` would flip ``ENABLE_API_AUTH`` on and
    403 them; the CLI's own authentication is exercised against the fixture
    below instead, where the refusal is a deliberate fixture."""
    settings.ENABLE_API_AUTH = False


@pytest.fixture
def config_path(tmp_path: Path) -> Path:
    path = tmp_path / "operator" / "swarm_config.json"
    routing.persist_named_llm_profile(profile_id="acme", spec=dict(CONNECTION), config_path=path)
    return path


@pytest.fixture(autouse=True)
def _config_from_disk(config_path: Path):
    """Point every reader *and* writer at this test's file.

    A real ``load_raw_config`` would resolve the operator's own
    ``~/.config/swarm/swarm_config.json``: reading it would make this test
    assert on somebody's machine, writing it would be worse.
    """

    def _load(_config_path=None):
        return json.loads(config_path.read_text(encoding="utf-8")), config_path

    with patch("swarm.core.remotes.load_raw_config", side_effect=_load):
        yield config_path


def _probe_result(status=200, body=None, error="", latency_ms=12, text=""):
    return HttpResult(
        status=status,
        body=body,
        text=text,
        error=error,
        url="https://provider.example.test/v1/models",
        latency_ms=latency_ms,
    )


def _check_the_stored_connection() -> dict:
    """POST the real probe endpoint for the stored connection. Returns its answer."""
    with patch(
        "swarm.core.llm_profile_probe.http_json",
        return_value=_probe_result(body={"data": [{"id": "acme-model"}]}),
    ):
        response = APIClient().post(
            "/v1/llm-profiles/test/", {"profile_id": "acme"}, format="json"
        )
    assert response.status_code == 200, response.content
    return response.json()


def _server_payload() -> dict:
    """What the real ``GET /v1/llm-profiles/`` publishes, right now."""
    response = APIClient().get("/v1/llm-profiles/")
    assert response.status_code == 200, response.content
    return response.json()


def _connection_row(payload: dict, profile_id: str = "acme") -> dict:
    rows = [
        row
        for key in ("profiles", "disabled_profiles")
        for row in payload.get(key) or []
        if isinstance(row, dict) and row.get("id") == profile_id
    ]
    assert rows, f"no row for {profile_id} in the published payload"
    return rows[0]


# --- the disposable localhost API -------------------------------------------


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):  # noqa: N802 — BaseHTTPRequestHandler's spelling
        self.server.requests.append(  # type: ignore[attr-defined]
            {"path": self.path, "authorization": self.headers.get("Authorization")}
        )
        required = self.server.token  # type: ignore[attr-defined]
        if required and self.headers.get("Authorization") != f"Bearer {required}":
            self._send(401, {"error": "API auth required"})
            return
        self._send(self.server.status, self.server.payload)  # type: ignore[attr-defined]

    def _send(self, status: int, payload: object) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):  # keep the child's request out of test output
        return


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
    """A loopback port with nothing listening on it."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


# --- the real child process --------------------------------------------------


def _run_cli(args: list[str], *, home: Path, env_extra: dict[str, str]) -> subprocess.CompletedProcess:
    """The real entrypoint, as a child process: stdin closed, no TTY."""
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home),
        **windows_swarm_paths(home),
        "XDG_CONFIG_HOME": str(home / ".config"),
        # The child must not read the developer's real ~/.config/swarm/.env.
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
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
        stdin=subprocess.DEVNULL,
        cwd=str(REPO_ROOT),
        env=env,
    )


@pytest.fixture
def child_home(tmp_path: Path) -> Path:
    home = tmp_path / "child-home"
    home.mkdir()
    return home


# --- the property ------------------------------------------------------------


def test_the_persisted_verdict_is_what_an_unattended_client_reads(
    config_path: Path, child_home: Path
):
    """Backend persists; CLI JSON matches it exactly.

    The falsifier this replaces: a payload assembled in the test and asserted
    against a constant. Here the value in the child's stdout is compared with
    the record the real writer wrote to disk, and with the row the real reader
    published — so a CLI that reshaped the payload, dropped a row or renamed a
    state fails.
    """
    measured = _check_the_stored_connection()
    assert measured["ok"] is True
    persisted = json.loads(config_path.read_text(encoding="utf-8"))["llm"]["acme"]
    payload = _server_payload()
    assert persisted["probe_health"]["status"] == "ok"
    assert _connection_row(payload)["health"]["state"] == "ok"

    with _serving(payload) as (origin, requests):
        result = _run_cli(
            ["llm-profiles", "list", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )

    assert result.returncode == 0, result.stderr
    assert result.stderr == ""
    printed = json.loads(result.stdout)
    assert printed == payload
    assert _connection_row(printed)["health"]["checked_at"] == persisted["probe_health"]["checked_at"]
    assert requests == [{"path": "/v1/llm-profiles/", "authorization": f"Bearer {TOKEN}"}]


def test_the_read_never_writes_a_configuration(config_path: Path, child_home: Path):
    """No duplicate storage: the command's only effect is a GET."""
    _check_the_stored_connection()
    payload = _server_payload()
    before = config_path.read_bytes()

    with _serving(payload) as (origin, _requests):
        result = _run_cli(
            ["llm-profiles", "list", "--json", "--base-url", origin, "--no-input"],
            home=child_home,
            env_extra={"API_AUTH_TOKEN": TOKEN},
        )

    assert result.returncode == 0, result.stderr
    assert config_path.read_bytes() == before
    # And the child never resolved the operator's own config into its own HOME.
    assert not (child_home / ".config" / "swarm" / "swarm_config.json").exists()


def test_an_edited_connection_reaches_the_client_as_stale(
    config_path: Path, child_home: Path
):
    """The stale path, end to end: edit the record the way Settings does, and
    the reader is told the old answer no longer describes what is configured."""
    _check_the_stored_connection()
    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={**CONNECTION, "base_url": "https://provider.example.test/v2"},
        config_path=config_path,
    )
    payload = _server_payload()
    assert _connection_row(payload)["health"]["state"] == "stale"

    with _serving(payload) as (origin, _requests):
        result = _run_cli(
            ["llm-profiles", "list", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )

    assert result.returncode == 0, result.stderr
    assert "stale" in result.stdout
    assert "the connection changed after that check" in result.stdout


def test_a_refused_credential_is_a_nonzero_exit_and_a_clean_channel_split(
    child_home: Path,
):
    """Error path: the exit class an unattended caller branches on, stdout left
    empty for the machine, and neither the token nor the body quoted back."""
    with _serving({"profiles": []}, status=401) as (origin, _requests):
        result = _run_cli(
            ["llm-profiles", "list", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )

    assert result.returncode == 3
    assert result.stdout == ""
    assert "exit 3: auth" in result.stderr
    assert TOKEN not in result.stderr
    assert "Traceback" not in result.stderr


def test_a_server_that_cannot_answer_is_reported_as_unavailable(child_home: Path):
    origin = f"http://127.0.0.1:{_closed_port()}"

    result = _run_cli(
        ["llm-profiles", "list", "--json", "--no-input"],
        home=child_home,
        env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
    )

    assert result.returncode == 5
    assert result.stdout == ""
    assert "exit 5: unavailable" in result.stderr
    assert "SWARM_API_BASE" in result.stderr


def test_a_run_without_a_token_is_refused_by_the_server_not_guessed_around(
    child_home: Path,
):
    """The fixture demands the bearer, exactly as the real API does when
    ``ENABLE_API_AUTH`` is on. No token means no request gets an answer."""
    payload = _server_payload()
    with _serving(payload) as (origin, requests):
        result = _run_cli(
            ["llm-profiles", "list", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin},
        )

    assert result.returncode == 3
    assert result.stdout == ""
    assert requests[0]["authorization"] is None


def test_the_wrong_command_line_is_a_usage_error_before_any_request(
    child_home: Path,
):
    payload = _server_payload()
    with _serving(payload) as (origin, requests):
        result = _run_cli(
            ["llm-profiles", "list", "--json-lines", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )

    assert result.returncode == 2
    assert requests == []


def test_a_real_consumer_parses_the_output_and_decides_from_it(
    config_path: Path, child_home: Path, tmp_path: Path
):
    """An automation consumer, run the way automation runs it.

    It reads the persisted verdict and branches on it, with no TTY and closed
    stdin. The point is the *decision*: a stored connection whose last check
    succeeded has to be distinguishable from one never checked, from a stale
    one, and from a broken one — otherwise the script is guessing, which is the
    failure this whole increment exists to remove.
    """
    _check_the_stored_connection()
    ok_payload = _server_payload()

    def _decide(payload: dict) -> dict:
        broken = [
            row["id"]
            for key in ("profiles", "disabled_profiles")
            for row in payload.get(key) or []
            if isinstance(row, dict)
            and isinstance(row.get("health"), dict)
            and row["health"].get("state") == "error"
        ]
        unchecked = [
            row["id"]
            for key in ("profiles", "disabled_profiles")
            for row in payload.get(key) or []
            if isinstance(row, dict)
            and isinstance(row.get("health"), dict)
            and row["health"].get("state") == "not_checked"
        ]
        return {"broken": sorted(broken), "never_checked": sorted(unchecked)}

    with _serving(ok_payload) as (origin, _requests):
        checked = _run_cli(
            ["llm-profiles", "list", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert checked.returncode == 0, checked.stderr
    assert _decide(json.loads(checked.stdout)) == {"broken": [], "never_checked": []}

    # Same script, same decision path, against a connection that failed.
    with patch(
        "swarm.core.llm_profile_probe.http_json",
        return_value=_probe_result(status=401, body={}, error="unauthorized"),
    ):
        assert APIClient().post(
            "/v1/llm-profiles/test/", {"profile_id": "acme"}, format="json"
        ).status_code == 200
    failed_payload = _server_payload()
    assert _connection_row(failed_payload)["health"]["state"] == "error"

    with _serving(failed_payload) as (origin, _requests):
        failed = _run_cli(
            ["llm-profiles", "list", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert failed.returncode == 0, failed.stderr
    decision = _decide(json.loads(failed.stdout))
    assert decision["broken"] == ["acme"]
    # The provider's own words are not what travels: what reaches the client is
    # a code from the probe's closed set, so the transport text stays behind.
    row_health = _connection_row(json.loads(failed.stdout))["health"]
    assert row_health["reason"] == "auth"
    assert "unauthorized" not in failed.stdout
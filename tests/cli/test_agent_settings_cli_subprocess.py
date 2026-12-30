"""The real ``os-cli agent-settings`` as a child process, over a row the real
backend persisted.

The other two test files in this area stub the transport or the command. This
one exists because the property that matters cannot be observed from inside the
process that made the claim: that the default-model pair a *server* stored is
the pair an *unattended client process* sends and reads back, with the same
provenance, in the shape a script parses.

Shape of the proof, and its limits:

* the write is done by the **real** endpoint, ``PATCH
  /v1/agents/<id>/settings/``, through the real ``agent_settings`` store on a
  real settings file this test owns. The published row is what
  :meth:`AgentModelResolution.public_dict` produced — the resolver is not stubbed
  and not re-implemented;
* the payload served over HTTP is the one the **real** ``GET`` view produced in
  the same process, byte-for-byte, so the child's answer is compared against the
  server's own statement rather than a constant;
* the transport hop is a **disposable loopback fixture** on an ephemeral port,
  bound by this test and torn down with it. It replays that payload and demands
  the Bearer header, so the child is exercised through a real socket, a real
  refusal and real exit statuses without a deployed service. It computes
  nothing: every status and payload it returns is supplied by this test, and
  every request it received is asserted;
* the CLI is the **real entrypoint** in a real child process with stdin closed
  and no TTY, with its own ``HOME``/``XDG_CONFIG_HOME`` so it cannot read or
  write the operator's real configuration.

What this does **not** prove: that a deployed instance serves the same revision,
that a provider is reachable, or that turn-time dispatch uses the stored default
— the dispatch seam is a separate question that this command deliberately does
not touch. Everything about a live deployment belongs to the integration lead's
evidence.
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

import pytest

from helpers.swarm_subprocess import windows_swarm_paths
from rest_framework.test import APIClient

from swarm.core import agent_settings as store

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC = REPO_ROOT / "src"

#: A fixture value, not a credential. The transport hop demands this bearer so
#: the child's own authentication is exercised end to end.
TOKEN = "fixture-token-not-a-secret"

AGENT = "worker"

#: A configured model profile, keyed by its profile id — which is what
#: ``default_model`` holds and what the catalogue check resolves it against.
#: Written to the *swarm config* only so the catalogue is non-empty; nothing here
#: contacts it, and no provider HTTP call is made anywhere in this file.
CATALOGUE = {
    "llm": {
        "acme-model": {
            "provider": "acme",
            "model": "acme-model",
            "base_url": "https://provider.example.test/v1",
            "api_key": "${ACME_API_KEY}",
        }
    },
    "settings": {},
}


@pytest.fixture(autouse=True)
def _disable_api_auth(settings):
    """The in-process calls go through DRF's test client.

    A host ``.env`` carrying a real ``API_AUTH_TOKEN`` would flip
    ``ENABLE_API_AUTH`` on and 403 them. The CLI's own authentication is
    exercised against the fixture below instead, where the refusal is deliberate.
    """
    settings.ENABLE_API_AUTH = False


@pytest.fixture(autouse=True)
def _isolated_store(tmp_path, monkeypatch):
    """Point every reader *and* writer at a file this test owns.

    A real ``settings_path()`` would resolve the operator's own
    ``agent_settings.json``: reading it would make these assertions about
    somebody's machine, writing it would be worse.
    """
    path = tmp_path / "agent_settings.json"
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(path))
    store.reset_agent_settings_cache()
    return path


@pytest.fixture(autouse=True)
def _no_installation_config(monkeypatch):
    """No floor rung from the host's real ``swarm_config.json``.

    Without this, ``installation`` answers with whatever the developer configured
    and every provenance assertion here would be measuring the wrong thing. The
    one test that *wants* a floor rung installs its own.

    The catalogue is real and non-empty, though — an empty one would report
    every explicit default as ``dangling``, which is honest but would make the
    flag indistinguishable from a broken write.
    """
    monkeypatch.setattr(
        "swarm.core.llm_task_routing.load_swarm_config",
        lambda *_a, **_k: json.loads(json.dumps(CATALOGUE)),
    )
    monkeypatch.setattr(
        "swarm.core.llm_task_routing.stored_default_profile", lambda _config=None: None
    )


# --- the real backend ----------------------------------------------------


def _real_get(agent_id: str = AGENT) -> dict:
    """What the real ``GET`` view publishes, right now."""
    response = APIClient().get(f"/v1/agents/{agent_id}/settings/")
    assert response.status_code == 200, response.content
    return response.json()


def _real_patch(body: dict, agent_id: str = AGENT):
    """PATCH through the real endpoint; return ``(status, payload)`` verbatim."""
    response = APIClient().patch(f"/v1/agents/{agent_id}/settings/", body, format="json")
    return response.status_code, response.json()


def _stored(agent_id: str = AGENT) -> dict:
    """The row the real store wrote to its own file, read back as JSON.

    Read from disk rather than through the API on purpose: this is the assertion
    that a value actually *persisted*, independent of anything the view reports.
    """
    return json.loads(store.settings_path().read_text(encoding="utf-8"))["agents"][agent_id]


@pytest.fixture
def installation_floor(monkeypatch):
    """Let the *floor* rung answer with one profile, for one test.

    Deliberately narrow: it replaces the two catalogue readers, not the resolver
    and not the store. The resolver is the thing under test — it is what decides
    which rung wins and reports ``source`` — so stubbing it would prove nothing.
    What is stubbed is "what does the installation happen to default to", which
    is a property of the host that the autouse fixture has already removed.
    """
    from swarm.core import llm_task_routing as routing

    monkeypatch.setattr(
        routing,
        "iter_llm_profiles",
        lambda _config=None: list(CATALOGUE["llm"].items()),
    )
    monkeypatch.setattr(
        routing, "stored_default_profile", lambda _config=None: "acme-model"
    )
    return "acme-model"


# --- the disposable transport --------------------------------------------


class _Handler(BaseHTTPRequestHandler):
    """Replays what the test supplies, and records what the child sent.

    Computes nothing: ``responses`` is a list the test filled from the real
    backend, and the recorded requests are asserted by the test afterwards.
    """

    protocol_version = "HTTP/1.1"

    def _record(self) -> None:
        self.server.requests.append(  # type: ignore[attr-defined]
            {
                "method": self.command,
                "path": self.path,
                "authorization": self.headers.get("Authorization"),
                "content_type": self.headers.get("Content-Type"),
                "body": self._body(),
            }
        )

    def _body(self) -> object:
        length = int(self.headers.get("Content-Length") or 0)
        if not length:
            return None
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def _reply(self) -> None:
        index = min(
            len(self.server.requests) - 1,  # type: ignore[attr-defined]
            len(self.server.responses) - 1,  # type: ignore[attr-defined]
        )
        status, payload = self.server.responses[index]  # type: ignore[attr-defined]
        required = self.server.token  # type: ignore[attr-defined]
        if required and self.headers.get("Authorization") != f"Bearer {required}":
            self._send(401, {"error": "API auth required"})
            return
        self._send(status, payload)

    def do_GET(self):  # noqa: N802 — BaseHTTPRequestHandler's spelling
        self._record()
        self._reply()

    def do_PATCH(self):  # noqa: N802 — BaseHTTPRequestHandler's spelling
        self._record()
        self._reply()

    def _send(self, status: int, payload: object) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        # Keep the child's request out of test output.
        return


@contextmanager
def _serving(*responses: tuple[int, object], token: str | None = TOKEN):
    """A throwaway HTTP origin on an ephemeral loopback port."""
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    server.responses = list(responses)  # type: ignore[attr-defined]
    server.token = token  # type: ignore[attr-defined]
    server.requests = []  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address[0], server.server_address[1]
    try:
        yield f"http://{host}:{port}", server.requests  # type: ignore[attr-defined]
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=10)


def _closed_port() -> int:
    """A loopback port with nothing listening on it."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _run_cli(
    args: list[str], *, home: Path, env_extra: dict[str, str]
) -> subprocess.CompletedProcess:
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


# --- the round trip ------------------------------------------------------


def test_the_pair_a_child_writes_is_the_pair_a_child_reads(child_home):
    """Set then get, over the shared API, as two real child processes.

    The falsifier this replaces: a payload assembled in the test and compared
    with a constant. Here the row a child reads is the row the **real** store
    wrote to its own file, and the body a child sent is compared with the body
    the **real** endpoint accepted for the same write.
    """
    status, after = _real_patch(
        {"default_model_provider": "acme", "default_model": "acme-model"}
    )
    assert status == 200, after
    assert _real_get() == after
    assert _stored()["default_model"] == "acme-model"

    with _serving((200, after)) as (origin, requests):
        wrote = _run_cli(
            [
                "agent-settings",
                "update",
                AGENT,
                "--default-model-provider",
                "acme",
                "--default-model",
                "acme-model",
                "--json",
                "--no-input",
            ],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
        assert wrote.returncode == 0, wrote.stderr
        assert wrote.stderr == ""
        read = _run_cli(
            ["agent-settings", "show", AGENT, "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
        assert read.returncode == 0, read.stderr
        assert read.stderr == ""

    printed_write = json.loads(wrote.stdout)
    printed_read = json.loads(read.stdout)
    # The pair and the provenance agree across both commands, and with the row
    # the real store persisted and the row the real view published.
    for row in (printed_write, printed_read):
        assert (row["default_model_provider"], row["default_model"]) == (
            "acme",
            "acme-model",
        )
        assert row["default_model_resolution"]["source"] == "agent"
        assert row["default_model_resolution"]["explicit"] is True
        assert row["default_model_resolution"]["inherited"] is False
        assert row["default_model_resolution"]["dangling"] is False
    assert printed_write == after
    assert printed_read == after
    assert printed_read == printed_write
    assert printed_read["default_model_resolution"] == after["default_model_resolution"]

    # The requests themselves: canonical path, bearer, JSON, and exactly the pair
    # the real endpoint accepted — no invented key, no completed half.
    assert requests == [
        {
            "method": "PATCH",
            "path": f"/v1/agents/{AGENT}/settings/",
            "authorization": f"Bearer {TOKEN}",
            "content_type": "application/json",
            "body": {"default_model_provider": "acme", "default_model": "acme-model"},
        },
        {
            "method": "GET",
            "path": f"/v1/agents/{AGENT}/settings/",
            "authorization": f"Bearer {TOKEN}",
            "content_type": None,
            "body": None,
        },
    ]


def test_the_human_output_reads_as_provenance_not_just_a_value(child_home):
    """The words matter: a fallback printed like a choice is the failure mode."""
    status, after = _real_patch(
        {"default_model_provider": "acme", "default_model": "acme-model"}
    )
    assert status == 200, after
    with _serving((200, after)) as (origin, _requests):
        result = _run_cli(
            ["agent-settings", "show", AGENT, "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 0, result.stderr
    assert result.stderr == ""
    assert "chosen for this agent" in result.stdout
    assert "explicit=yes" in result.stdout
    assert "dangling=no" in result.stdout
    assert "problems      none" in result.stdout
    assert f"/v1/agents/{AGENT}/settings/" in result.stdout


def test_unset_falls_back_to_the_next_rung_the_server_can_answer(child_home):
    """The API's own reset, end to end: clearing the pair lets the ladder answer
    again, and the child both sends and reads that state."""
    assert _real_patch({"default_model_provider": "acme", "default_model": "acme-model"})[0] == 200
    assert _real_get()["default_model_resolution"]["source"] == "agent"

    status, cleared = _real_patch({"default_model_provider": "", "default_model": ""})
    assert status == 200, cleared
    assert _stored()["default_model"] == ""
    resolution = cleared["default_model_resolution"]
    assert resolution["source"] == "unset"
    assert resolution["explicit"] is False
    assert resolution["configured"] is False

    with _serving((200, cleared)) as (origin, requests):
        result = _run_cli(
            ["agent-settings", "update", AGENT, "--unset-default-model", "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout) == cleared

    assert requests[0]["body"] == {"default_model_provider": "", "default_model": ""}

    with _serving((200, cleared)) as (origin, _requests):
        human = _run_cli(
            ["agent-settings", "show", AGENT, "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert human.returncode == 0, human.stderr
    assert "no default is configured" in human.stdout
    assert "configured=no" in human.stdout


def test_a_deleted_profile_is_reported_as_dangling_not_silently_inherited(child_home):
    """Specificity is not validity: an explicit default that no longer resolves
    keeps its rung and is *named*. The command must not paper over that."""
    assert _real_patch({"default_model_provider": "acme", "default_model": "gone-model"})[0] == 200
    row = _real_get()
    resolution = row["default_model_resolution"]
    assert resolution["source"] == "agent"
    assert resolution["explicit"] is True
    assert resolution["dangling"] is True
    assert any("gone-model" in problem for problem in resolution["problems"])

    with _serving((200, row)) as (origin, _requests):
        result = _run_cli(
            ["agent-settings", "show", AGENT, "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 0, result.stderr
    assert "dangling=yes" in result.stdout
    assert "gone-model" in result.stdout
    assert "chosen for this agent" in result.stdout


def test_a_cleared_default_reads_as_inherited_from_the_installation(
    child_home, installation_floor
):
    """The precedence a script has to be able to see: after a reset, the ladder
    answers from the floor and says so. ``source: installation`` printed as
    ``chosen for this agent`` would be the exact lie this command must not tell.
    """
    assert _real_patch({"default_model_provider": "acme", "default_model": "acme-model"})[0] == 200
    assert _real_get()["default_model_resolution"]["source"] == "agent"

    assert _real_patch({"default_model_provider": "", "default_model": ""})[0] == 200
    row = _real_get()
    resolution = row["default_model_resolution"]
    assert resolution["source"] == "installation"
    assert resolution["explicit"] is False
    assert resolution["inherited"] is True
    assert resolution["default_model"] == installation_floor
    # The stored row itself is empty: the value came from the floor, not the row.
    assert _stored()["default_model"] == ""

    with _serving((200, row)) as (origin, _requests):
        result = _run_cli(
            ["agent-settings", "show", AGENT, "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 0, result.stderr
    assert "inherited from the installation default" in result.stdout
    assert "chosen for this agent" not in result.stdout
    assert "inherited=yes" in result.stdout


def test_an_agent_that_was_never_configured_reads_as_unset_not_as_an_error(child_home):
    """The honest answer for an unknown id, measured rather than assumed.

    ``/v1/agents/<id>/settings/`` is a per-id bag: it publishes defaults for an
    id it has never stored, and a write *creates* the row rather than 404ing.
    This test pins that behaviour so a future 404 cannot arrive unannounced, and
    so nobody documents a "not found" that the API does not have.
    """
    unknown = "never-configured-agent"
    row = _real_get(unknown)
    assert row["agent_id"] == unknown
    assert row["default_model"] == ""
    assert row["default_model_resolution"]["source"] == "unset"

    with _serving((200, row)) as (origin, requests):
        result = _run_cli(
            ["agent-settings", "show", unknown, "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == row
    assert requests[0]["path"] == f"/v1/agents/{unknown}/settings/"


def test_an_id_the_store_refuses_reaches_the_caller_as_exit_four(child_home):
    """A real 400 from the real endpoint, with the server's own sentence.

    The pair is validated as a pair against the merged row, so a provider with
    no model is refused. The child must exit 4 and print the reason — a bare
    ``400`` would tell an unattended caller nothing.
    """
    status, refusal = _real_patch({"default_model_provider": "acme"})
    assert status == 400, refusal
    assert "half a default is not a default" in refusal["error"]

    with _serving((400, refusal)) as (origin, _requests):
        result = _run_cli(
            [
                "agent-settings",
                "update",
                AGENT,
                "--default-model-provider",
                "acme",
                "--json",
                "--no-input",
            ],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 4
    assert result.stdout == ""
    assert "API error 400" in result.stderr
    assert "half a default is not a default" in result.stderr
    assert "(exit 4: rejected:" in result.stderr


def test_a_secret_field_is_refused_by_the_server_and_reaches_the_caller(
    child_home, tmp_path
):
    """``stt_api_key_env`` carries a variable *name*; a live token is refused by
    the store. That refusal is the operator's answer, and the rejected value
    itself never comes back to the terminal."""
    status, refusal = _real_patch({"stt_api_key": "a-live-token-value"})
    assert status == 400, refusal
    assert "Never a live token" in refusal["error"]

    body_file = tmp_path / "refused.json"
    body_file.write_text(json.dumps({"stt_api_key": "a-live-token-value"}), encoding="utf-8")

    with _serving((400, refusal)) as (origin, _requests):
        result = _run_cli(
            ["agent-settings", "update", AGENT, "--file", str(body_file), "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 4
    assert result.stdout == ""
    assert "Never a live token" in result.stderr
    # The rejected value is never echoed back to the terminal, in either stream.
    assert "a-live-token-value" not in result.stderr
    assert "a-live-token-value" not in result.stdout


# --- refusals against the real transport ---------------------------------


def test_no_credentials_is_exit_three(child_home):
    with _serving((200, _real_get()), token=TOKEN) as (origin, _requests):
        result = _run_cli(
            ["agent-settings", "show", AGENT, "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin},
        )
    assert result.returncode == 3
    assert result.stdout == ""
    assert "API auth required (401)" in result.stderr
    # Env-var names, never a value.
    assert "API_AUTH_TOKEN" in result.stderr and "SWARM_API_KEY" in result.stderr
    assert TOKEN not in result.stderr


def test_a_rejected_bearer_is_exit_three(child_home):
    with _serving((200, _real_get()), token=TOKEN) as (origin, _requests):
        result = _run_cli(
            ["agent-settings", "show", AGENT, "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": "a-different-fixture-token"},
        )
    assert result.returncode == 3
    assert "API auth failed (401)" in result.stderr
    assert "a-different-fixture-token" not in result.stderr


def test_a_write_against_a_refusing_server_is_exit_three_too(child_home):
    """The exit class is read off the status, so the verb does not change it."""
    with _serving((200, _real_get()), token=TOKEN) as (origin, _requests):
        result = _run_cli(
            ["agent-settings", "update", AGENT, "--default-model", "m", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin},
        )
    assert result.returncode == 3
    assert result.stdout == ""


def test_nothing_listening_is_exit_five(child_home):
    port = _closed_port()
    result = _run_cli(
        ["agent-settings", "show", AGENT, "--json", "--no-input"],
        home=child_home,
        env_extra={"SWARM_API_BASE": f"http://127.0.0.1:{port}", "API_AUTH_TOKEN": TOKEN},
    )
    assert result.returncode == 5
    assert result.stdout == ""
    assert "API unreachable" in result.stderr
    assert "SWARM_API_BASE" in result.stderr


def test_a_server_error_is_exit_five(child_home):
    with _serving((503, {"error": "service unavailable"})) as (origin, _requests):
        result = _run_cli(
            ["agent-settings", "show", AGENT, "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 5
    assert result.stdout == ""
    assert "API error 503" in result.stderr
    assert "service unavailable" in result.stderr


def test_a_malformed_body_never_reaches_the_server(child_home, tmp_path):
    """A usage error spends no request — proven by the fixture's own log."""
    broken = tmp_path / "broken.json"
    broken.write_text("{not json", encoding="utf-8")
    with _serving((200, _real_get())) as (origin, requests):
        result = _run_cli(
            ["agent-settings", "update", AGENT, "--file", str(broken), "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 2
    assert result.stdout == ""
    assert requests == []
    assert "not valid JSON" in result.stderr


def test_no_input_refuses_the_stdin_route_before_any_request(child_home):
    """The guarantee, at the level where stdin really is closed.

    The child's stdin is ``DEVNULL``, so removing the guard turns this into an
    unparseable-empty-stream usage error instead. The assertion names *this*
    refusal, because "<stdin>" appears in both messages and asserting the
    substring would let the guard be deleted without anything going red.
    """
    with _serving((200, _real_get())) as (origin, requests):
        result = _run_cli(
            ["agent-settings", "update", AGENT, "--file", "-", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 2
    assert result.stdout == ""
    assert requests == []
    assert "--no-input" in result.stderr
    assert "reads stdin" in result.stderr
    assert "not valid JSON" not in result.stderr


def test_an_unknown_option_never_reaches_the_server(child_home):
    with _serving((200, _real_get())) as (origin, requests):
        result = _run_cli(
            ["agent-settings", "show", AGENT, "--json-lines", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 2
    assert requests == []
    assert "No such option: --json-lines" in result.stderr


def test_inline_credentials_in_the_origin_do_not_reach_the_transcript(child_home):
    """`--base-url` may carry `user:pass@`; a diagnostic must not print it back."""
    port = _closed_port()
    result = _run_cli(
        ["agent-settings", "show", AGENT, "--json", "--no-input"],
        home=child_home,
        env_extra={
            "SWARM_API_BASE": f"http://operator:hunter2@127.0.0.1:{port}",
            "API_AUTH_TOKEN": TOKEN,
        },
    )
    assert result.returncode == 5
    assert "hunter2" not in result.stderr
    assert "hunter2" not in result.stdout
    assert f"127.0.0.1:{port}" in result.stderr


# --- a real automation consumer ------------------------------------------


def _decide(payload: dict) -> dict:
    """What an unattended script can actually decide from this output.

    A parse-and-branch consumer, not a key-existence check: it distinguishes a
    value chosen for this agent from one inherited from a lower rung, and a
    dangling one from a working one. If the command renamed a field, dropped
    ``source`` or flattened ``problems``, the *decision* changes — which is the
    property that matters, and which a ``assert "source" in payload`` would not
    have caught.
    """
    resolution = payload.get("default_model_resolution") or {}
    problems = [str(item) for item in resolution.get("problems") or []]
    return {
        "agent_id": str(payload.get("agent_id") or ""),
        "pair": (
            str(resolution.get("default_model_provider") or ""),
            str(resolution.get("default_model") or ""),
        ),
        "source": str(resolution.get("source") or ""),
        "chosen_here": bool(resolution.get("explicit")),
        "needs_repair": bool(resolution.get("dangling")) or bool(problems),
        "problems": problems,
    }


def test_a_real_consumer_parses_the_output_and_decides_from_it(child_home):
    """A consumer that *acts* on the fields, over output from a closed-stdin,
    TTY-less child process.

    The same decision path is then asked about a row whose default was cleared,
    and about one that dangles — so "verified" cannot be a constant.
    """
    assert _real_patch({"default_model_provider": "acme", "default_model": "acme-model"})[0] == 200

    def _decide_over(agent_id: str = AGENT) -> dict:
        with _serving((200, _real_get(agent_id))) as (child_origin, _requests):
            result = _run_cli(
                ["agent-settings", "show", agent_id, "--json", "--no-input"],
                home=child_home,
                env_extra={"SWARM_API_BASE": child_origin, "API_AUTH_TOKEN": TOKEN},
            )
        assert result.returncode == 0, result.stderr
        assert result.stderr == ""
        return _decide(json.loads(result.stdout))

    # Chosen for this agent, nothing to repair.
    chosen = _decide_over()
    assert chosen == {
        "agent_id": AGENT,
        "pair": ("acme", "acme-model"),
        "source": "agent",
        "chosen_here": True,
        "needs_repair": False,
        "problems": [],
    }

    # Cleared: the same pair-reading code now reports no default at all, and
    # crucially does not claim it was chosen.
    assert _real_patch({"default_model_provider": "", "default_model": ""})[0] == 200
    cleared = _decide_over()
    assert cleared["source"] == "unset"
    assert cleared["pair"] == ("", "")
    assert cleared["chosen_here"] is False

    # A dangling default: still this agent's own choice, and flagged for repair.
    assert _real_patch({"default_model_provider": "acme", "default_model": "gone-model"})[0] == 200
    dangling = _decide_over()
    assert dangling["source"] == "agent"
    assert dangling["chosen_here"] is True
    assert dangling["needs_repair"] is True
    assert any("gone-model" in problem for problem in dangling["problems"])


# --- the child touches nothing of the operator's --------------------------


def test_the_read_reaches_no_configuration_and_writes_none(child_home):
    """One GET, and the child resolves nothing into its own HOME.

    The interface-parity contract's rule — a local file edit must identify its
    target and cannot stand in for a server preference — is enforced here by
    showing there is no local store involved at all.
    """
    with _serving((200, _real_get())) as (origin, requests):
        result = _run_cli(
            ["agent-settings", "show", AGENT, "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 0, result.stderr
    assert [request["method"] for request in requests] == ["GET"]
    # Importing the CLI creates some *directories* under HOME; what matters is
    # that it wrote no *file*. Neither store this operation could have confused
    # itself with may appear in the child's own configuration, which is the
    # interface-parity rule stated as an assertion: a local file edit must
    # identify its target and cannot stand in for a server preference update.
    assert [path for path in child_home.rglob("*") if path.is_file()] == []
    assert list(child_home.rglob("agent_settings.json")) == []
    assert list(child_home.rglob("swarm_config.json")) == []
    assert not (child_home / ".config" / "swarm" / "swarm_config.json").exists()


def test_the_real_store_file_is_untouched_by_the_cli(child_home):
    """The write went to the server; the store file on this machine is not a
    second store the command could have quietly written instead."""
    before = store.settings_path().read_bytes() if store.settings_path().exists() else b""
    _real_patch({"default_model_provider": "acme", "default_model": "acme-model"})
    after_real_write = store.settings_path().read_bytes()

    with _serving((200, _real_get())) as (origin, _requests):
        result = _run_cli(
            ["agent-settings", "show", AGENT, "--json", "--no-input"],
            home=child_home,
            env_extra={"SWARM_API_BASE": origin, "API_AUTH_TOKEN": TOKEN},
        )
    assert result.returncode == 0, result.stderr
    assert store.settings_path().read_bytes() == after_real_write
    assert after_real_write != before


def test_the_exit_table_a_script_reads_is_the_one_that_is_used(child_home):
    """`--help` publishes the table; every class in it is actually reachable
    from these two commands. A published class nothing can produce would be a
    promise the command does not keep."""
    help_text = _run_cli(
        ["agent-settings", "show", "--help"],
        home=child_home,
        env_extra={"SWARM_API_BASE": "http://127.0.0.1:1"},
    )
    assert help_text.returncode == 0
    for code, needle in (
        (2, "usage:"),
        (3, "auth:"),
        (4, "rejected:"),
        (5, "unavailable:"),
    ):
        assert f"  {code}  {needle}" in help_text.stdout


def test_the_group_is_advertised_on_the_top_level_help(child_home):
    """Registered, not merely importable — the leg exists only if `--help` says so."""
    result = _run_cli(["--help"], home=child_home, env_extra={})
    assert result.returncode == 0
    assert "agent-settings" in result.stdout
    assert "One agent's own settings" in result.stdout

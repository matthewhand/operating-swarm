"""Pin the refusal COUNT, which F4 showed was untested.

The falsifier "a 200 counts as a refusal" stayed green, because every existing
test drives the script's failure paths with the network disabled and none of them
ever served a real response. So the one piece of logic that decides whether the
instance is enforcing -- `refused` -- had no test at all.

These cases run the shipped script against a loopback HTTP server that answers
exactly what the test says, including a **fully permissive** instance, which must
be reported as not enforcing rather than passing on a config string.
"""

from __future__ import annotations

import importlib.util
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

SCRIPT = (
    Path(__file__).resolve().parents[2] / "scripts" / "reverify_paperclip_instance_2119.py"
)


def _load(monkeypatch, pc_root: str):
    monkeypatch.setenv("PC_ROOT", pc_root)
    spec = importlib.util.spec_from_file_location("reverify_paperclip_2119_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _Instance(BaseHTTPRequestHandler):
    """Answers whatever `routes` says. `permissive=True` serves data to anyone."""

    routes: dict[str, tuple[int, dict]] = {}
    permissive = False

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if self.permissive and path not in self.routes:
            status, payload = 200, {"data": [{"name": "leaked", "status": "idle"}]}
        else:
            status, payload = type(self).routes.get(path, (404, {"error": "no route"}))
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args) -> None:  # noqa: ARG002
        return

    @classmethod
    def reset(cls) -> None:
        cls.routes = {}
        cls.permissive = False


@pytest.fixture
def instance_root(tmp_path):
    """A disposable instance root whose pid is THIS process, so it is alive."""
    _Instance.reset()
    (tmp_path / "logs").mkdir()
    (tmp_path / "logs" / "paperclip.pid").write_text(str(os.getpid()), encoding="utf-8")

    httpd = HTTPServer(("127.0.0.1", 0), _Instance)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    port = httpd.server_address[1]

    backup = tmp_path / "state-backups" / "20260101T000000Z"
    backup.mkdir(parents=True)
    (backup / "config.json").write_text(
        json.dumps({"server": {"deploymentMode": "authenticated", "port": port}}), encoding="utf-8"
    )

    try:
        yield tmp_path
    finally:
        httpd.shutdown()
        httpd.server_close()
        _Instance.reset()


def test_a_fully_permissive_instance_is_reported_as_not_enforcing(instance_root, monkeypatch, capsys):
    """The config says `authenticated` and the routes serve everything.

    A check that trusted the config string would exit 0 here. That is precisely
    the claim the runbook used to make, so it has to be a failure.
    """
    _Instance.permissive = True
    module = _load(monkeypatch, str(instance_root))

    assert module.main() == 1

    out = capsys.readouterr().out
    assert "deploymentMode authenticated" in out
    assert "anonymous data routes refused: 0/2" in out


def test_an_instance_that_refuses_is_reported_as_enforcing(instance_root, monkeypatch, capsys):
    _Instance.routes = {
        "/api/health": (200, {"status": "ok"}),
        "/api/companies": (403, {"error": "Board access required"}),
        "/api/companies/default/agents": (401, {"error": "Unauthorized"}),
    }
    module = _load(monkeypatch, str(instance_root))

    assert module.main() == 0
    assert "anonymous data routes refused: 2/2" in capsys.readouterr().out


def test_one_refused_data_route_is_not_enough(instance_root, monkeypatch, capsys):
    """`/api/companies` refusing while the agents route serves data is a partial
    gate, and 1/2 must not be reported as the instance enforcing."""
    _Instance.routes = {
        "/api/health": (200, {"status": "ok"}),
        "/api/companies": (403, {"error": "Board access required"}),
        "/api/companies/default/agents": (200, {"data": [{"name": "leaked"}]}),
    }
    module = _load(monkeypatch, str(instance_root))

    assert module.main() == 1
    assert "anonymous data routes refused: 1/2" in capsys.readouterr().out


def test_the_health_route_answering_is_not_counted_as_a_refusal(instance_root, monkeypatch, capsys):
    """A 200 on `/api/health` is correct and must not be what makes the count pass.
    Counted as a refusal it would read 1/2 while both data routes served data."""
    _Instance.permissive = True
    _Instance.routes = {"/api/health": (200, {"status": "ok"})}
    module = _load(monkeypatch, str(instance_root))

    assert module.main() == 1
    assert "anonymous data routes refused: 0/2" in capsys.readouterr().out


def test_the_worker_row_is_read_through_the_credential_that_owns_it(instance_root, monkeypatch, capsys):
    """The OS reviewer credential is refused where the board token is not; the
    script must try both and say so, rather than reporting the first refusal as
    the fleet's state."""
    _Instance.routes = {
        "/api/health": (200, {"status": "ok"}),
        "/api/companies": (403, {"error": "Board access required"}),
        "/api/companies/default/agents": (401, {"error": "Unauthorized"}),
    }
    credentials = instance_root / "credentials"
    credentials.mkdir()
    (credentials / "demo-company-id.txt").write_text("default", encoding="utf-8")
    (credentials / "board-integration-token.txt").write_text("board-token", encoding="utf-8")
    (credentials / "os-integration-reviewer.env").write_text(
        "PAPERCLIP_TOKEN=reviewer-token\n", encoding="utf-8"
    )
    module = _load(monkeypatch, str(instance_root))

    # The agents route answers 401 for the reviewer token and 200 for the board
    # token, which is what the real instance does.
    original_do_get = _Instance.do_GET

    def _do_get(handler_self) -> None:  # noqa: N802
        auth = handler_self.headers.get("Authorization") or ""
        if handler_self.path.startswith("/api/companies/") and auth == "Bearer board-token":
            body = json.dumps(
                {
                    "data": [
                        {
                            "name": "OS-free-worker",
                            "adapterType": "opencode_local",
                            "status": "idle",
                            "orgChainHealth": {"status": "healthy"},
                        }
                    ]
                }
            ).encode()
            handler_self.send_response(200)
            handler_self.send_header("Content-Type", "application/json")
            handler_self.send_header("Content-Length", str(len(body)))
            handler_self.end_headers()
            handler_self.wfile.write(body)
            return
        original_do_get(handler_self)

    _Instance.do_GET = _do_get
    try:
        assert module.main() == 0
    finally:
        _Instance.do_GET = original_do_get

    out = capsys.readouterr().out
    assert "board-integration-token" in out
    assert "worker count: 1" in out
    assert "OS-free-worker" in out
    assert "orgChainHealth=healthy" in out


def test_an_unreachable_instance_is_a_failure(instance_root, monkeypatch, capsys):
    """Pointing the config at a port nothing is listening on must not read as a
    passing check with two refusals."""
    backup = instance_root / "state-backups" / "20260101T000000Z" / "config.json"
    backup.write_text(
        json.dumps({"server": {"deploymentMode": "authenticated", "port": 9}}), encoding="utf-8"
    )
    module = _load(monkeypatch, str(instance_root))

    assert module.main() == 1
    assert "refused: 0/2" in capsys.readouterr().out

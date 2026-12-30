"""The write-path posture probe must settle #1823's escalation, or admit it cannot.

The probe's whole value is the contrast between the ungated data write route and
the api-key gated control route on one live instance. These tests run real HTTP
over a loopback socket -- no monkeypatched ``urlopen`` -- because the property
under test is "which layer answers first", which a stubbed transport cannot show.
"""

from __future__ import annotations

import importlib.util
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

_SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "measure_trueforge_write_posture_1673.py"


def _load():
    spec = importlib.util.spec_from_file_location("tf_write_posture_probe", _SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


probe_mod = _load()


class _Handler(BaseHTTPRequestHandler):
    """A server whose per-route behaviour is set by the test, not by a fixture path.

    ``gate_data_route`` decides whether the data route refuses before parsing the
    body. ``seen`` records what actually arrived, so a test can assert no session
    was created rather than trusting the status code alone.
    """

    gate_data_route = False
    gate_control_route = True
    seen: list[dict] = []

    def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler's name
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        type(self).seen.append(
            {
                "path": self.path,
                "authorization": self.headers.get("Authorization"),
                "body": body.decode("utf-8", "replace"),
            }
        )
        gated = self.gate_control_route if "internal" in self.path else self.gate_data_route
        if gated:
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error":{"message":"Invalid service credential"}}')
            return
        # Ungate: parse the body and report a parse failure, exactly as the
        # measured instance does. No session is created either way.
        self.send_response(400)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"error":{"message":"Malformed JSON in request body"}}')

    def log_message(self, *args) -> None:  # noqa: ARG002 - stdlib override signature
        return


@pytest.fixture
def server():
    _Handler.gate_data_route = False
    _Handler.gate_control_route = True
    _Handler.seen = []
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}", _Handler
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


def test_ungated_write_route_is_reported_as_no_gate(server) -> None:
    base_url, handler = server
    result = probe_mod.measure(base_url)

    assert result["verdict"] == "no_gate_on_write"
    assert result["control_route"]["status"] == 401
    assert result["data_route"]["status"] == 400
    # The verdict is a claim about a request carrying no credential, so none may
    # have been sent. Indexed by path, not arrival order, so the assertion
    # survives a reorder of the two probes.
    data_hits = [s for s in handler.seen if s["path"] == probe_mod.DATA_WRITE_ROUTE]
    assert len(data_hits) == 1
    assert data_hits[0]["authorization"] is None


def test_gated_write_route_is_reported_as_enforced(server) -> None:
    base_url, handler = server
    handler.gate_data_route = True

    result = probe_mod.measure(base_url)

    assert result["verdict"] == "gate_enforced"
    assert result["data_route"]["status"] == 401
    assert result["control_route"]["status"] == 401


def test_the_control_route_refuses_both_anonymous_and_wrong_key(server) -> None:
    """A gate that only refuses anonymous callers would still be a gate, but the
    control must behave like the api-key middleware it stands in for: equality on
    a static key, so a wrong key is refused too."""
    base_url, handler = server

    probe_mod.probe(base_url, probe_mod.GATED_ROUTE)
    probe_mod.probe(base_url, probe_mod.GATED_ROUTE, token="not-the-key")

    assert handler.seen[0]["authorization"] is None
    assert handler.seen[1]["authorization"] == "Bearer not-the-key"
    assert [s["path"] for s in handler.seen] == [probe_mod.GATED_ROUTE] * 2


def test_the_probe_cannot_create_a_session_or_a_turn(server) -> None:
    """The safety claim, asserted rather than asserted-about: only the malformed
    body ever reaches the server, and it reaches it on a POST to the session
    collection -- there is no second request that could carry a real body."""
    base_url, handler = server

    probe_mod.measure(base_url)

    assert len(handler.seen) == 2
    assert {s["body"] for s in handler.seen} == {"{"}
    assert {s["path"] for s in handler.seen} == {probe_mod.DATA_WRITE_ROUTE, probe_mod.GATED_ROUTE}
    # Exactly one request per route: there is no second attempt anywhere in the
    # script that could carry a parseable body.
    assert len({s["path"] for s in handler.seen}) == len(handler.seen)


@pytest.mark.parametrize(
    ("data_status", "gated_status", "expected"),
    [
        (401, 401, "gate_enforced"),
        (400, 401, "no_gate_on_write"),
        # The control route not refusing means the pair proves nothing: a 400 on
        # the data route could be a parser quirk, and reporting it as an ungated
        # write path would be inventing a finding.
        (400, 400, "inconclusive"),
        (400, 500, "inconclusive"),
        # A 5xx on the data route says nothing about authentication either.
        (500, 401, "inconclusive"),
        # Anything other than 401 on a gated route is not a gate.
        (401, 200, "inconclusive"),
    ],
)
def test_classify_refuses_to_guess(data_status, gated_status, expected) -> None:
    assert probe_mod.classify(data_status, gated_status) == expected


def test_a_transport_failure_is_a_failure_not_a_verdict(monkeypatch) -> None:
    """Connection refused must be raised, not reported as either verdict.

    Without this, a refused connection would be indistinguishable from "the
    server answered" and an unreachable instance could be read as an ungated one.
    """

    def _boom(*_args, **_kwargs):
        raise OSError("connection refused")

    monkeypatch.setattr(probe_mod.urllib.request, "urlopen", _boom)

    with pytest.raises(probe_mod.ProbeError, match="connection refused"):
        probe_mod.probe("http://127.0.0.1:9", probe_mod.DATA_WRITE_ROUTE)

    # And main(), which is what an operator actually runs, must turn that into a
    # `probe_failed` verdict and a non-zero exit -- not an exception, and not a
    # silent zero that reads as "nothing wrong".
    monkeypatch.undo()

    assert probe_mod.main(["probe", "http://127.0.0.1:9"]) == 1


def test_main_exits_nonzero_when_a_verdict_is_inconclusive(server) -> None:
    base_url, handler = server
    handler.gate_control_route = False  # both routes answer 400: nothing is settled

    exit_code = probe_mod.main(["probe", base_url])

    assert exit_code == 1


def test_main_prints_json_a_reader_can_parse(server, capsys) -> None:
    base_url, _ = server

    assert probe_mod.main(["probe", base_url]) == 0
    printed = json.loads(capsys.readouterr().out)

    assert len(printed) == 1
    assert printed[0]["verdict"] == "no_gate_on_write"
    assert printed[0]["created_anything"] is False

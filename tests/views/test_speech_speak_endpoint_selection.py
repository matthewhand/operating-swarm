"""``/v1/speech/speak/`` against a resolved endpoint chain, end to end.

The unit tests in ``tests/core/test_tts_endpoints.py`` cover resolution with an
injected opener. This file goes through the real view with real HTTP so the
guarantee is pinned where a caller actually meets it: on a 400, and on the
headers of a 200.

The property under test is that a configured-local deployment cannot have its
text leave the machine, and that a fallback is labelled rather than
indistinguishable from the preferred endpoint. Every host here is a loopback stub
or an RFC 5737 documentation address; no real host, port, or model slug is named.
"""

from __future__ import annotations

import json
import threading
from functools import partial
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from rest_framework.test import APIClient

from swarm.core import agent_settings as store
from swarm.core import speech_endpoints

# RFC 5737 TEST-NET-1: names no real network, and the view times out on it
# inside the probe budget rather than reaching anything.
OFF_HOST = "http://192.0.2.10"
SECRET_TEXT = "the quick brown fox jumps over the lazy dog"


class _Endpoint:
    def __init__(self, *, refuse: bool = False) -> None:
        self.hits: list[tuple[str, str, bytes]] = []
        self.refuse = refuse
        self.url = ""

    @property
    def methods(self) -> list[str]:
        return [method for method, _path, _body in self.hits]


def _make_handler(state: _Endpoint):
    class Handler(BaseHTTPRequestHandler):
        def _respond(self, method: str) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else b""
            state.hits.append((method, self.path, body))
            if state.refuse:
                self.close_connection = True
                self.connection.close()
                return
            if method == "GET":
                payload = json.dumps({"error": "no route"}).encode("utf-8")
                ctype, status = "application/json", 404
            else:
                payload, ctype, status = b"ID3stub-audio", "audio/mpeg", 200
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self) -> None:  # noqa: N802
            self._respond("GET")

        def do_POST(self) -> None:  # noqa: N802
            self._respond("POST")

        def log_message(self, *args) -> None:
            pass

    return Handler


@pytest.fixture
def api_client():
    return APIClient()


@pytest.fixture
def serve():
    started: list[HTTPServer] = []

    def _start(*, refuse: bool = False) -> _Endpoint:
        state = _Endpoint(refuse=refuse)
        server = HTTPServer(("127.0.0.1", 0), _make_handler(state))
        threading.Thread(
            target=partial(server.serve_forever, poll_interval=0.02), daemon=True
        ).start()
        started.append(server)
        host, port = "127.0.0.1", server.server_address[1]
        state.url = f"http://{host}:{port}"
        return state

    yield _start
    for server in started:
        server.shutdown()
        server.server_close()


@pytest.fixture(autouse=True)
def _isolate(tmp_path, monkeypatch):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {}}), encoding="utf-8")
    monkeypatch.setenv("SWARM_CONFIG_PATH", str(cfg))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    for name in (
        "SPEECH_STT_BASE_URL",
        "SPEECH_TTS_BASE_URL",
        "SPEECH_STT_SOURCE",
        "SPEECH_TTS_SOURCE",
        "SPEECH_TT_MODEL",
        "TTS_ENDPOINT_PRIMARY",
        "TTS_ENDPOINT_FALLBACK",
        "TTS_MODEL",
        "TTS_API_KEY",
    ):
        monkeypatch.delenv(name, raising=False)
    yield cfg
    store.reset_agent_settings_cache()


def test_a_down_local_endpoint_fails_the_request_rather_than_quietly_succeeding(
    api_client, monkeypatch
):
    """One configured local endpoint, not answering: 400, naming it.

    A 200 would mean something answered. The only host the operator named is the
    one that did not, so the honest answer is an error -- and the browser/OS
    voice is not something this endpoint can borrow, because the operator asked
    for a host.
    """
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, "http://127.0.0.1:9")

    resp = api_client.post("/v1/speech/speak/", {"text": SECRET_TEXT}, format="json")

    assert resp.status_code == 400
    assert "did not name" in resp.json()["error"]
    assert speech_endpoints.FALLBACK_ENV in resp.json()["error"]


def test_an_unconfigured_deployment_returns_no_audio_and_names_no_host(api_client):
    """Nothing configured is not an invitation to pick something."""
    resp = api_client.post("/v1/speech/speak/", {"text": SECRET_TEXT}, format="json")

    assert resp.status_code == 400
    assert "not configured" in resp.json()["error"]
    assert not resp.content.startswith(b"ID3")


def test_the_text_only_reaches_the_endpoint_that_answered(api_client, serve, monkeypatch):
    """The off-host primary is probed, then dropped. The fallback gets the text."""
    dead_primary = serve(refuse=True)
    live_fallback = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, dead_primary.url)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, live_fallback.url)

    resp = api_client.post("/v1/speech/speak/", {"text": SECRET_TEXT}, format="json")

    assert resp.status_code == 200
    assert resp.content == b"ID3stub-audio"
    assert dead_primary.methods == ["GET"], (
        "an endpoint that did not answer is probed and then left alone, got "
        f"{dead_primary.methods}"
    )
    assert live_fallback.methods == ["GET", "POST"]
    assert json.loads(live_fallback.hits[-1][2].decode("utf-8"))["input"] == SECRET_TEXT


def test_a_fallback_is_labelled_in_the_response_headers(api_client, serve, monkeypatch):
    """"We fell back" has to be visible, or it is indistinguishable from success."""
    serve(refuse=True)
    live_fallback = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, live_fallback.url)

    resp = api_client.post("/v1/speech/speak/", {"text": SECRET_TEXT}, format="json")

    assert resp.status_code == 200
    assert resp["X-Speech-Endpoint-Role"] == "fallback"
    assert resp["X-Speech-Endpoint-Local"] == "1"


def test_the_preferred_endpoint_is_labelled_as_such(api_client, serve, monkeypatch):
    live_primary = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, live_primary.url)

    resp = api_client.post("/v1/speech/speak/", {"text": SECRET_TEXT}, format="json")

    assert resp.status_code == 200
    assert resp["X-Speech-Endpoint-Role"] == "primary"


def test_the_settings_endpoint_publishes_the_problems_channel(api_client, monkeypatch):
    """A refused name must be reportable, not merely absent."""
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, "http://127.0.0.1:8001/v1")

    resp = api_client.get("/v1/speech/?probe=0")

    assert resp.status_code == 200
    body = resp.json()
    assert body["tts"]["problems"]
    assert ":8001" in body["tts"]["problems"][0]
    assert body["tts"]["tts_resolution"]["configured"] is False


def test_an_unreachable_configured_endpoint_surfaces_on_the_probe(api_client, serve, monkeypatch):
    endpoint = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, endpoint.url)

    answered = api_client.get("/v1/speech/?probe=1").json()
    assert answered["tts"]["status"] == "ok"
    assert answered["tts"]["problems"] == []

    endpoint.refuse = True
    gone = api_client.get("/v1/speech/?probe=1").json()
    assert gone["tts"]["status"] == "down"
    assert gone["tts"]["configured"] is True
    assert any("no answer at selection time" in problem for problem in gone["tts"]["problems"])


def test_an_agents_own_endpoints_are_used_for_that_agent(api_client, serve, monkeypatch):
    global_endpoint = serve(refuse=True)
    agent_endpoint = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, global_endpoint.url)
    store.update_settings(
        "worker",
        {
            "speech_mode": store.SPEECH_MODE_ENDPOINT,
            "tts_endpoint_primary": agent_endpoint.url,
        },
    )

    resp = api_client.post(
        "/v1/speech/speak/", {"text": SECRET_TEXT, "agent_id": "worker"}, format="json"
    )

    assert resp.status_code == 200
    assert resp["X-Speech-Endpoint-Role"] == "primary"
    assert agent_endpoint.methods == ["GET", "POST"]
    assert global_endpoint.methods == [], (
        "a per-agent endpoint must not cost the global one a probe"
    )


def test_a_broken_agents_endpoint_fails_loudly_rather_than_using_the_global_host(
    api_client, serve, monkeypatch
):
    """The closed-list rule, per agent: a bad override is not a free pass.

    The store refuses this host on write, so the row is hand-edited — which is
    the realistic shape of the problem, because the file is on disk and the
    write guard is not the only thing that can be bypassed.
    """
    global_endpoint = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, global_endpoint.url)
    _hand_edit(agent_endpoint="http://127.0.0.1:8001")

    resp = api_client.post(
        "/v1/speech/speak/", {"text": SECRET_TEXT, "agent_id": "worker"}, format="json"
    )

    assert resp.status_code == 400
    assert "did not name" in resp.json()["error"]
    assert global_endpoint.hits == [], (
        "the global host must not receive text on behalf of an agent that "
        f"configured its own endpoint: {global_endpoint.methods}"
    )


def _hand_edit(*, agent_endpoint: str) -> None:
    from swarm.core import agent_settings as store_module

    path = store_module.settings_path()
    payload = {
        "schema": store_module.SCHEMA,
        "agents": {
            "worker": {
                "speech_mode": "endpoint",
                "tts_endpoint_primary": agent_endpoint,
            }
        },
    }
    path.write_text(json.dumps(payload), encoding="utf-8")
    store_module.reset_agent_settings_cache()

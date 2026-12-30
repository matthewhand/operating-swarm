"""A self-hosted TTS worker on the wire: what its answers mean, and what must not follow.

This is the shape discovered by inspecting the Breeze-TTS worker itself rather
than by probing unrelated ports. Three of its behaviours are not the ones a
generic "audio endpoint" fixture models, and each one has already cost a wrong
verdict:

* **It answers ``405`` to the selection-time probe.** The probe issues a ``GET``
  on the speech path and the worker only routes ``POST`` there, so a healthy
  worker says "method not allowed". That is an *answer*, and reading it as "down"
  would report a working local voice as broken -- and, because the next step in
  that failure is a fallback, would send the text somewhere the operator did not
  pick. The inverse mistake is worse and this file pins it too: a worker that
  answers ``200`` on the probe has still not synthesised anything, so the bytes
  from the ``POST`` are the only evidence.

* **It refuses synthesis with an OpenAI-shaped error envelope.**
  ``{"error": {"message": ..., "type": ...}}``. A local voice model with no
  weights on disk refuses exactly like this, and the message inside is the only
  thing that distinguishes "the model is absent" from "your text was rejected".
  A failure that surfaces only the status code has thrown that away.

* **It returns ``audio/wav``, not ``audio/mpeg``.** Nothing upstream may
  hardcode a codec: the caller plays what the endpoint said it produced.

Every host here is a loopback stub. No real host, port, or model slug is named.
"""

from __future__ import annotations

import json
import threading
from functools import partial
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse

import pytest
from helpers.private_net import assert_no_private_ip

from swarm.core import speech as speech_core
from swarm.core import speech_endpoints

# Loopback port 9 (discard). Nothing listens there, which the repository's
# existing speech tests already rely on to mean "down".
DEAD = "http://127.0.0.1:9"
SECRET_TEXT = "the quick brown fox jumps over the lazy dog"

#: A minimal but real RIFF/WAVE header. The worker returns WAV, and the point of
#: the fixture is that the bytes are passed through with the content type the
#: endpoint chose, not relabelled into whatever the caller expected.
WAV_BYTES = (
    b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00"
    b"\x80>\x00\x00}\x00\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"
)


class _Worker:
    """A stub shaped like the discovered worker, with the request log as a view."""

    def __init__(self, *, up: bool = True, refuse: bool = False) -> None:
        self.hits: list[tuple[str, str, bytes]] = []
        self.up = up
        self.refuse = refuse
        self.url = ""

    @property
    def methods(self) -> list[str]:
        return [method for method, _path, _body in self.hits]


def _openai_error(message: str, kind: str = "server_error") -> bytes:
    """The OpenAI-shaped failure envelope, which is what a worker actually sends."""
    return json.dumps({"error": {"message": message, "type": kind}}).encode("utf-8")


def _make_handler(state: _Worker):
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
                # The worker routes only POST here, so the probe's GET is
                # answered, not ignored. The status carries no audio claim.
                payload = _openai_error("method not allowed", "invalid_request_error")
                ctype, status = "application/json", 405
            elif state.up:
                payload, ctype, status = WAV_BYTES, "audio/wav", 200
            else:
                # Up on the probe, refusing the synthesis: the case where the
                # selection-time verdict and the synthesis verdict disagree.
                payload = _openai_error(
                    "model weights unavailable, refusing to synthesise",
                    "server_error",
                )
                ctype, status = "application/json", 503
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
def serve():
    """Start worker stubs. ``refuse=True`` models a host that is not there."""
    started: list[HTTPServer] = []

    def _start(*, up: bool = True, refuse: bool = False) -> _Worker:
        state = _Worker(up=up, refuse=refuse)
        server = HTTPServer(("127.0.0.1", 0), _make_handler(state))
        thread = threading.Thread(
            target=partial(server.serve_forever, poll_interval=0.02), daemon=True
        )
        thread.start()
        started.append(server)
        host, port = "127.0.0.1", server.server_address[1]
        state.url = f"http://{host}:{port}"
        return state

    yield _start
    for server in started:
        server.shutdown()
        server.server_close()


@pytest.fixture
def isolated(tmp_path, monkeypatch):
    """No speech config and none of the endpoint names set, so each test opts in."""
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {}}), encoding="utf-8")
    monkeypatch.setenv("SWARM_CONFIG_PATH", str(cfg))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    from swarm.core import agent_settings as store

    store.reset_agent_settings_cache()
    for name in (
        "SPEECH_STT_BASE_URL",
        "SPEECH_TTS_BASE_URL",
        "SPEECH_STT_SOURCE",
        "SPEECH_TTS_SOURCE",
        "SPEECH_STT_MODEL",
        "SPEECH_TTS_MODEL",
        "TTS_ENDPOINT_PRIMARY",
        "TTS_ENDPOINT_FALLBACK",
        "TTS_MODEL",
        "TTS_PROBE_TIMEOUT_S",
        "TTS_SYNTH_TIMEOUT_S",
        "TTS_API_KEY",
        "STT_API_KEY",
    ):
        monkeypatch.delenv(name, raising=False)
    yield cfg
    store.reset_agent_settings_cache()


# ---------------------------------------------------------------------------
# A worker that answers the probe is selected, and its bytes are the answer
# ---------------------------------------------------------------------------


def test_a_worker_answering_the_probe_is_selected_and_serves_the_text(
    isolated, monkeypatch, serve
):
    """The discovered shape end to end: probe answered, then audio.

    ``405`` on the probe is the worker's normal answer, because the probe is a
    ``GET`` and the worker routes ``POST`` only. Treating that as "down" would
    declare a working local voice broken.
    """
    worker = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, worker.url)

    audio, content_type = speech_core.synthesize_speech(SECRET_TEXT)

    assert worker.methods == ["GET", "POST"], (
        f"the probe then the synthesis, got {worker.methods}"
    )
    assert audio == WAV_BYTES, "the bytes the endpoint produced are the bytes returned"
    assert content_type == "audio/wav", (
        "the content type is the endpoint's to choose; relabelling a WAV as "
        f"MPEG plays noise. Got {content_type!r}"
    )


def test_the_report_says_which_endpoint_served_and_whether_it_was_local(
    isolated, monkeypatch, serve
):
    """A loopback worker is on-host, and that has to be reported, not inferred."""
    worker = serve()
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, worker.url)
    report: dict = {}

    speech_core.synthesize_speech(SECRET_TEXT, report=report)

    assert report["role"] == "fallback", report
    assert report["local"] is True, report
    assert report["base_url"] == worker.url, report
    assert report["problems"] == [], report


def test_the_probe_status_reports_the_worker_as_answering(isolated, monkeypatch, serve):
    """``405`` from a POST-only speech route means the host is up.

    The alternative reading -- "no route, therefore down" -- turns a healthy
    worker into a dead one, and the operator's next move is to point TTS
    somewhere else.
    """
    worker = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, worker.url)

    row = speech_core.probe_status()["tts"]

    assert row["status"] == "ok", row
    assert row["problems"] == [], (
        f"a worker that answered has no problem to report: {row['problems']}"
    )
    assert row["local"] is True, row
    assert row["tts_resolution"]["selected_role"] == speech_endpoints.ROLE_PRIMARY, row


def test_the_synthesis_post_is_not_answered_by_a_probe_that_only_proved_reachability(
    isolated, monkeypatch, serve
):
    """A ``200`` on the probe is not audio, and must not be mistaken for it.

    The probe is a reachability check and deliberately does no work. A worker
    that answers it with ``200 OK`` and no bytes is up and unusable, and only
    the synthesis call can tell those apart.
    """
    worker = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, worker.url)
    calls: list[tuple[str, int]] = []
    real = speech_core._default_urlopen

    def _patched(req, timeout: float | None = None):
        if req.get_method() == "GET":
            calls.append(("probe", 200))
            resp = real(req, timeout=timeout)
            return _FakeOk(b"")
        return real(req, timeout=timeout)

    class _FakeOk:
        def __init__(self, payload: bytes) -> None:
            self.payload = payload
            self.status = 200
            self.headers = {}

        def read(self) -> bytes:
            return self.payload

        def __enter__(self):
            return self

        def __exit__(self, *_exc) -> bool:
            return False

    report: dict = {}
    audio, _ctype = speech_core.synthesize_speech(
        SECRET_TEXT, opener=_patched, report=report
    )

    assert calls == [("probe", 200)], calls
    assert audio == WAV_BYTES, "only the synthesis call produced audio"
    assert report["role"] == "primary", report


# ---------------------------------------------------------------------------
# A worker that answers the probe and then refuses must say why
# ---------------------------------------------------------------------------


def test_a_refused_synthesis_names_the_reason_rather_than_only_the_status(
    isolated, monkeypatch, serve
):
    """The envelope's message is the diagnosis; the status code is not.

    A self-hosted model with no weights on disk refuses with a 5xx and a
    sentence saying so. A caller that reports only ``HTTP 503`` has thrown away
    the one thing that tells this apart from a rejected request or a full disk.

    The envelope is *decoded*, not quoted: the operator gets the sentence, and
    the JSON punctuation around it does not travel with it into a user-facing
    message where it is indistinguishable from the prose.
    """
    worker = serve(up=False)
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, worker.url)

    with pytest.raises(speech_core.SpeechError) as raised:
        speech_core.synthesize_speech(SECRET_TEXT)

    message = str(raised.value)
    assert "503" in message, message
    assert "model weights unavailable" in message, (
        f"the endpoint's own reason must survive into the failure: {message}"
    )
    assert "server_error" in message, (
        f"the envelope's type is half the diagnosis: {message}"
    )
    assert '{"error"' not in message, (
        f"the raw envelope was quoted rather than decoded: {message}"
    )
    assert not message.rstrip().endswith("}"), message


def test_a_worker_that_answers_the_probe_but_refuses_is_not_replaced_by_another_host(
    isolated, monkeypatch, serve
):
    """Refusing synthesis is not "down", and the answer is not to widen.

    The chain is probed once, in order, and a worker that answered the probe was
    selected. Re-probing after a refusal would re-order the operator's list on
    the strength of an event they cannot see -- and the obvious fallback for a
    local voice model is a cloud voice, which is precisely the text that was
    meant to stay put.
    """
    worker = serve(up=False)
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, worker.url)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, DEAD)

    with pytest.raises(speech_core.SpeechError) as raised:
        speech_core.synthesize_speech(SECRET_TEXT)

    assert worker.methods == ["GET", "POST"], (
        "a selected worker is asked once and the refusal is reported: "
        f"got {worker.methods}"
    )
    assert "model weights unavailable" in str(raised.value)


def test_the_failure_names_the_role_that_refused(isolated, monkeypatch, serve):
    """A fallback that refuses is labelled as the fallback.

    Two endpoints were named and one of them refused. Which one is the whole
    question an operator has, and the role is already in hand at the point the
    refusal is raised.
    """
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, DEAD)
    worker = serve(up=False)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, worker.url)

    with pytest.raises(speech_core.SpeechError) as raised:
        speech_core.synthesize_speech(SECRET_TEXT)

    message = str(raised.value)
    assert speech_endpoints.ROLE_FALLBACK in message, (
        f"the refusing endpoint's role must be in the message: {message}"
    )
    assert "model weights unavailable" in message, message


def test_a_down_worker_names_the_configured_name_and_offers_no_other_host(
    isolated, monkeypatch
):
    """Not running at all: the configured name is reported and nothing is dialled.

    The parent requirement is required-if-configured. A silent switch to a
    default voice is the failure this exists to prevent, so the message has to
    carry the env name the operator can go and fix.
    """
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, DEAD)

    with pytest.raises(speech_core.SpeechError) as raised:
        speech_core.synthesize_speech(SECRET_TEXT)

    message = str(raised.value)
    assert speech_endpoints.FALLBACK_ENV in message, message
    assert "did not name" in message, message
    assert SECRET_TEXT not in message, "the text belongs to the endpoint, not the error"


# ---------------------------------------------------------------------------
# The transcription sibling decodes the same envelope
# ---------------------------------------------------------------------------


class _SttWorker:
    """Refuses transcription with the same envelope the speech route uses."""

    def __init__(self) -> None:
        self.hits: list[str] = []
        self.url = ""

    @property
    def methods(self) -> list[str]:
        return list(self.hits)


def _make_stt_handler(state: _SttWorker):
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length") or 0)
            self.rfile.read(length) if length else b""
            state.hits.append("POST")
            payload = _openai_error("model weights unavailable", "server_error")
            self.send_response(503)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args) -> None:
            pass

    return Handler


@pytest.fixture
def serve_stt():
    started: list[HTTPServer] = []

    def _start() -> _SttWorker:
        state = _SttWorker()
        server = HTTPServer(("127.0.0.1", 0), _make_stt_handler(state))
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


def test_the_transcription_sibling_decodes_the_same_envelope(
    isolated, monkeypatch, serve_stt
):
    """One worker, two routes, one refusal shape.

    Transcription shares the endpoint contract, so a refusal there is the same
    OpenAI envelope. Reading it with one helper is what keeps the two routes
    agreeing; leaving the transcription branch on its own copy is how the two
    drift into reporting the same 503 differently.
    """
    worker = serve_stt()
    monkeypatch.setenv("SPEECH_STT_BASE_URL", worker.url)
    monkeypatch.setenv("SPEECH_STT_SOURCE", speech_core.SOURCE_CUSTOM)

    with pytest.raises(speech_core.SpeechError) as raised:
        speech_core.transcribe_audio(b"RIFFfake-webm-bytes")

    message = str(raised.value)
    assert "model weights unavailable" in message, message
    assert '{"error"' not in message, (
        f"the raw envelope was quoted rather than decoded: {message}"
    )
    assert worker.methods == ["POST"], worker.methods


# ---------------------------------------------------------------------------
# Nothing here names a host
# ---------------------------------------------------------------------------


def test_no_published_string_carries_a_private_address(isolated, monkeypatch, serve):
    """Resolution, the probe row, and the refusal message are all operator-facing."""
    worker = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, worker.url)
    row = json.dumps(speech_core.probe_status()["tts"])

    refusing = serve(up=False)
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, refusing.url)
    try:
        speech_core.synthesize_speech(SECRET_TEXT)
    except speech_core.SpeechError as exc:
        message = str(exc)

    assert_no_private_ip(row, where="probe status")
    assert_no_private_ip(message, where="synthesis failure message")
    assert urlparse(refusing.url).hostname == "127.0.0.1"

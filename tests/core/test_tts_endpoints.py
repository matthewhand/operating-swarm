"""TTS endpoint resolution: order, closed candidate list, honest problems.

Two properties are protected here and neither is the happy path:

* **A configured local endpoint must not leak text off-host.** Configuring local
  TTS is how someone decides conversation text stays on their machine. The
  temptation in the failure case is "the local one is down, use the cloud one
  instead" -- which reverses that decision in exactly the window where nobody is
  watching. These tests pin the alternative: the candidate list is closed, an
  exhausted chain raises, and nothing outside the list is ever dialled.

* **An unreachable endpoint surfaces.** "Nothing resolved" and "resolved
  cleanly" are the same value unless the reasons travel separately, so a refusal
  or a dead host is reported in ``problems`` and named, never normalised into an
  empty result that reads as a clean one.

Every endpoint in this file is a loopback stub or an RFC 5737 documentation
address. No real host, port, or model slug is named anywhere.
"""

from __future__ import annotations

import json
import threading
from functools import partial
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any
from urllib.parse import urlparse

import pytest
from helpers.private_net import assert_no_private_ip

from swarm.core import speech as speech_core
from swarm.core import speech_endpoints

# RFC 5737 TEST-NET-1. Documentation range: it names no real network, and
# resolution never dials it, so it is the honest way to spell an off-host
# endpoint in a fixture.
OFF_HOST = "http://192.0.2.10"
DOC_HOST = "http://192.0.2.11"
# Loopback port 9 (discard). Nothing listens there; the repository's existing
# speech tests already rely on that to mean "down".
DEAD = "http://127.0.0.1:9"
SECRET_TEXT = "the quick brown fox jumps over the lazy dog"


class _Endpoint:
    """A stub audio endpoint, with the request log as a live view."""

    def __init__(self, *, refuse: bool = False, audio: bytes = b"ID3stub-audio") -> None:
        self.hits: list[tuple[str, str, bytes, str | None]] = []
        self.refuse = refuse
        self.audio = audio
        self.url = ""

    @property
    def methods(self) -> list[str]:
        return [method for method, _path, _body, _auth in self.hits]

    @property
    def authorization(self) -> list[str | None]:
        return [auth for _method, _path, _body, auth in self.hits]


def _make_handler(state: _Endpoint):
    class Handler(BaseHTTPRequestHandler):
        def _respond(self, method: str) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else b""
            state.hits.append(
                (method, self.path, body, self.headers.get("Authorization"))
            )
            if state.refuse:
                # Close mid-handshake: the client sees a transport failure, not
                # an HTTP status. A server that answers 503 would *not* be down
                # as far as the probe is concerned, and this fixture needs a
                # fixture that is.
                self.close_connection = True
                self.connection.close()
                return
            if method == "GET":
                # Nothing listens for GET on the speech path. That is realistic,
                # and it must still read as "the host is up".
                payload = json.dumps({"error": "no route"}).encode("utf-8")
                ctype = "application/json"
                status = 404
            else:
                payload = state.audio
                ctype = "audio/mpeg"
                status = 200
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
    """Start stub endpoints. ``refuse=True`` models a host that is not there.

    ``poll_interval`` matches the rest of the speech tests: ``serve_forever``'s
    0.5s default parks ``shutdown()`` and turns a fixture teardown into the
    single largest cost in the suite.
    """
    started: list[HTTPServer] = []

    def _start(*, refuse: bool = False, audio: bytes = b"ID3stub-audio") -> _Endpoint:
        state = _Endpoint(refuse=refuse, audio=audio)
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
    """No speech config and none of the new names set, so each test opts in."""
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


class _RecordingOpener:
    """Stand-in for urlopen that records every URL and refuses every one.

    A refusal rather than a canned answer, so the fixture cannot accidentally
    make an endpoint look healthy. What it records is the point: which host was
    asked for what, and with which timeout.
    """

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, float | None]] = []

    def __call__(self, req, timeout: float | None = None):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        self.calls.append((req.get_method(), url, timeout))
        raise ConnectionRefusedError(f"refused {url}")

    @property
    def hosts(self) -> set[str]:
        return {urlparse(url).hostname for _method, url, _timeout in self.calls}

    @property
    def timeouts(self) -> list[float | None]:
        return [timeout for _method, _url, timeout in self.calls]

    @property
    def methods(self) -> list[str]:
        return [method for method, _url, _timeout in self.calls]


# ---------------------------------------------------------------------------
# 1. A configured local endpoint must not leak text off-host
# ---------------------------------------------------------------------------


def test_local_only_configuration_that_is_down_sends_the_text_nowhere(isolated, monkeypatch):
    """One endpoint, configured local, not answering: the request fails.

    There is nothing else on the list, so the only correct outcome is an error.
    A "helpful" cloud default here would send the text to a host the operator
    never named, during an outage, which is the entire thing configuring local
    TTS was meant to prevent.
    """
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, DEAD)
    opener = _RecordingOpener()

    with pytest.raises(speech_core.SpeechError) as raised:
        speech_core.synthesize_speech(SECRET_TEXT, opener=opener)

    assert opener.hosts == {"127.0.0.1"}, (
        f"only the configured endpoint may be contacted, got {sorted(opener.hosts)}"
    )
    assert opener.methods == ["GET"], (
        "a dead endpoint gets the reachability probe and nothing that carries text"
    )
    message = str(raised.value)
    assert "not configured" not in message
    assert "did not name" in message
    assert SECRET_TEXT not in message


def test_exhausted_chain_raises_and_dials_each_configured_host_only_once(isolated, monkeypatch):
    """Both endpoints configured, neither answering: two probes, no synthesis."""
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, DEAD)
    opener = _RecordingOpener()

    with pytest.raises(speech_core.SpeechError) as raised:
        speech_core.synthesize_speech(SECRET_TEXT, opener=opener)

    assert opener.hosts == {"192.0.2.10", "127.0.0.1"}
    assert len(opener.calls) == 2, f"one probe per candidate, got {opener.calls}"
    assert opener.methods == ["GET", "GET"]
    assert opener.timeouts == [speech_endpoints.DEFAULT_PROBE_TIMEOUT_S] * 2
    message = str(raised.value)
    assert "did not name" in message
    assert speech_endpoints.PRIMARY_ENV in message
    assert speech_endpoints.FALLBACK_ENV in message


def test_down_local_fallback_never_reaches_the_off_host_primary(isolated, monkeypatch, serve):
    """Both up-and-down cases: only the host that answered gets the text.

    The primary is probed -- a GET with no body -- and then left alone. The only
    POST carries the text, and it goes to the configured fallback.
    """
    dead_primary = serve(refuse=True)
    live_fallback = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, dead_primary.url)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, live_fallback.url)
    monkeypatch.setenv(speech_endpoints.MODEL_ENV, "MODEL_SLUG")

    audio, content_type = speech_core.synthesize_speech(SECRET_TEXT)

    assert audio == b"ID3stub-audio"
    assert content_type == "audio/mpeg"
    assert dead_primary.methods == ["GET"], (
        "the endpoint that did not answer must be probed and then dropped, "
        f"got {dead_primary.methods}"
    )
    assert live_fallback.methods == ["GET", "POST"]
    posted = json.loads(live_fallback.hits[-1][2].decode("utf-8"))
    assert posted["input"] == SECRET_TEXT
    assert posted["model"] == "MODEL_SLUG"
    assert SECRET_TEXT.encode("utf-8") not in b"".join(
        body for _m, _p, body, _auth in dead_primary.hits
    )


def test_the_primarys_api_key_is_not_forwarded_to_the_fallback(isolated, monkeypatch, serve):
    """A fallback is a different host; a key issued to one is not issued to it.

    Same failure the closed list prevents for text, one credential over: the
    fallback exists for when the preferred host is unreachable, which is the
    worst moment to also hand that host's bearer token to somebody else.
    """
    dead_primary = serve(refuse=True)
    live_fallback = serve()
    monkeypatch.setenv("SPEECH_TTS_API_KEY_ENV", "TTS_API_KEY")
    monkeypatch.setenv("TTS_API_KEY", "primary-host-token")
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, dead_primary.url)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, live_fallback.url)

    speech_core.synthesize_speech(SECRET_TEXT)

    assert live_fallback.authorization == [None, None], (
        "the fallback must not receive the primary's credential: "
        f"{live_fallback.authorization}"
    )
    assert "primary-host-token" not in json.dumps(
        speech_endpoints.select_tts_endpoint().public_dict()
    )


def test_the_primary_still_gets_its_configured_api_key(isolated, monkeypatch, serve):
    """The scoping above must not cost the preferred host its authentication."""
    live_primary = serve()
    monkeypatch.setenv("SPEECH_TTS_API_KEY_ENV", "TTS_API_KEY")
    monkeypatch.setenv("TTS_API_KEY", "primary-host-token")
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, live_primary.url)

    speech_core.synthesize_speech(SECRET_TEXT)

    assert live_primary.authorization == [None, "Bearer primary-host-token"]


def test_probe_is_selection_time_not_config_time(isolated, monkeypatch, serve):
    """Reachability is re-established per request, never cached from earlier."""
    endpoint = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, endpoint.url)

    assert speech_endpoints.resolve_tts_candidates().problems == ()
    assert speech_core.load_settings().tts.base_url == ""
    assert endpoint.hits == [], "reading configuration must not touch the network"

    first = speech_endpoints.select_tts_endpoint()
    assert first.selected is not None and first.selected.role == "primary"
    assert endpoint.methods == ["GET"]

    endpoint.refuse = True
    later = speech_endpoints.select_tts_endpoint()
    assert later.selected is None, "an endpoint that stopped answering must stop being used"
    assert later.candidates, "the endpoint is still configured, so it stays on the list"
    assert any("no answer at selection time" in problem for problem in later.problems)


def test_primary_is_preferred_over_a_healthy_local_fallback(isolated, monkeypatch, serve):
    live_primary = serve()
    live_fallback = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, live_primary.url)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, live_fallback.url)

    report: dict[str, Any] = {}
    speech_core.synthesize_speech(SECRET_TEXT, report=report)

    assert report["role"] == "primary"
    assert live_fallback.hits == [], "a healthy primary must not cost the fallback a probe"
    assert live_primary.methods == ["GET", "POST"]


def test_a_fallback_is_labelled_rather_than_reported_as_the_preferred_endpoint(
    isolated, monkeypatch, serve
):
    """Falling back is a visible fact, not an indistinguishable success."""
    serve(refuse=True)
    live_fallback = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, live_fallback.url)

    report: dict[str, Any] = {}
    speech_core.synthesize_speech(SECRET_TEXT, report=report)

    assert report["role"] == "fallback"
    assert report["local"] is True
    assert any(speech_endpoints.PRIMARY_ENV in problem for problem in report["problems"])


# ---------------------------------------------------------------------------
# 2. An unreachable or unusable endpoint surfaces rather than degrading quietly
# ---------------------------------------------------------------------------


def test_nothing_configured_resolves_to_nothing_and_says_so(isolated):
    resolution = speech_endpoints.resolve_tts_candidates()

    assert resolution.candidates == ()
    assert resolution.problems == ()
    assert resolution.configured is False
    assert "not configured" in resolution.failure_message()


def test_nothing_configured_contacts_no_host_and_does_not_return_audio(isolated):
    """The chain's front door: no configured endpoint, no request at all.

    The other half of the leak guard. A built-in or default TTS voice would have
    to be contacted to produce audio, so the test that a speak request with
    nothing configured sends nothing anywhere is the test that it fails instead.
    """
    opener = _RecordingOpener()

    with pytest.raises(speech_core.SpeechError) as raised:
        speech_core.synthesize_speech(SECRET_TEXT, opener=opener)

    assert opener.calls == [], (
        f"an unconfigured deployment must not invent an endpoint, got {opener.calls}"
    )
    assert "not configured" in str(raised.value)


def test_a_refused_endpoint_is_named_instead_of_resolving_to_nothing(isolated, monkeypatch):
    """The forbidden-host guard, through the new names.

    Same guard as the persisted endpoint, same reason: a proxy port is never a
    TTS server, and a dropped candidate that reads as an empty config would
    leave the operator believing nothing is configured.
    """
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, "http://127.0.0.1:8001/v1")

    resolution = speech_endpoints.resolve_tts_candidates()

    assert resolution.candidates == ()
    assert resolution.problems, "a refused endpoint must not vanish"
    problem = resolution.problems[0]
    assert speech_endpoints.PRIMARY_ENV in problem
    assert ":8001" in problem
    message = resolution.failure_message()
    assert problem in message
    assert "not configured" not in message, (
        "a refused endpoint must not be able to impersonate 'nothing configured'"
    )


def test_a_malformed_endpoint_is_named_before_it_is_normalised(isolated, monkeypatch):
    """Judged raw, because normalisation is what makes garbage look plausible."""
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, "not a url")

    resolution = speech_endpoints.resolve_tts_candidates()

    assert resolution.candidates == ()
    assert resolution.problems
    assert speech_endpoints.PRIMARY_ENV in resolution.problems[0]
    assert "http://not a url" not in resolution.failure_message()


def test_credentials_in_an_endpoint_url_are_refused(isolated, monkeypatch):
    """A key in the URL would be sent to whatever answered the probe."""
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, "http://user:s3cret@192.0.2.10")

    resolution = speech_endpoints.resolve_tts_candidates()

    assert resolution.candidates == ()
    assert "api-key env name" in resolution.problems[0]
    assert "s3cret" not in resolution.problems[0]


def test_a_non_http_endpoint_is_refused(isolated, monkeypatch):
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, "file:///etc/passwd")

    resolution = speech_endpoints.resolve_tts_candidates()

    assert resolution.candidates == ()
    assert "not an HTTP endpoint" in resolution.problems[0]


def test_a_fallback_that_repeats_the_primary_reports_there_is_no_second_endpoint(
    isolated, monkeypatch
):
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, OFF_HOST)

    resolution = speech_endpoints.resolve_tts_candidates()

    assert [candidate.role for candidate in resolution.candidates] == ["primary"]
    assert any(
        speech_endpoints.FALLBACK_ENV in problem and "fall back to" in problem
        for problem in resolution.problems
    ), resolution.problems


def test_probe_status_publishes_the_problems_channel(isolated, monkeypatch):
    """The settings payload has to carry the reasons, or it is decoration."""
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, "http://127.0.0.1:8001/v1")

    payload = speech_core.probe_status(opener=_RecordingOpener())

    assert payload["tts"]["problems"]
    assert payload["tts"]["tts_resolution"]["configured"] is False
    assert "did not name" in payload["tts"]["detail"]


# ---------------------------------------------------------------------------
# Resolution order
# ---------------------------------------------------------------------------


def test_order_is_primary_then_fallback_whatever_the_locality(isolated, monkeypatch):
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, DEAD)

    resolution = speech_endpoints.resolve_tts_candidates()

    assert [candidate.role for candidate in resolution.candidates] == [
        "primary",
        "fallback",
    ]
    assert [candidate.origin for candidate in resolution.candidates] == [
        speech_endpoints.PRIMARY_ENV,
        speech_endpoints.FALLBACK_ENV,
    ]


def test_locality_is_read_off_the_name_and_never_decides_anything(isolated, monkeypatch):
    """`local` is a label. Two off-host endpoints resolve in the same order."""
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, DOC_HOST)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, DEAD)

    resolution = speech_endpoints.resolve_tts_candidates()

    assert [candidate.local for candidate in resolution.candidates] == [False, True]
    assert [candidate.role for candidate in resolution.candidates] == [
        "primary",
        "fallback",
    ]


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("http://127.0.0.1", True),
        ("http://localhost", True),
        ("http://ttsbox.local", True),
        ("http://ttsbox", True),
        ("http://192.0.2.10", False),
        ("https://speech.example.com", False),
    ],
)
def test_locality_labels(url: str, expected: bool, isolated):
    assert speech_endpoints.is_local_endpoint(url) is expected


def test_a_persisted_endpoint_still_resolves_when_the_source_is_custom(isolated):
    """The existing single-endpoint configuration keeps working unchanged."""
    speech_core.persist_settings(
        tts={"source": "custom", "base_url": DEAD, "model": "MODEL_SLUG"},
        config_path=isolated,
    )

    resolution = speech_endpoints.resolve_tts_candidates()

    assert [candidate.role for candidate in resolution.candidates] == ["primary"]
    assert resolution.candidates[0].origin == "settings.tts.base_url"
    assert resolution.candidates[0].model == "MODEL_SLUG"


def test_a_stored_endpoint_is_still_unused_until_the_source_is_switched(isolated):
    """Stored-but-unused stays stored-but-unused. Existing invariant, new names."""
    speech_core.persist_settings(
        tts={"source": "system", "base_url": DEAD}, config_path=isolated
    )

    resolution = speech_endpoints.resolve_tts_candidates()

    assert resolution.candidates == ()
    assert resolution.problems == ()


def test_the_model_slug_is_passed_through_to_whichever_endpoint_answers(isolated, monkeypatch):
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, DEAD)
    monkeypatch.setenv(speech_endpoints.MODEL_ENV, "MODEL_SLUG")

    resolution = speech_endpoints.resolve_tts_candidates()

    assert {candidate.model for candidate in resolution.candidates} == {"MODEL_SLUG"}


def test_an_empty_tts_model_env_does_not_erase_the_configured_model(isolated, monkeypatch):
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, DEAD)
    monkeypatch.setenv(speech_endpoints.MODEL_ENV, "")
    speech_core.persist_settings(
        tts={"source": "custom", "base_url": OFF_HOST, "model": "MODEL_SLUG"},
        config_path=isolated,
    )

    resolution = speech_endpoints.resolve_tts_candidates()

    assert resolution.candidates[0].model == "MODEL_SLUG"


# ---------------------------------------------------------------------------
# Per agent, defaulting to global
# ---------------------------------------------------------------------------


def _bind(agent: str, **patch: Any) -> None:
    from swarm.core import agent_settings as store

    store.update_settings(agent, patch)


def test_a_agents_endpoints_override_the_global_pair(isolated, monkeypatch):
    from swarm.core import agent_settings as store

    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, DEAD)
    _bind(
        "worker",
        speech_mode=store.SPEECH_MODE_ENDPOINT,
        tts_endpoint_primary=DOC_HOST,
        tts_endpoint_fallback="http://192.0.2.12",
    )

    resolution = speech_endpoints.resolve_tts_candidates(agent_id="worker")

    assert [candidate.origin for candidate in resolution.candidates] == [
        "agent tts_endpoint_primary",
        "agent tts_endpoint_fallback",
    ]
    assert resolution.candidates[0].base_url == DOC_HOST


def test_an_agent_outside_endpoint_mode_uses_the_global_pair(isolated, monkeypatch):
    from swarm.core import agent_settings as store

    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    _bind(
        "worker",
        speech_mode=store.SPEECH_MODE_VOICE,
        tts_endpoint_primary=DOC_HOST,
    )

    resolution = speech_endpoints.resolve_tts_candidates(agent_id="worker")

    assert [candidate.origin for candidate in resolution.candidates] == [
        speech_endpoints.PRIMARY_ENV
    ]


def test_an_agent_with_no_overrides_uses_the_global_pair(isolated, monkeypatch):
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, DEAD)

    resolution = speech_endpoints.resolve_tts_candidates(agent_id="never-configured")

    assert [candidate.origin for candidate in resolution.candidates] == [
        speech_endpoints.PRIMARY_ENV,
        speech_endpoints.FALLBACK_ENV,
    ]


def test_a_rejected_agent_endpoint_does_not_fall_through_to_another_host(
    isolated, monkeypatch
):
    """The leak guard again, one level up: a bad override is not a free pass.

    ``agent_settings.json`` is a file on disk, so the store's write-time guard is
    not the only thing standing between a proxy port and the text. And when the
    stored value *is* refused, resolution reports it rather than quietly using
    the global host instead — that substitution would put the agent's text on a
    host its owner did not pick, which is the closed-list rule one level up.
    """
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    (isolated.parent / "agent_settings.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "agents": {
                    "worker": {
                        "speech_mode": "endpoint",
                        "tts_endpoint_primary": "http://127.0.0.1:8001",
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    from swarm.core import agent_settings as store

    store.reset_agent_settings_cache()

    resolution = speech_endpoints.resolve_tts_candidates(agent_id="worker")

    assert resolution.candidates == (), (
        "a refused per-agent endpoint must not hand the text to the global host"
    )
    assert any(
        "agent tts_endpoint_primary" in problem and ":8001" in problem
        for problem in resolution.problems
    ), resolution.problems
    # An agent that configured nothing usable is not a globally-configured agent.
    assert speech_endpoints.resolve_tts_candidates(agent_id="other").candidates[0].origin == (
        speech_endpoints.PRIMARY_ENV
    )


def test_the_agent_store_refuses_a_forbidden_host_on_write(isolated):

    with pytest.raises(ValueError, match=":8001"):
        _bind("worker", tts_endpoint_primary="http://127.0.0.1:8001")


# ---------------------------------------------------------------------------
# The probe is short and separate from synthesis
# ---------------------------------------------------------------------------


def test_a_long_synthesis_timeout_does_not_lengthen_the_probe(isolated, monkeypatch):
    """The two timeouts are separate knobs, and one does not follow the other.

    A self-hosted voice model can legitimately need minutes for a cold load.
    If the probe inherited that budget it would report a healthy-but-loading
    endpoint as down and trip the fallback for nothing.
    """
    monkeypatch.setenv(speech_endpoints.SYNTH_TIMEOUT_ENV, "600")
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, DEAD)
    opener = _RecordingOpener()

    with pytest.raises(speech_core.SpeechError):
        speech_core.synthesize_speech(SECRET_TEXT, opener=opener)

    assert opener.timeouts == [speech_endpoints.DEFAULT_PROBE_TIMEOUT_S]
    assert speech_endpoints.synthesis_timeout() == 600.0


def test_the_probe_gets_its_own_timeout_while_the_post_gets_the_synthesis_one(
    isolated, monkeypatch, serve
):
    monkeypatch.setenv(speech_endpoints.SYNTH_TIMEOUT_ENV, "600")
    endpoint = serve()
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, endpoint.url)

    seen: list[tuple[str, float | None]] = []

    def _recording(req, timeout=None):
        seen.append((req.get_method(), timeout))
        return speech_core._default_urlopen(req, timeout=timeout)

    speech_core.synthesize_speech(SECRET_TEXT, opener=_recording)

    assert seen == [
        ("GET", speech_endpoints.DEFAULT_PROBE_TIMEOUT_S),
        ("POST", 600.0),
    ]


def test_the_probe_timeout_cannot_be_raised_into_the_synthesis_timeout(isolated, monkeypatch):
    """The clamp is the enforcement; the comment saying so is not."""
    monkeypatch.setenv(speech_endpoints.PROBE_TIMEOUT_ENV, "600")
    monkeypatch.setenv(speech_endpoints.SYNTH_TIMEOUT_ENV, "600")

    assert speech_endpoints.probe_timeout() == speech_endpoints.MAX_PROBE_TIMEOUT_S
    assert speech_endpoints.probe_timeout() < speech_endpoints.synthesis_timeout()


def test_an_unparseable_timeout_falls_back_to_the_default(isolated, monkeypatch):
    monkeypatch.setenv(speech_endpoints.PROBE_TIMEOUT_ENV, "soon")

    assert speech_endpoints.probe_timeout() == speech_endpoints.DEFAULT_PROBE_TIMEOUT_S


def test_the_synthesis_timeout_is_the_existing_default_when_unset(isolated):
    assert speech_endpoints.synthesis_timeout() == speech_core._SPEAK_TIMEOUT_S


# ---------------------------------------------------------------------------
# No address in what the code publishes
# ---------------------------------------------------------------------------


def test_published_resolution_carries_no_private_address(isolated, monkeypatch):
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, DEAD)

    resolution = speech_endpoints.resolve_tts_candidates()
    assert_no_private_ip(json.dumps(resolution.public_dict()), where="tts_resolution")


def test_the_failure_message_carries_no_private_address(isolated, monkeypatch):
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, DEAD)

    resolution = speech_endpoints.select_tts_endpoint(opener=_RecordingOpener())
    assert_no_private_ip(resolution.failure_message(), where="failure_message")

"""The Breeze slot in the read-aloud chain: where it sits, and what a miss costs.

Breeze is a self-hosted worker, and the question a slot for it raises is not
"can it be added" but "what does its absence mean". Two outcomes have to be
distinguishable, and they are:

* **Nobody named it.** ``TTS_ENDPOINT_BREEZE`` unset is not a failure and must
  not be dressed as one. The slot contributes no candidate, so there is no
  probe, no network call, and nothing in ``problems`` -- an operator who has
  never heard of Breeze sees byte-identical behaviour to before this slot
  existed, on every request, forever. Reporting "breeze did not answer" for a
  slot nobody configured would be a false alarm on every read-aloud, and the
  second channel exists to be believed.
* **Somebody named it and it is down.** That is required-if-configured: the
  miss is published by name, the chain continues only to endpoints the
  operator *also* named, and if there are none the request fails. It does not
  quietly return to the browser/OS voice, and it does not reach a host that
  was not on the list. A configured endpoint failing silently is how "sounds
  bad" becomes undebuggable, which is the other half of why this slot exists.

The security property is the load-bearing one and it is asserted from the
opener's side rather than from a return value: **a Breeze that is down cannot
cause a request to leave the host.** Breeze is probed with a bodyless GET and
nothing else; when it does not answer, the only POST that carries text is the
one to an endpoint the operator named, and Breeze's own body never leaves the
machine. The order puts Breeze first, so the direction of every one of these
failures matters: a credential scoped to the primary must not reach the slot
that now outranks it.

Every host here is a loopback stub on an ephemeral port or an RFC 5737
documentation address. No real host, container name, or model slug appears
anywhere in this file.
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

# RFC 5737 TEST-NET-1: it names no real network, and resolution never dials it.
# The honest way to spell an off-host endpoint in a fixture.
OFF_HOST = "http://192.0.2.10"
DOC_HOST = "http://192.0.2.11"
#: A value that is refused without naming any topology: the scheme is judged
#: before the host, so nothing here needs a port or a hostname to be rejected.
NOT_A_HOST = "file:///etc/hostname"
#: Spelled here rather than read off the module so that a test can fail on a
#: *behaviour* -- this slot did not resolve, this text reached that host -- and
#: not on the module lacking an attribute. A test suite that can only fail with
#: AttributeError is not evidence about behaviour.
BREEZE_ENV = "TTS_ENDPOINT_BREEZE"
SECRET_TEXT = "the quick brown fox jumps over the lazy dog"

#: A minimal but real RIFF/WAVE header, which is the codec a worker of this
#: family returns. The point is that the bytes are passed through with the
#: content type the endpoint chose rather than relabelled.
WAV_BYTES = (
    b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00"
    b"\x80>\x00\x00}\x00\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"
)


class _Endpoint:
    """A stub audio endpoint, with the request log as a live view.

    ``probe_status`` models the worker's real answer to the bodyless GET: it
    routes only ``POST`` on the speech path, so a healthy worker replies
    "method not allowed". That is an answer, and a stub that returned 200
    would let a probe mistake "reachable" for "produced audio".
    """

    def __init__(self, *, refuse: bool = False, probe_status: int = 405, audio: bytes = WAV_BYTES) -> None:
        self.hits: list[tuple[str, str, bytes, str | None]] = []
        self.refuse = refuse
        self.probe_status = probe_status
        self.audio = audio
        self.url = ""

    @property
    def methods(self) -> list[str]:
        return [method for method, _path, _body, _auth in self.hits]

    @property
    def bodies(self) -> list[bytes]:
        return [body for _m, _p, body, _auth in self.hits]

    @property
    def authorization(self) -> list[str | None]:
        return [auth for _m, _p, _b, auth in self.hits]

    def recorded_bytes(self) -> bytes:
        return b"".join(self.bodies)


def _make_handler(state: _Endpoint):
    class Handler(BaseHTTPRequestHandler):
        def _respond(self, method: str) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else b""
            state.hits.append((method, self.path, body, self.headers.get("Authorization")))
            if state.refuse:
                # Close mid-handshake: the client sees a transport failure, not
                # an HTTP status. A server answering 503 would *not* be down as
                # far as the probe is concerned, and this fixture needs one that
                # is.
                self.close_connection = True
                self.connection.close()
                return
            if method == "GET":
                payload = b""
                ctype = "text/plain"
                status = state.probe_status
            else:
                payload = state.audio
                ctype = "audio/wav"
                status = 200
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            if payload:
                self.wfile.write(payload)

        def do_GET(self) -> None:  # noqa: N802
            self._respond("GET")

        def do_POST(self) -> None:  # noqa: N802
            self._respond("POST")

        def log_message(self, *args) -> None:
            return

    return Handler


@pytest.fixture
def serve():
    """Start stub endpoints. ``refuse=True`` models a host that is not there.

    ``poll_interval`` matches the sibling speech fixtures: ``serve_forever``'s
    0.5s default parks ``shutdown()`` and turns teardown into the single
    largest cost in the suite.
    """
    started: list[HTTPServer] = []

    def _start(
        *,
        refuse: bool = False,
        probe_status: int = 405,
        audio: bytes = WAV_BYTES,
    ) -> _Endpoint:
        state = _Endpoint(refuse=refuse, probe_status=probe_status, audio=audio)
        server = HTTPServer(("127.0.0.1", 0), _make_handler(state))
        thread = threading.Thread(
            target=partial(server.serve_forever, poll_interval=0.02), daemon=True
        )
        thread.start()
        started.append(server)
        state.url = f"http://127.0.0.1:{server.server_address[1]}"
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
        speech_endpoints.PRIMARY_ENV,
        speech_endpoints.FALLBACK_ENV,
        BREEZE_ENV,
        speech_endpoints.MODEL_ENV,
        speech_endpoints.PROBE_TIMEOUT_ENV,
        speech_endpoints.SYNTH_TIMEOUT_ENV,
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
    asked for what, with which timeout, and carrying which body.
    """

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, float | None, bytes]] = []

    def __call__(self, req, timeout: float | None = None):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        body = req.data if getattr(req, "data", None) else b""
        self.calls.append((req.get_method(), url, timeout, body))
        raise ConnectionRefusedError(f"refused {url}")

    @property
    def hosts(self) -> set[str]:
        return {urlparse(url).hostname for _m, url, _t, _b in self.calls}

    @property
    def timeouts(self) -> list[float | None]:
        return [timeout for _m, _u, timeout, _b in self.calls]

    @property
    def methods(self) -> list[str]:
        return [method for method, _u, _t, _b in self.calls]

    @property
    def posted_texts(self) -> list[bytes]:
        return [body for method, _u, _t, body in self.calls if method == "POST"]


# ---------------------------------------------------------------------------
# The implicit case: nobody named Breeze, so nothing about it is ever reported
# ---------------------------------------------------------------------------


def test_an_unnamed_breeze_slot_adds_no_candidate_and_no_probe(isolated, monkeypatch):
    """The false-alarm guard, as a contrast between set and unset.

    An operator who has never heard of Breeze must get exactly the chain they
    had: one candidate, one probe, and an empty problem list. If the slot were
    materialised by default, every read-aloud on every host would carry
    "breeze: no answer at selection time" forever, and a channel that cries
    wolf about a slot nobody configured is a channel nobody reads.

    Both halves are in one test on purpose. Asserting only the unset half would
    pass against a module with no Breeze slot at all, which is precisely the
    pre-fix state -- a test that cannot fail before the change is not evidence
    for the change.
    """
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)

    unnamed = speech_endpoints.resolve_tts_candidates()

    assert [c.role for c in unnamed.candidates] == [speech_endpoints.ROLE_PRIMARY]
    assert unnamed.problems == ()

    monkeypatch.setenv(BREEZE_ENV, DOC_HOST)
    named = speech_endpoints.resolve_tts_candidates()

    assert [c.role for c in named.candidates] == ["breeze", speech_endpoints.ROLE_PRIMARY]
    assert named.problems == (), (
        "an unreachable but configured slot is reported; a slot nobody configured is not "
        f"invented as a candidate: {named.problems}"
    )


def test_an_unnamed_breeze_slot_makes_no_network_call_at_all(isolated, monkeypatch):
    """Same property from the wire: absence is not an event to dial for.

    Resolving is not a claim about the network, and a slot that is not
    configured is not a host to check. One configured primary must produce
    exactly one dial -- if the empty slot cost a second one, the probe would be
    aimed at a URL nobody wrote down.
    """
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    unnamed = _RecordingOpener()
    named = _RecordingOpener()

    with pytest.raises(speech_core.SpeechError):
        speech_core.synthesize_speech(SECRET_TEXT, opener=unnamed)
    monkeypatch.setenv(BREEZE_ENV, DOC_HOST)
    with pytest.raises(speech_core.SpeechError):
        speech_core.synthesize_speech(SECRET_TEXT, opener=named)

    assert len(unnamed.calls) == 1, f"expected one probe, got {unnamed.calls}"
    assert unnamed.methods == ["GET"]
    assert len(named.calls) == 2, (
        f"a configured slot does get probed, so the count must move: {named.calls}"
    )
    assert named.methods == ["GET", "GET"]


def test_no_endpoint_of_any_kind_is_invented_when_nothing_is_configured(isolated, monkeypatch):
    """A clean environment resolves to nothing and dials nothing.

    This is the whole reason Breeze is a slot and not a service: there is no
    default base URL for it anywhere, so the repository cannot point an
    operator's text at a host it guessed. Asserted as observable behaviour --
    zero candidates, zero dials -- rather than by reading the module for a
    literal, because a literal assertion would pass just as happily against a
    default that is present but commented out.

    The named half is in the same test because "nothing configured yields
    nothing" also describes a module with no Breeze slot at all; the pair is
    what pins down that the slot exists *and* invents nothing on its own.
    """
    opener = _RecordingOpener()

    resolution = speech_endpoints.select_tts_endpoint(opener=opener)

    assert resolution.candidates == ()
    assert resolution.configured is False
    assert resolution.selected is None
    assert opener.calls == [], f"an empty configuration dialled {opener.calls}"

    monkeypatch.setenv(BREEZE_ENV, OFF_HOST)
    named = speech_endpoints.resolve_tts_candidates()

    assert [c.role for c in named.candidates] == ["breeze"], (
        "the slot must resolve from configuration alone, with no discovery and no default"
    )


# ---------------------------------------------------------------------------
# The explicit case: Breeze was named, so Breeze being down is a real verdict
# ---------------------------------------------------------------------------


def test_a_named_breeze_is_tried_before_the_configured_primary(isolated, monkeypatch, serve):
    """The reason the slot exists: a local voice that is *used*, not merely tried last.

    Breeze outranks the primary so that naming it actually changes the voice
    heard while the primary is answering. The primary is still probed and still
    configured -- reordering a named slot is not discarding it.
    """
    breeze = serve()
    primary = serve()
    monkeypatch.setenv(BREEZE_ENV, breeze.url)
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, primary.url)

    audio, content_type = speech_core.synthesize_speech(SECRET_TEXT)

    assert audio == WAV_BYTES
    assert content_type == "audio/wav"
    assert breeze.methods == ["GET", "POST"], (
        f"the named Breeze slot must serve the text, got {breeze.methods}"
    )
    posted = json.loads(breeze.hits[-1][2].decode("utf-8"))
    assert posted["input"] == SECRET_TEXT
    assert primary.methods == [], (
        "selection stops at the first endpoint that answers, so the primary must not "
        f"be contacted at all once Breeze has it -- got {primary.methods}"
    )


def test_a_named_breeze_that_is_down_is_reported_by_name(isolated, monkeypatch, serve):
    """Required-if-configured: the miss is published, and the request still completes.

    The fallback here is the operator's own naming, so completing is correct.
    What would be wrong is completing *quietly* -- the report has to say which
    endpoint failed to answer, or the operator is left debugging a voice that
    changed without being told why.
    """
    breeze = serve(refuse=True)
    primary = serve()
    monkeypatch.setenv(BREEZE_ENV, breeze.url)
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, primary.url)
    report: dict = {}

    audio, _ctype = speech_core.synthesize_speech(SECRET_TEXT, report=report)

    assert audio == WAV_BYTES
    assert report["role"] == speech_endpoints.ROLE_PRIMARY
    assert report["base_url"] == primary.url
    assert any(
        BREEZE_ENV in problem and "no answer at selection time" in problem
        for problem in report["problems"]
    ), report["problems"]


def test_a_named_breeze_that_is_down_alone_fails_rather_than_switching_voice(
    isolated, monkeypatch, serve
):
    """The one-candidate case: no other host was named, so the request fails.

    Falling back to the browser/OS voice here would reverse the operator's
    decision at exactly the moment they are not watching, and it is the
    specific outcome this feature exists to stop.
    """
    breeze = serve(refuse=True)
    monkeypatch.setenv(BREEZE_ENV, breeze.url)
    opener = _RecordingOpener()

    with pytest.raises(speech_core.SpeechError) as raised:
        speech_core.synthesize_speech(SECRET_TEXT, opener=opener)

    message = str(raised.value)
    assert "not configured" not in message, (
        "a configured-and-down endpoint must not read as an unconfigured one"
    )
    assert BREEZE_ENV in message
    assert "did not name" in message
    assert SECRET_TEXT not in message


def test_an_invalid_breeze_value_is_reported_rather_than_normalised(isolated, monkeypatch):
    """A refused value keeps its slot so the operator's actual mistake stays visible.

    Normalising first would turn the value into something plausible and then
    fail later against a different endpoint, which reads as that endpoint's
    fault. Nothing is dialled for a value the guard rejected.
    """
    monkeypatch.setenv(BREEZE_ENV, NOT_A_HOST)
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)
    opener = _RecordingOpener()

    with pytest.raises(speech_core.SpeechError) as raised:
        speech_core.synthesize_speech(SECRET_TEXT, opener=opener)

    assert opener.hosts == {"192.0.2.10"}, (
        f"a refused Breeze value must not send a request anywhere, got {sorted(opener.hosts)}"
    )
    assert any(
        BREEZE_ENV in problem and "file" in problem
        for problem in (speech_endpoints.resolve_tts_candidates().problems)
    ), speech_endpoints.resolve_tts_candidates().problems
    assert BREEZE_ENV in str(raised.value)


# ---------------------------------------------------------------------------
# The security property: a Breeze that is down cannot let text leave the host
# ---------------------------------------------------------------------------


def test_a_down_breeze_cannot_send_the_text_anywhere_at_all(isolated, monkeypatch, serve):
    """The load-bearing assertion: a dead Breeze receives a probe and nothing else.

    Two slots were named and both are dead, so the chain is exhausted and the
    request fails. Every dial was a bodyless GET; the text was never put on
    the wire to either host. This is the property that configuring a local
    endpoint exists to buy, and it is asserted from the opener's record rather
    than from the exception type.
    """
    breeze = serve(refuse=True)
    primary = serve(refuse=True)
    monkeypatch.setenv(BREEZE_ENV, breeze.url)
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, primary.url)
    opener = _RecordingOpener()

    with pytest.raises(speech_core.SpeechError):
        speech_core.synthesize_speech(SECRET_TEXT, opener=opener)

    assert opener.methods == ["GET", "GET"], (
        f"an exhausted chain must not carry text anywhere, got {opener.methods}"
    )
    assert opener.posted_texts == []
    assert SECRET_TEXT.encode("utf-8") not in b"".join(body for _m, _u, _t, body in opener.calls)


def test_only_the_named_fallback_receives_the_text_when_breeze_is_down(
    isolated, monkeypatch, serve
):
    """The realistic outage: Breeze is down, the primary is down, the fallback answers.

    The POST goes to the endpoint the operator named as the fallback and to
    nowhere else, and neither dead host sees a single byte of the text. Order
    is asserted too, because a slot that outranks the primary must actually be
    tried first or the ordering is decorative.
    """
    breeze = serve(refuse=True)
    primary = serve(refuse=True)
    fallback = serve()
    monkeypatch.setenv(BREEZE_ENV, breeze.url)
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, primary.url)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, fallback.url)

    audio, content_type = speech_core.synthesize_speech(SECRET_TEXT)

    assert (audio, content_type) == (WAV_BYTES, "audio/wav")
    assert breeze.methods == ["GET"], f"a down Breeze must only be probed, got {breeze.methods}"
    assert primary.methods == ["GET"], f"a down primary must only be probed, got {primary.methods}"
    assert fallback.methods == ["GET", "POST"]
    assert json.loads(fallback.hits[-1][2].decode("utf-8"))["input"] == SECRET_TEXT
    for dead in (breeze, primary):
        assert SECRET_TEXT.encode("utf-8") not in dead.recorded_bytes(), (
            "text reached an endpoint that had already failed the probe"
        )


def test_the_chain_order_is_breeze_then_primary_then_fallback(isolated, monkeypatch, serve):
    """Order is a property of the resolver, so it is asserted on the resolver.

    Every one of the three being reachable means no probe fails, so this reads
    the order directly rather than inferring it from which host served.
    """
    breeze = serve()
    primary = serve()
    fallback = serve()
    monkeypatch.setenv(BREEZE_ENV, breeze.url)
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, primary.url)
    monkeypatch.setenv(speech_endpoints.FALLBACK_ENV, fallback.url)

    resolution = speech_endpoints.resolve_tts_candidates()

    assert [c.role for c in resolution.candidates] == [
        "breeze",
        speech_endpoints.ROLE_PRIMARY,
        speech_endpoints.ROLE_FALLBACK,
    ]
    assert [c.origin for c in resolution.candidates] == [
        BREEZE_ENV,
        speech_endpoints.PRIMARY_ENV,
        speech_endpoints.FALLBACK_ENV,
    ]


def test_breeze_does_not_receive_the_credential_scoped_to_the_primary(
    isolated, monkeypatch, serve
):
    """The ordering makes this new: Breeze now outranks the host holding the key.

    The primary's bearer token was issued to one host. A different host that
    happens to be ahead of it in the chain must not receive it, and the failure
    this covers is the one that matters most -- the slot ahead of the primary
    is the one an operator is least likely to think about when auditing.
    """
    breeze = serve()
    primary = serve()
    monkeypatch.setenv("SPEECH_TTS_API_KEY_ENV", "TTS_API_KEY")
    monkeypatch.setenv("TTS_API_KEY", "primary-host-token")
    monkeypatch.setenv(BREEZE_ENV, breeze.url)
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, primary.url)

    report: dict = {}
    speech_core.synthesize_speech(SECRET_TEXT, report=report)

    assert report["role"] == "breeze"
    assert breeze.authorization == [None, None], (
        f"the Breeze slot must not receive the primary's credential: {breeze.authorization}"
    )
    assert "primary-host-token" not in json.dumps(
        speech_endpoints.select_tts_endpoint().public_dict()
    )

    # The scoping must not cost the primary its own authentication, so it is
    # asserted on the run where Breeze is down and the primary actually serves.
    monkeypatch.setenv(BREEZE_ENV, serve(refuse=True).url)
    speech_core.synthesize_speech(SECRET_TEXT)

    assert primary.authorization == [None, "Bearer primary-host-token"]


def test_a_breeze_url_matching_the_primary_is_not_treated_as_a_second_option(
    isolated, monkeypatch, serve
):
    """Naming the same host twice is a misconfiguration, and it is named as one.

    It must not become a silent no-op: the operator reading the report would
    otherwise believe they had a fallback and would have none.
    """
    endpoint = serve()
    monkeypatch.setenv(BREEZE_ENV, endpoint.url)
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, endpoint.url)

    resolution = speech_endpoints.resolve_tts_candidates()

    assert [c.role for c in resolution.candidates] == ["breeze"]
    assert any(
        speech_endpoints.PRIMARY_ENV in problem for problem in resolution.problems
    ), resolution.problems


# ---------------------------------------------------------------------------
# Per agent, defaulting to global
# ---------------------------------------------------------------------------


def _bind(agent: str, **patch) -> None:
    from swarm.core import agent_settings as store

    store.update_settings(agent, patch)


def test_an_agents_breeze_overrides_the_global_one(isolated, monkeypatch, serve):
    """Per agent over global, matching the other two slots rather than inventing a rule."""
    from swarm.core import agent_settings as store

    global_breeze = serve()
    agent_breeze = serve()
    monkeypatch.setenv(BREEZE_ENV, global_breeze.url)
    _bind(
        "worker",
        speech_mode=store.SPEECH_MODE_ENDPOINT,
        tts_endpoint_breeze=agent_breeze.url,
    )

    resolution = speech_endpoints.resolve_tts_candidates(agent_id="worker")

    assert [c.origin for c in resolution.candidates] == ["agent tts_endpoint_breeze"]
    assert resolution.candidates[0].base_url == agent_breeze.url
    # An agent that named nothing is still on the global chain.
    assert [c.origin for c in speech_endpoints.resolve_tts_candidates(agent_id="other").candidates] == [
        BREEZE_ENV
    ]


def test_an_agents_breeze_is_ignored_outside_endpoint_mode(isolated, monkeypatch, serve):
    """A URL stored while the source is ``system`` keeps meaning "stored, not used"."""
    from swarm.core import agent_settings as store

    agent_breeze = serve()
    global_breeze = serve()
    monkeypatch.setenv(BREEZE_ENV, global_breeze.url)
    _bind(
        "worker",
        speech_mode=store.SPEECH_MODE_VOICE,
        tts_endpoint_breeze=agent_breeze.url,
    )

    resolution = speech_endpoints.resolve_tts_candidates(agent_id="worker")

    assert [c.origin for c in resolution.candidates] == [BREEZE_ENV]


def test_a_rejected_agent_breeze_does_not_fall_through_to_the_global_one(
    isolated, monkeypatch, serve
):
    """Specificity is not validity, one level down.

    ``agent_settings.json`` is a file on disk, so the store's write-time guard
    is not the only thing between a proxy port and the text. When the stored
    value *is* refused, resolution reports it instead of quietly using the
    global host -- the closed-list rule, applied to a slot the agent owner
    named.
    """
    from swarm.core import agent_settings as store

    global_breeze = serve()
    monkeypatch.setenv(BREEZE_ENV, global_breeze.url)
    (isolated.parent / "agent_settings.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "agents": {
                    "worker": {
                        "speech_mode": "endpoint",
                        "tts_endpoint_breeze": NOT_A_HOST,
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    store.reset_agent_settings_cache()

    resolution = speech_endpoints.resolve_tts_candidates(agent_id="worker")

    assert resolution.candidates == (), (
        "a refused per-agent Breeze must not hand the text to the global host"
    )
    assert any(
        "agent tts_endpoint_breeze" in problem for problem in resolution.problems
    ), resolution.problems


def test_the_agent_store_refuses_a_forbidden_breeze_host_on_write(isolated):
    """The write guard covers the new slot, not just the two it was written for.

    A permitted value must round-trip, which is what distinguishes "the guard
    fired" from "the key is not recognised at all" -- both raise ``ValueError``,
    and only one of them is a security control.
    """
    from swarm.core import agent_settings as store

    _bind("worker", tts_endpoint_breeze=DOC_HOST)
    assert store.get_settings("worker")["tts_endpoint_breeze"] == DOC_HOST

    with pytest.raises(ValueError, match="Refusing to persist"):
        _bind("worker", tts_endpoint_breeze="http://openlitellm")


# ---------------------------------------------------------------------------
# The probe budget: short, clamped, and not the synthesis budget
# ---------------------------------------------------------------------------


def test_the_breeze_probe_uses_the_clamped_probe_timeout_and_not_the_synthesis_one(
    isolated, monkeypatch, serve
):
    """A Breeze paying a cold load is healthy but slow, and the probe must not punish it.

    Both knobs are turned far apart on purpose. If the probe inherited the
    synthesis timeout it would declare this endpoint down and move on, which
    would be a working local voice reported as broken -- and the next step
    after that report is a different host.
    """
    monkeypatch.setenv(speech_endpoints.SYNTH_TIMEOUT_ENV, "600")
    breeze = serve()
    monkeypatch.setenv(BREEZE_ENV, breeze.url)
    seen: list[tuple[str, float | None]] = []

    def _recording(req, timeout=None):
        seen.append((req.get_method(), timeout))
        return speech_core._default_urlopen(req, timeout=timeout)

    speech_core.synthesize_speech(SECRET_TEXT, opener=_recording)

    assert seen == [
        ("GET", speech_endpoints.DEFAULT_PROBE_TIMEOUT_S),
        ("POST", 600.0),
    ]
    assert speech_endpoints.probe_timeout() == 2.0


def test_the_probe_timeout_is_clamped_at_both_ends_for_the_breeze_slot(
    isolated, monkeypatch, serve
):
    """The clamp is the enforcement, and it is asserted at both bounds.

    Too small would call a live worker dead; too large would let the probe
    become the synthesis timeout and reintroduce the failure the separation
    exists to prevent. Both dials land on the slot that outranks everything
    else, which is why the clamp matters more here than anywhere else.
    """
    breeze = serve()

    monkeypatch.setenv(BREEZE_ENV, breeze.url)
    monkeypatch.setenv(speech_endpoints.PROBE_TIMEOUT_ENV, "0.001")
    seen: list[float | None] = []

    def _recording(req, timeout=None):
        seen.append(timeout)
        return speech_core._default_urlopen(req, timeout=timeout)

    speech_core.synthesize_speech(SECRET_TEXT, opener=_recording)
    assert speech_endpoints.probe_timeout() == speech_endpoints.MIN_PROBE_TIMEOUT_S
    assert seen[0] == speech_endpoints.MIN_PROBE_TIMEOUT_S

    monkeypatch.setenv(speech_endpoints.PROBE_TIMEOUT_ENV, "600")
    monkeypatch.setenv(speech_endpoints.SYNTH_TIMEOUT_ENV, "600")
    assert speech_endpoints.probe_timeout() == speech_endpoints.MAX_PROBE_TIMEOUT_S
    assert speech_endpoints.probe_timeout() < speech_endpoints.synthesis_timeout()


def test_an_unparseable_probe_timeout_does_not_disable_the_breeze_slot(
    isolated, monkeypatch, serve
):
    """A typo in the timeout falls back to the default instead of skipping the check."""
    breeze = serve()
    monkeypatch.setenv(BREEZE_ENV, breeze.url)
    monkeypatch.setenv(speech_endpoints.PROBE_TIMEOUT_ENV, "soon")

    assert speech_endpoints.probe_timeout() == speech_endpoints.DEFAULT_PROBE_TIMEOUT_S
    audio, _ctype = speech_core.synthesize_speech(SECRET_TEXT)
    assert audio == WAV_BYTES


def test_a_breeze_answering_the_probe_has_still_not_produced_audio(isolated, monkeypatch, serve):
    """405 on the probe is an answer; the POST is the only evidence of audio.

    A worker that answers the probe and then refuses synthesis has not
    synthesised anything, and treating the reachable probe as a successful read
    would hand the caller an empty result as though it were speech.
    """
    breeze = serve(probe_status=405, audio=WAV_BYTES)
    monkeypatch.setenv(BREEZE_ENV, breeze.url)

    assert speech_endpoints.select_tts_endpoint().selected is not None

    monkeypatch.setenv(speech_endpoints.MODEL_ENV, "MODEL_SLUG")
    audio, content_type = speech_core.synthesize_speech(SECRET_TEXT)

    assert audio == WAV_BYTES, "the POST body is the only evidence, and it must be returned"
    assert content_type == "audio/wav", "the codec is the endpoint's to name, not the caller's"
    posted = json.loads(breeze.hits[-1][2].decode("utf-8"))
    assert posted["model"] == "MODEL_SLUG"


# ---------------------------------------------------------------------------
# No address in what the code publishes
# ---------------------------------------------------------------------------


def test_the_published_breeze_resolution_carries_no_private_address(isolated, monkeypatch, serve):
    breeze = serve()
    monkeypatch.setenv(BREEZE_ENV, breeze.url)
    monkeypatch.setenv(speech_endpoints.PRIMARY_ENV, OFF_HOST)

    resolution = speech_endpoints.resolve_tts_candidates()

    assert resolution.candidates[0].role == "breeze"
    assert_no_private_ip(json.dumps(resolution.public_dict()), where="tts_resolution")


def test_the_breeze_failure_message_carries_no_private_address(isolated, monkeypatch, serve):
    breeze = serve(refuse=True)
    monkeypatch.setenv(BREEZE_ENV, breeze.url)

    resolution = speech_endpoints.select_tts_endpoint(opener=_RecordingOpener())

    # Asserted on the verdict, not merely on a clean string: an empty message
    # would satisfy a "no private address" check on its own and prove nothing.
    assert resolution.selected is None
    assert any(BREEZE_ENV in problem for problem in resolution.problems)
    assert_no_private_ip(resolution.failure_message(), where="breeze_failure_message")


def test_the_breeze_role_label_is_stable_across_the_report_paths(isolated, monkeypatch, serve):
    """The label is what the report and the log key on, so it must not drift.

    Asserted through both public surfaces rather than by reading the constant,
    so a rename that left one of them behind would fail here.
    """
    breeze = serve()
    monkeypatch.setenv(BREEZE_ENV, breeze.url)

    resolution = speech_endpoints.select_tts_endpoint()
    report = speech_endpoints.report_for(resolution)
    probe_row = speech_core.probe_status()["tts"]

    assert report["role"] == "breeze"
    assert resolution.selected_role == "breeze"
    assert probe_row["tts_resolution"]["selected_role"] == "breeze"
    assert probe_row["status"] == "ok"
    assert "breeze" in probe_row["detail"], (
        f"the status line an operator reads must name the slot, got {probe_row['detail']!r}"
    )
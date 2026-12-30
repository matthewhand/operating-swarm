"""Offline ACE-Step adapter contracts. Every HTTP interaction is a fake."""
import base64
import json
import struct

import pytest

from swarm.core import music_mock, music_provider
from swarm.core.music_jobs import MusicJobError


def provider():
    return {"id": "music", "name": "Music", "kind": "ace_step",
            "base_url": "http://127.0.0.1:9999", "model": "configured-music",
            "credential_ref": ""}


def approved():
    return {"OSWARM_MUSIC_REAL_ENABLED": "1", "OSWARM_MUSIC_WORKER_APPROVED": "1",
            "OSWARM_MUSIC_ALLOWED_ENDPOINTS": "http://127.0.0.1:9999",
            "OSWARM_MUSIC_ALLOWED_AUDIOCPP_MODELS": "configured-music"}


def transport(payload=None, *, status=200, raw=None):
    """Record the actual adapter call and close behavior, with no socket use."""
    events = {}
    body = raw if raw is not None else json.dumps(payload).encode()

    class Response:
        status_code = status

        def iter_content(self, chunk_size=1024):
            for offset in range(0, len(body), chunk_size):
                yield body[offset:offset + chunk_size]

        def close(self):
            events["response_closed"] = True

    class Session:
        trust_env = True

        def post(self, url, **kwargs):
            events.update(url=url, kwargs=kwargs, trust_env=self.trust_env)
            return Response()

        def close(self):
            events["session_closed"] = True

    return Session, events


def encoded_wav(data=None):
    return {"audio": base64.b64encode(data if data is not None else music_mock.wav_fixture()).decode()}


def test_ace_settings_and_actual_request_contract():
    assert music_mock.settings({"providers": [provider()], "genres": []})["providers"] == [provider()]
    factory, events = transport(encoded_wav())
    audio = music_provider.generate(provider(), "Warm chords; A fictional moon garden",
                                    duration=10, environ=approved(), session_factory=factory)
    assert audio == music_mock.wav_fixture()
    assert events["url"] == "http://127.0.0.1:9999/v1/tasks/run"
    assert events["kwargs"]["json"] == {
        "model": "configured-music", "request": {
            "task_route": "text2music", "text": "Warm chords; A fictional moon garden",
            "duration_seconds": 10,
        },
    }
    assert events["kwargs"]["allow_redirects"] is False
    assert events["kwargs"]["stream"] is True
    assert events["kwargs"]["timeout"] == (3, 1200)
    assert events["trust_env"] is False
    assert events["response_closed"] and events["session_closed"]


@pytest.mark.parametrize("missing", [
    "OSWARM_MUSIC_REAL_ENABLED", "OSWARM_MUSIC_WORKER_APPROVED",
    "OSWARM_MUSIC_ALLOWED_ENDPOINTS", "OSWARM_MUSIC_ALLOWED_AUDIOCPP_MODELS",
])
def test_each_operator_gate_blocks_before_transport(missing):
    env = approved()
    env.pop(missing)
    with pytest.raises(MusicJobError):
        music_provider.generate(provider(), "fiction", environ=env,
            session_factory=lambda: pytest.fail("transport constructed before authorization"))


@pytest.mark.parametrize("model", [None, "", "unapproved", "../escape", "model\nsecret", "m" * 81])
def test_model_ids_are_explicit_and_allowlisted_before_transport(model):
    with pytest.raises(MusicJobError):
        music_provider.generate({**provider(), "model": model}, "fiction", environ=approved(),
            session_factory=lambda: pytest.fail("invalid model reached transport"))


@pytest.mark.parametrize("duration", [True, False, 0, 16, -1, 10.0, "10"])
def test_duration_is_a_bounded_integer(duration):
    with pytest.raises(MusicJobError):
        music_provider.generate(provider(), "fiction", duration=duration, environ=approved(),
            session_factory=lambda: pytest.fail("invalid duration reached transport"))


@pytest.mark.parametrize("status", [301, 302, 403, 500])
def test_provider_errors_are_generic_and_transport_closes(status):
    factory, events = transport({"error": "private provider details"}, status=status)
    with pytest.raises(MusicJobError, match="Music worker refused or failed"):
        music_provider.generate(provider(), "fiction", environ=approved(), session_factory=factory)
    assert events["response_closed"] and events["session_closed"]


@pytest.mark.parametrize("payload", [
    {}, [], {"audio": None}, {"audio": "not base64"}, {"audio": "é"},
    {"url": "http://127.0.0.1:9999/private.wav"},
    {"path": "/private.wav"}, {"named_audio_outputs": [{"audio": "AAAA"}]},
    encoded_wav(b"not a WAV"),
])
def test_only_inline_base64_wav_is_accepted(payload):
    factory, events = transport(payload)
    with pytest.raises(MusicJobError):
        music_provider.generate(provider(), "fiction", environ=approved(), session_factory=factory)
    assert events["response_closed"] and events["session_closed"]


def test_response_and_decoded_sizes_are_bounded(monkeypatch):
    monkeypatch.setattr(music_provider, "MAX_INLINE_RESPONSE_BYTES", 128)
    factory, events = transport(raw=b" " * 129)
    with pytest.raises(MusicJobError, match="Oversized provider response"):
        music_provider.generate(provider(), "fiction", environ=approved(), session_factory=factory)
    assert events["response_closed"] and events["session_closed"]
    monkeypatch.setattr(music_provider, "MAX_AUDIO_BYTES", 100)
    with pytest.raises(MusicJobError, match="bounded inline audio"):
        music_provider._inline_wav(encoded_wav(), duration=10)


def test_truncated_frames_and_excess_duration_fail_closed():
    wav = bytearray(music_mock.wav_fixture())
    wav.pop()
    wav[4:8] = struct.pack("<I", len(wav) - 8)
    with pytest.raises(MusicJobError, match="truncated"):
        music_provider._inline_wav(encoded_wav(bytes(wav)), duration=10)
    with pytest.raises(MusicJobError, match="properties"):
        music_provider._inline_wav(encoded_wav(), duration=1)
    with pytest.raises(MusicJobError, match="header"):
        music_provider._validate_wav(music_mock.wav_fixture() + b"extra")


def test_credential_is_server_only_and_never_accepted_from_provider():
    env = {**approved(), "OSWARM_MUSIC_CRED_LOCAL": "synthetic-test-value"}
    factory, events = transport(encoded_wav())
    music_provider.generate({**provider(), "credential_ref": "LOCAL"}, "fiction",
                            environ=env, session_factory=factory)
    assert events["kwargs"]["headers"]["Authorization"] == "Bearer synthetic-test-value"
    assert "synthetic-test-value" not in json.dumps(events["kwargs"]["json"])


def test_malformed_json_closes_transport():
    factory, events = transport(raw=b"not JSON")
    with pytest.raises(MusicJobError, match="Malformed provider response"):
        music_provider.generate(provider(), "fiction", environ=approved(), session_factory=factory)
    assert events["response_closed"] and events["session_closed"]

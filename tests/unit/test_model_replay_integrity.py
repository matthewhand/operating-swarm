"""Persistent cassette contract: no real network, no unrecorded request."""
import json
from pathlib import Path

import httpx
import pytest

from helpers.model_replay import Replay

FIXTURE = Path(__file__).parents[1] / "fixtures/model-replay/compact.json"


def test_persisted_fixture_reloads_across_process_lifecycle_and_refuses_duplicate():
    first = Replay.from_file(FIXTURE)
    req = first.fixture_requests[0]
    with httpx.Client(transport=first.transport(), trust_env=False) as client:
        assert client.post("https://model.invalid/v1/chat/completions", json=req).status_code == 200
        with pytest.raises(AssertionError, match="duplicate"):
            client.post("https://model.invalid/v1/chat/completions", json=req)
    first.assert_consumed(expected_misses=1)
    # A new process/worker replaces the in-memory consumption state, not the
    # recorded responses. Reopening the same disk fixture is deterministic.
    second = Replay.from_file(FIXTURE)
    with httpx.Client(transport=second.transport(), trust_env=False) as client:
        again = client.post("https://model.invalid/v1/chat/completions", json=req)
        assert again.status_code == 200
        assert again.json() == first.cases[next(iter(first.cases))]["response"]
    second.assert_consumed()


@pytest.mark.parametrize("url", [
    "http://model.invalid/v1/chat/completions",
    "https://model.invalid:8443/v1/chat/completions",
    "https://user:secret@model.invalid/v1/chat/completions",
])
def test_replay_refuses_noncanonical_endpoint_identity(url):
    replay = Replay.from_file(FIXTURE)
    with httpx.Client(transport=replay.transport(), trust_env=False) as client:
        with pytest.raises(AssertionError, match="route"):
            client.post(url, json=replay.fixture_requests[0])
    assert not replay.used and replay.misses == 1


def test_replay_refuses_duplicate_json_keys_without_consuming_recording():
    replay = Replay.from_file(FIXTURE)
    raw = json.dumps(replay.fixture_requests[0])
    duplicate = '{"model":"wrong",' + raw[1:]
    with httpx.Client(transport=replay.transport(), trust_env=False) as client:
        with pytest.raises(AssertionError, match="Invalid model replay request"):
            client.post("https://model.invalid/v1/chat/completions", content=duplicate)
    assert replay.misses == 1 and not replay.used


def test_unconsumed_response_fails():
    replay = Replay.from_file(FIXTURE)
    with pytest.raises(AssertionError, match="Unused"):
        replay.assert_consumed()

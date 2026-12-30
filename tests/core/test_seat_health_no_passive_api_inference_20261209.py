"""Passive UI health refresh must never spend inference quota."""

from unittest.mock import patch

from swarm.core import seat_health


def test_periodic_api_health_batch_does_not_call_a_model():
    seats = [{
        "kind": "api",
        "seat_id": "test-connection",
        "base_url": "http://127.0.0.1:9/v1",
        "model": "test-model",
    }]
    with patch("swarm.core.llm_profile_probe.probe_llm_profile") as provider:
        rows = seat_health.probe_seats(seats)
    provider.assert_not_called()
    assert len(rows) == 1
    assert rows[0]["kind"] == "api"
    assert rows[0]["state"] == "unknown"
    assert "explicit" in rows[0]["reason"].lower()


def test_explicit_api_test_still_uses_existing_provider_probe():
    with patch(
        "swarm.core.llm_profile_probe.probe_llm_profile",
        return_value={"ok": True, "latency_ms": 7},
    ) as provider:
        row = seat_health.probe_seat(
            "api",
            "explicit-test-connection",
            base_url="http://127.0.0.1:9/v1",
            model="test-model",
            force=True,
        )
    provider.assert_called_once()
    assert provider.call_args.kwargs["action"] == "test"
    assert row.state == seat_health.STATE_OK

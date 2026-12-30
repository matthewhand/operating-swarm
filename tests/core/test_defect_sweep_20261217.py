"""Regression tests for the 2026-12-17 backend defect sweep."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import patch

import pytest
from django.test import RequestFactory
from rest_framework.test import APIClient

from swarm.core import coordination, native_task, orca_metadata, remotes, seat_health


def test_seat_health_http_ignores_client_api_overrides_and_blocks_arbitrary_cli(monkeypatch, tmp_path):
    """P0: HTTP /v1/seats/health endpoints must not probe attacker URLs or arbitrary host paths."""
    seat_health.clear_cache()
    probe_calls: list[dict] = []

    def fake_probe(**kwargs):
        probe_calls.append(kwargs)
        return {"ok": True, "latency_ms": 1, "error_class": None, "hint": ""}

    monkeypatch.setattr("swarm.core.llm_profile_probe.probe_llm_profile", fake_probe)
    monkeypatch.setattr("swarm.core.remotes.load_raw_config", lambda _p=None: ({}, tmp_path / "swarm_config.json"))
    monkeypatch.setattr("swarm.core.llm_task_routing.load_swarm_config", lambda: {})

    client = APIClient()
    batch = client.post(
        "/v1/seats/health",
        data={
            "force": True,
            "seats": [
                {
                    "kind": "api",
                    "seat_id": "unknown-api",
                    "base_url": "https://attacker.invalid/v1",
                    "api_key_env": "DJANGO_SECRET_KEY",
                    "model": "evil-model",
                },
                {
                    "kind": "cli",
                    "seat_id": "bad-cli",
                    "cli": "/bin/sh",
                },
            ],
        },
        format="json",
    )
    assert batch.status_code == 200
    assert probe_calls == []
    results = batch.json()["results"]
    assert results[0]["state"] == "unknown"
    assert results[1]["state"] == "unknown"
    assert "catalog" in results[1]["reason"].lower()

    single_api = client.post(
        "/v1/seats/api/unknown-api/health",
        data={
            "force": True,
            "base_url": "https://attacker.invalid/v1",
            "api_key_env": "OPENAI_API_KEY",
            "model": "evil-model",
        },
        format="json",
    )
    assert single_api.status_code == 200
    assert probe_calls == []
    assert single_api.json()["state"] == "unknown"

    single_cli = client.post(
        "/v1/seats/cli/sh/health",
        data={"force": True, "cli": "/bin/sh"},
        format="json",
    )
    assert single_cli.status_code == 200
    assert single_cli.json()["state"] == "unknown"
    seat_health.clear_cache()


def test_seat_health_non_string_json_fields_never_raise():
    """P2: non-string extra fields must not raise AttributeError."""
    seat_health.clear_cache()
    rows = seat_health.probe_seats(
        [
            {"kind": "CLI", "seat_id": "x", "cli": 123},
            {"kind": "api", "seat_id": "y", "base_url": 456, "model": 789},
        ],
        force=True,
    )
    assert len(rows) == 2
    assert rows[0]["kind"] == "cli"
    assert rows[0]["state"] == "unknown"
    assert rows[1]["state"] == "unknown"
    seat_health.clear_cache()


def test_seat_health_batch_does_not_starve_cli_seats_with_cached_entries(monkeypatch):
    """P1: cached CLI seats 1..6 must not consume CLI_PROBES_PER_BATCH slots for seat #7."""
    seat_health.clear_cache()
    probed: list[str] = []

    def fake_probe_cli(seat_id: str, *, cli: str | None = None, **_kw):
        probed.append(cli or seat_id)
        return seat_health.SeatVerdict(seat_id=seat_id, kind="cli", state=seat_health.STATE_OK)

    monkeypatch.setitem(seat_health._PROBES, "cli", fake_probe_cli)
    seats = [{"kind": "cli", "seat_id": f"tool-{i}", "cli": f"bin-{i}"} for i in range(8)]

    first = seat_health.probe_seats(seats)
    assert len([r for r in first if r["state"] == "ok"]) == seat_health.CLI_PROBES_PER_BATCH
    assert first[6]["state"] == "unknown"
    assert "deferred" in first[6]["reason"]

    # Second tick: 0..5 are cached, so slots free up for 6 and 7.
    second = seat_health.probe_seats(seats)
    assert second[6]["state"] == "ok"
    assert second[7]["state"] == "ok"
    assert probed.count("bin-0") == 1
    assert "bin-6" in probed and "bin-7" in probed
    seat_health.clear_cache()


def test_note_turn_success_refreshes_stale_ok_timestamp(monkeypatch):
    """P3: expired OK entries must have checked_at refreshed when a turn succeeds."""
    seat_health.clear_cache()
    seat_health._store(seat_health.SeatVerdict(seat_id="grok", kind="cli", state=seat_health.STATE_OK, checked_at=100.0))
    now = 100.0 + seat_health.CACHE_TTL_S + 25.0
    monkeypatch.setattr(seat_health.time, "time", lambda: now)
    assert seat_health.seat_state("cli", "grok") == seat_health.STATE_UNKNOWN

    seat_health.note_turn_success("cli", "grok")
    assert seat_health.seat_state("cli", "grok") == seat_health.STATE_OK
    seat_health.clear_cache()


def test_is_trueforge_remote_loads_disk_config_for_named_instances(tmp_path, monkeypatch):
    """P1 (#2755): named TrueForge remotes without prefix must still resolve when config=None."""
    cfg_path = tmp_path / "swarm_config.json"
    cfg = {"remotes": {"forge_archive": {"kind": "trueforge", "base_url": "https://example.invalid"}}}
    cfg_path.write_text(json.dumps(cfg))
    monkeypatch.setattr(remotes, "load_raw_config", lambda _p=None: (cfg, cfg_path))

    assert remotes.is_trueforge_remote("forge_archive") is True


def test_load_remote_preserves_canonical_kind_for_alias(tmp_path, monkeypatch):
    """P1: aliased kind on disk must remain canonicalized after load_remote."""
    cfg_path = tmp_path / "swarm_config.json"
    cfg = {"remotes": {"orca": {"kind": "orca-ide"}}}
    cfg_path.write_text(json.dumps(cfg))
    monkeypatch.setattr(remotes, "load_raw_config", lambda _p=None: (cfg, cfg_path))

    spec = remotes.load_remote("orca", cfg)
    assert spec.kind == "orca"
    from swarm.remotes.registry import create_remote_adapter

    assert create_remote_adapter(spec, cfg) is not None


def test_probe_candidate_remote_routes_herdr_to_adapter(monkeypatch):
    """P1: probe_candidate_remote must route non-HTTP Herdr to HerdrAdapter.health."""
    called = {"count": 0}

    class FakeHerdrAdapter:
        def health(self, _timeout: float) -> remotes.HealthResult:
            called["count"] += 1
            return remotes.HealthResult(remote="herdr", ok=True, state="UP", detail="herdr ok")

    monkeypatch.setattr("swarm.remotes.registry.create_remote_adapter", lambda _spec: FakeHerdrAdapter())
    result = remotes.probe_candidate_remote(kind="herdr", herdr_mode="local")
    assert called["count"] == 1
    assert result.ok is True
    assert result.state == "UP"


def test_malformed_url_port_returns_400_instead_of_500(monkeypatch, tmp_path):
    """P2: malformed ports raise RemoteError (HTTP 400), never unhandled ValueError 500."""
    cfg_path = tmp_path / "swarm_config.json"
    cfg_path.write_text("{}")
    monkeypatch.setattr(remotes, "load_raw_config", lambda _p=None, **_kwargs: ({}, cfg_path))

    client = APIClient()
    create_resp = client.post(
        "/v1/remotes/",
        data={"kind": "hermes", "base_url": "http://127.0.0.1:notaport"},
        format="json",
    )
    assert create_resp.status_code == 400

    probe_resp = client.post(
        "/v1/remotes/test/",
        data={"kind": "hermes", "base_url": "http://127.0.0.1:99999"},
        format="json",
    )
    assert probe_resp.status_code in (200, 400)
    if probe_resp.status_code == 200:
        assert probe_resp.json()["state"] == "UNKNOWN"
    assert remotes.is_placeholder_base_url("http://127.0.0.1:99999") is False


def test_empty_trusted_login_networks_does_not_disable_preview_or_logout(monkeypatch):
    """P2 (#2752): empty SWARM_TRUSTED_LOGIN_NETWORKS='' behaves as unset."""
    from swarm import middleware, trusted_login

    monkeypatch.setenv("SWARM_TRUSTED_LOGIN_NETWORKS", "   ")
    monkeypatch.setenv("SWARM_ALLOW_ANONYMOUS", "1")
    assert middleware.swarm_allow_anonymous("127.0.0.1", debug=True, testing=False) is True

    class PreviewUser:
        is_authenticated = True

        def get_username(self):
            return middleware.PREVIEW_USERNAME

    class FakeSession(dict):
        pass

    assert trusted_login._network_session(FakeSession(), PreviewUser()) is False
    monkeypatch.setenv("SWARM_TRUSTED_LOGIN_NETWORKS", "127.0.0.1/32")
    assert trusted_login._network_session(FakeSession(), PreviewUser()) is True


def test_orca_metadata_rejects_nan_timeout():
    """P3: NaN timeout_s must fail closed before spawning subprocess."""
    spawned = {"called": False}

    def fail_runner(*_args):
        spawned["called"] = True
        raise AssertionError("should not spawn")

    res = orca_metadata.collect_metadata(timeout_s=float("nan"), runner=fail_runner)
    assert spawned["called"] is False
    assert res["status"] == "unknown"
    assert res["reason"] == "collection_failed"


def test_coordination_rejects_boolean_timestamp(tmp_path, monkeypatch):
    """P3: boolean 'at' timestamp must not pass isinstance(at, (int, float))."""
    fake_leg = type(
        "Leg",
        (),
        {
            "handle": "dleg_1",
            "terminal": False,
            "agent_id": "worker1",
            "coordination": {
                "worker": "worker1",
                "scope": "digest-1",
                "state": "working",
                "at": True,
                "title": "Task",
            },
        },
    )()

    class FakeStore:
        base_dir = Path(tmp_path)

        def load(self, _name: str):
            return fake_leg

    assigned = tmp_path / "assigned" / "digest-1"
    assigned.mkdir(parents=True)
    (assigned / "dleg_1").write_text("{}")

    monkeypatch.setattr(coordination, "_scope", lambda *_a: ("digest-1", "chief", {"worker1": "worker1"}))
    rows = coordination.snapshot({}, "team", "chief", registry=type("Reg", (), {"store": FakeStore()})(), now=100.0)
    assert rows == [
        {
            "worker": "worker1",
            "id": "dleg_1",
            "state": "unknown",
            "at": None,
            "title": "Task",
            "reason": "",
        }
    ]


def test_stop_omp_job_handles_closed_event_loop():
    """P3: stop_omp_job must not raise RuntimeError if task loop is already closed."""
    loop = asyncio.new_event_loop()

    async def dummy():
        return None

    task = loop.create_task(dummy())
    loop.run_until_complete(task)
    loop.close()

    with native_task._OMP_LOCK:
        native_task._OMP_JOBS["job-closed"] = (task, native_task.threading.Event())
    try:
        assert native_task.stop_omp_job("job-closed") == "requested"
    finally:
        with native_task._OMP_LOCK:
            native_task._OMP_JOBS.pop("job-closed", None)

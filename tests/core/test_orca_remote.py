"""Read-only Orca remote adapter, collector, and seat-health inventory tests."""

from __future__ import annotations

import json

import pytest
from rest_framework.test import APIClient

from swarm.core import orca_metadata, remotes as remotes_core, seat_health
from swarm.core.remote_harness import REMOTE_IMPL_IDS, all_harnesses, capabilities_for
from swarm.remotes.registry import REMOTE_ADAPTER_REGISTRY, create_remote_adapter

SECRET = "PRIVATE_ORCA_TRANSCRIPT_SENTINEL"


def _status_payload(*, reachable: bool = True, state: str = "ready", runtime_id: str = "runtime-orca") -> dict:
    return {
        "ok": True,
        "result": {
            "target": {"kind": "local"},
            "runtime": {
                "reachable": reachable,
                "state": state,
                "runtimeId": runtime_id,
                "appVersion": "1.4.299",
            },
        },
        "_meta": {"runtimeId": runtime_id},
    }


def _inventory_payload(agents: list[dict], *, runtime_id: str = "runtime-orca") -> dict:
    rows = [
        {
            "worktreeId": "wt-private-path",
            "hostId": "local",
            "agents": agents,
            "path": SECRET,
            "preview": SECRET,
        }
    ]
    return {
        "ok": True,
        "result": {
            "worktrees": rows,
            "totalCount": len(rows),
            "truncated": False,
            "hostScope": {"hostIds": ["local"], "omittedHostIds": []},
        },
        "_meta": {"runtimeId": runtime_id},
    }


def _agent_row(pane: str, activity: str, *, listed: bool = True) -> dict:
    return {
        "paneKey": pane,
        "state": "working" if activity in ("working", "monitoring") else "done",
        "activity": {"listed": listed, "status": activity},
        "prompt": SECRET,
        "lastAssistantMessage": SECRET,
        "toolInput": SECRET,
        "taskTitle": SECRET,
    }


def test_orca_registered_as_read_only_opt_in_remote():
    assert "orca" in REMOTE_IMPL_IDS
    assert "orca" in remotes_core.REMOTE_KIND_IDS
    assert "orca" in remotes_core.OPT_IN_REMOTE_IDS
    assert "orca" in REMOTE_ADAPTER_REGISTRY
    assert "orca" in {h.impl_id for h in all_harnesses()}

    caps = capabilities_for("orca")
    assert caps.health is True
    assert caps.list is False
    assert caps.send is False
    assert caps.agents is False
    assert caps.sessions is False
    assert caps.tasks is False
    assert caps.transport == "cli"

    adapter = create_remote_adapter(remotes_core.default_spec("orca"))
    assert adapter is not None
    assert adapter.kind == "orca"

    pub = remotes_core.default_spec("orca").public_dict({"remotes": {}})
    assert pub["transport"] == "cli"
    assert pub["capabilities"]["health"] is True
    assert pub["capabilities"]["list"] is False
    assert pub["capabilities"]["send"] is False


def test_orca_check_health_and_seat_health_propagate_normalized_inventory(monkeypatch, tmp_path):
    launcher = tmp_path / "orca-ide"
    launcher.write_text("#!/bin/sh\n", encoding="utf-8")
    launcher.chmod(0o700)
    monkeypatch.setenv(orca_metadata.HOST_BINARY_ENV, str(launcher))

    calls = []
    payloads = [
        _status_payload(),
        _inventory_payload(
            [
                _agent_row("pane-1", "working"),
                _agent_row("pane-2", "monitoring"),
                _agent_row("pane-3", "idle"),
                _agent_row("pane-4", "waiting"),
                _agent_row("pane-5", "done"),
            ]
        ),
    ]

    def fake_run_bounded(argv, _deadline, _cap, _env, *, clock=None):  # noqa: ARG001
        calls.append(argv)
        return orca_metadata.CommandResult(0, json.dumps(payloads[len(calls) - 1]).encode(), SECRET.encode())

    monkeypatch.setattr(orca_metadata, "run_bounded", fake_run_bounded)
    seat_health.clear_cache()

    cfg = {"remotes": {"orca": {"kind": "orca", "title": "Local Orca"}}}
    monkeypatch.setattr(remotes_core, "load_raw_config", lambda _p=None: (cfg, tmp_path / "swarm_config.json"))

    health = remotes_core.check_health("orca", config=cfg, timeout=5.0)
    assert health.ok is True
    assert health.state == "UP"
    assert health.remote_kind == "orca"
    assert health.version == "1.4.299"
    assert health.inventory == {
        "total": 5,
        "active": 2,
        "idle": 1,
        "attention": 1,
        "complete": True,
        "scope": "local",
        "reason": "ok",
    }
    assert SECRET not in json.dumps(health.as_dict())
    assert "wt-private-path" not in json.dumps(health.as_dict())
    assert "pane-1" not in json.dumps(health.as_dict())

    # Also verify propagation through seat_health and POST /v1/seats/health
    calls.clear()
    verdict = seat_health.probe_seat("remote", "orca", force=True)
    assert verdict.state == seat_health.STATE_OK
    assert verdict.remote_kind == "orca"
    assert verdict.inventory == health.inventory

    client = APIClient()
    resp = client.post(
        "/v1/seats/health",
        {"seats": [{"kind": "remote", "seat_id": "orca"}], "force": False},
        format="json",
    )
    assert resp.status_code == 200
    row = resp.json()["results"][0]
    assert row["state"] == "ok"
    assert row["remote_kind"] == "orca"
    assert row["inventory"] == health.inventory
    seat_health.clear_cache()


def test_orca_incomplete_inventory_keeps_counts_null(monkeypatch, tmp_path):
    launcher = tmp_path / "orca-ide"
    launcher.write_text("#!/bin/sh\n", encoding="utf-8")
    launcher.chmod(0o700)
    monkeypatch.setenv(orca_metadata.HOST_BINARY_ENV, str(launcher))

    responses = iter(
        [
            orca_metadata.CommandResult(0, json.dumps(_status_payload()).encode()),
            orca_metadata.CommandResult(3, b"", SECRET.encode()),
        ]
    )
    monkeypatch.setattr(orca_metadata, "run_bounded", lambda *_a, **_k: next(responses))

    cfg = {"remotes": {"orca": {"kind": "orca"}}}
    health = remotes_core.check_health("orca", config=cfg, timeout=5.0)
    assert health.ok is True
    assert health.state == "UP"
    assert health.inventory == {
        "total": None,
        "active": None,
        "idle": None,
        "attention": None,
        "complete": False,
        "scope": "local",
        "reason": "command_failed",
    }
    assert SECRET not in json.dumps(health.as_dict())


def test_orca_offline_and_missing_binary_states(monkeypatch):
    monkeypatch.delenv(orca_metadata.HOST_BINARY_ENV, raising=False)
    monkeypatch.setattr(orca_metadata, "_which_host_orca_ide", lambda _name: None)

    cfg = {"remotes": {"orca": {"kind": "orca"}}}
    missing = remotes_core.check_health("orca", config=cfg, timeout=2.0)
    assert missing.ok is False
    assert missing.state == "UNKNOWN"
    assert missing.gap == "orca_binary_unavailable"
    assert missing.inventory is None

    # Offline runtime
    monkeypatch.setattr(orca_metadata, "resolve_host_orca_binary", lambda *_a, **_k: "/usr/bin/orca-ide")
    monkeypatch.setattr(
        orca_metadata,
        "run_bounded",
        lambda *_a, **_k: orca_metadata.CommandResult(
            0, json.dumps(_status_payload(reachable=False, state="not_running", runtime_id=None)).encode()
        ),
    )
    monkeypatch.setattr(remotes_core, "_HEALTH_CONFIRM_DELAY_S", 0.0)
    offline = remotes_core.check_health("orca", config=cfg, timeout=2.0)
    assert offline.ok is False
    assert offline.state == "DOWN"
    assert offline.inventory is None


def test_orca_operate_list_and_send_fail_closed_with_read_only_gap():
    cfg = {"remotes": {"orca": {"kind": "orca"}}}
    listed = remotes_core.operate("orca", "list", config=cfg, timeout=2.0)
    assert listed.ok is False
    assert listed.gap == "orca_read_only"

    sent = remotes_core.operate("orca", "send", prompt="hello", config=cfg, timeout=2.0)
    assert sent.ok is False
    assert sent.gap == "orca_read_only"


def test_orca_persist_refuses_browser_base_url_and_candidate_probe_runs_without_url(monkeypatch, tmp_path):
    cfg_path = tmp_path / "swarm_config.json"
    cfg_path.write_text("{}", encoding="utf-8")

    with pytest.raises(remotes_core.RemoteError, match="does not accept a base_url"):
        remotes_core.persist_remote("orca", kind="orca", base_url="/usr/bin/evil", config_path=cfg_path)

    spec, saved_path = remotes_core.persist_remote("orca", kind="orca", title="My Orca", config_path=cfg_path)
    assert saved_path == cfg_path
    assert spec.kind == "orca"
    assert spec.base_url == ""

    monkeypatch.delenv(orca_metadata.HOST_BINARY_ENV, raising=False)
    monkeypatch.setattr(orca_metadata, "_which_host_orca_ide", lambda _name: None)
    probe = remotes_core.probe_candidate_remote("orca")
    assert probe.state == "UNKNOWN"
    assert probe.gap == "orca_binary_unavailable"


def test_orca_invalid_timeout_and_null_complete_inventory_fail_closed():
    snap = orca_metadata.collect_metadata(timeout_s=None)  # type: ignore[arg-type]
    assert snap["status"] == "unknown"
    assert snap["reason"] == "collection_failed"

    health = remotes_core.check_health("orca", config={"remotes": {"orca": {"kind": "orca"}}}, timeout=None)  # type: ignore[arg-type]
    assert health.ok is False
    assert health.state == "UNKNOWN"

    assert seat_health._normalized_seat_inventory(
        {"total": 1, "active": None, "idle": 1, "attention": 0, "complete": True}
    ) is None

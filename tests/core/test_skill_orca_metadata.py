"""Hermetic Orca metadata contract tests; no real CLI or provider is invoked."""

from __future__ import annotations

import copy
import importlib.util
import json
import subprocess
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

SKILL_DIR = Path(__file__).resolve().parents[2] / "skills" / "orca-cli"
SECRET = "PRIVATE_TRANSCRIPT_SENTINEL"


@pytest.fixture(scope="module")
def metadata() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "orca_cli_metadata", SKILL_DIR / "metadata.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture(autouse=True)
def refuse_real_processes(metadata, monkeypatch):
    def forbidden(*_args, **_kwargs):
        raise AssertionError("a hermetic test must not start a real process")

    monkeypatch.setattr(metadata.subprocess, "Popen", forbidden)


@pytest.fixture
def binary(tmp_path):
    launcher = tmp_path / "bundled launcher"
    launcher.write_text("unused fixture executable\n", encoding="utf-8")
    launcher.chmod(0o700)
    return str(launcher)


class Clock:
    def __init__(self):
        self.now = 10.0

    def __call__(self):
        return self.now


def status(*, reachable=True, state="ready", runtime_id="runtime-alpha"):
    return {
        "ok": True,
        "result": {
            "target": {"kind": "local"},
            "runtime": {"reachable": reachable, "state": state,
                        "runtimeId": runtime_id, "appVersion": "1.4.299"},
        },
        "_meta": {"runtimeId": runtime_id},
    }


def agent(pane, activity="idle", *, session=None, listed=True):
    row = {
        "paneKey": pane, "state": "done", "agentType": None,
        "activity": {"listed": listed, "status": activity},
        "prompt": SECRET, "lastAssistantMessage": SECRET, "toolInput": SECRET,
        "taskTitle": SECRET, "activityPrivate": {"text": SECRET},
    }
    if session is not None:
        row["orcaSessionId"] = session
    return row


def inventory(agents=None, *, runtime_id="runtime-alpha"):
    rows = [] if agents is None else [
        {"worktreeId": "workspace-private", "hostId": "local",
         "agents": agents, "path": SECRET, "preview": SECRET}
    ]
    return {"ok": True, "result": {
        "worktrees": rows, "totalCount": len(rows), "truncated": False,
        "hostScope": {"hostIds": ["local"], "omittedHostIds": []},
    }, "_meta": {"runtimeId": runtime_id}}


def collect(metadata, binary, payloads, *, clock=None, env=None):
    calls = []
    queue = iter(payloads)

    def runner(argv, deadline, cap, child_env):
        calls.append((argv, deadline, cap, dict(child_env)))
        payload = next(queue)
        if isinstance(payload, BaseException):
            raise payload
        if isinstance(payload, metadata.CommandResult):
            return payload
        return metadata.CommandResult(0, json.dumps(payload).encode(), SECRET.encode())

    result = metadata.collect_metadata(
        binary, runner=runner, clock=clock or Clock(), wall_clock=lambda: 1234.567,
        env={} if env is None else env,
    )
    return result, calls


def assert_unknown_counts(result, reason):
    assert result["agents"] == {
        "total": None, "active": None, "idle": None, "attention": None,
        "complete": False, "reason": reason,
    }


def test_fixed_local_queries_redact_payload_and_ambient_context(metadata, binary):
    env = {
        "ORCA_AGENT_SESSION_ID": SECRET, "ORCA_ENVIRONMENT": SECRET,
        "ORCA_PAIRING_CODE": SECRET, "ORCA_REMOTE_PAIRING": SECRET,
        "ORCA_TERMINAL_HANDLE": SECRET, "ORCA_PANE_KEY": SECRET,
        "ORCA_USER_DATA_PATH": "configured-profile", "PATH": "configured-path",
    }
    result, calls = collect(metadata, binary, [status(), inventory([agent("pane-a")])],
                            env=env)
    assert [call[0] for call in calls] == [
        [binary, "status", "--environment", "local", "--json"],
        [binary, "worktree", "ps", "--environment", "local",
         "--limit", "100", "--json"],
    ]
    assert calls[0][1] == calls[1][1] == 25.0
    assert calls[1][2] < calls[0][2] == metadata.MAX_OUTPUT_BYTES
    assert all(call[3] == {"ORCA_USER_DATA_PATH": "configured-profile",
                           "PATH": "configured-path"} for call in calls)
    assert result["schema_version"] == 1 and result["scope"] == "local"
    assert result["status"] == "online" and result["checked_at"] == 1234567
    assert result["runtime_id"] == "runtime-alpha"
    assert result["runtime_version"] == "1.4.299"
    assert SECRET not in json.dumps(result)
    assert "workspace-private" not in json.dumps(result)
    assert "pane-a" not in json.dumps(result)
    assert "last_seen" not in result


def test_only_orca_ide_is_discovered_and_bare_binary_is_refused(metadata, binary):
    queried = []

    def which(name):
        queried.append(name)
        return binary

    assert metadata.resolve_binary(None, which) == binary
    assert queried == ["orca-ide"]
    for value in ("orca", "orca-ide", "", "bad\x00path"):
        with pytest.raises(metadata.MetadataError, match="invalid_binary"):
            metadata.resolve_binary(value, which)
    assert queried == ["orca-ide"]


@pytest.mark.skipif(sys.platform != "win32", reason="Windows unsupported_platform contract")
def test_run_bounded_reports_unsupported_platform_on_windows(metadata, binary):
    with pytest.raises(metadata.MetadataError, match="unsupported_platform"):
        metadata.run_bounded([binary, "--version"], 10.0, 4096, {})


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX executable mode bit check")
def test_binary_must_be_an_executable_file(metadata, tmp_path):
    path = tmp_path / "not-executable"
    path.write_text("unused", encoding="utf-8")
    path.chmod(0o600)
    for value in (str(path), str(tmp_path), str(path) + "-missing"):
        result, calls = collect(metadata, value, [])
        assert result["reason"] == "invalid_binary" and calls == []
    result = metadata.collect_metadata(which=lambda name: None, env={})
    assert result["reason"] == "binary_unavailable"


@pytest.mark.parametrize("token_key", [
    "ORCA_AGENT_SESSION_TOOL_TOKEN", "ORCA_AGENT_SESSION_SPAWN_TOKEN",
])
def test_session_tokens_are_refused_without_changing_caller_authority(
    metadata, binary, token_key
):
    result, calls = collect(metadata, binary, [],
                            env={token_key: SECRET})
    assert calls == [] and result["reason"] == "caller_context_unsupported"
    assert SECRET not in json.dumps(result)


@pytest.mark.parametrize("state", ["not_running", "stale_bootstrap"])
def test_ok_true_offline_is_an_observation_not_online(metadata, binary, state):
    result, calls = collect(metadata, binary, [status(reachable=False, state=state,
                                                     runtime_id=None)])
    assert result["status"] == "offline" and len(calls) == 1
    assert result["readiness"] == "not_running" and result["checked_at"] == 1234567
    assert_unknown_counts(result, "runtime_offline")


@pytest.mark.parametrize("state,readiness", [("graph_not_ready", "degraded"),
                                             ("starting", "starting")])
def test_reachable_unready_runtime_retains_health(metadata, binary, state, readiness):
    result, _ = collect(metadata, binary, [status(state=state), inventory()])
    assert result["status"] == "online" and result["readiness"] == readiness
    assert result["agents"]["complete"] is True


@pytest.mark.parametrize("runtime", [
    {"state": "ready"}, {"reachable": 1, "state": "ready"},
    {"reachable": False, "state": "ready"},
    {"reachable": True, "state": "not_running"},
    {"reachable": True, "state": SECRET},
])
def test_malformed_status_never_sets_health_or_timestamp(metadata, binary, runtime):
    value = status()
    value["result"]["runtime"] = runtime
    result, calls = collect(metadata, binary, [value])
    assert result["status"] == "unknown" and result["checked_at"] is None
    assert result["reason"] == "invalid_status" and len(calls) == 1
    assert SECRET not in json.dumps(result)


def test_remote_status_target_is_rejected(metadata, binary):
    value = status()
    value["result"]["target"] = {"kind": "remote", "name": SECRET}
    result, calls = collect(metadata, binary, [value])
    assert result["reason"] == "invalid_status" and len(calls) == 1


def test_runtime_identifiers_and_versions_are_validated(metadata, binary):
    value = status(runtime_id=SECRET + "\ninvalid")
    value["result"]["runtime"]["appVersion"] = SECRET
    result, calls = collect(metadata, binary, [value])
    assert result["runtime_id"] is None and result["runtime_version"] is None
    assert result["status"] == "online" and len(calls) == 1
    assert_unknown_counts(result, "runtime_identity_missing")
    assert SECRET not in json.dumps(result)


def test_complete_empty_local_inventory_is_zero(metadata, binary):
    result, _ = collect(metadata, binary, [status(), inventory()])
    assert result["agents"] == {"total": 0, "active": 0, "idle": 0,
                                 "attention": 0, "complete": True, "reason": "ok"}


def test_empty_session_id_uses_workspace_and_pane_identity(metadata, binary):
    value = inventory([agent("pane-a", session=""), agent("pane-b", session="")])
    result, _ = collect(metadata, binary, [status(), value])
    assert result["agents"]["total"] == 2 and result["agents"]["idle"] == 2


def test_canonical_activity_alone_defines_categories(metadata, binary):
    states = ["working", "monitoring", "idle", "waiting", "blocked", "permission",
              "done", "failed", "interrupted"]
    rows = [agent(f"pane-{index}", state) for index, state in enumerate(states)]
    rows.append(agent("hidden-pane", listed=False))
    result, _ = collect(metadata, binary, [status(), inventory(rows)])
    assert result["agents"] == {"total": 9, "active": 2, "idle": 1,
                                 "attention": 3, "complete": True, "reason": "ok"}


@pytest.mark.parametrize("extra", [{}, {"hasLivePty": True},
                                    {"structuredHostOwned": True}])
def test_headless_missing_activity_is_unknown_not_idle(metadata, binary, extra):
    row = agent("pane-a")
    del row["activity"]
    row.update(extra)
    result, _ = collect(metadata, binary, [status(), inventory([row])])
    assert result["status"] == "online"
    assert_unknown_counts(result, "activity_unknown")


@pytest.mark.parametrize("activity", ["unverifiable", "unconfirmed", SECRET])
def test_uncertain_activity_prevents_precise_totals(metadata, binary, activity):
    result, _ = collect(metadata, binary, [status(), inventory([agent("p", activity)])])
    assert_unknown_counts(result, "activity_unknown")
    assert SECRET not in json.dumps(result)


@pytest.mark.parametrize("scope", [
    None, "local", {"hostIds": ["local"]},
    {"hostIds": ["local", "runtime:peer"], "omittedHostIds": []},
    {"hostIds": ["local"], "omittedHostIds": ["local"]},
    {"hostIds": ["local"], "omittedHostIds": ["ssh:peer"]},
    {"hostIds": ["local"], "omittedHostIds": ["runtime:"]},
    {"hostIds": ["local"], "omittedHostIds": ["runtime:runtime-alpha"]},
])
def test_ambiguous_or_nonlocal_scope_is_incomplete(metadata, binary, scope):
    value = inventory()
    value["result"]["hostScope"] = scope
    result, _ = collect(metadata, binary, [status(), value])
    assert_unknown_counts(result, "scope_incomplete")


def test_omitted_paired_peers_do_not_claim_fleet_coverage(metadata, binary):
    value = inventory([agent("p")])
    value["result"]["hostScope"]["omittedHostIds"] = ["runtime:peer"]
    del value["result"]["worktrees"][0]["hostId"]
    result, _ = collect(metadata, binary, [status(), value])
    assert result["scope"] == "local" and result["agents"]["total"] == 1
    assert "runtime:peer" not in json.dumps(result)


@pytest.mark.parametrize("case,reason", [
    ("truncated", "inventory_truncated"), ("count", "invalid_inventory"),
    ("bool_count", "invalid_inventory"), ("remote_row", "scope_incomplete"),
    ("duplicate_workspace", "duplicate_identity"),
    ("duplicate_pane", "duplicate_identity"),
    ("duplicate_session", "duplicate_identity"),
    ("missing_pane", "invalid_inventory"), ("bad_row", "invalid_inventory"),
    ("runtime_mismatch", "runtime_mismatch"),
    ("missing_meta", "runtime_identity_missing"),
])
def test_inventory_uncertainty_nulls_every_count(metadata, binary, case, reason):
    value = inventory([agent("pane-a", session="session-a")])
    raw = value["result"]
    workspace = raw["worktrees"][0]
    if case == "truncated":
        raw["truncated"] = True
    elif case == "count":
        raw["totalCount"] = 2
    elif case == "bool_count":
        raw["totalCount"] = True
    elif case == "remote_row":
        workspace["hostId"] = "ssh:peer"
    elif case == "duplicate_workspace":
        raw["worktrees"].append(copy.deepcopy(workspace))
        raw["totalCount"] = 2
    elif case == "duplicate_pane":
        workspace["agents"].append(agent("pane-a", session="session-b"))
    elif case == "duplicate_session":
        workspace["agents"].append(agent("pane-b", session="session-a"))
    elif case == "missing_pane":
        del workspace["agents"][0]["paneKey"]
    elif case == "bad_row":
        workspace["agents"].append(None)
    elif case == "runtime_mismatch":
        value["_meta"]["runtimeId"] = "runtime-restarted"
    else:
        del value["_meta"]
    result, _ = collect(metadata, binary, [status(), value])
    assert result["status"] == "online" and result["runtime_id"] == "runtime-alpha"
    assert result["checked_at"] == 1234567
    assert_unknown_counts(result, reason)


@pytest.mark.parametrize("failure,reason", [
    ("nonzero", "command_failed"), ("malformed", "invalid_json"),
    ("cli_error", "cli_error"), ("timeout", "timeout"),
    ("overflow", "output_limit"), ("duplicate_json", "invalid_json"),
    ("exception", "collection_failed"),
])
def test_failures_are_redacted_and_stop_before_inventory(
    metadata, binary, failure, reason
):
    if failure == "nonzero":
        payload = metadata.CommandResult(3, SECRET.encode(), SECRET.encode())
    elif failure == "malformed":
        payload = metadata.CommandResult(0, SECRET.encode(), SECRET.encode())
    elif failure == "cli_error":
        payload = {"ok": False, "error": {"message": SECRET, "data": SECRET}}
    elif failure == "timeout":
        payload = subprocess.TimeoutExpired(SECRET, 1, output=SECRET, stderr=SECRET)
    elif failure == "overflow":
        payload = metadata.CommandResult(0, b"{}", b"x" * metadata.MAX_OUTPUT_BYTES)
    elif failure == "duplicate_json":
        payload = metadata.CommandResult(0, b'{"ok":false,"ok":true,"result":{}}')
    else:
        payload = RuntimeError(SECRET)
    result, calls = collect(metadata, binary, [payload])
    assert result["status"] == "unknown" and result["checked_at"] is None
    assert result["reason"] == reason and len(calls) == 1
    assert SECRET not in json.dumps(result)


def test_output_budget_includes_stderr_and_is_shared(metadata, binary):
    payload = json.dumps(status()).encode()
    first = metadata.CommandResult(
        0, payload, b"x" * (metadata.MAX_OUTPUT_BYTES - len(payload) - 32)
    )
    result, calls = collect(metadata, binary, [first, inventory()])
    assert [call[2] for call in calls] == [metadata.MAX_OUTPUT_BYTES, 32]
    assert result["status"] == "online" and result["checked_at"] == 1234567
    assert_unknown_counts(result, "output_limit")


def test_inventory_command_failure_preserves_health_and_redacts_error(metadata, binary):
    failure = metadata.CommandResult(4, SECRET.encode(), SECRET.encode())
    result, calls = collect(metadata, binary, [status(), failure])
    assert result["status"] == "online" and result["checked_at"] == 1234567
    assert len(calls) == 2 and result["reason"] == "inventory_incomplete"
    assert_unknown_counts(result, "command_failed")
    assert SECRET not in json.dumps(result)


def test_one_deadline_cannot_reset_for_inventory(metadata, binary):
    clock = Clock()
    seen = []

    def runner(argv, deadline, cap, env):
        seen.append(deadline)
        clock.now += 14 if len(seen) == 1 else 2
        payload = status() if len(seen) == 1 else inventory()
        return metadata.CommandResult(0, json.dumps(payload).encode())

    result = metadata.collect_metadata(binary, runner=runner, clock=clock,
                                       wall_clock=lambda: 1234, env={})
    assert seen == [25.0, 25.0]
    assert result["status"] == "online" and result["checked_at"] == 1234000
    assert_unknown_counts(result, "timeout")


def test_exhausted_status_budget_never_starts_second_command(metadata, binary):
    clock = Clock()
    calls = []

    def runner(argv, deadline, cap, env):
        calls.append(argv)
        clock.now = deadline
        return metadata.CommandResult(0, json.dumps(status()).encode())

    result = metadata.collect_metadata(binary, runner=runner, clock=clock, env={})
    assert len(calls) == 1 and result["reason"] == "timeout"
    assert result["checked_at"] is None


@pytest.mark.parametrize("failure", ["overflow", "timeout"])
@pytest.mark.skipif(sys.platform == "win32", reason="Requires POSIX fcntl/select/killpg pipe runner")
def test_pipe_runner_kills_and_reaps_within_original_budget(
    metadata, monkeypatch, failure
):
    clock = Clock()
    waits, kills, spawn_options = [], [], []

    class Stream:
        closed = False

        def __init__(self, fd):
            self.fd = fd

        def fileno(self):
            return self.fd

        def close(self):
            self.closed = True

    class Process:
        pid = 4242
        stdout, stderr = Stream(41), Stream(42)

        def wait(self, timeout):
            waits.append(timeout)
            return -9

        def poll(self):
            return None

    process = Process()

    def popen(argv, **kwargs):
        spawn_options.append((argv, kwargs))
        return process

    class Selector:
        def __init__(self):
            self.keys = {}

        def register(self, stream, _events, name):
            self.keys[stream.fd] = SimpleNamespace(
                fd=stream.fd, fileobj=stream, data=name
            )

        def get_map(self):
            return self.keys

        def select(self, timeout):
            if failure == "timeout":
                clock.now = 24.8
                return []
            return [(self.keys[41], 1)]

        def close(self):
            pass

    monkeypatch.setattr(metadata.subprocess, "Popen", popen)
    monkeypatch.setattr(metadata.selectors, "DefaultSelector", Selector)
    monkeypatch.setattr(metadata.os, "set_blocking", lambda *_: None)
    monkeypatch.setattr(metadata.os, "read", lambda _fd, size: b"x" * size)
    monkeypatch.setattr(
        metadata.os, "killpg", lambda pid, sig: kills.append((pid, sig))
    )
    reason = "output_limit" if failure == "overflow" else "timeout"
    with pytest.raises(metadata.MetadataError, match=reason):
        metadata.run_bounded(["fixture-launcher"], 25.0, 8, {}, clock=clock)
    assert kills == [(4242, metadata.signal.SIGKILL)]
    assert len(waits) == 1 and 0 <= waits[0] <= 25.0 - clock()
    assert process.stdout.closed and process.stderr.closed
    assert spawn_options[0][1]["shell"] is False
    assert spawn_options[0][1]["start_new_session"] is True
    assert spawn_options[0][1]["stdin"] == metadata.subprocess.DEVNULL


def test_cli_refuses_arbitrary_commands_without_echoing_arguments(metadata, capsys):
    assert metadata.main(["--since", SECRET]) == 1
    output = capsys.readouterr()
    assert output.err == "" and SECRET not in output.out
    assert json.loads(output.out)["reason"] == "invalid_arguments"


@pytest.mark.skipif(sys.platform == "win32", reason="Requires POSIX fcntl/select/killpg pipe runner")
def test_pipe_runner_ignores_spurious_blocking_io_wakeup(metadata, monkeypatch):
    class Stream:
        def __init__(self, fd):
            self.fd = fd

        def fileno(self):
            return self.fd

        def close(self):
            pass

    class Process:
        pid = 4242
        stdout, stderr = Stream(41), Stream(42)

        def wait(self, timeout):
            return 0

        def poll(self):
            return 0

    class Selector:
        def __init__(self):
            self.keys = {}

        def register(self, stream, _events, name):
            self.keys[stream.fd] = SimpleNamespace(
                fd=stream.fd, fileobj=stream, data=name
            )

        def unregister(self, stream):
            self.keys.pop(stream.fd, None)

        def get_map(self):
            return self.keys

        def select(self, _timeout):
            if 41 in self.keys:
                return [(self.keys[41], 1)]
            return [(self.keys[42], 1)]

        def close(self):
            pass

    reads = iter([BlockingIOError("eagain"), b'{"ok":true}', b"", b""])

    def fake_read(_fd, _size):
        item = next(reads)
        if isinstance(item, BaseException):
            raise item
        return item

    monkeypatch.setattr(metadata.subprocess, "Popen", lambda *_a, **_k: Process())
    monkeypatch.setattr(metadata.selectors, "DefaultSelector", Selector)
    monkeypatch.setattr(metadata.os, "set_blocking", lambda *_: None)
    monkeypatch.setattr(metadata.os, "read", fake_read)

    result = metadata.run_bounded(["fixture-launcher"], 25.0, 1024, {}, clock=Clock())
    assert result.returncode == 0
    assert result.stdout == b'{"ok":true}'
    assert result.stderr == b""

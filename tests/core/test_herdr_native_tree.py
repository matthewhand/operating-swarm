import pytest

from swarm.herdr.native_tree import NativeTreeError, native_catalog, resolve_tab


class Native:
    def __init__(self, machine="local"):
        self.machine = machine

    def machine_list(self):
        return [
            {"id": "a" * 32, "label": "same", "enabled": True},
            {"id": "b" * 32, "label": "same", "enabled": True},
            {"id": "c" * 32, "label": "hidden", "enabled": False},
        ]

    def for_machine(self, machine):
        return Native(machine)

    def session_snapshot(self):
        return {
            "result": {
                "snapshot": {
                    "workspaces": [{"workspace_id": "w1B", "label": "Project"}],
                    "tabs": [
                        {"workspace_id": "w1B", "tab_id": "w1B:tF", "label": "Review"}
                    ],
                    "panes": [
                        {
                            "workspace_id": "w1B",
                            "tab_id": "w1B:tF",
                            "pane_id": "w1B:p4",
                            "terminal_id": "term-" + self.machine,
                            "agent_status": "idle",
                        }
                    ],
                    "agents": [
                        {
                            "workspace_id": "w1B",
                            "tab_id": "w1B:tF",
                            "pane_id": "w1B:p4",
                            "terminal_id": "term-" + self.machine,
                            "agent_status": "idle",
                        }
                    ],
                }
            }
        }


def test_machine_identity_and_workspace_tab_binding():
    n = Native()
    result = native_catalog(n, "a" * 32)
    assert [x["id"] for x in result["machines"]] == ["local", "a" * 32, "b" * 32]
    assert len({x["label"] for x in result["machines"]}) == 3
    tab = result["workspaces"][0]["tabs"][0]
    assert tab["id"] == "w1B:tF" and tab["workspace_id"] == "w1B"
    assert tab["panes"][0]["terminal_id"] == "term-" + "a" * 32
    with pytest.raises(NativeTreeError):
        native_catalog(n, "same")
    with pytest.raises(NativeTreeError):
        native_catalog(n, "c" * 32)
    with pytest.raises(NativeTreeError):
        resolve_tab(n, "b" * 32, "w1B", "w1B:tF", "w1B:p4", "term-" + "a" * 32)
    with pytest.raises(NativeTreeError):
        resolve_tab(n, "a" * 32, "w1B", "w1B:tF", "w3:p2", "term-" + "a" * 32)
    client, pane = resolve_tab(
        n, "a" * 32, "w1B", "w1B:tF", "w1B:p4", "term-" + "a" * 32
    )
    assert client.machine == "a" * 32 and pane["pane_id"] == "w1B:p4"


def test_read_revalidates_terminal_and_rejects_foreign_or_send(monkeypatch):
    from types import SimpleNamespace

    from swarm.herdr.native_tree import operate_native

    native = Native()
    native.pane_visible = lambda _: "proof-terminal-text"
    monkeypatch.setattr("swarm.herdr.remote.herdr_client_from_spec", lambda _: native)
    cfg = SimpleNamespace(id="herdr", herdr_mode="local", base_url="")
    staff = SimpleNamespace(pk=1, is_authenticated=True, is_staff=True, is_active=True)
    body = {
        "machine_id": "local",
        "workspace_id": "w1B",
        "tab_id": "w1B:tF",
        "pane_id": "w1B:p4",
        "terminal_id": "term-local",
    }
    with pytest.raises(PermissionError):
        operate_native(
            SimpleNamespace(is_authenticated=True, is_staff=False),
            cfg,
            "herdr-native-read",
            body,
        )
    with pytest.raises(NativeTreeError):
        operate_native(staff, cfg, "herdr-native-send", body)
    assert (
        operate_native(staff, cfg, "herdr-native-read", body)["text"]
        == "proof-terminal-text"
    )
    original = native.session_snapshot
    calls = [0]

    def moving():
        calls[0] += 1
        x = original()
        if calls[0] > 1:
            x["result"]["snapshot"]["panes"][0]["terminal_id"] = "replaced"
        return x

    native.session_snapshot = moving
    with pytest.raises(NativeTreeError):
        operate_native(staff, cfg, "herdr-native-read", body)


def test_ambiguous_native_hierarchy_is_rejected():
    import copy

    n = Native()
    original = n.session_snapshot()
    for key in ("workspaces", "tabs", "panes", "agents"):
        duplicate = copy.deepcopy(original)
        duplicate["result"]["snapshot"][key].append(
            duplicate["result"]["snapshot"][key][0]
        )
        n.session_snapshot = lambda duplicate=duplicate: duplicate
        with pytest.raises(NativeTreeError):
            native_catalog(n, "local")


def test_legacy_generic_dispatch_is_closed():
    from unittest.mock import patch

    from swarm.core import remotes

    cfg = {
        "remotes": {
            "herdr": {"herdr_mode": "local"},
            "herdr-west": {"kind": "herdr", "herdr_mode": "local"},
        }
    }
    with (
        patch("swarm.core.remotes._herdr_send") as send,
        patch("swarm.core.remotes._herdr_interrogate") as read,
    ):
        for connection in ("herdr", "herdr-west"):
            for target in ("", "w3:p2", "grok"):
                assert not remotes.operate(
                    connection, "send", prompt="never send", target=target, config=cfg
                ).ok
                assert not remotes.operate(
                    connection, "interrogate", target=target, config=cfg
                ).ok
        send.assert_not_called()
        read.assert_not_called()


def test_herdr_capabilities_report_native_provider_read_only():
    from swarm.core.remote_harness import capabilities_for

    caps = capabilities_for("herdr")
    assert caps.list and caps.health
    assert not caps.send and not caps.interrogate


def test_native_read_echoes_exact_binding_and_requires_explicit_machine(monkeypatch):
    from types import SimpleNamespace
    from swarm.herdr.native_tree import operate_native
    n = Native()
    calls = []
    n.pane_visible = lambda pid: calls.append(pid) or "safe terminal"
    monkeypatch.setattr("swarm.herdr.remote.herdr_client_from_spec", lambda _: n)
    cfg = SimpleNamespace(id="herdr-west", herdr_mode="local", base_url="")
    staff = SimpleNamespace(pk=2, is_authenticated=True, is_staff=True, is_active=True)
    body = dict(machine_id="local", workspace_id="w1B", tab_id="w1B:tF",
                pane_id="w1B:p4", terminal_id="term-local")
    actual = operate_native(staff, cfg, "herdr-native-read", body)
    assert actual["identity"] == {"remote_id":"herdr-west", **body}
    assert actual["read_consistency"] == "revalidated_not_atomic"
    assert calls == ["w1B:p4"]
    with pytest.raises(NativeTreeError):
        operate_native(staff, cfg, "herdr-native-read", {k:v for k,v in body.items() if k!="machine_id"})
    with pytest.raises(PermissionError):
        operate_native(SimpleNamespace(pk=2,is_authenticated=True,is_staff=True,is_active=False),
                       cfg, "herdr-native-read", body)
    assert calls == ["w1B:p4"]

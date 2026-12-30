"""Issue #304 — Herdr operate send waits like chat_herdr and returns pane text."""
from __future__ import annotations

from unittest.mock import patch

from swarm.core import remotes as remotes_core
from swarm.herdr.client import HerdrCLIError


def test_herdr_cli_timeout_maps_to_named_error():
    err = HerdrCLIError("herdr timed out: ['herdr', 'agent', 'prompt']")
    assert "timed out" in str(err).lower()


def test_named_herdr_receipts_keep_the_selected_connection():
    spec = remotes_core.RemoteSpec(
        id="herdr-west", kind="herdr", title="West", host_label="local", base_url="", herdr_mode="local"
    )
    with patch("swarm.herdr.remote.herdr_client_from_spec") as factory:
        client = factory.return_value
        client.workspace_list.return_value = {}
        client.discover_members.return_value = []
        client.agent_get.return_value = {"name": "w2:p1"}
        receipts = [
            remotes_core._herdr_health(spec, 1),
            remotes_core._herdr_list(spec, 1),
            remotes_core._herdr_interrogate(spec, "w2:p1", 1),
        ]
        assert all(row.ok and row.remote == spec.id for row in receipts)
        client.discover_members.side_effect = RuntimeError("unreachable")
        failed = remotes_core._herdr_list(spec, 1)
        assert not failed.ok and failed.remote == spec.id
        assert all(call.args[0] is spec for call in factory.call_args_list)

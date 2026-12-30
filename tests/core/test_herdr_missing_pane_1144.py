"""#1144 — a herdr seat bound to a pane that no longer exists.

The 2026-09-25 incident: seat target ``w3:p7`` was deleted from the herdr
workspace; every send dumped raw CLI JSON into the chat
(``herdr send: FAIL — Herdr send failed: {"error":{"code":"agent_not_found",...}}``).

Contracts:
- The client distinguishes ``agent_not_found`` (``HerdrAgentMissingError``)
  from generic CLI errors.
- The send path answers with a friendly, actionable detail (rebind hint,
  which live panes exist) and structured ``missing: True`` data — never a
  raw JSON blob.
- Other CLI failures keep the existing ``Herdr send failed: …`` shape.
"""

from __future__ import annotations

import json

import pytest

from swarm.herdr.client import HerdrAgentMissingError, HerdrClient

CFG = {"remotes": {"herdr": {"herdr_mode": "local"}}}
GONE = "w3:p7"
LIVE = "w3:p2"




def test_client_raises_missing_error_for_agent_not_found():
    """agent get on a deleted pane raises HerdrAgentMissingError, not CLIError."""

    def runner(argv, timeout=None):
        import subprocess

        del timeout
        body = json.dumps(
            {"error": {"code": "agent_not_found", "message": f"agent target {GONE} not found"}}
        )
        return subprocess.CompletedProcess(argv, 1, body, "")

    client = HerdrClient(runner=runner)
    with pytest.raises(HerdrAgentMissingError) as excinfo:
        client.agent_get(GONE)
    assert excinfo.value.target == GONE

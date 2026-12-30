from swarm.core.agent_roles import ROLE_PRIMARY
from swarm.core.support_agent import SUPPORT_AGENT_ID, support_agent_spec
from swarm.core.support_journey import SUPPORT_KICKSTART_CANNED, SUPPORT_KICKSTART_CHIP_SUMMARY


def test_support_spec_has_role_and_blueprint_brief():
    spec = support_agent_spec()
    assert spec["agent_id"] == SUPPORT_AGENT_ID
    # The seat's ROLE moved from `support` to `primary` in #2096. The seat ID did
    # not, and must not: it keys stored role assignments and persisted chats, so
    # renaming it is a data migration rather than a rename. The distinction is
    # pinned in `tests/core/test_primary_role_rename_2096.py`.
    assert spec["role"] == ROLE_PRIMARY
    assert spec["agent_type"] == "api"
    assert "BlueprintBase" in spec["instructions"]
    assert "ApiKindBase" in spec["instructions"]
    assert "CliKindBase" in spec["instructions"]
    assert "RemoteKindBase" in spec["instructions"]
    assert "Create a team" in spec["instructions"]
    assert "SUPPORT_NL_BLUEPRINT_NO_USER_PYTHON" in spec["instructions"]
    assert "do not write Python" in spec["instructions"].lower() or "do not dump" in spec["instructions"].lower()
    assert "ONBOARD_JOURNEY_CLI_API_REMOTE" in spec["instructions"]
    # The starters are named from the one owner (`SUPPORT_KICKSTART_CANNED`), not
    # re-spelled in the instructions. `tests/core/test_support_journey.py` owns
    # what the chips actually say; this pins that the seat advertises them.
    assert SUPPORT_KICKSTART_CHIP_SUMMARY in spec["instructions"]
    assert "How do I use rigs and roles?" in SUPPORT_KICKSTART_CANNED
    assert "How do I connect my various harnesses?" in SUPPORT_KICKSTART_CANNED
    # Setup actions stay reachable; they are demoted from the starters, not
    # withdrawn from the seat. Their home is Settings → Remotes / a CLI seat.
    assert "Settings → Remotes" in spec["instructions"]
    assert "Hermes" in spec["instructions"]
    assert "OpenMousBot" in spec["instructions"]
    assert "Herdr" in spec["instructions"]
    assert "one-pane" in spec["instructions"] or "one pane" in spec["instructions"]
    assert ":8001" not in spec["instructions"]

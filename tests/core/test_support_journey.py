"""The Support quick picks are the real product surface for #1750.

These assertions read the values the product actually returns —
``support_kickstart()`` is what ``GET /v1/agents/<support-id>/suggestions/?mode=kickstart``
serves and what the WebUI renders — never the source text of the module that
declares them. A substring check would pass on a comment.
"""

from swarm.core import support_journey
from swarm.core.support_journey import (
    SUPPORT_JOURNEY_FIXTURE,
    is_support_consumer,
    support_kickstart,
)

#: Demoted from the starters, NOT removed. Both still have a home in Settings →
#: Remotes and on a CLI seat, and typed text still routes to them. These are the
#: two reachability negatives pinned elsewhere
#: (``tests/core/test_support_interactive_create.py``,
#: ``tests/unit/blueprints/test_support.py``) — this tuple is only the chip list.
DEMOTED_SETUP_CHIPS = ("Add a remote", "Wire a CLI")

TEACHING_CHIPS = (
    "How do I use rigs and roles?",
    "How do I connect my various harnesses?",
)


def test_support_consumers_and_kickstart_phrases():
    assert SUPPORT_JOURNEY_FIXTURE == "ONBOARD_JOURNEY_CLI_API_REMOTE"
    assert is_support_consumer("support")
    assert is_support_consumer("starter-support")
    assert not is_support_consumer("codey")
    chips = " ".join(support_kickstart())
    assert "Create a team" in chips
    assert "Create a BA → Engineer → Tester workflow" in chips


def test_support_kickstart_teaches_rigs_and_harnesses():
    chips = support_kickstart()
    assert chips == list(support_journey.SUPPORT_KICKSTART_CANNED)
    for chip in TEACHING_CHIPS:
        assert chip in chips
    for demoted in DEMOTED_SETUP_CHIPS:
        assert demoted not in chips
    # The two creation starters stay: the issue demoted the setup shortcuts, it
    # did not ask for a Support seat that cannot build anything.
    assert "Create a team" in chips
    assert "Create a BA → Engineer → Tester workflow" in chips


def test_chip_prose_names_the_starter_tuple_instead_of_respelling_it():
    """One owner, no second list.

    ``SUPPORT_KICKSTART_CHIP_SUMMARY`` is what the Support instruction prose
    renders. It is derived from the tuple, and every rendered instruction set
    has to contain it — so a chip rename that only touches the tuple goes red
    here instead of leaving the prose advertising starters that no longer exist.
    """
    summary = support_journey.SUPPORT_KICKSTART_CHIP_SUMMARY
    assert summary == ", ".join(support_kickstart())

    from swarm.core.support_agent import SUPPORT_INSTRUCTIONS
    from swarm.blueprints.support.blueprint_support import (
        SUPPORT_INSTRUCTIONS as BLUEPRINT_SUPPORT_INSTRUCTIONS,
    )

    for rendered in (SUPPORT_INSTRUCTIONS, BLUEPRINT_SUPPORT_INSTRUCTIONS):
        assert summary in rendered, (
            "Support instructions no longer name the starters from the owner; "
            "they re-spelled them and have drifted"
        )


def test_kickstart_stays_short_enough_to_be_a_chip():
    """The chips are sent verbatim as the user message, so they stay chip-sized."""
    for chip in support_kickstart():
        assert 0 < len(chip) <= 60, chip

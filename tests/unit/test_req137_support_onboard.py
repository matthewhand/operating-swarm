"""REQ-137 / #530 — Support is the first-run journey onboarder.

Source-lock so we extend Support skill/instructions (no second bot), keep
#367 honesty, and never ship secrets or a live ``:8001`` host.

Obsolete premise, named per AGENTS.md §4: this file used to assert the chip
copy as substrings of ``support_journey.py``, ``supportJourney.ts`` and
``support-briefing.ts``. That pinned REQ-137's original premise — "the first-run
journey starts with the setup shortcuts". The starters now teach the taxonomy
(``How do I use rigs and roles?`` / ``How do I connect my various harnesses?``)
and the setup shortcuts are demoted, so a substring pin would only keep the old
premise alive. The chip assertions moved to the behaviour they describe:
``tests/core/test_support_journey.py`` asserts ``support_kickstart()``. What is
left here is what source reading is actually good for — the honesty lock.
"""

from pathlib import Path

from swarm.core.support_journey import SUPPORT_KICKSTART_CANNED, SUPPORT_KICKSTART_CHIP_SUMMARY

REPO = Path(__file__).resolve().parents[2]
SKILL = REPO / "skills" / "support-session-ownership" / "SKILL.md"
BLUEPRINT = REPO / "src" / "swarm" / "blueprints" / "support" / "blueprint_support.py"
STARTER = REPO / "src" / "swarm" / "core" / "support_agent.py"
JOURNEY = REPO / "src" / "swarm" / "core" / "support_journey.py"
CHAT = REPO / "webui" / "frontend" / "src" / "pages" / "ChatPage.tsx"
FRONT_JOURNEY = REPO / "webui" / "frontend" / "src" / "lib" / "supportJourney.ts"
SLASH_LIFECYCLE = REPO / "webui" / "frontend" / "src" / "features" / "chat" / "useSlashLifecycle.ts"
CI = REPO / ".github" / "workflows" / "req137-support-onboard.yml"

#: Concepts the skill has to cover, not the exact chip strings — the chips are
#: owned by `SUPPORT_KICKSTART_CANNED` and asserted there.
JOURNEY_NEEDLES = (
    "create a team",
    "rigs and roles",
    "harnesses",
    "ONBOARD_JOURNEY_CLI_API_REMOTE",
)


def _read(*paths: Path) -> str:
    return "\n".join(path.read_text(encoding="utf-8") for path in paths)


def test_support_skill_covers_the_journey_and_stays_honest():
    skill = SKILL.read_text(encoding="utf-8")
    for needle in JOURNEY_NEEDLES:
        assert needle.lower() in skill.lower() or needle in skill
    assert "SESSION_OWNERSHIP_API_CLI_REMOTE" in skill
    assert "Chief of Staff" in skill
    assert "Hermes" in skill
    assert "OpenMousBot" in skill
    assert "Herdr" in skill
    assert "one pane" in skill.lower()
    assert "click the bubble to edit" in skill.lower()
    # The skill points at the owner instead of restating it, so it cannot drift.
    assert "SUPPORT_KICKSTART_CANNED" in skill
    # Setup actions stay documented and reachable: demoted from the starters,
    # not withdrawn from the product.
    assert "Settings → Remotes" in skill
    assert ":8001" not in skill
    assert "WAVE" not in skill
    assert "ghp_" not in skill
    assert "sk-" not in skill


def test_both_support_instruction_sets_cover_the_journey():
    from swarm.blueprints.support.blueprint_support import (
        SUPPORT_INSTRUCTIONS as BLUEPRINT_SUPPORT_INSTRUCTIONS,
    )
    from swarm.core.support_agent import SUPPORT_INSTRUCTIONS as SEAT_SUPPORT_INSTRUCTIONS

    for rendered in (BLUEPRINT_SUPPORT_INSTRUCTIONS, SEAT_SUPPORT_INSTRUCTIONS):
        assert SUPPORT_KICKSTART_CHIP_SUMMARY in rendered
        assert "ONBOARD_JOURNEY_CLI_API_REMOTE" in rendered
        assert "ApiKindBase" in rendered
        assert "CliKindBase" in rendered
        assert "RemoteKindBase" in rendered
    # The honesty lock still reads source: a rendered string is not where a live
    # host or a secret would be caught reliably enough to skip the file read.
    blob = _read(BLUEPRINT, STARTER)
    assert ":8001" not in blob
    assert "WAVE" not in blob


def test_kickstart_and_chat_empty_state_share_journey_chips():
    from swarm.core.suggestions import canned_kickstart

    journey = JOURNEY.read_text(encoding="utf-8")
    front = FRONT_JOURNEY.read_text(encoding="utf-8")
    assert "SUPPORT_KICKSTART_CANNED" in journey
    assert "no second bot" in journey.lower()
    # The frontend mirror is still declared next to its owner note; the values
    # themselves are pinned by the frontend's own tests.
    assert "SUPPORT_KICKSTART_CANNED" in front
    # Slice-20/#856: the kickstart chip wiring moved into useSlashLifecycle, and
    # the chips still reach the Support consumer through the canonical owner.
    assert "supportJourneyKickstart" in SLASH_LIFECYCLE.read_text(encoding="utf-8")
    assert canned_kickstart("starter-support") == list(SUPPORT_KICKSTART_CANNED)
    assert ":8001" not in journey
    assert ":8001" not in front
    assert CHAT.exists()


def test_own_diff_ci_exists():
    text = CI.read_text(encoding="utf-8")
    assert "REQ-137" in text or "req137" in text.lower()
    assert "pytest" in text
    assert "vitest" in text
    assert ":8001" not in text

"""REQ-137: first-run Support journey onboarder (no second bot).

Shared fixture + kickstart phrases so the Support skill, canned chips,
and Chat empty-state stay aligned. No secrets. GitHub-only — no live host.

``SUPPORT_KICKSTART_CANNED`` is the single chip owner. Prose that has to name
the starters — the Support instructions, the bundled blueprint's goals — reads
``SUPPORT_KICKSTART_CHIP_SUMMARY`` instead of re-spelling the tuple, so a chip
rename cannot leave half the Support wording advertising chips that no longer
exist. The frontend mirror is ``webui/frontend/src/lib/supportJourney.ts``.
"""

from __future__ import annotations

SUPPORT_JOURNEY_FIXTURE = "ONBOARD_JOURNEY_CLI_API_REMOTE"

SUPPORT_CONSUMER_IDS = frozenset({"support", "starter-support"})


# First-run chips — keep these short; they are sent as the user message.
#
# The last two TEACH the concepts the seat already owns instead of offering a
# setup shortcut. Rigs and roles are the grouping taxonomy (`core/grouping.py`,
# `core/rig_addresses.py`: a rig is a Section or a team roster, a role is durable
# purpose addressable as `role@rig`); harnesses are the four first-class seat
# kinds in `core/kind_bases.py` (`api`, `cli`, `remote`, `team`).
# "Add a remote" and "Wire a CLI" were demoted, not removed: both actions stay
# reachable in Settings → Remotes, and typed text still routes to them
# (`support_interactive_create._REMOTE_OR_CLI_RE`, `blueprint_support`'s
# deterministic reply). Tests pin that reachability.
SUPPORT_KICKSTART_CANNED = (
    "Create a team",
    "Create a BA → Engineer → Tester workflow",
    "How do I use rigs and roles?",
    "How do I connect my various harnesses?",
)

#: The chip labels as one comma-joined phrase, for prose that must name them.
#: Derived from the tuple above on purpose: this is a rendering of the chips, not
#: a second list that can drift.
SUPPORT_KICKSTART_CHIP_SUMMARY = ", ".join(SUPPORT_KICKSTART_CANNED)

# `ADMIN_KICKSTART_CANNED`, `ADMIN_CONSUMER_IDS`, `is_admin_consumer()` and
# `admin_kickstart()` used to live here. All four are gone (#1824): measured
# readers were zero in `src/` and zero in `tests/`, so they were an unserved
# second Admin surface sitting beside the one that is served —
# `bootstrap_provider.ADMIN_AGENT_ALIASES`. That is the hazard the triage named,
# and deleting the dead copy is the direction that does not invent an identity.
# `admin_agent_spec()` in `core/support_agent.py` is still unserved and is the
# one remaining half of this; it is tracked there, not here.

# Unused vocabulary kept for the journey's subject matter. The chip entries are
# derived from `SUPPORT_KICKSTART_CANNED` so they cannot advertise a starter
# that is no longer offered; the rest are topics, not chips. Nothing reads this
# tuple — it is reference data, not a router.
SUPPORT_JOURNEY_PHRASES = tuple(
    [chip.lower() for chip in SUPPORT_KICKSTART_CANNED]
    + [
        "blueprint",
        "Chief of Staff",
        "Hermes",
        "OpenMousBot",
        "Herdr",
        "CLI",
        "API",
        "remote",
        "one pane",
        "list models",
        "View code",
    ]
)


def is_support_consumer(agent_id: str | None) -> bool:
    """True for the default Support seats (blueprint + router starter)."""
    ident = (agent_id or "").strip().lower()
    return ident in SUPPORT_CONSUMER_IDS


def support_kickstart() -> list[str]:
    return list(SUPPORT_KICKSTART_CANNED)

"""A bundle budget may only get tighter, never looser.

The gate this file guards
------------------------

``webui/frontend/scripts/bundle-budget.mjs`` is measured against
``webui/frontend/bundle-budget.json``, and it is fail-closed on the limits it
reads. What it is *not* fail-closed on is the limits themselves: they are plain
data, so raising one is a two-character diff that turns a red build green, and
the raised number is the whole content of the change. A reviewer reading a diff
that says ``initialJsGzipBytes: 560000 -> 700000`` learns that the budget grew.
A reviewer reading a diff that says nothing at all learns nothing, because the
file is not the surface anyone reviews -- and the growth is the point of the
change.

So the budget file needs the treatment every other gate here already has. A
raising edit is not banned: it is made to fail a test that names the key and
both numbers, which is what puts the loosening in the diff where a reviewer
sees it. This is the same trade as ``tsc-ratchet-baseline.txt`` and
``scripts/coverage_ratchet.py``, and it is the trade the sibling test
``test_bundle_budget_ci_wiring.py`` makes for the *wiring* of the gate: the
gate has to be impossible to weaken quietly, in either direction.

Why a floor and not an exact match
----------------------------------

An exact match would also ban *tightening*, which is the edit this gate most
wants. A floor admits every smaller number, so a PR that gets the bundle
smaller can just commit the smaller budget and take the win. Only the loosening
direction is blocked, and it is blocked by a message rather than by a ban.

The floors below are the values as of this commit, which are also the values
the budget file has carried since it was introduced -- it was created at
``initialJsGzipBytes: 560000`` and has never been raised, so nothing here is
an invented historical record. Read the file, not this file, for the current
numbers; where they disagree, the file is what CI enforces and this floor is
what is wrong.
"""

from __future__ import annotations

import json
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
BUDGET = REPO / "webui" / "frontend" / "bundle-budget.json"

# Limits may only fall. Any *smaller* value is accepted and expected.
FLOORS: dict[str, int] = {
    "initialJsGzipBytes": 560_000,
    "initialCssGzipBytes": 70_000,
    "anyJsGzipBytes": 560_000,
    "mainChunkMinifiedBytes": 600_000,
}

# Fingerprints that must stay forbidden. The list may only grow: dropping one
# is as much a loosening as raising a byte ceiling, and it is quieter, because
# a removed string leaves a shorter list rather than a bigger number.
FORBIDDEN_FLOOR: frozenset[str] = frozenset({"WebGLRenderer"})


def _budget() -> dict:
    assert BUDGET.is_file(), (
        f"{BUDGET} is gone. It is the input to the only thing keeping the entry "
        "chunk under 600 KB minified, and scripts/bundle-budget.mjs is "
        "fail-closed on a missing budget file -- so deleting it turns the gate "
        "red rather than silent, but it is still a red build on every PR."
    )
    return json.loads(BUDGET.read_text(encoding="utf-8"))


def test_the_budget_file_holds_no_limit_above_its_floor() -> None:
    """The assertion a raising edit must trip.

    Each key is checked on its own so the message names the one that moved. A
    single combined assertion would report "budget changed", which is the same
    information the diff already gives for free and is therefore worth nothing.
    """
    budget = _budget()
    loosened = {
        key: (value, floor)
        for key, floor in FLOORS.items()
        if (value := budget.get(key)) is not None and value > floor
    }
    assert not loosened, (
        "the bundle budget was loosened, so a bundle that no longer fits would "
        "now pass CI:\n"
        + "\n".join(
            f"  {key}: {floor} -> {value} (raises the ceiling by {value - floor})"
            for key, (value, floor) in sorted(loosened.items())
        )
        + "\n\nIf the bundle genuinely grew, that is a real trade and it should "
        "be argued in the PR -- but make it as a deliberate edit to the floor "
        "above, so the reviewer sees the old number and the new one on either "
        "side of the same line. Silently raising the data file is how a budget "
        "stops being a budget."
    )


def test_every_floor_is_still_a_limit_in_the_budget_file() -> None:
    """A floor for a key the file dropped would make this file decorative.

    If `mainChunkMinifiedBytes` were removed, the script stops checking it
    (the key is optional there), so the ceiling it encodes disappears from the
    gate entirely. That is a loosening expressed as a deletion, and the test
    above cannot see it -- `budget.get(key)` is simply `None`.
    """
    budget = _budget()
    missing = sorted(key for key in FLOORS if key not in budget)
    assert not missing, (
        f"{BUDGET.name} no longer declares {missing}. scripts/bundle-budget.mjs "
        "treats these as optional and stops enforcing the ones that are absent, "
        "so deleting a key deletes its ceiling. Re-add the key, or -- if the "
        "limit is genuinely obsolete -- delete its floor in this file in the "
        "same commit so the removal is on the review surface."
    )


def test_the_forbidden_fingerprint_list_has_not_shrunk() -> None:
    """`three` reaching the initial chat graph is the failure this budget exists for.

    `forbidInInitialJs` is the cheapest form of the ADR-008 rule: no
    WebGLRenderer in the entry chunk. Removing the entry from a list is a
    one-token diff that no byte ceiling notices.
    """
    raw = _budget().get("forbidInInitialJs")
    assert isinstance(raw, list), f"forbidInInitialJs is {raw!r}; the script expects a list"
    dropped = sorted(FORBIDDEN_FLOOR - {str(item) for item in raw})
    assert not dropped, (
        f"forbidInInitialJs no longer forbids {dropped}. Removing a fingerprint "
        "from that list is a loosening the byte ceilings cannot see. If the "
        "fingerprint is genuinely no longer reachable in the entry chunk, "
        "delete it from FORBIDDEN_FLOOR here in the same commit."
    )

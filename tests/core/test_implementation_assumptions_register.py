"""The assumptions register is a lookup table, so an id must name one decision.

`docs/project/implementation-assumptions.md` is where every lane records a
material assumption and how to reverse it, and review and rollback both key on
the `A-nnn` id. Five or more lanes append to it concurrently, so a number can be
taken twice: once by a branch that renumbered against a stale maximum, and once
by a sibling branch that main could not show yet because neither had merged.

Two forms define an entry: a `## A-nnn` heading for the prose, and a
`| A-nnn |` row for its one-line summary. Each id gets one of each at most. This
file pins that, because the failure it prevents is silent -- a merge that
collides on an id looks exactly like a merge that succeeded.

The other half of that silence is a resolution that takes one side of the file
and LOSES the other side's entries. That merge is also green: the surviving ids
are still unique, so a duplicate-detecting guard cannot see it. It is the more
likely accident, because every open candidate collides in this one file, and
"take the branch" is the shortest thing that resolves a conflict. So the third
check is a floor: the ids that have landed must still be declared.
"""

from __future__ import annotations

import re
from collections import Counter
from pathlib import Path

import pytest

REGISTER = Path(__file__).resolve().parents[2] / "docs" / "project" / "implementation-assumptions.md"

HEADING = re.compile(r"^#+\s*(A-\d{3})\b")
ROW = re.compile(r"^\|\s*(A-\d{3})\s*\|")

# Every id this file has watched land, as a floor rather than an equality.
#
# Additions need no edit here, so lanes keep appending without touching a gate.
# A REMOVAL does need one, and that is the point: dropping a landed entry becomes
# a deliberate two-line diff in this file instead of an invisible loss inside a
# conflict resolution. Renumbering is the same act -- delete the old id here in
# the same commit that renumbers the heading -- so a renumber cannot pass review
# while stranding the id review and rollback already key on.
#
# Extended past A-104 after the #2175 integration dropped nine entries. Measured:
# that merge rebuilt this file from the branch base instead of from main, and all
# three checks still passed, because every id above A-104 was absent from this
# floor. The ids it lost were exactly the ones nothing was watching. This floor
# only reaches ids that have a `## A-nnn` heading -- an id carried by a summary
# row alone is outside what `test_no_landed_id_has_disappeared` can see, which is
# a separate, disclosed gap rather than one this file pretends to close.
LANDED_ID_FLOOR = frozenset(
    """
    A-001 A-002 A-003 A-004 A-005 A-006 A-007 A-008 A-009 A-010
    A-011 A-012 A-013 A-014 A-015 A-016 A-017 A-018 A-019 A-020
    A-021 A-022 A-023 A-024 A-025 A-041 A-042 A-043 A-044 A-045
    A-046 A-047 A-048 A-049 A-050 A-051 A-052 A-053 A-054 A-055
    A-056 A-057 A-058 A-059 A-060 A-061 A-062 A-063 A-064 A-065
    A-066 A-067 A-068 A-070 A-071 A-072 A-073 A-074 A-075 A-076
    A-077 A-078 A-079 A-080 A-081 A-083 A-085 A-086 A-087 A-088
    A-089 A-090 A-102 A-103 A-104
    A-105 A-106 A-107 A-108 A-109 A-110 A-111 A-112 A-114 A-115
    A-116 A-117 A-118 A-119 A-120 A-121 A-122
    A-135 A-136 A-137 A-138 A-139 A-140 A-141 A-142 A-143 A-144
    A-145 A-146 A-147 A-148
    """.split()
)
# A-026 is this entry's own id, so the entry that introduces the floor is covered
# by it from the moment it lands rather than from whenever someone remembers.
LANDED_ID_FLOOR = LANDED_ID_FLOOR | {"A-026"}


def _register_text() -> str:
    return REGISTER.read_text(encoding="utf-8")


def _definitions(pattern: re.Pattern[str], text: str | None = None) -> list[tuple[str, int, str]]:
    found = []
    for number, line in enumerate((text if text is not None else _register_text()).splitlines(), start=1):
        match = pattern.match(line)
        if match:
            found.append((match.group(1), number, line.strip()))
    return found


def _missing_from_floor(declared: set[str]) -> list[str]:
    """The ids review and rollback already rely on that `declared` no longer has."""
    return sorted(LANDED_ID_FLOOR - declared)


def test_the_register_exists_and_is_not_empty() -> None:
    assert REGISTER.is_file(), f"the assumptions register is missing at {REGISTER}"
    assert len(_definitions(HEADING)) > 50, "the register lost its entries"


def test_the_summary_table_has_not_vanished() -> None:
    """The half of a lost merge that the other three checks cannot see.

    Measured on the blobs: the 607178fc -> 8a598ab2a integration resolved this
    file by taking one side and took the summary table with it -- 138 summary
    rows became 0 while the headings it dropped were caught by the floor check
    alone. `test_no_id_carries_two_summary_rows` stayed green throughout, because
    a register with no rows has no repeated row: the check that exists for the
    duplicate is blind to the table being absent.

    So this asserts the table is still a table, by the same "> 50" rule the
    heading check above already uses. It is deliberately not a 1:1 assertion
    between rows and headings: the register carries entries that are a summary
    row only (A-092, A-124..A-134) and entries that are a long-form section only
    (A-025, A-072, A-081, A-112, A-114, A-155, A-157..A-159), which A-133
    documents as the normal shape after a renumber, so requiring one row per
    heading would be a check this register has never satisfied.

    Residual, stated rather than hidden: a partial loss between 51 and 142 rows
    is still not caught. Closing that needs a per-row floor, and this file's own
    rule is that an addition needs no edit here.
    """
    assert len(_definitions(ROW)) > 50, (
        "the register's summary table is gone or nearly gone, so the one-line "
        "per-decision view review reads has silently disappeared; measured on "
        "607178fc -> 8a598ab2a, 138 rows became 0 while every duplicate check "
        "stayed green"
    )


def test_a_vanished_summary_table_would_be_caught() -> None:
    """The falsifier for the table-presence check, on the shape it must reject.

    A property of the check itself, so a later edit to `ROW` or to the threshold
    cannot make the check vacuous while it still reports green. What a register
    that lost its table actually looks like is headings and no rows, and enough
    of them to still satisfy the heading check above.
    """
    headings_only = "## A-001: one thing\n" * 60
    assert len(_definitions(ROW, headings_only)) <= 50, (
        "the row pattern now matches heading text, so the summary-table check "
        "cannot fail and is vacuous"
    )
    assert len(_definitions(HEADING, headings_only)) > 50, (
        "the premise of this falsifier is gone: 60 headings no longer satisfy "
        "the heading check, so this is not the shape a lost table leaves behind"
    )


def test_no_id_is_defined_by_two_headings() -> None:
    headings = _definitions(HEADING)
    repeated = {aid: n for aid, n in Counter(a for a, _, _ in headings).items() if n > 1}
    assert not repeated, (
        "two entries share one assumption id, so review and rollback cannot "
        f"tell them apart: {repeated}"
    )


def test_no_id_carries_two_summary_rows() -> None:
    rows = _definitions(ROW)
    repeated = {aid: n for aid, n in Counter(a for a, _, _ in rows).items() if n > 1}
    assert not repeated, (
        "one assumption id has two summary rows; the register gives each entry "
        f"exactly one, so the second is a merge that was not reconciled: {repeated}"
    )


def test_no_landed_id_has_disappeared() -> None:
    """A conflict resolved by taking one side drops entries, and stays unique.

    This is the half of the guard the duplicate checks cannot reach. Measured on
    the blobs: taking #2159's register verbatim passes both duplicate checks
    while dropping A-102, A-103 and A-104, and taking #2165's drops A-103 and
    A-104 -- each of which is an entry that has already shipped.
    """
    declared = {aid for aid, _, _ in _definitions(HEADING)}
    dropped = _missing_from_floor(declared)
    assert not dropped, (
        "assumption ids that have already landed are no longer declared: "
        f"{dropped}. Either a merge resolved this file by taking one side, or an "
        "entry was deleted. If the removal is intended, delete the id from "
        "LANDED_ID_FLOOR in this file in the same commit, so the decision is reviewed."
    )


@pytest.mark.parametrize(
    "pattern,kind",
    [(HEADING, "heading"), (ROW, "summary row")],
    ids=["heading", "row"],
)
def test_a_repeated_id_would_be_caught(pattern: re.Pattern[str], kind: str) -> None:
    """The falsifier: the checks above must fail on a register that repeats an id.

    This is a property of the check itself, so a refactor that quietly loosens
    the regexes cannot make the guard vacuous while it still reports green.
    """
    doubled = "## A-001: one thing\n" * 2 if kind == "heading" else "| A-001 | one thing |\n" * 2
    counted = Counter(pattern.match(line).group(1) for line in doubled.splitlines() if pattern.match(line))
    assert [aid for aid, n in counted.items() if n > 1] == ["A-001"], (
        f"the {kind} pattern no longer detects a repeated id, so the guard above is vacuous"
    )


def test_a_dropped_landed_id_would_be_caught() -> None:
    """The falsifier for the floor check, on a real resolution rather than a toy one.

    Takes this file's own register, deletes the entries three candidates would
    lose if their side were taken verbatim, and requires the floor check to name
    them. A floor that cannot go red is not a guard.

    The second pair is not hypothetical: the #2175 integration rebuilt this file
    from the branch base instead of from main and dropped A-120, A-121, A-122,
    A-125 and A-126..A-130 while every check above stayed green. A-120 and A-143
    are in the removal set below so the floor's reach past A-104 is demonstrated
    rather than asserted.
    """
    registered = {aid for aid, _, _ in _definitions(HEADING)}
    lost_by_taking_a_branch_side = sorted(
        registered & {"A-102", "A-103", "A-104", "A-120", "A-143"}
    )
    assert lost_by_taking_a_branch_side, (
        "this falsifier's premise is gone: the ids it removes are no longer in the "
        "register, so it can no longer demonstrate that a dropped id is caught"
    )

    resolved_by_taking_one_side = registered - set(lost_by_taking_a_branch_side)

    # The duplicate checks are blind here, and must stay blind -- that is the
    # reason the third check exists. Assert it, so this test also documents why.
    assert not [aid for aid, n in Counter(resolved_by_taking_one_side).items() if n > 1]

    assert _missing_from_floor(resolved_by_taking_one_side) == lost_by_taking_a_branch_side, (
        "the floor check does not report a dropped landed id, so "
        "test_no_landed_id_has_disappeared is vacuous"
    )
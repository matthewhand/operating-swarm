"""The ADR-016 capability table must name every DECLARED capability, and no others.

Why this exists
---------------
ADR-016 presents its table as "the vocabulary (declared today)" and closes with
the rule that a name outside it resolves to *not offered*. That makes the table
load-bearing: it is the thing a reader checks to know what a seat can be asked to
do. It had drifted — ``coordination`` is declared by
``kind_bases._capability_names()`` and by ``TeamKindBase``, and the table did not
mention it, so the document said a team seat's cross-agent coordination was not
part of the vocabulary while the code published it over
``/v1/seat-capabilities/``.

Why a test rather than a careful edit
-------------------------------------
The drift was invisible because nothing compared the two. A table with no
counterpart in the code is a table nobody notices is wrong, and the next declared
name repeats the failure. This reads the DECLARED names out of the code — not out
of a doc comment, not out of a copy of the list — and requires each to appear as a
row in the table.

It also pins how the table may describe ``interrupt``: since #2169 the axis IS
declared, so the honest negative is no longer "the table must not mention it" —
it is that every kind's cell must say the stop is **cooperative**, because
``src/swarm`` terminates no process. That wording constraint is asserted from the
table text, not from this file, so a future edit to the ADR is what gets caught.
The mechanism itself is pinned in ``test_interrupt_capability_2169.py``.
"""
from __future__ import annotations

import re
from pathlib import Path

from swarm.core.kind_bases import _capability_names

REPO_ROOT = Path(__file__).resolve().parents[2]
ADR = REPO_ROOT / "docs" / "adr" / "016-seat-capabilities.md"


def _capability_row_names() -> set[str]:
    """Capability names that appear as the FIRST cell of a table row in the ADR."""
    text = ADR.read_text(encoding="utf-8")
    names: set[str] = set()
    for line in text.splitlines():
        if not line.startswith("|"):
            continue
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if not cells:
            continue
        first = cells[0]
        # A capability row names the capability in backticks; the header row names
        # the column ("Capability") and the separator row is all dashes.
        match = re.fullmatch(r"`([a-z_]+)`", first)
        if match:
            names.add(match.group(1))
    return names


def test_adr_016_names_every_declared_capability() -> None:
    declared = set(_capability_names())
    assert declared, "the declared capability vocabulary must not be empty"

    missing = sorted(declared - _capability_row_names())
    assert not missing, (
        "ADR-016's table is the documented vocabulary and omits declared "
        f"capabilities: {missing}. Either the table gains a row for each, or the "
        "name stops being declared in kind_bases._capability_names()."
    )


def test_adr_016_names_no_capability_the_code_does_not_declare() -> None:
    extra = sorted(_capability_row_names() - set(_capability_names()))
    assert not extra, (
        "ADR-016's table documents capabilities the code does not declare: "
        f"{extra}. A row the resolver cannot answer is a promise the API breaks."
    )


def _interrupt_row_cells() -> list[list[str]]:
    """The ADR table row whose first cell is the ``interrupt`` capability."""
    text = ADR.read_text(encoding="utf-8")
    for line in text.splitlines():
        if not line.startswith("|"):
            continue
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if cells and re.fullmatch(r"`interrupt`", cells[0]):
            return cells
    return []


def test_interrupt_row_says_the_stop_is_cooperative() -> None:
    """#2169: the declared axis may not read as a hard, uniform interrupt.

    ``src/swarm`` has no process termination of any kind, so a table row that
    promises the turn's work is killed outright — or that stays silent about
    what a stop actually reaches — would be the fiction this declaration exists
    to remove. Each cell has to name the cooperative mechanism, and the wording
    is asserted here, from the table, so editing the ADR is what fails.
    """
    cells = _interrupt_row_cells()
    assert cells, (
        "ADR-016 must keep a row for the declared `interrupt` capability"
    )
    # Capability | Question | API | CLI | Remote  (no team column in this table).
    kind_cells = cells[2:]
    assert len(kind_cells) == 3, (
        f"the interrupt row must state API/CLI/Remote; got {len(kind_cells)} cells"
    )
    for cell in kind_cells:
        assert "cooperative" in cell.lower(), (
            "every interrupt cell must say the stop is cooperative — "
            f"got: {cell!r}"
        )
        for banned in ("kill", "hard stop", "hard-stop", "hard interrupt"):
            assert banned not in cell.lower(), (
                f"the interrupt cell must not claim a hard kill ({banned!r}) — "
                f"got: {cell!r}"
            )
    # The remote cell is the one whose provider-side work provably survives the
    # stop: OS's cancel is observed between GET slices and never mid-POST, so
    # the remote's own generation keeps running. That claim is worth pinning,
    # because it is the sentence an operator needs in order to trust the button.
    assert "keeps running" in kind_cells[2].lower(), (
        f"the remote cell must say its own generation keeps running — got: {kind_cells[2]!r}"
    )


def test_interrupt_row_offers_the_axis_on_every_declared_kind() -> None:
    """Offered, not hidden: the axis is ✅ on all three kinds in the table.

    Hiding the Stop control on a kind that has not declared it was the
    alternative considered and rejected — the control demonstrably works on API
    seats, so removing it would be a regression dressed as doctrine. The
    declaration therefore offers it everywhere and spends its honesty on the
    effect sentence instead.
    """
    cells = _interrupt_row_cells()
    assert cells
    for cell in cells[2:]:
        assert "✅" in cell, f"the interrupt row must offer the control: {cell!r}"
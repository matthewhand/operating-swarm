"""The `measure:ci` verdict recorded in docs/CI_WORKFLOWS.md must describe the gates
that exist, on a date somebody wrote down.

The defect this closes
----------------------
`docs/CI_WORKFLOWS.md` recorded

    measure:ci: PASS — 28/28 measured-layout gates green

in `ee130a766` (#2200) at 2026-10-05T20:42:39Z. Both halves were wrong, and neither
was rot:

1. **The denominator never matched anything.** `scripts/measureGates.mjs` declares 30
   gates at `ee130a766` and 30 at `origin/main`; the file has not changed since.
2. **The one red gate had been red for 53 minutes.** `2b8f2c900` (#2121,
   2026-10-03T08:13:08Z) gave `.os-chat-header__tools` a
   `backdrop-filter: blur(var(--os-navbar-glass-blur))` rule and landed the gate's
   `toolsBackdrop` assertion in the same commit. `472539bb5` (#2201,
   2026-10-05T19:49:53Z) replaced that rule with an opaque
   `background: var(--color-base-100)` and no blur.

So the paragraph justifying #2189's second re-enable condition cited a measurement
that could not have been taken, and #2189 is closed on that basis. That is why this
is pinned rather than merely corrected.

Why a consistency assertion and not a ratchet
---------------------------------------------
This file does **not** require the gates to be green. A test that demanded
`PASS 30/30` would be a ratchet on somebody else's layout work: it would be moved,
weakened or deleted the first time a gate legitimately went red, and the honest
state for that is a recorded red with a named gate — not a failing suite and not a
deleted assertion.

What it requires is that the recorded verdict **describes the registry that
exists**:

1. exactly one live verdict line, so a correction cannot leave the wrong one above
   it — a quotation of a superseded measurement is not a claim and is allowed;
2. its denominator equals `GATES.length`, read by importing the module through
   Node, the same way the runner reads it, so a name inside a comment is not an
   entry;
3. numerator <= denominator, and the word PASS or FAIL is the one that count
   supports;
4. the block carries an ISO date. A claim with no date is the thing that rots
   silently, and this is what stops it being written without one;
5. a FAIL names its failing gates **on the verdict line**, in the runner's own
   `measured and failed: <names>` form, because that is what `measure-ci.mjs`
   prints — so a red has something attached to it, and a PASS cannot sit beside
   the name of a gate that failed.

The limit, stated rather than implied: nothing here re-runs a browser, and no
assertion here can tell a genuinely green set from a genuinely red one — that is
what the browser is for. If a gate turns red without anyone editing this document,
these tests still pass. What they catch is a claim that stops matching the tree,
and a claim that contradicts itself. The defect they exist for was exactly that.
"""

from __future__ import annotations

import re
import shutil
from pathlib import Path

import pytest

from tests.helpers.measure_registry import load_registry

REPO = Path(__file__).resolve().parents[2]
CI_DOC = REPO / "docs" / "CI_WORKFLOWS.md"

NODE = shutil.which("node")
needs_node = pytest.mark.skipif(
    NODE is None, reason="node is required to import the measured-layout registry"
)

#: `measure:ci: PASS — 28/28 measured-layout gates green`
#: `measure:ci: FAIL — 1/30 measured-layout gate(s) measured and failed: chat-chrome`
VERDICT = re.compile(
    r"measure:ci:\s*(?P<verdict>PASS|FAIL)\b[^\n]*?(?P<green>\d+)\s*/\s*(?P<total>\d+)"
)

#: A verdict inside a code span is a quotation of a superseded measurement, not a
#: claim. Backtick-prefixed so it is not mistaken for prose either way.
QUOTED_VERDICT = re.compile(r"`measure:ci:")

ISO_DATE = re.compile(r"\b20\d\d-\d\d-\d\d\b")

#: The runner's own summary shape:
#: `measure:ci: FAIL — 1/30 measured-layout gate(s) measured and failed: chat-chrome`
FAILED_CLAUSE = re.compile(r"failed:\s*(?P<names>[^\n]+)$")


def _live_verdict_lines() -> list[str]:
    return [
        line
        for line in CI_DOC.read_text(encoding="utf-8").splitlines()
        if VERDICT.search(line) and not QUOTED_VERDICT.search(line)
    ]


def _block() -> str:
    """The paragraph carrying the live verdict, up to the next bold heading.

    Scoped on purpose: the document mentions `measure:ci` in several places, and a
    verdict is a claim about one measurement in one paragraph. A whole-file search
    would turn "one verdict" into a claim about the document.
    """
    lines = CI_DOC.read_text(encoding="utf-8").splitlines()
    starts = [
        i
        for i, line in enumerate(lines)
        if VERDICT.search(line) and not QUOTED_VERDICT.search(line)
    ]
    assert len(starts) == 1, (
        f"docs/CI_WORKFLOWS.md has {len(starts)} live `measure:ci:` verdict lines, "
        "expected 1. A corrected measurement that leaves the wrong line above it is "
        "worse than either, because a reader takes the first one."
    )
    start = starts[0]
    end = len(lines)
    for i in range(start + 1, len(lines)):
        if lines[i].startswith("**"):
            end = i
            break
    return "\n".join(lines[start:end])


def _gate_names() -> set[str]:
    payload = load_registry()
    return {entry["name"] for entry in payload["gates"]}


@needs_node
def test_the_recorded_measure_ci_verdict_describes_the_registered_gates():
    """One verdict, a denominator the registry agrees with, and a date on it."""
    gates = _gate_names()
    assert gates, "the measured-layout registry parsed to no gates at all"

    lines = _live_verdict_lines()
    assert len(lines) == 1, (
        f"docs/CI_WORKFLOWS.md has {len(lines)} live `measure:ci: PASS|FAIL ... n/m` "
        f"verdict lines, expected 1, in a document that declares {len(gates)} gates. "
        "A corrected measurement that leaves the wrong line above it is worse than "
        "either, because a reader takes the first one."
    )

    block = _block()
    match = VERDICT.search(block)
    assert match, (
        "the paragraph carrying the recorded measure:ci result has no verdict in the "
        f"form `measure:ci: PASS|FAIL ... n/m`, so it cannot be compared with the "
        f"{len(gates)} gates the registry declares"
    )

    green = int(match.group("green"))
    total = int(match.group("total"))
    verdict = match.group("verdict")

    assert total == len(gates), (
        f"docs/CI_WORKFLOWS.md records a measurement of {green}/{total} gates, but "
        f"`scripts/measureGates.mjs` declares {len(gates)}. This is the exact "
        "mismatch that let `PASS — 28/28` stand from ee130a766 while the registry "
        "said 30 both then and now. Re-measure and write the real denominator."
    )
    assert green <= total, f"{green}/{total} is not a count of anything"
    expected = "PASS" if green == total else "FAIL"
    assert verdict == expected, (
        f"the verdict says {verdict} for {green}/{total}; {expected} is the verdict "
        "that count supports"
    )

    assert ISO_DATE.search(block), (
        "the recorded measure:ci result carries no ISO date, so the next reader "
        "cannot tell a fresh measurement from one that has since drifted. This is "
        "how `PASS — 28/28` survived: nothing forced anyone to look again."
    )


@needs_node
def test_a_recorded_failure_names_gates_the_registry_declares():
    """A red has to say which red, on the line that says it is red.

    `measure-ci.mjs` ends a failing run with `measured and failed: <names>`, and
    that clause is the only part of the output a reader can act on: the count says
    how bad it is and the names say what it is. So the recorded verdict keeps that
    form, the names come from the module rather than from a regex over the prose,
    and the number of names has to be the number the fraction says failed.

    A PASS gets the mirror check: `0/m` leaves no room for a `failed:` clause, so
    one sitting on a PASS line is the document contradicting itself in a single
    line — which is the cheapest possible place for a claim to stop being true,
    and the one a skimming reader never notices.
    """
    gates = _gate_names()
    block = _block()
    match = VERDICT.search(block)
    assert match is not None, "no live verdict to read"

    # The runner's two summary shapes use the fraction for different things, and
    # this is the one place that has to know it:
    #   PASS - 20/20 ... green          -> numerator passed, denominator is all
    #   FAIL - 1/30 ... failed: x       -> numerator FAILED, denominator is all
    # so the numerator is a failure count under FAIL and a pass count under PASS.
    numerator = int(match.group("green"))
    total = int(match.group("total"))
    failed_named_by_the_runner = numerator if match.group("verdict") == "FAIL" else 0
    expected_failed = total - numerator if match.group("verdict") == "PASS" else numerator
    assert failed_named_by_the_runner == expected_failed, (
        "this file models the runner's summary shape; if the runner changed how it "
        "counts, the accounting below is wrong and the assertions will be measuring "
        "the wrong thing"
    )
    verdict_line = next(
        line for line in block.splitlines() if VERDICT.search(line)
    )
    clause = FAILED_CLAUSE.search(verdict_line)

    if expected_failed == 0:
        assert clause is None, (
            f"the recorded verdict reports {green}/{total} green — nothing failed — "
            f"and still names {clause.group('names').strip()!r} as failed. One line "
            "cannot report both, and this is the line a skimming reader takes."
        )
        return

    assert clause is not None, (
        f"the recorded verdict is {match.group('verdict')} for {green}/{total}, so "
        f"{expected_failed} gate(s) failed, but the line names none. `measure-ci.mjs` "
        "ends a failing run with `measured and failed: <names>`; a red with nothing "
        "attached to it sends the next reader back to the log to re-derive a fact "
        "this document exists to hold."
    )

    named = [n.strip() for n in clause.group("names").split(",") if n.strip()]
    unknown = sorted(n for n in named if n not in gates)
    assert not unknown, (
        f"the recorded failure names {unknown}, which "
        f"`scripts/measureGates.mjs` does not declare, out of {len(gates)} gates. A "
        "name that is not registered is a harness that measured nothing."
    )
    assert len(named) == expected_failed, (
        f"the recorded failure names {len(named)} gate(s) {named} but the fraction "
        f"{green}/{total} says {expected_failed} failed. Those are two claims about "
        "one measurement."
    )
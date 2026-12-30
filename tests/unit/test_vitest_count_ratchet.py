"""`npm test` must not be able to report green on a smaller suite than it did.

The failure this exists to name
-------------------------------
A device pass found that ``node_modules`` was missing
``@testing-library/user-event`` even though ``package.json`` declared it. Five
test files failed to import, so vitest never collected their 73 tests — and
``npm test`` exited 0. "Every collected test passed" is a true sentence about a
suite that is no longer the suite, and nothing in the output says the suite got
smaller.

``scripts/tsc-ratchet.mjs`` already stops ``tsc`` from quietly getting worse.
Nothing stopped ``npm test``, which is the same shape of hole in the gate that
runs most often. The ratchet that closes it lives in the frontend, because that
is where the count is observed: ``webui/frontend/scripts/test-count-ratchet.mjs``
is registered as a vitest reporter, so it counts what the runner collected and
sets the exit code in the same process. These tests guard the *inputs* to that
gate, in the same spirit as ``test_bundle_budget_ratchet.py`` guards the inputs
to the bundle gate.

What is and is not asserted here
--------------------------------
Asserted, because a file can be edited into meaninglessness and the edit is the
whole content of the change:

* the baseline exists, and is a positive whole number of tests;
* it has never been set *below* the count measured when the ratchet landed.

Deliberately not asserted: any file count of its own. There is no second place in
this repository where vitest's collected-test total is recorded, so a number
here would be a second source of truth that could disagree with the gate and be
believed over it — the defect ``AGENTS.md`` names for "is this running".

Also not asserted: that ``vite.config.ts`` mentions the reporter. A substring
check on a config file passes on a commented-out line, and the wiring is checked
where it can be checked honestly instead — ``webui/frontend/src/__tests__/
testCountRatchet.test.ts`` spawns a real vitest run and requires it to print the
verdict.

Why a floor and not an exact match
---------------------------------
An exact match would ban *raising* the baseline, which is the edit this gate most
wants: adding tests should leave the baseline behind. A floor admits every larger
number, so a change that adds coverage can just commit the higher count. Only the
downward direction is blocked, and it is blocked by a message naming both numbers
rather than by a ban.
"""

from __future__ import annotations

import json
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
FRONTEND = REPO / "webui" / "frontend"
BASELINE = FRONTEND / "test-count-ratchet-baseline.txt"
PACKAGE_JSON = FRONTEND / "package.json"

#: The npm script that must own gate 2. Everything else is a deliberate bypass.
RATCHET_ENTRY = "node scripts/test-count-ratchet.mjs"

#: Collected tests measured when the ratchet landed. May only rise.
FLOOR = 6882


def _baseline() -> int:
    assert BASELINE.is_file(), (
        f"{BASELINE} is gone. It is the only record of how many tests this suite "
        "is supposed to collect, so without it a suite that loses half its files "
        "reads as a clean run. Recreate it with: npm run test:ratchet:update"
    )
    raw = BASELINE.read_text(encoding="utf-8").strip()
    assert raw.isdigit() and int(raw) > 0, (
        f"the baseline reads {raw!r}. It has to be a positive whole number of "
        "tests: a non-numeric value cannot be compared, and zero would turn the "
        "gate into 'any number of tests is fine'."
    )
    return int(raw)


def _scripts() -> dict[str, str]:
    return json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))["scripts"]


def test_the_baseline_is_a_positive_whole_number_of_tests() -> None:
    """The assertion a corrupt or zeroed baseline must trip."""
    _baseline()


def test_the_baseline_has_never_been_set_below_what_the_gate_measured() -> None:
    """The assertion a lowering edit must trip, naming both numbers.

    Raising the baseline is legitimate and frequent. Lowering it is the one edit
    that turns the gate off while looking like housekeeping, and it is the edit a
    reviewer skims, because a count carries no prose to read.
    """
    baseline = _baseline()
    assert baseline >= FLOOR, (
        f"the collected-test baseline is {baseline}, below the {FLOOR} the "
        "ratchet was introduced at. Lowering it accepts a smaller suite as the "
        "new normal, which is the failure this gate exists to catch — and it "
        "catches it by no longer firing. If tests were genuinely removed, that is "
        "a real change and belongs in the commit body, not in a quieter number."
    )


def test_gate_2_runs_through_the_ratchet() -> None:
    """``npm test`` is the gate. The ratchet has to be on its path."""
    test = _scripts().get("test", "")
    assert test.startswith(RATCHET_ENTRY), (
        f'package.json runs "npm test" as {test!r}, which bypasses the ratchet. '
        f'It has to start with "{RATCHET_ENTRY}", which runs vitest and then '
        "requires that vitest reported a verdict."
    )


def test_the_deliberate_re_pin_is_a_script_anyone_can_find() -> None:
    """A guard nobody can update on purpose gets deleted instead.

    The failure message on a red gate points at ``npm run test:ratchet:update``.
    If that script did not exist, the message would be an instruction nobody can
    follow and the only route to green would be editing the script.
    """
    scripts = _scripts()
    update = scripts.get("test:ratchet:update", "")
    assert update == f"{RATCHET_ENTRY} --update", (
        f'package.json runs "test:ratchet:update" as {update!r}. It has to be '
        f'"{RATCHET_ENTRY} --update", so the re-pin goes through the same runner '
        "the gate uses and is measured the same way."
    )


def test_the_raw_vitest_command_stays_available_and_named_as_a_bypass() -> None:
    """The escape hatch is kept, and this test is what names it.

    ``npx vitest run --reporter=dot`` does not print the count at all: a
    ``--reporter`` flag on the command line replaces the whole reporter list,
    this one included. Removing that ability would be a bigger change than this
    gate, so the capability stays; what this test does is keep the hole written
    down where someone widening ``npm test`` will read it, next to the reason.
    """
    scripts = _scripts()
    assert scripts.get("test:vitest") == "vitest run", (
        'package.json no longer offers "test:vitest": "vitest run". That script '
        "is the documented way to run the suite without the ratchet, which is "
        "what you want in the inner loop and never in CI. Restore it, or say in "
        "the commit body why it is gone."
    )
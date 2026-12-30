"""RED falsifier: each defect re-injected into the shipped rule, one at a time.

Why this file exists
--------------------
``test_chat_chrome_icon_box_2201.py`` asserts what the rule accepts and refuses. A
file like that can be made to pass by an assertion that never bites — write
``assert True`` in every case and it is green. The only way to know an assertion
has teeth is to break the thing it is about and watch it fail, so every mutation
here is one real defect, injected into the real module, with the real assertions
pointed at it.

The procedure is the same for all of them, and it is mechanical on purpose:

1. back up ``webui/frontend/scripts/chatChromeIconBox.mjs`` (and
   ``measuredColour.mjs``) byte for byte;
2. apply ONE textual mutation that reintroduces one defect;
3. run the acceptance file and require it to FAIL — a mutation that leaves it
   green is reported as ``SURVIVED``, which is a hole in the assertions;
4. restore, and require the acceptance file to be green again.

So the file asserts two things about each defect: the defect is caught, and the
restore is clean. A step that cannot restore would leave the next one measuring
the wrong tree, which is why the restore is checked rather than assumed.

Every mutation is reverted in a ``finally``, including on an assertion failure, so
a red run cannot leave a sabotaged module behind for the next lane.

Not run as part of any suite by default
--------------------------------------
This edits tracked source files mid-run and shells a browser-backed pytest, so it
is opt-in behind ``USPR_RUN_MUTATIONS=1`` — the same opt-in shape as the
``e2e_visual`` suite's ``RUN_E2E_VISUAL`` (``tests/e2e_visual/``). Skipping
rather than a selection filter is deliberate: a filter in ``addopts`` would be
overridden by any caller passing its own ``-m``, and then a mutation would run
inside somebody's default suite and edit the tree under them.

    USPR_RUN_MUTATIONS=1 pytest tests/unit/test_chat_chrome_icon_box_red.py

The opt-in is asserted, not trusted: ``test_the_opt_in_is_declared`` reads this
file's own ``skipif`` through the collected markers, so deleting the guard fails
a test rather than quietly widening what a default run does.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

from tests.helpers.node_module import NODE, SCRIPTS

RULE = SCRIPTS / "chatChromeIconBox.mjs"
PARSER = SCRIPTS / "measuredColour.mjs"
ACCEPTANCE = "tests/unit/test_chat_chrome_icon_box_2201.py"

REPO = Path(__file__).resolve().parents[2]

#: The env var that opts in. Named for this change so it cannot be mistaken for a
#: general "run the slow tests" switch.
OPT_IN = "USPR_RUN_MUTATIONS"

needs_node = pytest.mark.skipif(NODE is None, reason="node is required to drive the shipped modules")

needs_opt_in = pytest.mark.skipif(
    os.environ.get(OPT_IN) != "1",
    reason=f"mutates tracked source and drives a browser — set {OPT_IN}=1 to run",
)

#: (slug, label, filename, old, new) — one defect per entry, each independently
#: reversible because ``old`` appears exactly once in the pristine file.
#:
#: The slug is ASCII on purpose. The label is a human sentence and carries an em
#: dash, which pytest escapes to ``\u2014`` in its own output, so a check that
#: matched the label back out of that output failed on the dash while every
#: mutation had in fact skipped correctly. The slug is what gets compared.
MUTATIONS: list[tuple[str, str, str, str, str]] = [
    (
        "parser-ignores-percent",
        "the parser scales a percentage alpha again (the #2201-era bug returns)",
        "measuredColour.mjs",
        "value.match(/\\/\\s*([\\d.]+\\s*%?)\\s*\\)/)",
        "value.match(/\\/\\s*([\\d.]+)\\s*%?\\s*\\)/)",
    ),
    (
        "unreadable-reads-as-opaque",
        "an unreadable colour is read as opaque instead of failing closed",
        "chatChromeIconBox.mjs",
        "const alpha = parseColour(background)?.alpha ?? null",
        "const alpha = parseColour(background)?.alpha ?? 1",
    ),
    (
        "opaque-threshold-removed",
        "the opaque threshold is removed, so any fill counts as hiding everything",
        "chatChromeIconBox.mjs",
        "if (alpha >= OPAQUE_EPSILON)",
        "if (alpha >= 0)",
    ),
    (
        "blurred-branch-takes-any-fill",
        "the blurred branch accepts any non-zero fill (the 1%-with-blur hole)",
        "chatChromeIconBox.mjs",
        "if (blurred && alpha >= MIN_BLURRED_ALPHA)",
        "if (blurred && alpha > 0)",
    ),
    (
        "rule-always-passes",
        "the rule always passes, whatever it measured",
        "chatChromeIconBox.mjs",
        "  const alpha = parseColour(background)?.alpha ?? null",
        "  return { ok: true, detail: 'measured' }\n  const alpha = parseColour(background)?.alpha ?? null",
    ),
]


def _run_acceptance() -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [str(REPO / ".venv" / "bin" / "python"), "-m", "pytest", ACCEPTANCE, "-q", "--no-header",
         "--log-cli-level=CRITICAL", "--no-cov", "-x"],
        capture_output=True,
        text=True,
        cwd=REPO,
        timeout=900,
    )


@needs_node
class TestEachDefectIsCaught:
    """One defect injected, one required red, one required clean restore."""

    @pytest.mark.parametrize(
        ("slug", "label", "filename", "old", "new"),
        MUTATIONS,
        ids=[m[0] for m in MUTATIONS],
    )
    @needs_opt_in
    def test_the_defect_is_caught_and_the_restore_is_clean(self, slug, label, filename, old, new):
        target = SCRIPTS / filename
        pristine = target.read_text(encoding="utf-8")
        assert pristine.count(old) == 1, (
            f"{filename}: the mutation anchor {old!r} appears {pristine.count(old)} times, "
            "so this mutation is not reversible or not targeted"
        )
        assert old != new, "a mutation that changes nothing cannot falsify anything"

        target.write_text(pristine.replace(old, new, 1), encoding="utf-8")
        try:
            sabotaged = _run_acceptance()
            assert sabotaged.returncode != 0, (
                f"SURVIVED — {label}. The acceptance file is GREEN with this defect in place, "
                "so its assertions do not guard against it."
            )
            # The failure has to be the ONE under test, not an incidental crash:
            # a mutation that merely breaks the import would also be red and would
            # prove nothing.
            assert "FAILED" in sabotaged.stdout or "failed" in sabotaged.stdout, (
                f"{label}: the run went red without reporting a failed assertion: "
                f"{sabotaged.stdout[-500:]!r}"
            )
        finally:
            target.write_text(pristine, encoding="utf-8")

        restored = _run_acceptance()
        assert restored.returncode == 0, (
            f"{label}: the restore did not bring the acceptance file back to green — the "
            "module may be left sabotaged.\n"
            f"{restored.stdout[-800:]}"
        )


@needs_node
def test_every_mutation_is_opt_in():
    """The opt-in must actually skip them, not merely be written down.

    Run for real with the variable unset, so this observes pytest's own verdict
    rather than reading the marker back out of source: a ``skipif`` deleted from
    the function, or moved onto the class, shows up here as a mutation that RAN,
    which is precisely the state that must not be reachable by accident.

    Costs one browser-free pytest launch: with the opt-in unset every mutation
    skips before it touches a file.
    """
    # `-k` excludes this test from the nested run. Without it the guard recurses:
    # this test launches a pytest of this file, which launches another, and the
    # run never returns. That is not a hypothetical — it is what the first
    # version of this assertion did, and it hung rather than failed.
    completed = subprocess.run(
        [sys.executable, "-m", "pytest", __file__, "-q", "--no-header",
         "--log-cli-level=CRITICAL", "--no-cov", "-rs",
         "-k", "test_the_defect_is_caught_and_the_restore_is_clean"],
        capture_output=True,
        text=True,
        cwd=REPO,
        timeout=300,
        env={k: v for k, v in os.environ.items() if k != OPT_IN},
    )
    assert completed.returncode == 0, (
        f"the default (opt-in absent) run is not clean:\n{completed.stdout[-800:]}"
    )
    for slug, _, _, _, _ in MUTATIONS:
        assert f"[{slug}]" in completed.stdout, (
            f"no result line for the mutation {slug!r} — it did not appear in the nested run's output"
        )
        # SKIPPED on the SAME line, not merely somewhere in the output: a mutation
        # that ran would also print its slug, and the difference between "skipped"
        # and "ran" is the entire subject here.
        line = next(l for l in completed.stdout.splitlines() if f"[{slug}]" in l)
        assert "SKIPPED" in line, (
            f"the mutation {slug!r} RAN during a default test run (line: {line.strip()!r}) — it edits tracked source"
        )
    skipped = completed.stdout.count("SKIPPED")
    assert skipped >= len(MUTATIONS), (
        f"expected at least {len(MUTATIONS)} mutations to skip without the opt-in, saw {skipped}. "
        "A mutation ran against tracked source during an ordinary test run."
    )
    # The skip reason has to name the variable, so an operator who hits it knows
    # what to set rather than seeing a bare skip.
    assert OPT_IN in completed.stdout, (
        "the mutation tests skip without naming the env var that enables them"
    )

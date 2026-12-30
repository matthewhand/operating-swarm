"""Every ``measure-*.mjs`` harness is gated, declared manual with a reason, or gone.

The defect this closes
----------------------
``measure-rail-search-inset-1919`` was registered in ``measure-ci.mjs`` as a line
inside a JSDoc block. That is not a registration: the gate list is a JS array and
a comment is not an element of it, so the harness never ran. It stayed invisible
because every check that could have caught it was reading text rather than
parsing:

- a pytest asserting the harness name appeared in the runner passed, because the
  name was right there — inside the comment;
- the gate list itself reported a healthy count, because the entry was never in
  it;
- and the harness's absence read exactly like a harness that passed, because
  nothing was ever asked whether it ran.

So the guard here reads the list the way the runner does — by importing it — and
then asks the questions a substring cannot answer:

1. every registered entry resolves to a script file that exists;
2. no gate name and no harness is registered twice;
3. every ``measure-*.mjs`` on disk is either in the gate or in the manual list
   with a non-empty reason — the accounting that makes "written and never asked
   about" impossible;
4. every entry, gated or manual, is reachable as ``npm run measure:<name>``, so
   "run by hand" is a command and not a memory.

Why a pytest and not a vitest
-----------------------------
The registry is ``webui/frontend/scripts/measureGates.mjs`` — Node, outside
``src/``, outside the vitest ``include`` glob (``src/**/*.{test,spec}.{ts,tsx}``).
Widening that glob to reach a script runner is a bigger change than driving it
from here, and copying the list into TypeScript would be worse: the bug being
guarded is a divergence between what the runner runs and what the tree says it
runs, so a second copy would drift from the moment it was written.

So this shells out to Node, imports the module, and reads the data. The parser is
Node's own — which is the point. An entry inside a comment cannot be an element
of an imported array, so the failure mode that started all of this is not
expressible in what these assertions look at.

Not asserted here: any particular wording in a harness or in the runner, and any
claim about layout. Both would fail for reasons unrelated to whether the
registration tells the truth, which is the disease this file already documents.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest

from tests.helpers.measure_registry import load_registry

REPO = Path(__file__).resolve().parents[2]
FRONTEND = REPO / "webui" / "frontend"
SCRIPTS = FRONTEND / "scripts"
RUNNER = SCRIPTS / "measure-ci.mjs"

NODE = shutil.which("node")
needs_node = pytest.mark.skipif(NODE is None, reason="node is required to import the measured-layout registry")

# The runner itself is not a measurement harness: it runs the gates, and
# `measureGateOutcome.mjs` beside it is a plain module with no browser in it. It is
# excluded from the accounting so that adding a helper cannot be mistaken for
# adding a gate.
NOT_HARNESSES = frozenset({"measure-ci.mjs"})


def _registry() -> dict[str, list[dict[str, str]]]:
    """Import the registry and return its two lists as data.

    ``measureGates.mjs`` runs nothing on import and prints itself when invoked
    directly (the ``import.meta.url`` guard at its foot), so this is the module's
    real output rather than a re-read of its text.
    """
    return load_registry()


def _harnesses_on_disk() -> set[str]:
    return {p.name for p in SCRIPTS.glob("measure-*.mjs") if p.name not in NOT_HARNESSES}


@needs_node
class TestRegistryEntriesResolve:
    """Each entry is an element that resolves, not a string that matches."""

    def test_the_registry_parses_to_entries_rather_than_to_nothing(self):
        """The comment-registration shape, as an assertion rather than a story.

        Every entry that is only a comment parses away, and the array comes back
        empty — or short. This is the guard that says so, rather than the one that
        greps the runner for a name and finds the comment.
        """
        registry = _registry()
        assert registry["gates"], "the gate list parsed to nothing — every entry is commented out"
        assert registry["manual"], "the manual list parsed to nothing — every entry is commented out"
        for entry in registry["gates"] + registry["manual"]:
            assert set(entry) >= {"name", "script"}, f"a registration is missing its script: {entry}"

    def test_every_registered_script_is_a_harness_that_exists(self):
        registry = _registry()
        for entry in registry["gates"] + registry["manual"]:
            script = entry["script"]
            assert script.endswith(".mjs"), f"{entry['name']} names a non-harness script {script!r}"
            assert (SCRIPTS / script).is_file(), f"{entry['name']} names a missing script {script!r}"

    def test_the_runner_runs_the_registry_and_does_not_carry_its_own_list(self):
        """One registration, one source.

        If the runner keeps a second copy of the gate list, the two can disagree
        and the registry stops being the thing that is enforced. The load-bearing
        guard for that is the accounting test above — a shadow list's extra entry
        is by definition a harness nothing else declares — and this one just says
        so at the wiring, in the only way that is possible without running the
        gates: an import statement either is in the runner or it is not. Nothing
        here reads a registration out of source text.
        """
        source = RUNNER.read_text(encoding="utf-8")
        assert "from './measureGates.mjs'" in source, "the runner no longer imports the registry"
        assert "const GATES = [" not in source, "the runner declares its own gate list again"


@needs_node
class TestRegistryHasNoDuplicates:
    """A gate run twice is two verdicts counted once; a name reused is worse."""

    def test_no_gate_name_is_registered_twice(self):
        names = [entry["name"] for entry in _registry()["gates"]]
        duplicates = sorted({name for name in names if names.count(name) > 1})
        assert not duplicates, f"a gate is registered under the same name twice: {duplicates}"

    def test_no_harness_is_registered_twice(self):
        registry = _registry()
        scripts = [entry["script"] for entry in registry["gates"] + registry["manual"]]
        duplicates = sorted({s for s in scripts if scripts.count(s) > 1})
        assert not duplicates, f"a harness is registered twice, so it runs twice or is double-counted: {duplicates}"

    def test_a_harness_is_never_both_gated_and_declared_manual(self):
        registry = _registry()
        gated = {entry["script"] for entry in registry["gates"]}
        manual = {entry["script"] for entry in registry["manual"]}
        assert not gated & manual, f"listed as both enforced and not enforced: {sorted(gated & manual)}"


@needs_node
class TestEveryHarnessIsAccountedFor:
    """The accounting: gated, declared manual with a reason, or deleted.

    This is the check the four undecided harnesses were missing. Each was neither
    in the gate nor declared anywhere, which meant it might have been running
    correctly for months with nobody asking — or might have been broken since the
    day it was written, with the same silence either way.
    """

    def test_no_harness_is_neither_gated_nor_declared_manual(self):
        registry = _registry()
        declared = {entry["script"] for entry in registry["gates"] + registry["manual"]}
        undecided = sorted(_harnesses_on_disk() - declared)
        assert not undecided, (
            f"{undecided} exist and are neither in the gate nor in the manual list. A harness nobody is "
            "asking about may be measuring correctly for months or may have been broken since it was "
            "written; gate it (having first observed it run and report a verdict), declare it manual "
            "with a reason, or delete it."
        )

    def test_nothing_is_registered_that_is_not_on_disk(self):
        registry = _registry()
        registered = {entry["script"] for entry in registry["gates"] + registry["manual"]}
        assert not registered - _harnesses_on_disk(), (
            f"registered but absent: {sorted(registered - _harnesses_on_disk())} — a deleted harness left "
            "behind in the list reads as coverage that does not exist"
        )

    def test_every_manual_entry_says_what_is_missing(self):
        for entry in _registry()["manual"]:
            reason = entry.get("reason", "").strip()
            assert reason, f"{entry['name']} is declared manual without saying why, which is the same silence"
            assert len(reason) > 40, (
                f"{entry['name']}'s reason is too short to be one: {reason!r}. Say what is missing — a "
                "fixture, an assertion, a reachable tier — so the entry can be promoted when it exists."
            )


@needs_node
class TestEveryHarnessIsInvokableByName:
    """A gate nobody can invoke by name is run by hand, once.

    Every registered harness — gated or manual — is reachable as
    ``npm run measure:<something>``. Without that, "declared manual" means
    "documented in a list", and the list is the only place the name appears.
    """

    def test_every_registered_harness_has_an_npm_script_that_runs_it(self):
        pkg = json.loads((FRONTEND / "package.json").read_text(encoding="utf-8"))
        measure_scripts = [cmd for key, cmd in pkg.get("scripts", {}).items() if key.startswith("measure:")]
        assert measure_scripts, "no measure:* scripts at all"
        registry = _registry()
        unreachable = [
            entry["script"]
            for entry in registry["gates"] + registry["manual"]
            if not any(cmd.endswith(entry["script"]) for cmd in measure_scripts)
        ]
        assert not unreachable, f"registered but not runnable by name: {unreachable}"

    def test_no_npm_measure_script_points_at_a_missing_file(self):
        pkg = json.loads((FRONTEND / "package.json").read_text(encoding="utf-8"))
        dangling = []
        for key, cmd in pkg.get("scripts", {}).items():
            if not key.startswith("measure:") or key == "measure:ci":
                continue
            for token in cmd.split():
                if token.endswith(".mjs") and not (FRONTEND / token).is_file():
                    dangling.append(f"{key} -> {token}")
        assert not dangling, f"npm measure scripts pointing at nothing: {dangling}"

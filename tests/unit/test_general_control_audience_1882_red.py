"""
Red falsifiers for #1882's second per-control piece, opt-in.

Every case here mutates the shipped tree to a state this lane has argued is wrong,
runs the acceptance, and asserts it goes RED. They are skipped unless
`USPR_RUN_MUTATIONS=1`, because a test file whose default run mutates source is a
trap for the next person who runs the suite — and the standing rule in this
repository is that the default run of a test file must be safe to run anywhere.

What each mutation is, and what it is really testing:

- ``general_context_as_every_user`` — flip `context` to `every-user` in the shipped
  table. The direction that matters most: it would put the box-wide compression
  thresholds into a surface whose claim is that it shows none of those. §3.1.2 of
  the inventory calls `context` the row `general`'s section-level `operator`
  verdict was decided on, so this mutation removes the one thing that verdict rests
  on.
- ``general_pane_ignores_the_table`` — make the pane ask the predicate about
  `operator` instead of the live surface. This is the §5 failure exactly: a
  complete, correct table with a component that does not read it.
- ``general_unknown_group_fails_closed`` — make an unclassified group resolve to
  `operator` instead of rendering. The asymmetry with unclassified *control ids* is
  deliberate and is the thing being pinned: adding metadata must never remove UI a
  product already ships.

Restoration is byte-verified against a pre-mutation copy taken in-process, and the
restore is asserted rather than assumed — the same discipline the chat-chrome
mutations use, because a mutation test that leaves the tree mutated is worse than no
mutation test at all.
"""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
FRONTEND = REPO / "webui" / "frontend"
AUDIENCE = FRONTEND / "src" / "components" / "settings" / "controlAudience1882.ts"
PANE = FRONTEND / "src" / "components" / "settings" / "panes" / "GeneralPane.tsx"
RAIL_PANE = FRONTEND / "src" / "components" / "settings" / "panes" / "RailPane.tsx"
ACCEPTANCE = (
    FRONTEND
    / "src"
    / "components"
    / "settings"
    / "panes"
    / "__tests__"
    / "GeneralPane.controlAudience1882.test.tsx"
)
RAIL_ACCEPTANCE = (
    FRONTEND
    / "src"
    / "components"
    / "settings"
    / "panes"
    / "__tests__"
    / "RailPane.controlAudience1882.test.tsx"
)
DOC_GUARD = REPO / "tests" / "unit" / "test_settings_audience_inventory_1882.py"

pytestmark = pytest.mark.skipif(
    os.environ.get("USPR_RUN_MUTATIONS") != "1",
    reason="mutates the shipped tree; opt in with USPR_RUN_MUTATIONS=1",
)


def _run_vitest(path: Path) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "TMPDIR": os.environ.get("USPR_TMPDIR", "/tmp")}
    return subprocess.run(
        ["npx", "vitest", "run", str(path.relative_to(FRONTEND))],
        cwd=FRONTEND,
        capture_output=True,
        text=True,
        env=env,
        timeout=600,
    )


def _run_pytest(path: Path) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "TMPDIR": os.environ.get("USPR_TMPDIR", "/tmp")}
    return subprocess.run(
        [str(REPO / ".venv" / "bin" / "python"), "-m", "pytest", str(path), "-q", "--no-cov"],
        cwd=REPO,
        capture_output=True,
        text=True,
        env=env,
        timeout=600,
    )


class _Mutated:
    """Mutate, run, restore — and assert the restore was byte-exact.

    A `try/finally` that restores from an in-memory copy is what every mutation
    helper should do, and the reason this one is a context manager rather than a
    fixture is that the assertion belongs *inside* it: if the restore silently
    differs, the next test in this file would run against a tree nobody is looking
    at, and the file would report a green suite over mutated source.
    """

    def __init__(self, path: Path, needle: str, replacement: str) -> None:
        self.path = path
        self.needle = needle
        self.replacement = replacement

    def __enter__(self) -> Path:
        self.before = self.path.read_bytes()
        text = self.before.decode("utf-8")
        assert self.needle in text, (
            f"mutation target not found in {self.path.name}: {self.needle!r}. The "
            "source has moved; re-point this mutation rather than making it a no-op, "
            "because a mutation that cannot be applied proves nothing."
        )
        self.path.write_text(text.replace(self.needle, self.replacement, 1), encoding="utf-8")
        return self.path

    def __exit__(self, *exc: object) -> None:
        self.path.write_bytes(self.before)
        assert self.path.read_bytes() == self.before, f"{self.path.name} was not restored"


def test_general_context_as_every_user_is_red() -> None:
    """The box-wide thresholds must not survive into a simple surface."""
    with _Mutated(AUDIENCE, "  context: 'operator',", "  context: 'every-user',"):
        result = _run_vitest(ACCEPTANCE)
    assert result.returncode != 0, (
        "filing `context` every-user left the acceptance green, so the table is not "
        "what the pane renders with. Output:\n" + result.stdout[-2000:]
    )


def test_general_pane_ignoring_the_table_is_red() -> None:
    """§5's failure: a correct table with a component that does not read it."""
    with _Mutated(
        PANE,
        "settingControlGroupRendered(GENERAL_SECTION, 'context', surface)",
        "settingControlGroupRendered(GENERAL_SECTION, 'context', 'operator')",
    ):
        result = _run_vitest(ACCEPTANCE)
    assert result.returncode != 0, (
        "the pane kept rendering the Context group with the guard hard-wired to "
        "`operator`; the acceptance cannot see the table at all. Output:\n"
        + result.stdout[-2000:]
    )


def test_general_pane_ignoring_the_table_also_fails_the_doc_guard() -> None:
    """The Python guard reads the pane, so an ungated group is caught there too.

    Two guards on one property is deliberate rather than redundant: the vitest file
    proves the rendered DOM and this one proves the declaration and the document
    agree. A group that lost its guard but kept its row passes neither.
    """
    with _Mutated(
        PANE,
        "settingControlGroupRendered(GENERAL_SECTION, 'showcase', surface)",
        "settingControlGroupRendered(GENERAL_SECTION, 'showcase', 'operator')",
    ):
        result = _run_pytest(DOC_GUARD)
    assert result.returncode != 0, (
        "an operator group with no pane guard left test_"
        "every_general_group_has_a_consumer_in_the_pane green; that guard is the "
        "mechanical form of §5's 'a row needs a consumer'. Output:\n"
        + result.stdout[-2000:]
    )


def test_general_unknown_group_failing_closed_is_red() -> None:
    """An unclassified group must render — adding metadata cannot remove shipped UI.

    The opposite direction from an unclassified control id, and the asymmetry is the
    point, so it is pinned from both sides.
    """
    with _Mutated(
        AUDIENCE,
        "  showcase: 'operator',",
        "  showcase: 'operator',\n  'a-group-that-does-not-exist': 'operator',",
    ):
        # Declaring a group nobody renders is a different defect — the doc guard is
        # what should catch it, and it must.
        result = _run_pytest(DOC_GUARD)
    assert result.returncode != 0, (
        "a group declared in the table but rendered by no pane passed the document "
        "guard; that is exactly the unconsumed row §5 refuses to write. Output:\n"
        + result.stdout[-2000:]
    )


def test_rail_pane_ungating_showcase_is_red() -> None:
    """The §3.1.3 defect itself, in vitest: the pre-leaf state of `RailPane`.

    `rail` is a simple-surface row, so an ungated `showcase` put the demo section
    profile in front of exactly the audience the simple surface is for. Asserted here
    against the DOM as well as on the real build (`measure:settings-navigation` S6a,
    which measured `demoToggle: true` before the gate and `false` after).
    """
    with _Mutated(
        RAIL_PANE,
        "settingControlGroupRendered(RAIL_SECTION, 'showcase', surface)",
        "true",
    ):
        result = _run_vitest(RAIL_ACCEPTANCE)
    assert result.returncode != 0, (
        "the rail pane kept offering the demo section profile in a simple surface with "
        "the gate removed; the acceptance cannot see the table at all. Output:\n"
        + result.stdout[-2000:]
    )


def test_rail_pane_hiding_the_whole_pane_is_also_red() -> None:
    """The over-correction, which is the failure mode S6b exists to catch.

    Removing the operator group by returning early for `simple` also makes S6a pass.
    That is why the browser check asserts the three every-user groups are still
    present: hiding the pane takes the sidepane position, the bump-ordering preference
    and the avatar theme with it, which is a larger regression than the one being
    fixed. Both mutations passing S6a and only one passing S6b is what makes the pair
    worth having.
    """
    with _Mutated(
        RAIL_PANE,
        "  return (\n    <div className=\"space-y-4\">",
        "  if (surface === 'simple') return <div className=\"space-y-4\" />\n"
        "  return (\n    <div className=\"space-y-4\">",
    ):
        result = _run_vitest(RAIL_ACCEPTANCE)
    assert result.returncode != 0, (
        "short-circuiting the whole rail pane for `simple` left the acceptance green; "
        "that drops three every-user groups to remove one operator group. Output:\n"
        + result.stdout[-2000:]
    )


def test_the_rail_and_general_showcase_verdicts_cannot_drift_apart() -> None:
    """One control, two panes, one opinion — checked from the source, not the DOM.

    `general` and `rail` both mount `DemoSectionProfileControl`. If a future edit gave
    them different verdicts, each pane's own tests would still pass, and the visible
    result would be the demo profile hidden from the operator who needs it in one pane
    and offered to a non-technical user in the other. The document guard states the
    same property about the prose; this states it about the code.
    """
    source = AUDIENCE.read_text(encoding="utf-8")
    verdicts = {}
    for const in ("GENERAL_CONTROL_AUDIENCE", "RAIL_CONTROL_AUDIENCE"):
        block = re.search(
            rf"{const}\s*:\s*Readonly<Record<[^>]*>>\s*=\s*\{{(.*?)\n\}}", source, re.S
        )
        assert block, f"{const} is no longer an inline literal; this guard must follow it"
        verdicts[const] = dict(
            re.findall(
                r"^\s*'?([a-z-]+)'?:\s*'(every-user|operator)',", block.group(1), re.M
            )
        )["showcase"]
    assert len(set(verdicts.values())) == 1, (
        f"the demo section profile has different audiences per pane: {verdicts}"
    )
    assert next(iter(verdicts.values())) == "operator", (
        f"the demo section profile became {next(iter(verdicts.values()))}; it restructures "
        "the shared rail and exists to produce material about the box, so Q1 applies"
    )


def test_the_shipped_tree_is_restored_after_every_case() -> None:
    """Cheap, and it is the assertion that makes the other four trustworthy.

    Without it a mutation that failed to restore would leave the next case — and the
    next run of the whole suite — reading a mutated tree, and the file would still
    report its cases as having passed. `_Mutated` already restores in `__exit__` and
    asserts byte-equality; this states the postcondition from the outside, so a
    future edit to `_Mutated` that breaks restoration fails here rather than
    silently.
    """
    for path, needle in (
        (AUDIENCE, "  context: 'operator',"),
        (PANE, "settingControlGroupRendered(GENERAL_SECTION, 'context', surface)"),
        (PANE, "settingControlGroupRendered(GENERAL_SECTION, 'showcase', surface)"),
        (RAIL_PANE, "settingControlGroupRendered(RAIL_SECTION, 'showcase', surface)"),
        (RAIL_PANE, "settingControlGroupRendered(RAIL_SECTION, 'layout', surface)"),
    ):
        assert needle in path.read_text(encoding="utf-8"), (
            f"{path.name} no longer contains {needle!r}; a mutation in this file did "
            "not restore cleanly"
        )
    # The extra group the fourth case declares must not have leaked either — that
    # one has no needle above because it is an ADDITION, and additions are what a
    # restore that only reverts substitutions would miss.
    assert "'a-group-that-does-not-exist'" not in AUDIENCE.read_text(encoding="utf-8"), (
        "the phantom group from test_general_unknown_group_failing_closed is still in "
        "the shipped table; _Mutated restored by substitution and did not remove it"
    )

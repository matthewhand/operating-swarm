"""#2118 — the navbar's left group and the active cluster, from the stylesheet.

Why this half exists
--------------------
``scripts/measure-navbar-control-cluster-2118.mjs`` mounts the real
``ChatHeader`` four times in Chromium and measures where the boxes land. That is
the half jsdom cannot reach: it applies no stylesheet, so ``getComputedStyle``
there is a function of the inline style alone and ``getBoundingClientRect`` is all
zeros. No DOM assertion can say whether the left group is left, whether the band
still has three slots, or whether the 44px tap floor still reaches the controls
that left the cluster.

These are the claims that live in the sheet rather than in the engine. Each one is
read through ``helpers/cssRules``, which brace-matches rule bodies and resolves
a property against a named selector — a needle for ``flex-wrap: nowrap`` in a
6,400-line sheet passes on an unrelated rule, and the pinned value here is a
relationship between declarations rather than a literal.

What is NOT asserted here
-------------------------
Anything about layout. "The left group does not collide with the identity pill"
and "the cluster does not move when a capability is lost" are geometry, and this
file is not where geometry belongs; the harness is. Registering the harness is
also not asserted here by name in the source text: ``test_measure_gate_registry``
imports the registry and does the accounting, so a name parked in a comment
cannot satisfy it.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from tests.helpers.css_rules import (
    at_rule_blocks,
    declaration,
    declaration_in,
    declarations,
    read_css,
    rule,
    rule_bodies,
)
from tests.helpers.measure_registry import load_registry

REPO = Path(__file__).resolve().parents[2]
FRONTEND = REPO / "webui" / "frontend"
STYLESHEET = FRONTEND / "src" / "index.css"
REGISTRY = FRONTEND / "scripts" / "measureGates.mjs"
HARNESS = "measure-navbar-control-cluster-2118.mjs"

IDENTITY = ".os-chat-header__identity"
CLUSTER = ".os-chat-header__controls"
PASSIVE = ".os-chat-header__passive"

NODE = shutil.which("node")
needs_node = pytest.mark.skipif(NODE is None, reason="node is required to import the measured-layout registry")


@pytest.fixture(scope="module")
def css() -> str:
    return read_css(STYLESHEET)


def _bands(css: str, max_width: int) -> list[str]:
    """Preludes of the ``@media`` bands at or below ``max_width``.

    A band is found by its prelude rather than by its position in the file,
    because the sheet's own comment is explicit that order decides the cascade
    here: a band declared above the base rule loses to it on equal specificity.
    """
    out = []
    for block in at_rule_blocks(css, "@media"):
        prelude = block["prelude"].replace(" ", "")
        if "max-width:" not in prelude:
            continue
        value = prelude.split("max-width:")[1].split("px")[0]
        try:
            if float(value) <= max_width:
                out.append(block["prelude"])
        except ValueError:
            continue
    return out


class TestTheLeftGroupExists:
    """The row the pickers move into is declared, and only once."""

    def test_the_left_group_has_its_own_rule(self, css: str) -> None:
        assert rule(css, PASSIVE), f"{PASSIVE} has no rule, so the left group is an unstyled block"

    def test_the_left_group_is_a_row_that_holds_its_size(self, css: str) -> None:
        """`display: flex` and `flex: 0 0 auto`, read as properties.

        Two separate things, and the second is the one that rots: a shrinkable
        left group would compress its icon buttons to whatever width was left
        over, which is a width that fits neither the glyph nor the tap target.
        """
        body = declarations(rule(css, PASSIVE))
        assert body.get("display") == "flex", f"{PASSIVE} must lay its controls out in a row"
        assert body.get("flex") == "0 0 auto", (
            f"{PASSIVE} declares flex: {body.get('flex')!r}; a shrinkable group squeezes its controls"
        )

    def test_the_left_group_never_carries_an_auto_margin(self, css: str) -> None:
        """The band's only auto margin belongs to the active cluster.

        This is the declaration that decides WHERE the left group lands, and it is
        easy to get wrong in a way that looks fine. A main-axis auto margin absorbs
        free space only when every item with a non-zero grow factor is frozen, so
        with the lead slot still growing the group's own auto margin would absorb
        nothing; with TWO auto margins on a frozen row the slack would be split
        between them and the group would land in the middle of the bar rather than
        beside the controls it describes. So the group takes the band's
        slack-free position and the gap between it and the cluster is whatever is
        left over.
        """
        for body in rule_bodies(css, PASSIVE):
            decls = declarations(body)
            for side in ("margin-left", "margin-right", "margin-inline-start", "margin-inline-end"):
                value = decls.get(side, "0")
                assert "auto" not in value, (
                    f"{PASSIVE} declares {side}: {value}; a second auto margin splits the band's slack and "
                    "parks the left group in the middle instead of on the left of the active cluster"
                )

    def test_the_lead_slot_no_longer_absorbs_the_slack(self, css: str) -> None:
        """`flex: 0 1 auto` — grow 0, shrink 1 — and both halves are load-bearing.

        Grow 0 is the change: a slot that soaks every spare pixel takes the slack
        before any auto margin can, which is what held the left group hard against
        the cluster. Shrink 1 and `min-width: 0` are what the phone layout depends
        on — the lead slot gives way so the controls keep their size — so the
        assertion is on the resolved shorthand rather than on the grow factor alone.
        """
        bodies = [declarations(b) for b in rule_bodies(css, IDENTITY)]
        flexes = [b["flex"] for b in bodies if "flex" in b]
        assert flexes, f"no {IDENTITY} rule declares `flex`, so the lead slot's growth is unstated"
        for value in flexes:
            grow, shrink, _basis = value.split()
            assert grow == "0", (
                f"{IDENTITY} declares flex: {value}; a lead slot that grows takes the band's slack first, "
                "which is what kept the left group pinned against the active cluster"
            )
            assert shrink == "1", f"{IDENTITY} declares flex: {value}; the phone layout needs it to shrink"
        # And the half that makes shrinking possible at all.
        assert any(b.get("min-width") == "0" for b in bodies), (
            f"{IDENTITY} no longer declares min-width: 0, so it cannot shrink below its content and a 44px "
            "floor on the controls pushes the last one off-screen"
        )

    def test_the_active_cluster_keeps_its_own_auto_margin(self, css: str) -> None:
        """The #1879 chain: the cluster is pushed to the band's end edge.

        Asserted because the left group only works if this margin is load-bearing,
        and it stops being load-bearing the moment some other item grows. The
        cluster's right edge not moving is also what the harness measures across
        the four capability combinations; this is the declaration behind it.
        """
        margins = [declarations(b).get("margin-left") for b in rule_bodies(css, CLUSTER)]
        assert "auto" in margins, (
            f"{CLUSTER} no longer declares margin-left: auto, so nothing holds it to the band's end edge and "
            "the floating badge's clamp has no empty middle to land in"
        )

    def test_the_band_still_lays_out_as_a_single_row(self, css: str) -> None:
        """`space-between` plus `nowrap`: the band is one line with slots at its ends."""
        band = declarations(rule(css, ".os-chat-header"))
        assert band.get("justify-content") == "space-between"
        assert band.get("flex-wrap") == "nowrap"


class TestThePhoneFloorFollowsTheControl:
    """The 44px target is a property of the control, not of the container.

    A floor that stopped at the cluster boundary would hand a 32px target to the
    operator the moment a capability went away — which is precisely when they are
    least likely to be reaching for it and most likely to need to. So the same
    rule carries both rows.
    """

    def _tap_declarations(self, css: str, selector: str, prop: str) -> list[str]:
        values: list[str] = []
        for prelude in _bands(css, 800):
            value = declaration_in(css, selector, prop, within=prelude)
            if value is not None:
                values.append(value)
        return values

    def test_the_left_group_gets_the_floor_the_cluster_gets(self, css: str) -> None:
        cluster = self._tap_declarations(css, f"{CLUSTER} :is(button, a)", "min-width")
        passive = self._tap_declarations(css, f"{PASSIVE} :is(button, a)", "min-width")
        assert cluster, f"no phone band declares a min-width on {CLUSTER} :is(button, a)"
        assert passive, (
            f"no phone band declares a min-width on {PASSIVE} :is(button, a); the controls that left the "
            "cluster for being inert would fall back to a 32px target"
        )
        assert passive == cluster, (
            f"the left group's floor is {passive} against the cluster's {cluster}; the floor is a property of "
            "the control, not of the container it used to live in"
        )

    def test_the_floor_is_in_px_so_enlarged_text_does_not_inflate_it(self, css: str) -> None:

        for selector in (f"{CLUSTER} :is(button, a)", f"{PASSIVE} :is(button, a)"):
            values = self._tap_declarations(css, selector, "min-width") + self._tap_declarations(
                css, selector, "min-height"
            )
            assert values, f"no phone band states a floor for {selector}"
            for value in values:
                assert not re.search(r"rem|em\b|%", value), (
                    f"{selector} min-*: {value} is in rem, so a 1.5x text scale inflates every tap target"
                )

    def test_both_rows_refuse_to_wrap(self, css: str) -> None:
        """A wrapped control leaves the band, and the band has no height to give it."""
        for selector in (CLUSTER, PASSIVE):
            wraps = [
                declaration_in(css, selector, "flex-wrap", within=prelude)
                for prelude in _bands(css, 800)
            ]
            wraps = [w for w in wraps if w is not None]
            assert wraps, f"no phone band states flex-wrap for {selector}"
            assert all("nowrap" in w for w in wraps), f"{selector} may wrap at the mobile detent: {wraps}"

    def test_the_grown_targets_keep_a_keyboard_ring(self, css: str) -> None:
        """Growing a target and losing the focus ring trades one a11y property for another."""
        for selector in (f"{CLUSTER} :is(button, a)", f"{PASSIVE} :is(button, a)"):
            rings = [
                value
                for prelude in _bands(css, 800)
                for prop in ("outline", "outline-width")
                for value in [declaration_in(css, f"{selector}:focus-visible", prop, within=prelude)]
                if value is not None
            ]
            assert rings, f"no phone band states an outline for {selector}:focus-visible"
            for value in rings:
                assert not value.startswith(("none", "0px", "0 ")), (
                    f"{selector}:focus-visible outline is {value}, which is not a visible ring"
                )


class TestTheGateIsRegistered:
    """The harness is a gate, read by importing the registry.

    Not by grepping: a registration parked inside the registry's JSDoc block
    contains the name and runs nothing, which is exactly the defect
    ``test_measure_gate_registry.py`` was written for. Importing and reading the
    array cannot be satisfied by a comment.
    """

    @needs_node
    def test_the_harness_is_an_element_of_the_imported_gate_list(self) -> None:
        gates = load_registry()["gates"]
        scripts = [entry["script"] for entry in gates]
        assert HARNESS in scripts, (
            f"{HARNESS} is not an element of the imported GATES list; a name in a comment parses to nothing "
            f"and the gate would never run. Registered: {scripts}"
        )

    @needs_node
    def test_the_harness_reports_a_verdict_word_rather_than_only_an_exit_status(self) -> None:
        """`measureGateOutcome.mjs` fails a gate closed when it measures nothing.

        A harness that printed neither `PASS` nor `FAIL` would be reported as
        `NO MEASUREMENT`, so the marker is what makes a run of it mean anything.
        Asserted on the harness source because the classifier is the consumer of
        that word — see ``test_measured_gate_runner.py`` for the classifier's own
        contract.
        """
        source = (FRONTEND / "scripts" / HARNESS).read_text(encoding="utf-8")
        assert "PASS:" in source, f"{HARNESS} never prints a PASS verdict"
        assert "FAIL" in source, f"{HARNESS} never prints a FAIL verdict"

    @needs_node
    def test_the_harness_mounts_the_real_header_and_all_four_combinations(self) -> None:
        """What the harness measures, read as data rather than as prose.

        The four capability combinations are the point of the harness, and a
        harness that quietly covered three would pass a grep for the word "four".
        The harness prints its own sweep through ``--print-fixtures``, which runs
        the module with no browser, so this reads the same declaration the harness
        runs instead of regexing the source for four key strings.
        """
        payload = json.loads(
            subprocess.run(
                [NODE, str(FRONTEND / "scripts" / HARNESS), "--print-fixtures"],
                capture_output=True,
                text=True,
                check=True,
                cwd=FRONTEND,
                timeout=120,
            ).stdout
        )
        keys = [row["key"] for row in payload["combos"]]
        assert keys == ["both", "agent-only", "session-only", "neither"], (
            f"the harness mounts {keys}; all four capability combinations are what make the contiguity and "
            "the no-shift measurement mean anything"
        )
        # Both schemes and both text scales, at more than one width, because every
        # claim here is a geometry claim and a claim verified at one width is a
        # claim about one width.
        labels = payload["cases"]
        for token in ("light 1x", "dark 1x", "light 1.5x", "dark 1.5x"):
            assert any(token in label for label in labels), f"the harness never measures {token}: {labels}"
        widths = {label.rsplit("@", 1)[-1] for label in labels}
        assert len(widths) > 1, f"the harness measures one width only: {sorted(widths)}"

    @needs_node
    def test_the_harness_asserts_contiguity_between_boxes_rather_than_against_a_literal(self) -> None:
        """The property, not a number typed next to it.

        A gate that compared a pixel offset to a literal would have to be
        re-tuned by hand every time a control's width changed, and it would read
        as a layout finding while measuring one build's arithmetic. What it must
        do instead is compare the leftmost control of one group against the
        rightmost control of the other — so the assertions are checked for the
        shape of that comparison rather than for any particular offset.
        """
        source = (FRONTEND / "scripts" / HARNESS).read_text(encoding="utf-8")
        assert "getBoundingClientRect" in source, "the harness must measure boxes in the engine"
        assert "Math.max(...m.passiveControls.map((c) => c.box.right))" in source, (
            "the contiguity claim is not written as a comparison between the two groups' control boxes"
        )
        assert "Math.min(...m.clusterControls.map((c) => c.box.left))" in source, (
            "the contiguity claim does not take the cluster's leftmost control"
        )
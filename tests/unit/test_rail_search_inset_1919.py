"""#1919 — the rail header's search control keeps its leading air, at every width.

The stylesheet half of the #1919 contract. The other two halves are
``webui/frontend/src/components/__tests__/RailSearchInset1919.test.tsx`` (the
parsed-CSS contract, in the suite that owns ``index.css``) and
``webui/frontend/scripts/measure-rail-search-inset-1919.mjs`` (the rendered
geometry). Why this file exists at all, when the vitest half already reads the
same sheet: **jsdom never applies ``index.css``**, so a CSS change that is only
guarded from the frontend has no backend half and a vitest-only assertion is one
refactor away from being the only thing standing between the rail and a 0px
inset.

What was actually there
-----------------------
Measured in real Chromium against the built stylesheet, as the sheet stood when
the issue was filed. Inset is from the rail's PADDING box (border box minus its
1px border), and ``minTop`` is the smallest such inset over every control in the
rail header — the row's own leading edge however it wrapped:

    rail border-box width     88      89..116   117 / 118 / 119   210..420
      top inset             6.39px        0px        5.5px        11.5px
      left inset           25.5px     7..17.5px      2..3px          12px

``118px`` is the **laptop default** — ``defaultRailWidth`` floors at the
one-column detent — so this is the resting geometry of a rail the operator is
looking at, not a mid-drag transient. At 89..116 the row wraps (two bands of
2.25rem controls) and its leading band painted straight into the pane's top
border; at the detent itself the ``padding-top: 0`` that rule inherited from the
ultra-compact column, combined with the wide row's ``padding-bottom``, biased
the whole band upwards by half of 8px.

What changed, and what did not
------------------------------
Block: symmetric ``0.5rem`` on the three-control row, and the ultra-compact
expand control's band padding 0.4rem → 0.5rem. Measured after:

    rail border-box width     88      89..116   117 / 118 / 119   210..420
      top inset               8px        8px        9.5px        11.5px
      row height             85px       91px          56px          56px

Inline: **unchanged, and deliberately so.** Three 2.25rem controls plus two
2px gaps is 116px of the 117px content box the one-column detent leaves, so the
side padding is 2px because that is all that is left. Buying a comfortable
inline inset there means shrinking a 36px hit target — "shrinking everything
until nothing is readable" — so the inline half is gated at a 2px FLOOR by the
harness and reported in every run rather than papered over. The arithmetic that
forces that conclusion is asserted in both halves rather than left in a comment.
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path

import pytest

from helpers.css_rules import (
    declarations,
    innermost_block,
    at_rule_blocks,
    read_css,
    rule_blocks,
    width_range,
)
from helpers.measure_registry import load_registry

REPO = Path(__file__).resolve().parents[2]
SPA_CSS = REPO / "webui/frontend/src/index.css"
RAIL_RESIZE_TS = REPO / "webui/frontend/src/lib/railResize.ts"
FRONTEND = REPO / "webui/frontend"
HARNESS = FRONTEND / "scripts/measure-rail-search-inset-1919.mjs"
PACKAGE_JSON = FRONTEND / "package.json"

#: The three-control row: the geometric fact that identifies the one-column
#: band, rather than the ``isAvatarOnly`` width threshold. At ultra-compact the
#: collapse control is hoisted out of the row, so this never matches there.
TRIO = ".os-agent-sidebar .os-rail-search-row:has(> :nth-child(3))"
#: The two-control stacked column that shares the container band.
COMPACT = ".os-agent-sidebar--avatar-only .os-rail-search-row"


@pytest.fixture(scope="module")
def css() -> str:
    return read_css(SPA_CSS)


@pytest.fixture(scope="module")
def rail_resize() -> str:
    return RAIL_RESIZE_TS.read_text(encoding="utf-8")


def _exported_number(source: str, name: str) -> int:
    match = re.search(rf"^export const {name} = (\d+)\s*$", source, re.MULTILINE)
    assert match, f"{name} is not an exported numeric constant in railResize.ts"
    return int(match.group(1))


def _rem(value: str) -> float:
    match = re.fullmatch(r"([\d.]+)rem", value.strip())
    assert match, f"{value!r} is not a rem length, so its scale with text is unknown"
    return float(match.group(1)) * 16


def _trio_rule(css: str):
    """The three-control row's own rule. Fails loudly if renamed or split."""
    hooks = rule_blocks(css, TRIO)
    assert len(hooks) == 1, (
        f"{TRIO} matched {len(hooks)} rules; the inset this file pins would then be "
        "spread across rules with different scopes, and the harness measures their "
        "combined effect"
    )
    return hooks[0]


# ── 1. the block inset, and its symmetry ───────────────────────────────


def test_the_three_control_row_has_a_symmetric_block_inset(css: str) -> None:
    """The issue is "tight against top", so the contract is SYMMETRY.

    A rule that only set ``padding-top`` would move the top inset and leave the
    band asymmetric against the chat header beside it, which is the same class of
    defect in the other axis. Both halves therefore read the shorthand and
    compare its two block values rather than checking that some padding exists.
    """
    decls = declarations(_trio_rule(css).body)
    shorthand = decls.get("padding-block")
    assert shorthand is not None, (
        "the three-control row has no padding-block, so its leading air is a "
        "one-sided hack: the top moves and the band goes asymmetric"
    )
    parts = shorthand.split()
    assert 1 <= len(parts) <= 2, f"padding-block: {shorthand} is not a block shorthand"
    block_top = parts[0]
    block_bottom = parts[1] if len(parts) == 2 else parts[0]
    assert block_top == block_bottom, (
        f"padding-block: {shorthand} is {block_top} top / {block_bottom} bottom; "
        "the rail header band must stay symmetric"
    )
    assert _rem(block_top) >= _rem("0.5rem"), (
        f"the leading inset is {block_top} = {_rem(block_top)}px at a 16px root, "
        "below the 0.5rem the geometry gate requires"
    )


def test_the_inset_is_written_in_rem_so_it_scales_with_the_text_preference(
    css: str,
) -> None:
    """150% text has to be covered in CSS or the harness, not by the OS setting.

    ``font_scale`` on the device provably does not reach web text on this
    platform, so a padding written in px would sit at the same 8px while every
    rem in the row grew. Stating the rem is what makes the 1.5x harness run a
    real case rather than a rescaled copy of the 1.0x one.
    """
    shorthand = declarations(_trio_rule(css).body)["padding-block"]
    assert shorthand.strip().endswith("rem"), (
        f"padding-block: {shorthand} is not in rem, so it cannot follow the "
        "150% text case the harness measures"
    )
    assert math.isclose(_rem(shorthand.split()[0]) * 1.5, 12.0, abs_tol=0.01), (
        "at a 24px root the inset must reach the 12px the 1.5x gate requires"
    )


def test_the_row_it_overrides_really_does_zero_the_block_padding(css: str) -> None:
    """"The trio gets its air back" has to be overriding something."""
    base = rule_blocks(css, ".os-agent-sidebar .os-rail-search-row")
    assert base, "the one-column band's own search-row rule is gone"
    zeros = [
        block
        for block in base
        if declarations(block.body).get("padding-top") == "0"
    ]
    assert zeros, (
        "nothing zeroes the row's block padding, so this file is asserting an "
        "override against nothing and the wide row's own padding may be doing "
        "the work"
    )


# ── 2. the compact band keeps its own rhythm ───────────────────────────


def test_the_ultra_compact_column_is_not_given_the_trio_inset(css: str) -> None:
    """There the row is content-driven, so leading padding is height, not air.

    At ultra-compact the search circle sits ~48px below the pane's top edge
    already, because the collapse control is hoisted into
    ``.os-rail-top-toggle`` above it. Adding a rem of block padding there would
    grow the header by a rem per text scale for a control that is not against
    anything.
    """
    compact = rule_blocks(css, COMPACT)
    assert len(compact) == 1, f"{COMPACT} matched {len(compact)} rules"
    assert declarations(compact[0].body).get("padding-top") == "0", (
        "the compact stacked column lost padding-top: 0 — the trio's block "
        "padding has leaked into the two-control band"
    )


def test_no_container_band_reintroduces_a_vertical_override_for_the_compact_row(
    css: str,
) -> None:
    """Containment, not text.

    The compact rule sits ABOVE the one-column container band in source order and
    has the same specificity, so a band that re-declared its vertical padding
    would win on order alone. Asserted per at-rule body so the check cannot be
    satisfied by the phrase appearing in a comment.
    """
    offenders = [
        band.prelude
        for band in at_rule_blocks(css, "@container")
        if re.search(
            r"\.os-agent-sidebar--avatar-only[^{]*\.os-rail-search-row[^{]*\{[^}]*padding-top:",
            band.body,
        )
    ]
    assert not offenders, (
        f"container band(s) {offenders} re-declare the compact column's "
        "padding-top, overriding it by source order"
    )


# ── 3. the band, as a fact and not as a copy of its condition text ────


def test_the_band_is_bounded_by_the_one_column_detent(rail_resize: str) -> None:
    """The band's meaning, derived from the resizer rather than typed.

    ``ONE_COL_RAIL_WIDTH`` is itself derived from the pinned-grid geometry
    (``railWidthForColumns(1)``), so re-deriving the detent from the grid's own
    arithmetic catches a ladder change at its cause.
    """
    match = re.search(
        r"^export const ONE_COL_RAIL_WIDTH = railWidthForColumns\(1\)\s*$",
        rail_resize,
        re.MULTILINE,
    )
    assert match, "ONE_COL_RAIL_WIDTH is no longer derived from the grid geometry"
    track = _exported_number(rail_resize, "FAV_TILE_TRACK_PX")
    margin = _exported_number(rail_resize, "FAV_GRID_MARGIN_PX")
    chrome = _exported_number(rail_resize, "RAIL_CHROME_PX")
    one_col = math.ceil(1 * track + margin + chrome)
    # #2005 narrowed the detent 118 -> 112, taking the 6px out of the grid's
    # horizontal MARGIN rather than out of the tile track or the chrome reserve, so
    # every column detent moved by the same 6px. The number is pinned so the
    # arithmetic below cannot be silently invalidated, and the margin is named
    # because it is the term that changed.
    assert margin == 18, (
        f"FAV_GRID_MARGIN_PX is {margin}px; #2005 took the one-column detent's 6px "
        "out of the grid's horizontal margin, and a different term having given way "
        "would move every column detent by a different amount"
    )
    assert one_col == 112, (
        f"the one-column detent is now {one_col}px; the narrowest rail that seats "
        "the three-control chrome moved, and so did the width this issue was "
        "reported at"
    )


def test_the_inset_band_is_the_container_band_that_holds_the_trio(css: str) -> None:
    """The band is a CEILING, it is bounded by the pill rather than by the detent,
    and it has no floor.

    A container query measures the pane's CONTENT box, and the pane carries a 1px
    border, so this band is in container units and a bound stated in rail widths
    would be a pixel out.

    #2005 changed what the ceiling IS. It used to be asserted equal to the
    one-column detent, which was always an approximation: the band's job is "the
    expanded text-field pill does not fit here", and the pill's requirement is a
    different quantity from the pinned grid's. Measured in real Chromium against
    the built stylesheet, sweeping every whole pixel rather than sampling it, the
    widest overflowing pill is 121px of rail. Narrowing the detent to 112 and
    pulling this bound down with it pushed rail widths 113..119 out of the circle
    form and into the pill, widening a pre-existing 2px overflow hole (120..121)
    into an 8px one (113..121).

    So the ceiling is asserted as RELATIONS — below the two-column detent, above the
    one-column one — which is what distinguishes "bounded by the pill" from
    "bounded by the detent", and is the mistake the next re-tune would otherwise
    repeat.

    The trio lives at EVERY width from the avatar-only line up to that ceiling, so
    the band must stay a ceiling: a floor would leave the wrapping widths with no
    leading air at all, which is exactly the 0px the harness measured there.
    """
    rule = _trio_rule(css)
    band = innermost_block(at_rule_blocks(css, "@container"), rule.start)
    assert band is not None, (
        f"{TRIO} is not inside a @container block; a rule that only applies at "
        "every width cannot carry a width-specific inset"
    )
    assert band.prelude.startswith("@container ("), (
        f"the enclosing at-rule is {band.prelude!r}, not a container query"
    )
    assert TRIO in band.body, (
        "the block found by containment does not carry the trio rule — the band "
        "locator resolved to a neighbouring at-rule"
    )
    bounds = width_range(band.prelude)
    ceiling = bounds.get("max")
    assert ceiling is not None, "the band's ceiling is gone, so the row is compact at every width"
    one_col = math.ceil(
        _exported_number(RAIL_RESIZE_TS.read_text(encoding="utf-8"), "FAV_TILE_TRACK_PX")
        + _exported_number(RAIL_RESIZE_TS.read_text(encoding="utf-8"), "FAV_GRID_MARGIN_PX")
        + _exported_number(RAIL_RESIZE_TS.read_text(encoding="utf-8"), "RAIL_CHROME_PX")
    )
    two_col = math.ceil(
        2 * _exported_number(RAIL_RESIZE_TS.read_text(encoding="utf-8"), "FAV_TILE_TRACK_PX")
        + _exported_number(RAIL_RESIZE_TS.read_text(encoding="utf-8"), "FAV_GRID_GAP_PX")
        + _exported_number(RAIL_RESIZE_TS.read_text(encoding="utf-8"), "FAV_GRID_MARGIN_PX")
        + _exported_number(RAIL_RESIZE_TS.read_text(encoding="utf-8"), "RAIL_CHROME_PX")
    )
    assert ceiling > one_col, (
        f"the band's ceiling is {ceiling}px, at or below the {one_col}px one-column "
        "detent. This band is bounded by the expanded pill's own fit, not by the "
        "detent: measured in a real renderer the widest overflowing pill is 121px of "
        "rail, so a bound at the detent leaves the widths above it rendering a pill "
        "that overflows the pane — which is what happened the first time this band "
        "was moved with the detent."
    )
    assert ceiling < two_col, (
        f"the band's ceiling is {ceiling}px, at or past the {two_col}px two-column "
        "detent; the pill fits well before that, so this band is no longer about the pill"
    )
    assert "min" not in bounds, (
        f"the band grew a floor ({bounds['min']!r}), which would exclude the "
        "wrapping widths between the avatar-only line and the detent — exactly "
        "where the 0px top inset was measured"
    )


def test_the_three_controls_still_fit_the_one_column_content_box(css: str) -> None:
    """What the trio's budget is actually bound by, as arithmetic.

    #2005 changed this arithmetic, so the supersession is stated rather than left
    in a diff. At 2.25rem the trio was 3 x 36 + 2 x 2 + 2 x 2 = 116px inside the
    117px the detent left for content: 1px of slack to share between two sides, the
    inline inset was 2px because that was all that was left, and the harness gated it
    at a 2px FLOOR rather than a target — because buying a comfortable inset means
    shrinking a hit target.

    #2005 sizes the one-column trio's controls at 2rem, so the budget is
    3 x 32 + 2 x 2 + 2 x 2 = 104px against a 111px content box: 7px of slack, and
    ~3.5px of side padding as a consequence. The inline inset IMPROVED. And the
    "one step looser on EITHER axis overflows" property, which was what made the
    floor a floor rather than a choice, is now FALSE: 108px still fits.

    So the property is not dropped — it moves to the axis that is genuinely
    budget-bound, which is the CONTROL SIZE. That is the constraint the narrowing was
    forced by, which makes it a stronger claim than the one it replaces rather than a
    weaker one, and the hit-target floor #1919 was protecting is asserted directly.
    """
    decls = declarations(_trio_rule(css).body)
    control = _rem(decls["--os-rail-onetrio-control"])
    gutter = _rem(decls["gap"])
    side = _rem(decls["padding-left"])
    assert decls["padding-left"] == decls["padding-right"], (
        "the side paddings differ, so the centred trio is not centred in the pane"
    )
    content_box = 112 - 1  # the pane's 1px border
    assert control * 3 + gutter * 2 + side * 2 == 104
    assert control * 3 + gutter * 2 + side * 2 <= content_box
    # The hit-target floor this file's refusal was protecting.
    assert control >= 24, (
        f"the one-column trio's hit targets are {control}px, under the 24px floor"
    )
    # The budget-bound axis: one step up in the control size — the 2.25rem this band
    # used to carry — is 116px against 111 and overflows. That is exactly why the
    # controls had to shrink for the rail to narrow.
    assert _rem("2.25rem") * 3 + gutter * 2 + side * 2 > content_box, (
        "a 2.25rem control still fits the one-column content box, so the control size "
        "is not what the trio's budget is bound by and the inline floor is a choice "
        "rather than arithmetic"
    )
    # …and the gap and side padding are still narrow for the same reason.
    assert control * 3 + gutter * 4 + side * 4 > content_box, (
        "the gap and the side padding have slack, so they are a choice rather than "
        "the budget they are described as"
    )


# ── 4. the chrome band is still one token, and still fits ─────────────


def test_the_ultra_compact_expand_control_clears_the_pane_top(css: str) -> None:
    """At ultra-compact the EXPAND control is the topmost thing in the pane.

    The collapse control is hoisted out of the search row into
    ``.os-rail-top-toggle``, so it — not the search — is what the pane's top
    border touches at that detent, and 0.4rem left it 6.39px away: the tightest
    top inset anywhere in the rail header, on the band that hides every label in
    the rail. Shorthand symmetry is what #1655's axis contract asks for, so it
    is read rather than assumed.
    """
    toggles = rule_blocks(css, ".os-rail-top-toggle")
    assert len(toggles) == 1, f".os-rail-top-toggle matched {len(toggles)} rules"
    decls = declarations(toggles[0].body)
    parts = decls["padding"].split()
    assert 1 <= len(parts) <= 4, f"padding: {decls['padding']} is not a shorthand"
    if len(parts) in (3, 4):
        assert parts[0] == parts[2], (
            f"padding: {decls['padding']} is vertically asymmetric, which breaks "
            "the expand control's centreline against the search row below it"
        )
    top = parts[0] if len(parts) >= 2 else parts[1]
    assert _rem(top) >= _rem("0.5rem"), (
        f"the expand control's leading air is {top} = {_rem(top)}px at a 16px "
        "root; at ultra-compact this is the topmost box in the pane"
    )
    assert decls.get("justify-content") == "center", (
        "the expand control must stay centred on the rail axis"
    )


def test_the_inset_is_bought_from_slack_not_from_the_shared_chrome_band(
    css: str,
) -> None:
    """``--os-top-chrome-h`` is shared with the chat header; the band must not grow.

    One 2.25rem control plus symmetric 0.5rem padding has to fit inside the band
    floor, or the rail header grows taller than the chat header beside it and the
    inset was bought with a new misalignment.
    """
    root = rule_blocks(css, ":root")
    assert root, ":root is missing, so the chrome-band token has nowhere to live"
    token = None
    for block in root:
        token = declarations(block.body).get("--os-top-chrome-h") or token
    assert token is not None, "--os-top-chrome-h is no longer declared"
    band_h = _rem(token)
    control_h = _rem("2.25rem")
    inset = _rem(declarations(_trio_rule(css).body)["padding-block"].split()[0])
    assert control_h + 2 * inset <= band_h, (
        f"one 2.25rem control plus symmetric {inset}px inset is "
        f"{control_h + 2 * inset}px, past the {band_h}px chrome band the chat "
        "header is also sized by"
    )


# ── 5. the geometry gate is wired up ──────────────────────────────────


def test_the_measured_layout_gate_is_registered() -> None:
    """A harness nobody runs is a comment.

    jsdom returns a 0x0 box for every element, so an inset is invisible to the
    vitest suite entirely — the real-renderer harness is the only thing that can
    observe the issue, which makes its registration load-bearing rather than
    tidiness. The npm script is asserted too, for the same reason: a gate listed
    in ``package.json`` but absent from ``measure:ci`` is run by hand, once.

    The registration itself is read by IMPORTING the registry rather than by
    grepping the runner, and that is the correction rather than a style choice.
    This assertion used to be ``HARNESS.name in measure-ci.mjs``, which is exactly
    what passed while this harness sat in a JSDoc block above the gate list,
    registered as a comment, never once run. A filename in a comment is still that
    filename; an entry in an imported array is an entry.
    """
    assert HARNESS.is_file(), (
        f"{HARNESS.name} is missing; jsdom cannot see a padding inset, so without "
        "the real-renderer harness this issue has no observable at all"
    )
    pkg = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))
    scripts = pkg.get("scripts", {})
    assert "measure:rail-search-inset" in scripts, (
        "the harness has no npm script, so it cannot be run by name"
    )
    assert scripts["measure:rail-search-inset"].endswith(HARNESS.name)

    registry = load_registry()
    gated = {entry["script"] for entry in registry["gates"]}
    assert HARNESS.name in gated, (
        f"{HARNESS.name} is not an entry in the gate list that measure:ci runs, so CI never "
        f"runs it. Gated: {sorted(gated)}"
    )


def test_the_harness_measures_both_text_scales_and_both_schemes() -> None:
    """Explicit coverage, because the device setting cannot provide it.

    ``font_scale`` provably does not reach web text here (measured 1.59994 =
    16/10 before and after changing the OS scale), so large-text coverage has to
    exist in the harness or the CSS. Asserted as source because that is where it
    lives: a harness that dropped the 1.5x run would still measure 1.0x.
    """
    src = HARNESS.read_text(encoding="utf-8")
    scales = re.search(r"TEXT_SCALES\s*=\s*\[(.*?)\]", src, re.DOTALL)
    assert scales, "the harness no longer names its text scales"
    declared = dict(re.findall(r"scale:\s*([\d.]+),\s*rootFontPx:\s*(\d+)", scales.group(1)))
    assert declared == {"1": "16", "1.5": "24"}, (
        f"the harness measures {declared} instead of 1x/1.5x at a 16/24px root; "
        "large-text coverage cannot come from the device setting, so dropping a "
        "scale here drops the coverage"
    )
    # The threshold table has to carry both scales too, or the 1.5x run gates
    # against `undefined` and compares nothing.
    thresholds = re.search(r"MIN_TOP_INSET\s*=\s*\{([^}]*)\}", src)
    assert thresholds, "the harness has no MIN_TOP_INSET table"
    assert set(re.findall(r"([\d.]+)\s*:", thresholds.group(1))) == {"1", "1.5"}, (
        "MIN_TOP_INSET does not gate both scales"
    )
    schemes = re.search(r"SCHEMES\s*=\s*\[([^\]]*)\]", src)
    assert schemes, "the harness no longer names its colour schemes"
    assert sorted(re.findall(r"'([^']+)'", schemes.group(1))) == ["dark", "light"], (
        "the harness must render BOTH colour schemes"
    )
    # …and it must read the BUILT stylesheet: a gate that bundles its own CSS is
    # measuring a stylesheet nobody ships.
    assert "dist/assets" in src, (
        "the harness does not read the built bundle, so it can be measuring a "
        "different sheet than the browser serves"
    )
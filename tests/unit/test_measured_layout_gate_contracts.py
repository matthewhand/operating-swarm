"""The stylesheet and harness contracts behind the three measured-layout gates.

Why this file exists
--------------------
`AGENTS.md` §2 gate 5 is the only one of the five with no `pytest` or
`npm test` equivalent: jsdom has no layout engine, so a collapsed flex row, a
zero-width overflow and a hit test all have to be read in Chromium, by the
`measure:*.mjs` harnesses. That makes those harnesses the *only* observable for
the defects they encode — and it leaves their own preconditions completely
unguarded. Nothing else in the tree can notice when a harness starts asserting
the wrong thing, or stops being able to measure at all.

All three gates below were red on `main` on the same day, for three unrelated
reasons, and none of the three was a layout defect in the same place.

``rail-chrome`` — a real defect, twice, from one off-by-one
    `.os-agent-sidebar` is both the `@container` and carries `border-right: 1px`,
    so a container query's width feature is ``railWidth - 1``. The #1873 band was
    stated in RAIL widths, which put its floor one pixel above the first
    dead-zone width — the widths where the reorder is most load-bearing, because
    below 79px not even two 2.25rem controls fit on one line — and left its
    ceiling one pixel above the one-column detent, so the reorder the change was
    written to remove was still in force at the resting laptop default.

    The ceiling half was invisible to the harness. At the detent all three
    controls share one band, so `bands.length`, the row height and the overflow
    checks all passed while the order was wrong. The floor half was invisible to
    the harness's *sweep*, which sampled five dead-zone widths and found one.

``chat-chrome`` — a gate asserting the wrong thing
    The pill's action cluster is collapsed to ``max-width: 0`` on a pointer-capable
    device, so at REST the folder sits ~66px past the pill's content edge — because
    the box it lives in has no width, not because it is in the wrong place.
    Revealed, the trailing gap is 0px at every case. The gate sampled one state
    and asserted the other's invariant.

``composer-dead-zone-1946`` — two defects, neither of them a layout defect
    Its precondition blocked on ``.os-composer__send``, which #1806 made per-tier:
    on the desktop tier the painted button is replaced by an ``sr-only`` submit, so
    the element does not exist and a 30s timeout stood in for a result — for all
    twelve cases, because the throw killed the process before anything printed.
    And its gates compared a derived control name against the hardcoded literal
    ``'aria-label:Send'`` while the helper that derives it prefers ``data-testid``,
    which the send button also carries — so a correctly working send button was
    reported as swallowed, 33 times over. Fixed by pinning the tier preference and
    by deciding every hit-test claim by element identity instead of by name.

What is asserted here, and what is deliberately not
---------------------------------------------------
The rail-chrome tests are RELATIONAL: they read the pane's border width out of the
sheet and require the band's bounds to be consistent with it, so changing the
border fails the test instead of silently re-breaking the band. The other tests
guard the preconditions that let a harness measure anything at all — the collapse
that makes the at-rest trailing gap meaningless, and the preference key the
composer harness has to seed.

What is NOT here: any assertion that a harness script contains a particular
literal. A harness that drifts from the stylesheet fails loudly in the browser,
in Chromium, with real numbers; a test that pins its text fails for reasons that
have nothing to do with layout, which is the source-string disease this repository
already documents at length.
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path

import pytest

from helpers.css_rules import (
    at_rule_blocks,
    declarations,
    innermost_block,
    read_css,
    rule_blocks,
    width_range,
)
from helpers.measure_registry import load_registry
from helpers.ts_source import exported_string

REPO = Path(__file__).resolve().parents[2]
FRONTEND = REPO / "webui/frontend"
SPA_CSS = FRONTEND / "src/index.css"
RAIL_RESIZE_TS = FRONTEND / "src/lib/railResize.ts"
AFFORDANCES_TS = FRONTEND / "src/lib/composerAffordances.ts"
RAIL_CHROME = FRONTEND / "scripts/measure-rail-chrome.mjs"
CHAT_CHROME = FRONTEND / "scripts/measure-chat-chrome.mjs"
COMPOSER_HARNESS = FRONTEND / "scripts/measure-composer-dead-zone-1946.mjs"
PACKAGE_JSON = FRONTEND / "package.json"

#: The rail's collapse control, hooked by class so the 2.25rem button keeps the
#: search / ``+`` rhythm. Its ``order`` is what #1711 moves and what #1873 scoped.
REORDER_RULE = (
    ".os-agent-sidebar .os-rail-search-row:has(> :nth-child(3)) > .os-rail-conceal"
)
#: The three-control row's own hook. It is what scopes the reorder by GEOMETRY.
TRIO_RULE = ".os-agent-sidebar .os-rail-search-row:has(> :nth-child(3))"
#: The pane: the ``@container`` AND the element carrying the border.
PANE = ".os-agent-sidebar"
#: The pill's action cluster, which collapses to zero width on a pointer device.
CLUSTER = ".os-agent-pill .os-agent-pill__actions"


@pytest.fixture(scope="module")
def css() -> str:
    return read_css(SPA_CSS)


def _exported_number(source: str, name: str) -> int:
    match = re.search(rf"^export const {name} = (\d+)[ \t]*$", source, re.MULTILINE)
    assert match, (
        f"{name} is not an exported numeric constant in railResize.ts; anything that "
        "re-derives the rail's geometry cannot re-derive it from a constant that has "
        "become an expression"
    )
    return int(match.group(1))


def _rail_widths() -> dict[str, int]:
    """The rail's own detents, re-derived rather than typed.

    ``ONE_COL_RAIL_WIDTH`` and ``ULTRACOMPACT_RAIL_WIDTH`` are both *expressions*
    in ``railResize.ts`` (``railWidthForColumns(1)`` and ``AVATAR_ONLY_THRESHOLD``),
    so their values cannot be read out as numbers and copying them would be the
    second stale copy of the same fact — which is what these tests exist to
    prevent. They are rebuilt from the primitives the file exports, the way
    ``test_rail_search_inset_1919.py`` re-derives the one-column detent.
    """
    src = RAIL_RESIZE_TS.read_text(encoding="utf-8")
    assert re.search(
        r"^export const ONE_COL_RAIL_WIDTH = railWidthForColumns\(1\)[ \t]*$",
        src,
        re.MULTILINE,
    ), "ONE_COL_RAIL_WIDTH is no longer derived from the grid geometry"
    assert re.search(
        r"^export const ULTRACOMPACT_RAIL_WIDTH = AVATAR_ONLY_THRESHOLD[ \t]*$",
        src,
        re.MULTILINE,
    ), "ULTRACOMPACT_RAIL_WIDTH is no longer the avatar-only threshold"

    track = _exported_number(src, "FAV_TILE_TRACK_PX")
    gap = _exported_number(src, "FAV_GRID_GAP_PX")
    margin = _exported_number(src, "FAV_GRID_MARGIN_PX")
    chrome = _exported_number(src, "RAIL_CHROME_PX")

    def rail_width_for_columns(columns: int) -> int:
        cols = max(1, int(columns))
        return math.ceil(cols * track + (cols - 1) * gap + margin + chrome)

    return {
        "one": rail_width_for_columns(1),
        "ultra": _exported_number(src, "AVATAR_ONLY_THRESHOLD"),
        "min": _exported_number(src, "MIN_RAIL_WIDTH"),
    }


def _pane_border_px(css: str) -> float:
    """The pane's inline-axis border, read rather than assumed.

    This is the number the whole rail band contract turns on. A container query's
    width feature is the query container's CONTENT box, and the query container is
    the pane, so every bound written against it has to allow for this border. If
    the border is removed or thickened, the band is wrong by that much — and a test
    that hardcoded ``1`` would keep passing.

    Read off the rule that also declares the container type, because that is the
    rule a container query resolves against; the ``--right`` / ``--collapsed``
    mirrors around it deliberately change the border in states this gate does not
    sweep, and folding them in would make "the pane's border" not one number.
    """
    rules = [
        r
        for r in rule_blocks(css, PANE)
        if declarations(r.body).get("container-type") == "inline-size"
    ]
    assert rules, (
        f"{PANE} no longer declares `container-type: inline-size`, so the @container "
        "bands resolve against something else and none of the numbers below mean "
        "what they say"
    )
    borders = set()
    for r in rules:
        decls = declarations(r.body)
        raw = decls.get("border-right-width")
        if raw is None:
            shorthand = decls.get("border-right")
            if shorthand:
                # `border-right: <width> <style> <colour>` -- the width is the
                # first token that parses as a length.
                parts = shorthand.split()
                raw = next((p for p in parts if re.fullmatch(r"[\d.]+(px|rem)", p)), None)
        if raw is not None:
            borders.add(raw)
    assert len(borders) == 1, (
        f"{PANE} declares {len(borders)} different border-right widths ({borders}); "
        "the container's inline size is then not one number, and no band can be "
        "checked against it"
    )
    raw = borders.pop()
    match = re.fullmatch(r"([\d.]+)(px|rem)", raw)
    assert match, f"border-right-width: {raw} is not an absolute length"
    return float(match.group(1)) * (16 if match.group(2) == "rem" else 1)


def _reorder_band(css: str):
    """The ``@container`` block that reorders the collapse control.

    Located by the ``order`` DECLARATION, not by the selector's first match. #2005
    added a second rule for the same element in the same band — the one that sizes
    the trio's three controls — so a selector-only lookup resolves to whichever rule
    the sheet declares first, which is the SIZING one, and its enclosing band is
    then the 121px row-shape band rather than the reorder band's own.

    That is not hypothetical: it is what this helper returned until it was fixed,
    and the ceiling assertion below failed reading ``121.0px`` from the wrong band —
    a real number, for the wrong rule, with a plausible message. "The rule that
    reorders" is a claim about the declaration, so that is what is looked up, and a
    reorder rule that stopped declaring ``order`` stops being found here instead of
    silently resolving to a neighbour.
    """
    hooks = [
        hook for hook in rule_blocks(css, REORDER_RULE) if "order" in declarations(hook.body)
    ]
    assert len(hooks) == 1, (
        f"{len(hooks)} rules for {REORDER_RULE} declare `order`; the band this file "
        "checks would be ambiguous, and a lookup that resolves to a neighbour's band "
        "is how an assertion reports a real number for the wrong rule"
    )
    band = innermost_block(at_rule_blocks(css, "@container"), hooks[0].start)
    assert band is not None, (
        f"{REORDER_RULE} is not inside an @container block; the reorder is supposed "
        "to be confined to the widths where the rail row wraps, and a rule that "
        "applies at every width cannot be confined to anything"
    )
    return band


# ── rail-chrome: the band must agree with the pane's own border ──────────────


def test_the_reorder_band_has_no_floor_because_the_row_already_scopes_itself(
    css: str,
) -> None:
    """A floor is a second copy of a fact the selector already states.

    The reorder is for "every width the rail row wraps at", and the row already
    knows which those are: ``:has(> :nth-child(3))`` matches only when the row
    actually carries three children, and at the ultra-compact tier the collapse
    control is hoisted out into ``.os-rail-top-toggle`` entirely, so the row
    carries two and the rule cannot match however narrow the rail gets.

    A ``min-width`` on the band adds nothing to that and can only be wrong. It
    WAS wrong: as ``min-width: 89px`` it read as a RAIL width when a container
    query's width feature is the pane's CONTENT box, ``railWidth - 1``. So the
    reorder was off across every dead-zone width up to and including 88 — which is
    where it is most load-bearing, because below 79px not even two 2.25rem controls
    fit on one line, so ``+`` alone on a band is forced and the only free choice is
    whether the collapse control is welded to Search or parked underneath it.

    Asserting the ABSENCE is load-bearing rather than ceremonial: it cannot go red
    on a value, only on a bound coming back.
    """
    bounds = width_range(_reorder_band(css).prelude)
    assert "min" not in bounds, (
        f"the reorder band grew a floor of {bounds['min']}px of container width; the "
        "row scopes itself with `:has(> :nth-child(3))` already, and a floor "
        "expressed in container units is a width threshold that can be a pixel out "
        "of the rail widths it is trying to name"
    )
    trio = rule_blocks(css, TRIO_RULE)
    assert trio, (
        f"{TRIO_RULE} is gone, so the row no longer states that it carries three "
        "children — which was the ONLY thing keeping the reorder out of the "
        "ultra-compact tier now that the band has no floor"
    )


def test_the_reorder_band_stops_below_the_one_column_detent(css: str) -> None:
    """The detent is where the reorder buys nothing, so it must not be in the band.

    At the one-column detent all three controls fit one line, which is the fact
    #1873 was written on. Leaving the reorder in force there moves the pane's three
    primary controls away from source order one pixel from every wider detent, and
    nothing about a single band can see it: ``bands.length``, the row height and the
    overflow checks all pass. Only the rendered x of each control shows it, which is
    why ``measure-rail-chrome.mjs`` now reads the row's ORDER as well as its boxes.

    The bound is stated in CONTAINER units, so the assertion is about the pane's
    content box and not about the rail's border box — which is the whole point, and
    the mistake this test exists to keep from coming back.
    """
    widths = _rail_widths()
    border = _pane_border_px(css)
    bounds = width_range(_reorder_band(css).prelude)
    ceiling = bounds.get("max")
    assert ceiling is not None, (
        "the reorder band has no ceiling, so the one-column detent and every width "
        "above it are still reordered"
    )
    one_col_content = widths["one"] - border
    assert ceiling < one_col_content, (
        f"the band's ceiling is {ceiling}px of container width and the one-column "
        f"detent is {one_col_content}px of content ({widths['one']}px of rail less its "
        f"{border}px border), so the reorder is still in force at the detent — one "
        "pixel from every width that keeps source order"
    )


def test_the_reorder_band_still_reaches_the_bottom_of_the_dead_zone(
    css: str,
) -> None:
    """A ceiling with no floor would also be wrong if the tier line moved.

    The band's job is "every width below the one-column detent at which the row
    carries three controls", and the tier boundary is ``AVATAR_ONLY_THRESHOLD``.
    These two facts are only consistent if the ceiling is at the detent and there
    is no floor; this test asserts the pair that the harness's own sweep depends on,
    so that a future change to the tier line is caught here rather than as a sweep
    that quietly stops covering its narrowest widths.
    """
    widths = _rail_widths()
    border = _pane_border_px(css)
    bounds = width_range(_reorder_band(css).prelude)
    first_dead_zone_content = widths["ultra"] + 1 - border
    last_reorderable = widths["one"] - 1
    assert bounds.get("max", -1) >= first_dead_zone_content, (
        f"the band's ceiling ({bounds.get('max')}) is below the first dead-zone "
        f"width's content box ({first_dead_zone_content}px), so the band and the "
        "dead zone do not overlap at all"
    )
    assert last_reorderable > widths["ultra"], (
        f"the one-column detent ({widths['one']}px) no longer sits above the "
        f"avatar-only line ({widths['ultra']}px); the dead zone the rail-chrome gate "
        "sweeps is empty and the gate is measuring nothing"
    )


# ── chat-chrome: the collapse is what made the at-rest read meaningless ──────


def test_the_pill_reveal_is_collapsed_at_rest_and_costed_by_two_declarations(
    css: str,
) -> None:
    """The at-rest trailing gap is meaningless BECAUSE of this collapse.

    ``measure-chat-chrome.mjs`` reads every case twice — idle, and with the pointer
    on the pill — because those are different pages. Under
    ``@media (hover: hover) and (pointer: fine)`` the cluster is ``max-width: 0``,
    so at rest its shells overflow a zero-width box: the folder measures ~66px past
    the pill's content edge, which says nothing about whether it is trailing.

    Both halves of the collapse are asserted because both regress silently. Drop
    ``min-width: 0`` and the cluster is a flex item again, where the automatic
    minimum restores the min-content width that always beat the maximum; drop the
    negative ``margin-inline-start`` and the row's ``gap`` is charged for a slot that
    paints nothing. Neither is an overlap. Both are an idle pill ~8px wider than the
    chrome it is not showing, in every pill in the app — and neither is visible in a
    screenshot of one.
    """
    hooks = rule_blocks(css, CLUSTER)
    assert hooks, f"{CLUSTER} is gone, so the pill's reveal is always laid out"
    collapsed = [h for h in hooks if declarations(h.body).get("max-width") == "0"]
    assert collapsed, (
        f"{CLUSTER} no longer collapses to zero width, so a resting pill reserves the "
        "full width of chrome nobody has revealed — and the harness's at-rest "
        "trailing-gap read is measuring a real reservation again"
    )
    for hook in collapsed:
        decls = declarations(hook.body)
        assert decls.get("min-width") == "0", (
            "the collapsed cluster lost `min-width: 0`; as a flex item its automatic "
            "minimum resolves to min-content, and a minimum always beats a maximum, "
            "so `max-width: 0` stops biting"
        )
        margin = decls.get("margin-inline-start")
        assert margin is not None and margin.startswith("calc(") and "-" in margin, (
            "the collapsed cluster has no negative `margin-inline-start`, so the row's "
            "`gap` is charged for a slot that paints nothing on every resting pill"
        )
        band = innermost_block(at_rule_blocks(css, "@media"), hook.start)
        if band is not None:
            assert "hover: hover" in band.prelude and "pointer: fine" in band.prelude, (
                f"the collapse now lives in {band.prelude!r}; it is a pointer-device "
                "behaviour, and a touch device has no hover to restore it"
            )


# ── composer-dead-zone: the precondition has to be able to be satisfied ─────


def test_the_composer_harness_seeds_the_preference_key_the_app_reads() -> None:
    """A harness must not inherit a default it does not name.

    ``composerAffordances.ts`` resolves the send affordance from ``localStorage``
    first, falling back to ``DEFAULT_SEND_BUTTON_TIERS`` — which is
    ``desktop: false``, because Enter sends there. So whether the painted
    ``.os-composer__send`` exists at all depends on the viewport width the harness
    sweeps. Inheriting that is how this gate went red on the day it landed, one
    commit after the tier axis landed under it: at the desktop tier the element is
    absent from the document and ``waitForSelector`` timed out.

    So the harness PINS the preference before mount, and pins it to the key the app
    actually reads. This test reads that key out of the app rather than copying it,
    because a copy would keep passing after a rename — and a renamed key is this same
    bug wearing a different spelling.
    """
    key = exported_string(AFFORDANCES_TS, "COMPOSER_SEND_BUTTON_TIERS_KEY")
    assert key, (
        "composerAffordances.ts no longer exports a string-literal "
        "COMPOSER_SEND_BUTTON_TIERS_KEY, so the preference's storage key cannot be "
        "read and this test cannot tell whether the harness seeds the right one"
    )
    src = COMPOSER_HARNESS.read_text(encoding="utf-8")
    assert key in src, (
        f"the composer harness does not seed {key!r}, so the painted send control "
        "depends on whatever tier default ships that month and the desktop cases are "
        "unsatisfiable"
    )
    # Before navigation, not after: ChatBottomDock resolves the pref in a
    # useState initialiser on first render, so setting it later is too late.
    assert "addInitScript" in src, (
        "the composer harness seeds the preference after navigation rather than "
        "before it, so the component has already read it"
    )
    for tier in ("mobile", "tablet", "desktop"):
        assert re.search(rf"{tier}\s*:\s*true", src), (
            f"the composer harness does not force the {tier} tier's send affordance on, "
            "so a tier that ships it off leaves that case measuring a clipped submit"
        )
    # Fail closed: the pinned pref must be CHECKED, or a rename in the app turns
    # into twelve cases that mount something and report nothing about it.
    assert "did not paint a send control" in src, (
        "the composer harness does not fail when the pinned preference does not "
        "produce a painted send control; a measurement gate whose subject is absent "
        "has to be a failure with the reason attached, never a silent pass"
    )


# ── all three: registered, and registered with a build first ─────────────────


@pytest.mark.parametrize(
    ("harness", "npm_script"),
    [
        (RAIL_CHROME, "measure:rail-chrome"),
        (CHAT_CHROME, "measure:chat-chrome"),
        (COMPOSER_HARNESS, "measure:composer-dead-zone"),
    ],
)
def test_each_gate_is_runnable_by_name_and_listed_in_measure_ci(
    harness: Path, npm_script: str
) -> None:
    """A harness nobody runs is a comment, and one CI does not list runs by hand.

    All three of these gates were red on `main` for a day, and the reason that was
    survivable rather than alarming is that the workflow running ``measure:ci`` is
    deliberately dark: nothing reported them, so nothing had to be answered. That is
    the cost written down in ``docs/CI_WORKFLOWS.md``, and it is only worth paying
    while the gates themselves are sound — so their registration is asserted here, on
    the reasoning that a dark workflow is the right place for a known-red gate and
    never a reason to let one rot unrun.

    The registration is read by importing the registry, which is what this assertion
    used to get wrong in the other direction: it was `harness.name in measure-ci.mjs`,
    and a harness parked in a comment there contains that substring too.
    """
    assert harness.is_file(), f"{harness.name} is missing, so the gate does not exist"
    pkg = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))
    scripts = pkg.get("scripts", {})
    assert npm_script in scripts, f"{harness.name} has no `{npm_script}` npm script"
    assert scripts[npm_script].endswith(harness.name), (
        f"`{npm_script}` does not run {harness.name}"
    )
    gated = {entry["script"] for entry in load_registry()["gates"]}
    assert harness.name in gated, (
        f"{harness.name} is not an entry in the gate list that `measure:ci` runs — the one "
        "entry point AGENTS.md §2 gate 5 names — so nothing ever runs it"
    )


def test_rail_chrome_reads_the_built_stylesheet_not_a_rebuild_of_it() -> None:
    """A gate that builds a different bundle than the one shipped measures fiction.

    ``rail-chrome`` renders the rail's chrome against ``dist/assets/*.css`` — the
    bytes the browser serves — which is exactly why ``AGENTS.md`` §2 gate 5 puts
    ``npm run build`` AHEAD of ``npm run measure:ci`` in that order. It does not
    build on demand, deliberately: a gate that quietly rebuilds itself can never be
    the thing that catches a build that ships a different one.

    The other two harnesses compile the LIVE components through the app's own vite
    config instead, which is the other honest shape — they measure the component, not
    the stylesheet, and importing the app's own sheet is how they get the real
    stylesheet. So the distinction worth asserting is not "does the file mention
    ``src/index.css``" but "does this one read a built artefact, and does it decline
    to build one".
    """
    src = RAIL_CHROME.read_text(encoding="utf-8")
    assert "dist/assets" in src, (
        "measure-rail-chrome.mjs no longer reads dist/assets; it must measure the BUILT "
        "stylesheet, because that is the only artefact the browser is served"
    )
    assert "from 'vite'" not in src, (
        "measure-rail-chrome.mjs now compiles its own bundle; a gate that rebuilds the "
        "stylesheet it measures cannot catch a build that ships a different one"
    )
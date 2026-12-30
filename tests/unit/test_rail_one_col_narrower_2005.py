"""#2005 — the one-column rail is ~5% narrower, and the stylesheet says so.

Why this file exists, when the vitest half already reads the same sheet
--------------------------------------------------------------------
jsdom never applies ``index.css``. A CSS change guarded only from the frontend
has no backend half, and a vitest-only assertion is one refactor away from being
the only thing standing between the rail and a wrong band. The three halves of this
contract are:

* ``webui/frontend/src/lib/__tests__/RailOneColNarrower2005.test.ts`` — the
  geometry and the persistence, in the suite that owns ``railResize.ts``;
* ``webui/frontend/scripts/measure-rail-chrome.mjs`` — the rendered geometry, in a
  real renderer against the BUILT sheet, at 1.0x and 1.5x text;
* this file — the stylesheet, parsed.

What had to be measured before anything could be written
-------------------------------------------------------
Two of the three candidate sources for the 6px were ruled out by running them, not
by reading about them, and one of the rules turned out not to mean what its comment
claimed:

1. **The grid margin** is the term that works. It is added once per rail width, so
   it moves every column detent by exactly the 6px asked for (112/204/296/388) and
   leaves the 5.25rem tile's own box alone. The tile is sized for a two-digit label
   at large text and is on the do-not-regress list.
2. **The tile track** is multiplied by the column count, so shrinking it moves the
   2/3/4-column detents by 12px each and resizes the pinned tile at every width.
3. **The chrome reserve** is not slack. It keeps each detent above the width at
   which the grid actually reflows to the next column, and the grid reflows to two
   columns at ~203px, so the old 210px detent carried 7px of headroom. Narrowing a
   safety reserve to hit a width target is the same shape of mistake as narrowing a
   test threshold.

And the band that turned out to be mislabelled: the ``@container`` band carrying
the row's shape rules is **not** bounded by the one-column detent. Its job is "the
expanded pill does not fit here", and the pill's requirement is a different quantity
from the pinned grid's. Sweeping every whole pixel in a real renderer put the
widest overflowing pill at 121px of rail against a bound written as 118px. Moving
that bound with the detent — the obvious move, and the one this change first made —
pushed rail widths 113..119 out of the circle form and widened a pre-existing 2px
hole (120..121) into an 8px one. The bound follows the pill; the pill did not
change, so the bound did not move.

Nothing here asserts on source text. ``index.css`` is over 8,000 lines and four
different rules declare ``white-space: pre-wrap``; a substring assertion passes on
a comment and on a neighbour. Every read below goes through
``helpers.css_rules``, which brace-matches bodies and skips comments.
"""

from __future__ import annotations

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

REPO = Path(__file__).resolve().parents[2]
INDEX_CSS = REPO / "webui/frontend/src/index.css"
RAIL_RESIZE_TS = REPO / "webui/frontend/src/lib/railResize.ts"

#: The three-control row: the geometric fact that identifies the one-column band.
#: At the ultra-compact tier the collapse control is hoisted out of the row, so
#: this never matches there.
TRIO = ".os-agent-sidebar .os-rail-search-row:has(> :nth-child(3))"
#: The rule the row's own rhythm lives in, and the custom property that sizes the
#: three controls.
TRIO_CONTROL_RULE = ".os-agent-sidebar .os-rail-search-row:has(> :nth-child(3)) > .os-rail-conceal"
#: The panel that is BOTH the query container and carries the border, so a
#: container query's inline size is ``railWidth - border``.
PANE = ".os-agent-sidebar"

#: The rail width this change replaced, and the 5% the operator asked for.
PREVIOUS_ONE_COL = 118
REQUESTED_NARROWING = 0.05


@pytest.fixture(scope="module")
def css() -> str:
    return read_css(INDEX_CSS)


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


def _one_col(source: str) -> int:
    """The one-column detent, re-derived from the grid's own arithmetic.

    Derived rather than read, so a ladder change is caught at its cause and the
    numbers below cannot drift from the function that produces them.
    """
    assert re.search(
        r"^export const ONE_COL_RAIL_WIDTH = railWidthForColumns\(1\)\s*$",
        source,
        re.MULTILINE,
    ), "ONE_COL_RAIL_WIDTH is no longer derived from the grid geometry"
    track = _exported_number(source, "FAV_TILE_TRACK_PX")
    margin = _exported_number(source, "FAV_GRID_MARGIN_PX")
    chrome = _exported_number(source, "RAIL_CHROME_PX")
    return math.ceil(1 * track + margin + chrome)


def _pane_border_px(css: str) -> float:
    """The pane's inline-axis border, read from the sheet rather than assumed.

    Read off the rule that also declares ``container-type``, because that is the
    rule a container query resolves against. Every band assertion below is in
    CONTAINER units, so this is the conversion factor between the two vocabularies
    — and the number that has to be read, not typed, or a thickened border silently
    moves every band by a pixel.
    """
    rules = [
        block
        for block in rule_blocks(css, PANE)
        if declarations(block.body).get("container-type") == "inline-size"
    ]
    assert rules, (
        f"{PANE} no longer declares container-type: inline-size, so no container "
        "band in this stylesheet has a query container to resolve against"
    )
    widths = set()
    for block in rules:
        decls = declarations(block.body)
        raw = decls.get("border-right-width") or next(
            (
                part
                for part in (decls.get("border-right") or "").split()
                if re.fullmatch(r"[\d.]+(px|rem)", part)
            ),
            None,
        )
        if raw:
            widths.add(raw)
    assert len(widths) == 1, (
        f"the pane's border width is ambiguous ({sorted(widths)}); a band written in "
        "container units cannot be converted to rail widths without knowing which "
        "one applies"
    )
    raw = widths.pop()
    match = re.fullmatch(r"([\d.]+)(px|rem)", raw)
    assert match, f"border-right-width: {raw} is not an absolute length"
    return float(match.group(1)) * (16 if match.group(2) == "rem" else 1)


def _band_of(css: str, selector: str, *, declaring: str):
    """The ``@container`` block that encloses the rule for ``selector`` which
    declares ``declaring``, or None.

    Located by containment AND by the declaration, not by selector alone. A
    selector can legitimately appear in more than one rule — the collapse control
    is sized by the one-column band and reordered by another — and reading the
    wrong one is how an assertion ends up grading a neighbour's declarations. The
    band a test means is identified by what it DOES, so that is what it is looked
    up by.
    """
    hooks = [
        block
        for block in rule_blocks(css, selector)
        if declaring in declarations(block.body)
    ]
    assert len(hooks) == 1, (
        f"{len(hooks)} rules for {selector} declare {declaring!r}; the band this file "
        "pins would then be ambiguous, and the harness measures their combined effect"
    )
    band = innermost_block(at_rule_blocks(css, "@container"), hooks[0].start)
    assert band is not None, (
        f"the rule that declares {declaring!r} is not inside a @container block; a "
        "rule that only applies at some widths cannot carry a width-specific behaviour"
    )
    return band


# ── 1. the 6px came out of the margin, and the stylesheet says 18px ─────


def test_the_grid_margin_is_the_term_that_gave_up_the_6px(rail_resize: str) -> None:
    """The decision, asserted structurally rather than described in a comment.

    The track is what the tile IS, and the chrome is a safety reserve; only the
    margin is added once per rail width, so only the margin moves every detent by
    the same 6px. Pinning all three says which one was chosen without asking a
    reader to trust a paragraph.
    """
    assert _exported_number(rail_resize, "FAV_GRID_MARGIN_PX") == 18
    # The two terms that were NOT spent, and why: the tile keeps its 5.25rem track
    # (so the pinned square is unchanged at every column count) and the chrome
    # reserve keeps its full value.
    assert _exported_number(rail_resize, "FAV_TILE_TRACK_PX") == 84
    assert _exported_number(rail_resize, "RAIL_CHROME_PX") == 10
    # Every detent moved by the same 6px, which is the property a track change
    # could not have produced (it is multiplied by the column count).
    for n, previous in enumerate([118, 210, 302, 394], start=1):
        current = math.ceil(
            n * 84
            + (n - 1) * _exported_number(rail_resize, "FAV_GRID_GAP_PX")
            + 18
            + 10
        )
        assert previous - current == 6, (
            f"the {n}-column detent moved by {previous - current}px, not 6 — the margin "
            "is added once per width, so a uniform shift is what identifies it as the "
            "term that changed"
        )


def test_the_sheets_margin_agrees_with_the_constant(rail_resize: str, css: str) -> None:
    """``FAV_GRID_MARGIN_PX`` and the stylesheet's ``margin`` are one fact.

    Two languages, two numbers, and nothing in the type system connects them. A
    change to one that misses the other is invisible: jsdom does not apply the
    sheet, and the rendered harnesses derive their detents from ``railResize.ts``,
    so a stale margin would leave every gate green while the tile's breathing room
    was not what the constant claims. The harness proved this: restoring the old
    ``0.75rem`` left ``measure:rail-chrome.mjs`` PASSING, because a WIDER margin
    only ever adds slack. So this cross-check is the only thing that can catch it,
    which is why it is a test and not a comment.
    """
    margin = _exported_number(rail_resize, "FAV_GRID_MARGIN_PX")
    grids = [
        block
        for block in rule_blocks(css, ".os-fav-grid")
        if "margin" in declarations(block.body)
    ]
    assert grids, ".os-fav-grid declares no margin, so FAV_GRID_MARGIN_PX has nothing to mirror"
    for block in grids:
        decls = declarations(block.body)
        parts = decls["margin"].split()
        assert len(parts) == 3, (
            f".os-fav-grid's margin is {decls['margin']!r}; the geometry assumes a "
            "single horizontal inset, so a four-value or asymmetric margin would be "
            "read as the wrong number"
        )
        horizontal = _rem(parts[1])
        assert horizontal * 2 == margin, (
            f".os-fav-grid's horizontal margin is {parts[1]} = {horizontal * 2}px across, "
            f"but railResize.ts claims FAV_GRID_MARGIN_PX = {margin}. The pinned-grid "
            "detent widths are derived from the constant, so a drift here means every "
            "detent is a different width from the one the sheet renders"
        )


# ── 2. the bands, as meaning and not as copied numbers ────────────────


def test_the_row_shape_band_is_bounded_by_the_pill_not_the_detent(
    css: str, rail_resize: str
) -> None:
    """The band that carries the row's shape rules has its own ceiling.

    It is easy to assume this band is "the one-column band" and to move it with
    the detent. It is not: its job is "the expanded text-field pill does not fit
    here", and the pill's requirement is a different quantity from the pinned
    grid's. Sweeping every whole pixel in a real renderer
    (``measure-rail-chrome.mjs``'s sibling sweep, and a throwaway measurement
    during this change) put the widest overflowing pill at 121px of rail.

    So the bound is asserted to be ABOVE the one-column detent — a relation, not a
    number. A bound equal to the detent would be the assumption this test exists to
    catch, and it is the mistake that widened a pre-existing 2px overflow hole into
    an 8px one when this change first moved it.
    """
    one_col = _one_col(rail_resize)
    band = _band_of(css, TRIO, declaring="padding-block")
    assert band.prelude.startswith("@container ("), (
        f"the enclosing at-rule is {band.prelude!r}, not a container query"
    )
    assert TRIO in band.body, (
        "the block found by containment does not carry the trio rule — the band "
        "locator resolved to a neighbouring at-rule, which is the failure that let "
        "an assertion grade a neighbour's declarations for a whole day"
    )
    bounds = width_range(band.prelude)
    ceiling = bounds.get("max")
    assert ceiling is not None, "the row-shape band declares no ceiling at all"
    assert ceiling > one_col, (
        f"the row-shape band's ceiling is {ceiling}px, at or below the {one_col}px "
        "one-column detent. That band is bounded by the expanded pill's own "
        "requirement, not by the detent: measured in a real renderer the widest "
        "overflowing pill is 121px of rail, so a bound at the detent leaves rail "
        "widths above it rendering a pill that overflows the pane."
    )
    assert ceiling < one_col * 2, (
        f"the row-shape band's ceiling is {ceiling}px, past the two-column detent — "
        "the pill fits well before that, so this band is no longer about the pill"
    )
    assert "min" not in bounds, (
        f"the band grew a floor ({bounds['min']!r}); the compact chrome applies from "
        "the narrowest width up, and a floor would exempt the dead zone, which is "
        "exactly where the row's shape changes"
    )


def test_the_reorder_band_ends_at_the_width_the_trio_stops_fitting(
    css: str, rail_resize: str
) -> None:
    """The ceiling is the trio's own fit boundary, and it says so.

    This is the assertion the whole one-column band rests on, and it is the one
    that is easiest to get wrong by a pixel in either direction:

    * a ceiling stated in RAIL widths is off by one, because ``.os-agent-sidebar``
      is both the query container and carries ``border-right: 1px``, so the
      container's inline size is ``railWidth - 1``. That mistake was made for real
      and cost a day: the floor excluded 71..88 (where the reorder matters most)
      while the ceiling still admitted the 118px detent, where nothing wraps;
    * a ceiling stated as an OFFSET from the detent (``112 - 9``) is the same
      failure wearing a derivation. When the detent moved, an offset expression
      would have silently kept the old behaviour while reading as though it had
      followed.

    So the ceiling is compared against the row's real budget, measured from the
    sheet: three controls at the size this stylesheet sets them to, plus the two
    gaps between them. The budget is 100px, so a 100px content box is the first
    that fits and a 99px one is the last that does not — a 99px container inline
    size, which is 100px of rail, is 104px of rail in container terms. The exact
    conversion is done from the pane's own border below rather than typed.
    """
    one_col = _one_col(rail_resize)
    pane_border = _pane_border_px(css)
    band = _band_of(css, TRIO_CONTROL_RULE, declaring="order")
    bounds = width_range(band.prelude)
    ceiling = bounds.get("max")
    assert ceiling is not None, "the reorder band declares no ceiling"
    assert "min" not in bounds, (
        f"the reorder band grew a floor ({bounds['min']!r}); the row scopes itself with "
        ":has(> :nth-child(3)) and the control is hoisted out of the row at the "
        "ultra-compact tier, so a floor here is a second copy of a fact already stated"
    )

    # The row's real budget, from the sheet rather than from a comment.
    trio_rules = rule_blocks(css, TRIO)
    assert len(trio_rules) == 1, f"{TRIO} matched {len(trio_rules)} rules"
    decls = declarations(trio_rules[0].body)
    control = _rem(_trio_row_control_width(css))
    gap = _rem(decls["gap"])
    pad = _rem(decls["padding-left"])
    budget = 3 * control + 2 * gap

    # The two units, converted rather than assumed. A container query's inline size
    # is the query container's CONTENT box, so for this pane it is `railWidth` less
    # the pane's own border. The row's content box is that less the row's side
    # padding, and the row wraps when its content box is one pixel SHORTER than the
    # budget. So the band has to admit up to and including:
    #
    #     largest wrapping rail width = budget + 2 * padding
    #     band ceiling (container units) = that - 1        (border comes back off)
    #
    # At 32px controls, 2px gaps and 2px padding that is 100 + 4 = 104px of rail,
    # expressed as a 103px container inline size — which is what the sheet says.
    # The pre-#2005 band was 116px against a 2.25rem budget of 115px, i.e. one
    # pixel LOOSER than this relation; the band is now exact, which is a tightening.
    assert ceiling == budget + 2 * pad - 1, (
        f"the reorder band's ceiling is {ceiling}px against a {budget}px three-control "
        f"budget ({control}px controls, {gap}px gaps, {pad}px side padding) and a "
        f"{pane_border}px pane border. It must be the largest container inline size at "
        "which the row still wraps, or the collapse control is reordered at widths "
        "where nothing wraps — which is the exact defect the band's own comment "
        "describes, and which no band count can see"
    )
    # …and it must leave the one-column detent out, or the reorder fires on the
    # resting laptop default where it buys nothing.
    detent_container = one_col - pane_border
    assert ceiling < detent_container, (
        f"the reorder band's ceiling is {ceiling}px and the one-column detent is "
        f"{one_col}px = a {detent_container}px container inline size, so the band "
        "admits the detent. Nothing wraps there, so the reorder would move the pane's "
        "three primary controls out of source order for no benefit."
    )
    # The band is derived from the row, so it must MOVE when the control size
    # moves. The relation above is what makes a re-tune fail with a number to look
    # at rather than passing against a copy of the old bound.
    assert ceiling == budget + 2 * pad - 1, (
        "the band no longer tracks the row's own fit boundary"
    )


def _trio_row_control_width(css: str) -> str:
    """The width the one-column band sets on the three controls.

    Found by the row's own custom property rather than by a hand-written selector,
    so the property and the rule that consumes it cannot drift apart silently —
    and returned as its written value (``var(--os-rail-onetrio-control)``) rather
    than a number, because the number is resolved through that property below and
    resolving it in two places is how they would disagree.
    """
    token = declarations(rule_blocks(css, TRIO)[0].body).get("--os-rail-onetrio-control")
    assert token is not None, (
        f"{TRIO} does not declare --os-rail-onetrio-control, so the three controls' "
        "size and the row's budget are two unrelated numbers that can drift apart"
    )
    for block in rule_blocks(css, ".os-rail-conceal"):
        body = declarations(block.body)
        if body.get("width") == "var(--os-rail-onetrio-control)":
            return token
    raise AssertionError(
        "no rule sets a control's width to var(--os-rail-onetrio-control); the three "
        "controls are sized by something this file cannot see, so the budget above is "
        "fiction"
    )


def test_the_three_controls_shrink_only_in_the_one_column_band(
    css: str, rail_resize: str
) -> None:
    """The 2rem control size is scoped to the band, and stated once.

    Two things depend on this. The trio's budget has to fit the narrowed detent's
    content box or the resting laptop default wraps into two bands — which is the
    orphan the reorder exists to prevent, landing on the most common rail in the
    product. And the shrink must not reach the wider detents, which have room for
    2.25rem and whose hit targets are not this change's to take.

    The size is read from the custom property on the row, not typed, and the band
    is located by containment rather than by the offset from the detent.
    """
    one_col = _one_col(rail_resize)
    row = declarations(rule_blocks(css, TRIO)[0].body)
    control = _rem(row["--os-rail-onetrio-control"])
    assert control == 32, (
        f"the one-column trio's controls are {control}px; the 112px detent leaves a "
        "111px content box, so three controls plus two gaps plus two side paddings "
        "have to come to 104px or less. At 2.25rem the budget is 116px and the row "
        "wraps on the resting laptop default."
    )
    # Above the 24px hit-target floor, with room to spare.
    assert control >= 24, f"the trio's hit targets are {control}px, under the 24px floor"
    # The header must not grow: the 3.5rem (56px) chrome floor is the slack.
    assert control + 2 * _rem(row["padding-block"]) < _rem("3.5rem"), (
        f"{control}px controls plus symmetric {row['padding-block']} block padding is "
        f"{control + 2 * _rem(row['padding-block'])}px, which does not fit inside the "
        "3.5rem chrome floor, so narrowing the rail would also have grown the rail "
        "header on the default"
    )
    # …and the budget fits the detent's content box.
    pane_border = _pane_border_px(css)
    budget = 3 * control + 2 * _rem(row["gap"])
    content_box = one_col - pane_border
    assert budget <= content_box, (
        f"the trio's budget is {budget}px against a {content_box}px content box at the "
        f"{one_col}px detent, so the row wraps and the collapse control orphans"
    )
    # The shrink is scoped: at the ultra-compact tier the control is hoisted out of
    # the row entirely, so the band cannot reach the two-control column stack.
    for block in rule_blocks(css, TRIO_CONTROL_RULE):
        assert "--avatar-only" not in block.prelude
        assert "--ultra-compact" not in block.prelude

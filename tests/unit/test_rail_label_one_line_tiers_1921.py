"""#1921 — a rail agent label is ONE line box, at every tier the rail rests at.

The TIER half of the rail-label contract, and the stylesheet half of
``webui/frontend/src/components/__tests__/RailLabelOneLineTiers1921.test.tsx``
(DOM) and ``webui/frontend/scripts/measure-rail-label-lines-1921.mjs`` (real
renderer). jsdom has no layout engine, so nothing in the vitest suite can count
line boxes; the harness is what does that, and this file is what pins the
stylesheet the harness measures. The reads go through
:mod:`helpers.css_rules` rather than a substring needle because ``index.css`` is
~7,100 lines and declares ``white-space`` / ``text-overflow`` / ``overflow`` in
many unrelated rules.

What the report said, and what was actually there
-------------------------------------------------
The report — "OpenMousBot wraps as OpenMousBo + t" — was **real**, on the sheet
as it stood when the issue was filed, and it is **already fixed** on ``main``.

Measured in real Chromium against the built stylesheet as the sheet stood at
that moment (the pinned tile, ``.os-fav-tile__name``, still on
``word-break: break-word`` inside a ``-webkit-line-clamp: 2`` box), the pinned
tile's name at the 118px one-column detent renders as::

    "OpenMousB" + "ot"                              <- the report, one character over
    "Operating " + "Swarm " + "(ubuntu-" + "max)"   <- a token split at its hyphen
    "supercalifrag" + "ilisticexpialid" + "ocious"  <- 34 chars, no whitespace at all

``word-break: break-word`` breaks a token with no whitespace in it so it fits a
box; on a 5.25rem tile with a two-line clamp that is a mid-word break by
construction. Both mechanisms were removed when the tile took the rail row's cut
(``display: block`` + ``nowrap`` + ``ellipsis``), and that landed **after** this
report was filed — the issue is timestamped 01:37Z and the two rail truncation
fixes merged later the same day. So the report described a state of the sheet the
rail no longer has.

Measured today, at every width the resizer can rest at: one line box, every
name, on all three rail label surfaces; a truncated label reports
``scrollWidth > clientWidth`` with ``text-overflow: ellipsis``. There is nothing
left to fix here, so this file and its harness are the durable half — the same
sheet, the same DOM, at every tier, is cheap to re-run after the next rail edit.

What is asserted, and what is new
---------------------------------
#1880 and #1898 already pin the row name's and the tile name's cut. What they do
not cover, and what this file adds:

  1. the SECTION HEADER's name (``.os-rail-section-name``) — a third rail label
     surface, with the same shape and, until now, no guard at all;
  2. the tier relationship — which widths show a label at all, and that the
     ultra-compact tier is the one that drops them, so the narrowest tier has
     nothing to wrap;
  3. the ladder itself, read out of ``lib/railResize.ts`` so a tier that moves
     cannot leave this guard measuring widths the resizer no longer uses.

Nothing here supersedes an existing assertion. Where this file repeats a
declaration #1898 already pins, it is to say it about a THIRD selector, not to
restate the tile.
"""

from __future__ import annotations

import math
import re
from pathlib import Path

import pytest

from helpers.css_rules import declaration, declarations, read_css, rule_bodies

REPO = Path(__file__).resolve().parents[2]
SPA_CSS = REPO / "webui/frontend/src/index.css"
RAIL_RESIZE_TS = REPO / "webui/frontend/src/lib/railResize.ts"

#: Every rail surface that paints an agent name. The first two are #1880's and
#: #1898's; the third is the section header, which this file adds.
LABEL_SURFACES = {
    ".os-rail-row-name": "the agent/team/remote row name",
    ".os-fav-tile__name": "the pinned tile's name",
    ".os-rail-section-name": "the section header's name",
}

TIER = ".os-agent-sidebar--avatar-only"

#: `white-space` values that put a second line back on a rail label.
WRAPPING_WHITE_SPACE = {"normal", "pre-wrap", "pre-line", "break-spaces"}
#: `word-break` / `overflow-wrap` values that can split a token with no
#: whitespace in it. #1071 used `word-break: break-word` on the pinned tile for
#: exactly the reason the report gives, and it was removed with the clamp.
TOKEN_BREAKING = {("word-break", "break-word"), ("word-break", "break-all")}
TOKEN_BREAKING |= {("overflow-wrap", "anywhere"), ("overflow-wrap", "break-word")}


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


# ── 1. every rail label surface is the one-line cut ─────────────────────


@pytest.mark.parametrize("selector", sorted(LABEL_SURFACES))
def test_a_rail_label_is_truncated_on_one_line(css: str, selector: str) -> None:
    """The contract, on all three surfaces.

    The three declarations only mean anything together: ``white-space: nowrap``
    is what keeps the name off a second line, ``overflow: hidden`` is the box the
    cut happens inside, and ``text-overflow: ellipsis`` is what turns the cut
    into a visible sign. Without the middle one the last is inert and the name is
    hard-cut with nothing to say so.
    """
    assert declaration(css, selector, "white-space") == "nowrap", (
        f"{selector} ({LABEL_SURFACES[selector]}) must be nowrap: a second line is "
        "the reported mid-word wrap, and on the pinned tile it also grows the "
        "tile out of its fixed 5.25rem grid track"
    )
    assert declaration(css, selector, "overflow") == "hidden"
    assert declaration(css, selector, "text-overflow") == "ellipsis"


@pytest.mark.parametrize("selector", sorted(LABEL_SURFACES))
def test_no_rule_at_any_tier_can_put_a_rail_label_back_on_two_lines(
    css: str, selector: str
) -> None:
    """The tier dimension: a narrow-rail override is where a wrap comes back.

    ``rule_bodies`` brace-matches, so a rule nested in an ``@container`` or
    ``@media`` block is read whole — and a tier query is exactly the shape a
    future "squeeze the name at the narrow rail" tweak takes::

        @container (max-width: 100px) { .os-rail-row-name { white-space: normal } }

    Read through :func:`declarations` rather than as a body substring, because
    each of these rules carries a comment that NAMES the properties it retired
    (``word-break: break-word``) and a needle cannot tell prose from a
    declaration.
    """
    bodies = rule_bodies(css, selector)
    assert bodies, f"{selector} is not declared in index.css"
    for body in bodies:
        decls = declarations(body)
        assert decls.get("white-space") not in WRAPPING_WHITE_SPACE, (
            f"{selector} declares white-space: {decls.get('white-space')} in a body "
            "that must be the one-line cut"
        )
        for prop, value in TOKEN_BREAKING:
            assert decls.get(prop) != value, (
                f"{selector} declares {prop}: {value}. That is the report: it "
                "splits a token with no whitespace in it, which on a 5.25rem "
                "pinned tile is how 'OpenMousBot' became 'OpenMousB' + 'ot'"
            )
        for prop in ("-webkit-line-clamp", "-webkit-box-orient"):
            assert prop not in decls, (
                f"{selector} declares {prop}: the two-line clamp gave a label a "
                "second line to break into, and the tile's height is a min-height "
                "floor, so the second line grew the tile out of its grid track"
            )
        assert decls.get("display") != "-webkit-box", (
            f"{selector} is display: -webkit-box, which replaces the element's own "
            "display box and exists only to render a line clamp"
        )


# ── 2. the tiers: which widths show a label, and which drops it ─────────


def test_the_ultra_compact_tier_drops_every_label(css: str) -> None:
    """The narrowest tier has no label, so it has nothing to wrap.

    At ``width <= AVATAR_ONLY_THRESHOLD`` the label column is ``display: none``
    and the pinned tile's label with it. That is what makes the tier safe rather
    than lucky: the row is one fixed 2.25rem band, so no name — however long —
    can add a line, grow the row, or move the avatar column out of alignment.
    """
    assert declaration(css, f"{TIER} .os-agent-row__label-col", "display") == "none"
    for selector in (".os-fav-tile__name", ".os-fav-tile__shortcut", ".os-fav-tile__badge"):
        bodies = rule_bodies(css, f"{TIER} {selector}")
        assert bodies, f"the ultra-compact tier rule for {selector} is gone"
        assert any(declarations(body).get("display") == "none" for body in bodies), (
            f"the ultra-compact tier must hide {selector} outright; the tier is one "
            "fixed row band and a label is a second line waiting for a long name"
        )


def test_there_is_a_labelled_tier_between_the_collapse_zone_and_the_ceiling(
    rail_resize: str,
) -> None:
    """The tier ladder, and why a labelled rail has a narrowest width at all.

    A drag releases to 0 below ``COLLAPSE_SNAP_THRESHOLD`` and to the
    ultra-compact tier at or above it, and every width in between is lifted to
    the one-column detent. So the rail has exactly one narrowest width that still
    paints a name, and that is the width the report's screenshot was taken at.
    The numbers are read out of the resizer rather than typed here, so moving a
    tier moves this guard with it.
    """
    collapse = _exported_number(rail_resize, "COLLAPSE_SNAP_THRESHOLD")
    tier = _exported_number(rail_resize, "AVATAR_ONLY_THRESHOLD")
    ceiling = _exported_number(rail_resize, "MAX_RAIL_WIDTH")
    floor = _exported_number(rail_resize, "MIN_RAIL_WIDTH")

    assert (floor, collapse, tier, ceiling) == (68, 52, 70, 430), (
        "the rail's tier ladder changed; recheck the labelled tier and the 430px "
        "ceiling that fits four pinned tiles at 110% text size"
    )
    assert collapse < tier < ceiling, (
        "the collapse frontier, the ultra-compact tier and the ceiling must stay "
        "in that order, or the tier stops being a distinct state"
    )
    one_col = re.search(
        r"^export const ONE_COL_RAIL_WIDTH = railWidthForColumns\(1\)\s*$",
        rail_resize,
        re.MULTILINE,
    )
    assert one_col, "ONE_COL_RAIL_WIDTH is no longer derived from the grid geometry"
    # The grid's own arithmetic, re-derived rather than trusted: one 5.25rem
    # track (84px) + the 18px of horizontal margin + a 10px chrome reserve.
    #
    # #2005 narrowed this by 6px, taking it out of the MARGIN rather than out of
    # the tile track, so the narrowest labelled tier is 112px. Both terms are named
    # because they are the two candidates the narrowing could have come out of, and
    # the harness's width list is read from `RAIL_SNAP_POINTS` rather than typed,
    # so pinning them here is what keeps this number and the harness in step.
    track = _exported_number(rail_resize, "FAV_TILE_TRACK_PX")
    margin = _exported_number(rail_resize, "FAV_GRID_MARGIN_PX")
    chrome = _exported_number(rail_resize, "RAIL_CHROME_PX")
    assert margin == 18, (
        f"FAV_GRID_MARGIN_PX is {margin}px; #2005 took the one-column detent's 6px "
        "out of the grid's horizontal margin, and a different term having given way "
        "would move every column detent by a different amount"
    )
    assert track == 84, (
        f"the pinned tile track is {track}px; #2005 deliberately did NOT take the "
        "narrowing out of the track, because the track is multiplied by the column "
        "count and is the fixed square the tile's two-digit label is sized for"
    )
    assert math.ceil(1 * track + margin + chrome) == 112, (
        "the one-column detent is no longer 112px; the narrowest labelled tier "
        "moved and so does the width the report was measured at"
    )
    assert tier < 112 < ceiling, "112 must sit above the tier and below the ceiling"


def test_the_detent_ladder_carries_every_width_the_harness_measures(
    rail_resize: str,
) -> None:
    """``RAIL_SNAP_POINTS`` is the harness's width list, imported not retyped.

    ``measure-rail-label-lines-1921.mjs`` walks this ladder, so a tier that is
    added to the resizer is measured by the next run of the harness without
    anyone editing the harness. Asserting the ladder's contents is what makes
    that true rather than aspirational — and it is the list, not a hand-kept
    copy, that the harness reads.
    """
    match = re.search(r"^export const RAIL_SNAP_POINTS: readonly number\[\] = \[(.*?)\]", rail_resize, re.MULTILINE | re.DOTALL)
    assert match, "RAIL_SNAP_POINTS is gone or no longer a literal ladder"
    names = [name.strip() for name in match.group(1).split(",") if name.strip()]
    assert names == [
        "COLLAPSED_RAIL_WIDTH",
        "ULTRACOMPACT_RAIL_WIDTH",
        "ONE_COL_RAIL_WIDTH",
        "TWO_COL_RAIL_WIDTH",
        "THREE_COL_RAIL_WIDTH",
        "FOUR_COL_RAIL_WIDTH",
        "MAX_RAIL_WIDTH",
    ], (
        f"the detent ladder is now {names}; the harness walks whatever is in it, "
        "so a new column detent is measured automatically — but if a detent was "
        "REMOVED, the tier a rail can rest at is no longer covered and this guard "
        "has to be re-derived against the new ladder"
    )


# ── 3. the tile's own geometry, which is what made the clamp costly ────


def test_the_pinned_tile_is_still_a_square_a_second_line_could_not_share(css: str) -> None:
    """Why the clamp had to go, restated as the reason it cannot come back.

    The tile's height is a ``min-height`` FLOOR, so a second line grows the tile
    out of its fixed 5.25rem grid track and every tile in the row stretches to
    match: the pinned pool stops being a row of squares, and one long name
    changes the whole row. A fixed ``height`` would be worse still — it would
    clip the face and the label.
    """
    assert declaration(css, ".os-fav-tile", "width") == "5.25rem"
    assert declaration(css, ".os-fav-tile", "min-height") == "5.25rem"
    assert declaration(css, ".os-fav-tile", "height") is None

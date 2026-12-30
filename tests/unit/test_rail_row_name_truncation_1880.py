"""#1880 — the rail row's name is cut with an ellipsis, and stays reachable.

The stylesheet half of ``webui/frontend/src/components/__tests__/
RailRowNameTruncation1880.test.tsx``, which owns the rendered-DOM half. jsdom
never applies ``index.css``, so nothing in the frontend suite can catch a
stylesheet edit on its own; that is what this file is for, and it is why the
reads go through :mod:`helpers.css_rules` rather than a substring needle —
``index.css`` is ~7,100 lines and declares ``text-overflow`` in several
unrelated rules, so a needle could not tell the row name's from any other.

What the fix was
----------------
``.os-rail-row-name`` faded its tail out with a ``mask-image`` gradient and left
``text-overflow`` at its initial ``clip``. A long name was therefore *not* short
— its last characters were painted progressively transparent, with no ellipsis
and no "there is more here" signal. The mask is gone and ``text-overflow:
ellipsis`` owns the cut, while ``white-space: nowrap`` + ``overflow: hidden``
keep the name on one line at every rail width so it truncates instead of
growing the row.

What was NOT wrong
------------------
The report's cause #1 — a flex child missing ``min-width: 0`` — does not hold.
Measured in real Chromium against the built stylesheet, a 3-character and a
63-character name produced an identical ``.os-agent-row`` height at every rail
width (54px at 89, 51px at 118, 55px at 210, 59px at 420) and exactly one line
box for the name, so the row never wrapped. The label column already carries
``min-width: 2.75rem`` (a floor, not ``auto``), the name line carries
``min-width: 0`` and the name ``min-width: 0`` + a 2.5rem floor. Those are
asserted below as the guard they now are.
"""

from __future__ import annotations

from pathlib import Path

from helpers.css_rules import declaration, read_css, rule_bodies

REPO = Path(__file__).resolve().parents[2]
SPA_CSS = REPO / "webui/frontend/src/index.css"

NAME = ".os-rail-row-name"
LABEL_COL = ".os-agent-row__label-col"
NAME_LINE = ".os-rail-name-line"
ROW = ".os-agent-row"
TIER = ".os-agent-sidebar--avatar-only"


def test_name_is_cut_with_an_ellipsis():
    css = read_css(SPA_CSS)
    assert declaration(css, NAME, "white-space") == "nowrap", (
        "the name must stay on ONE line, or a long name grows the row — which "
        "breaks the rail's row rhythm, the row's hit target, and the position "
        "arithmetic the Alt+Arrow sequence walks"
    )
    assert declaration(css, NAME, "overflow") == "hidden", (
        "text-overflow only renders when the overflow is clipped"
    )
    assert declaration(css, NAME, "text-overflow") == "ellipsis", (
        "a truncated name must end in a visible ellipsis; the initial value is "
        "`clip`, which leaves the operator no sign that anything was cut"
    )


def test_no_mask_fades_the_name():
    """The fade is gone, not layered under the ellipsis.

    A mask painted over the ellipsis glyph reads as a smudge, which is why the
    fade was chosen once; keeping both would reintroduce that at the cost of
    the ellipsis. Asserted across every body that owns the selector, including
    the ``.os-rail-name-line .os-rail-row-name`` descendant rule, so a new
    block that re-fades the tail cannot land quietly.
    """
    css = read_css(SPA_CSS)
    bodies = rule_bodies(css, NAME)
    assert bodies, f"{NAME} is not declared in index.css"
    for body in bodies:
        assert "mask-image" not in body, (
            f"{NAME} still fades its tail with a mask: the characters are "
            "painted transparent rather than dropped"
        )


def test_the_name_cannot_wrap_or_break_a_token():
    """A 63-character name with a 24-character unbroken token stays on one line.

    ``word-break: break-word`` is what the pinned tile deliberately uses to keep
    a long token inside its two-line clamp; on the row it would be exactly the
    reported wrap.
    """
    css = read_css(SPA_CSS)
    for body in rule_bodies(css, NAME):
        assert "white-space: normal" not in body
        assert "white-space: pre-wrap" not in body
        assert "word-break: break" not in body
        assert "overflow-wrap: anywhere" not in body
        assert "overflow-wrap: break-word" not in body


def test_the_flex_children_may_shrink():
    """The report's cause #1, as a guard.

    A flex child defaults to ``min-width: auto`` and refuses to shrink below its
    content, which is the usual reason a nowrap name ends up widening its row.
    Every element between the name and the pane declares a shrinkable minimum,
    so the name clips inside the row instead of pushing on it.
    """
    css = read_css(SPA_CSS)
    assert declaration(css, ROW, "min-width") == "0", (
        "the row is a flex child of the row wrapper and must be allowed to shrink"
    )
    assert declaration(css, LABEL_COL, "min-width") == "2.75rem", (
        "a floor, not `auto` — the label column still shrinks to it"
    )
    assert declaration(css, LABEL_COL, "overflow") == "hidden", (
        "the label column is the row's paint containment"
    )
    assert declaration(css, NAME_LINE, "min-width") == "0"
    assert declaration(css, NAME, "min-width") == "0"


def test_no_rule_sizes_the_row_by_its_text():
    """Row height is padding plus two fixed lines, for any name.

    jsdom has no layout engine, so the rendered height cannot be measured here
    or in the frontend suite; what can be checked is that no rule in the row's
    own cascade asks the layout for a content-derived height, which is what
    would let a name change it.
    """
    css = read_css(SPA_CSS)
    for selector, props in (
        (ROW, ("height", "min-height")),
        (LABEL_COL, ("height", "min-height")),
        (NAME, ("height", "min-height")),
    ):
        for prop in props:
            assert declaration(css, selector, prop) is None, (
                f"{selector} declares {prop}; the row's height must not be "
                "derived from its contents"
            )


def test_the_ultra_compact_tier_cannot_wrap_a_name():
    """The tier is the narrowest the rail gets, and it hides the name outright.

    At the tier the label column is ``display: none``, so there is no name to
    wrap and no second line to push the row taller: the row is one fixed
    2.25rem band, which is also what keeps the avatar column aligned down the
    rail. 2.25rem = 36px is comfortably over the 24px hit-target floor.
    """
    css = read_css(SPA_CSS)
    assert declaration(css, f"{TIER} {ROW}", "height") == "2.25rem"
    assert declaration(css, f"{TIER} {ROW}", "min-height") == "2.25rem"
    assert declaration(css, f"{TIER} {LABEL_COL}", "display") == "none"
    assert float(declaration(css, f"{TIER} {ROW}", "height").removesuffix("rem")) >= 1.5, (
        "the tier row is 36px tall; below 1.5rem (24px) its hit target would "
        "fall under the rail a11y floor"
    )


def test_the_pinned_tile_is_no_longer_the_one_surface_that_wraps():
    """SUPERSEDED by #1898 — the tile truncates like the row does now.

    This guard used to pin a deliberate two-line ``-webkit-line-clamp: 2`` on
    the pinned tile: at 5.25rem a single line clipped every name mid-word, and
    the guard existed so a future change could not quietly take that decision
    back. #1898 took it back deliberately, because the constraint that bought
    the clamp (a 4.5rem tile) was relieved by widening the tile in the same
    change that introduced it, while its cost was not: the tile's height is a
    ``min-height`` floor, so a second line grew the tile out of its fixed-width
    grid track. So the tile now uses this row's contract, and the tile-height
    assertions below — the part of this guard that is about rhythm rather than
    about line count — are kept as they were.

    The truncation itself is asserted where it now belongs, in
    ``tests/unit/test_pinned_tile_name_truncation_1898.py``.
    """
    css = read_css(SPA_CSS)
    assert declaration(css, ".os-fav-tile__name", "white-space") == "nowrap", (
        "the pinned tile name is cut with an ellipsis now, on one line, exactly "
        "like this file's own .os-rail-row-name — two rail surfaces must not "
        "truncate differently"
    )
    assert declaration(css, ".os-fav-tile__name", "text-overflow") == "ellipsis"
    assert declaration(css, ".os-fav-tile__name", "overflow") == "hidden"
    assert declaration(css, ".os-fav-tile", "min-height") == "5.25rem"
    assert declaration(css, ".os-fav-tile", "height") is None, (
        "a fixed height would clip the face and the label; the min-height floor "
        "is what keeps the tile a square whatever the name says"
    )

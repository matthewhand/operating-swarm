"""#1898 — the pinned tile's name truncates like the rail row's, in CSS.

The stylesheet half of ``webui/frontend/src/components/__tests__/
PinnedTileNameTruncation1898.test.tsx``, which owns the rendered-DOM half.
jsdom never applies ``index.css``, so nothing in the frontend suite can catch
a stylesheet edit on its own; that is what this file is for. The reads go
through :mod:`helpers.css_rules` rather than a substring needle because
``index.css`` is ~7,100 lines and declares ``text-overflow`` in several
unrelated rules.

What was wrong
--------------
#1880 gave ``.os-rail-row-name`` an ellipsis and explicitly scoped the fix to
the row, leaving ``.os-fav-tile__name`` on a deliberate
``-webkit-line-clamp: 2`` and guarding that decision. The operator reports
pinned tiles still wrapping against the deployed build, so the rail ended up
with two truncation contracts: the same agent reads one line plus ``…`` in the
rows and two lines when pinned.

Why the clamp went, in one paragraph
------------------------------------
The clamp answered a constraint that no longer exists. It was introduced (#934)
at a 4.5rem tile, where a single nowrap line hard-clipped every name past ~5
characters — and in the same change the tile was widened to 5.25rem. The cost
outlived the benefit: ``.os-fav-tile``'s height is a ``min-height`` FLOOR, so a
two-line name grows the tile out of its fixed 5.25rem grid track, the grid
items stretch to match, and the pinned pool stops being a row of squares.
``text-overflow: ellipsis`` puts the cut back in one line and lets the tile be
the square it claims to be.

This SUPERSEDES the #934 clamp decision, and four existing assertions with it —
three here-adjacent in ``tests/unit`` and two in the frontend suite. The
requirement changed; the reasoning is in the PR body, not deleted in a diff.
The tile's other #1071/#1074 guarantees (a square floor, no fixed ``height``,
a 3rem unclipped face) are kept and asserted below, and ``.os-rail-row-name``'s
contract is re-asserted here as well so a shared edit cannot quietly trade one
surface's truncation for the other's.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from helpers.css_rules import declaration, declarations, read_css, rule, rule_bodies

REPO = Path(__file__).resolve().parents[2]
SPA_CSS = REPO / "webui/frontend/src/index.css"

NAME = ".os-fav-tile__name"
TILE = ".os-fav-tile"
ROW_NAME = ".os-rail-row-name"


@pytest.fixture(scope="module")
def css() -> str:
    return read_css(SPA_CSS)


# ── the truncation contract ─────────────────────────────────────────────


def test_the_tile_name_is_cut_with_an_ellipsis_on_one_line(css: str) -> None:
    """The tile truncates exactly the way the row does, for the same reason.

    All three declarations are load-bearing together: ``white-space: nowrap``
    stops the name from taking a second line (which is what grew the tile out
    of its track), ``overflow: hidden`` is the box the cut happens inside, and
    ``text-overflow: ellipsis`` is the only thing that turns the cut into a
    visible ``…``. With ``nowrap`` in place ``text-overflow`` is well-defined;
    without it the initial ``clip`` leaves the operator no sign anything was
    cut — which is the #1880 report, verbatim, on the other surface.
    """
    assert declaration(css, NAME, "white-space") == "nowrap", (
        "the pinned tile name must stay on ONE line; a second line grows the "
        "tile out of its fixed 5.25rem grid track, because .os-fav-tile's "
        "height is a min-height floor"
    )
    assert declaration(css, NAME, "overflow") == "hidden", (
        "text-overflow only renders when the overflow is clipped"
    )
    assert declaration(css, NAME, "text-overflow") == "ellipsis", (
        "a truncated name must end in a visible ellipsis, not a hard clip"
    )


def test_the_tile_name_is_not_a_line_clamp_anymore(css: str) -> None:
    """The superseded #934 contract is gone from every rule that owns the name.

    Read across ALL bodies rather than the first one: a clamp re-added to the
    avatar-only tier rule, or to any future grouped rule, has to fail here too.
    ``display: -webkit-box`` is the thing that matters — it is what replaced
    the element's own ``display``, and it is what a clamp needs to render. The
    name goes back to being a block, exactly like ``.os-rail-row-name``.
    """
    bodies = rule_bodies(css, NAME)
    assert bodies, f"{NAME} is not declared in index.css"
    for body in bodies:
        decls = declarations(body)
        for gone in ("-webkit-line-clamp", "-webkit-box-orient"):
            assert gone not in decls, (
                f"{NAME} still declares {gone}: the two-line clamp it belonged "
                "to is the contract #1898 supersedes — a pinned tile name is "
                "one line plus an ellipsis now"
            )
    assert declaration(css, NAME, "display") != "-webkit-box"
    assert declaration(css, NAME, "display") == "block", (
        "a plain block, matching .os-rail-row-name; `display: -webkit-box` "
        "replaces the element's display box and is only there for the clamp"
    )


def test_nothing_can_paint_past_the_tile_edge(css: str) -> None:
    """The overflow guard #1071 added is gone, and nothing needs it any more.

    ``word-break: break-word`` was there so a long unbroken token would wrap
    INSIDE the two-line clamp instead of painting past the tile edge. With
    ``white-space: nowrap`` there is no wrap for it to break — the property is
    inert — and the overflow it guarded against is prevented instead by the box
    itself: ``max-width: 100%`` keeps the label inside the tile's content box
    and ``overflow: hidden`` clips the line at it. So the property is removed
    rather than left in as dead code a future reader would trust.

    Removing it is only safe BECAUSE ``text-overflow: ellipsis`` is in place,
    which is asserted by :func:`test_the_tile_name_is_cut_with_an_ellipsis_on_one_line`.
    """
    assert declaration(css, NAME, "word-break") is None, (
        "word-break cannot do anything under white-space: nowrap; the cut is "
        "owned by max-width + overflow + text-overflow, and leaving a dead "
        "wrap declaration here invites the next reader to delete the wrong one"
    )
    assert declaration(css, NAME, "max-width") == "100%", (
        "the label is a flex item of the tile; without this its max-content "
        "width would push past the tile's 5.25rem content box"
    )
    assert declaration(css, NAME, "overflow") == "hidden"
    assert declaration(css, NAME, "min-width") == "0", (
        "a flex item's automatic minimum size would otherwise refuse to shrink "
        "below the name's intrinsic width"
    )


def test_the_name_is_not_wrapped_or_faded_by_any_other_rule(css: str) -> None:
    """No other block re-introduces a wrap or a mask under the ellipsis.

    The mask case is #1880's, on the tile: a fade painted over the ``…`` reads
    as a smudge, and a fade under it is the exact bug #1880 fixed on the row.
    A wrap case is worse — it is the bug this issue is about.

    Read through :func:`declarations` rather than as a body substring, because
    the rule's own comment explains what it retired and names the properties;
    a needle cannot tell a declaration from the prose describing it.
    """
    for body in rule_bodies(css, NAME):
        decls = declarations(body)
        assert "mask-image" not in decls, (
            f"{NAME} still fades its tail with a mask: the characters are "
            "painted transparent rather than dropped, and the fade paints over "
            "the ellipsis glyph"
        )
        for prop, banned in (
            ("white-space", ("normal", "pre-wrap", "pre-line", "break-spaces")),
            ("word-break", ("break-word", "break-all")),
            ("overflow-wrap", ("anywhere", "break-word")),
        ):
            assert decls.get(prop) not in banned, (
                f"{NAME} declares {prop}: {decls.get(prop)} in a body that must "
                "be the one-line cut; a second such body silently re-wraps the "
                "name and grows the tile back out of its track"
            )
        assert decls.get("text-overflow") != "clip"


# ── the tile stays a square, and the face stays whole ───────────────────


def test_the_tile_is_still_a_five_and_a_quarter_rem_square(css: str) -> None:
    """The constraint the clamp was bending over: the square must survive.

    Width is fixed, height is a FLOOR, and there is no ``height``. That is what
    keeps a single-line label from changing the tile's geometry at all — the
    tile is as tall as its minimum, and its minimum is the square.
    """
    assert declaration(css, TILE, "width") == "5.25rem"
    assert declaration(css, TILE, "min-height") == "5.25rem"
    assert declaration(css, TILE, "height") is None, (
        "a fixed height would clip the face and the label; the min-height floor "
        "is what lets the tile be a square without hard-clipping anything"
    )


def _rem(value: str) -> float:
    assert value.endswith("rem"), f"{value!r} is not a rem length"
    return float(value.removesuffix("rem"))


def _padding_block(css: str, selector: str) -> float:
    """Top + bottom padding, longhands or shorthand.

    The tile states ``padding: 0.45rem 0.3rem 0.4rem``, so the budget has to
    read the shorthand — and read it by the box model, not by summing four
    tokens: 1 value is all-round, 2 is vertical/horizontal, 3 and 4 are
    top/right/bottom/left.
    """
    decls = declarations(rule(css, selector))
    if "padding-top" in decls:
        return _rem(decls["padding-top"]) + _rem(decls["padding-bottom"])
    parts = decls["padding"].split()
    assert 1 <= len(parts) <= 4, f"unreadable padding shorthand: {parts!r}"
    if len(parts) == 1:
        return 2 * _rem(parts[0])
    if len(parts) == 2:
        return 2 * _rem(parts[0])
    return _rem(parts[0]) + _rem(parts[2])


def test_the_face_and_one_label_line_fit_inside_the_square(css: str) -> None:
    """The vertical budget, arithmetic — the face is never clipped.

    The tile is a column: face + gap + label + block padding, and the square is
    the floor on the sum. A 3rem face plus a single 0.7rem/1.2 label line is
    4.99rem inside a 5.25rem square, with 0.26rem to spare.

    This is the measurable form of "keep the face unclipped and nothing
    crossing the tile edge". It fails if the label goes back to two lines
    (+0.84rem, which is what the clamp cost) or if the face is shrunk, and it
    costs nothing to keep honest.
    """
    face = _rem(declaration(css, f"{TILE} .os-agent-avatar--lg", "height"))
    gap = _rem(declaration(css, TILE, "gap"))
    label = _rem(declaration(css, NAME, "font-size")) * float(
        declaration(css, NAME, "line-height")
    )
    padding = _padding_block(css, TILE)
    floor = _rem(declaration(css, TILE, "min-height"))
    assert face + gap + label + padding <= floor, (
        f"face {face} + gap {gap} + one label line {label:.2f} + padding "
        f"{padding} = {face + gap + label + padding:.2f}rem overruns the "
        f"{floor}rem square; the face is clipped or the tile grows out of its "
        "grid track"
    )


# ── the row contract must not regress ───────────────────────────────────


def test_the_row_name_keeps_its_ellipsis(css: str) -> None:
    """#1880's fix, re-asserted from the file that supersedes part of its guard.

    This change edits the same stylesheet region as #1880's, and supersedes a
    guard in its test. The row's own contract is therefore asserted HERE rather
    than assumed: same three declarations, no mask, and no wrap anywhere in the
    row's cascade.
    """
    assert declaration(css, ROW_NAME, "white-space") == "nowrap"
    assert declaration(css, ROW_NAME, "overflow") == "hidden"
    assert declaration(css, ROW_NAME, "text-overflow") == "ellipsis"
    assert declaration(css, ROW_NAME, "min-width") == "0"
    for body in rule_bodies(css, ROW_NAME):
        decls = declarations(body)
        assert "mask-image" not in decls, (
            "the row's tail is cut with an ellipsis, not faded — the mask is "
            "what #1880 removed"
        )
        for prop, banned in (
            ("word-break", ("break-word", "break-all")),
            ("overflow-wrap", ("anywhere", "break-word")),
            ("white-space", ("normal", "pre-wrap", "pre-line")),
        ):
            assert decls.get(prop) not in banned, (
                f"{ROW_NAME} declares {prop}: {decls.get(prop)}: on the row "
                "that is the wrap the truncation is supposed to prevent"
            )


def test_the_two_surfaces_now_say_the_same_thing(css: str) -> None:
    """Pinned and unpinned agree, which is the issue's acceptance criterion.

    Same mechanism, same box, same cut — asserted as the three properties the
    cut actually needs, on both surfaces, so the two cannot drift apart again
    one declaration at a time.
    """
    for selector in (ROW_NAME, NAME):
        assert declaration(css, selector, "white-space") == "nowrap", selector
        assert declaration(css, selector, "overflow") == "hidden", selector
        assert declaration(css, selector, "text-overflow") == "ellipsis", selector

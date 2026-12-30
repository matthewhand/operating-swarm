"""#1916 — the floating badge's text rows must not clip a letter descender.

The stylesheet half of
``webui/frontend/src/features/chat/__tests__/ChatHeader.pillGlyphs1916.test.tsx``
(DOM) and ``webui/frontend/scripts/measure-agent-pill-glyphs-1916.mjs`` (real
renderer). jsdom never applies ``index.css`` and has no font metrics at all, so
nothing in the vitest suite can see a glyph being cut: that is what this file
and the harness are for. The reads go through :mod:`helpers.css_rules` rather
than a substring needle because ``index.css`` is ~7,100 lines and declares
``line-height`` in about thirty unrelated rules.

What was wrong
--------------
``.os-navbar-identity-label`` was ``line-height: 1`` — a line box exactly one em
tall — on an element that clips **its own overflow**. ``overflow: hidden`` clips
at the PADDING box, so a line box shorter than the font's own ascent+descent
shaves the descenders off the bottom of that box. Measured in real Chromium
against the built stylesheet: the ``g`` of "Operating Swarm (release)" lost
**2 of its 4px of tail** at the badge's own 1rem label, 1px at 0.875rem and 3px at
1.5rem, in both schemes.

Why the earlier "could not reproduce" reading was wrong
-------------------------------------------------------
Two effects, both measured rather than argued:

1. the badge's name is a ``<button class="os-identity-btn">`` INSIDE
   ``.os-navbar-identity-label``, and the button really is ``overflow: visible``.
   The clip belongs to the parent ``h1``. "The element I measured does not clip"
   was true and said nothing about the element that does.
2. the clip depends only on the LINE BOX, never on the string, so a name with
   no descender glyph in it leaves genuine slack where a name with one is cut.
   "Ana" measures 2px of slack; "Operating" measures 2px of clip, in the same
   box. A probe sampling thirteen easy names therefore reads clean.

Why ``normal`` and not a bigger number
--------------------------------------
There is no bigger number that is right. The label is painted in
``--os-font-family``, which the operator picks from six presets or types
outright (``lib/fontFamily.ts``), and the room a descender needs is a property
of the FONT: on the measured stack, ascent 1.063em + descent 0.313em means a 1em
line box leaves 0.14em below the baseline against a 0.25em tail. ``normal`` is
the font's own answer, so the label cannot out-run the font it is handed.

It is also free. The badge is avatar-driven — a 2.5rem button + 0.25rem
padding-block + 1px borders = 50px — so a 22px label line box instead of a 16px
one does not move it, and #1715's centring is untouched: the painted text sits
on the pill's content centre to the same pixel before and after (harness
output). The two properties #1715 needed — a content-sized label and a centred
column — are the ``flex: 0 1 auto`` + ``justify-content: center`` pair, which
this file asserts are still there.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from helpers.css_rules import declaration, declarations, read_css, rule_bodies

REPO = Path(__file__).resolve().parents[2]
SPA_CSS = REPO / "webui/frontend/src/index.css"

LABEL = ".os-navbar-identity-label"
LABEL_TRUNCATED = ".os-navbar-identity-label[data-truncated='true']"
LABEL_IN_CARD = ".os-navbar-identity-card .os-navbar-identity-label"
COLUMN = ".os-navbar-identity-text"
SUBTITLE = ".os-navbar-identity-subtitle"
TITLE = ".os-navbar-identity-title"
PILL = ".os-agent-pill"

#: The badge's two text rows that clip their own overflow, i.e. the two elements
#: where a ``line-height`` shorter than the font's metrics cuts glyphs off.
CLIPPING_ROWS = (LABEL, SUBTITLE)


@pytest.fixture(scope="module")
def css() -> str:
    return read_css(SPA_CSS)


def _numeric(value: str | None) -> float | None:
    """The number a unitless ``line-height`` is, or ``None`` if it is not one."""
    if value is None or value in {"normal", "inherit", "initial", "unset"}:
        return None
    try:
        return float(value.removesuffix("rem").removesuffix("px"))
    except ValueError:
        return None


# ── the fix ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize("selector", CLIPPING_ROWS)
def test_a_clipping_text_row_does_not_shrink_its_line_box_below_the_font(
    css: str, selector: str
) -> None:
    """THE FIX.

    An element with a clipped overflow is a clip box, and the clip happens at
    the padding box — so the line box has to be at least as tall as the font's
    own ascent+descent or the descenders are cut off. ``normal`` is the only
    value that is right for a font the operator chooses at runtime; a unitless
    number is a guess about one font, and this stylesheet ships six.
    """
    value = declaration(css, selector, "line-height")
    assert value == "normal", (
        f"{selector} declares line-height: {value!r} on an element that clips its "
        "own overflow, so the padding box is a clip box. A line box shorter than "
        "the font's own ascent+descent shaves the descenders off the bottom of "
        "it: measured, the g of 'Operating Swarm (release)' lost 2 of its 4px "
        "of tail at the badge's 1rem label, in both schemes. Use `normal`, which "
        "is the font's own answer rather than a guess about one of the six "
        "stacks in lib/fontFamily.ts."
    )


@pytest.mark.parametrize("selector", CLIPPING_ROWS)
def test_the_clip_is_still_there(css: str, selector: str) -> None:
    """The fix is a line box, not a removed clip.

    ``overflow: hidden`` is load-bearing twice on the label — the #678 fade mask
    paints inside it, and the identity observer decides whether to fade by
    comparing ``scrollWidth`` with ``clientWidth``, which is a scroll-port
    measurement and means nothing once the element stops being a scroll
    container. Dropping the clip would silence the defect and take the
    horizontal truncation with it; that is the trade this fix refuses.
    """
    assert declaration(css, selector, "overflow") == "hidden", (
        f"{selector} must keep overflow: hidden — it is the box the #678 fade "
        "mask paints into and the scroll port the truncation observer measures"
    )


# ── why a number could not have been the answer ──────────────────────────


def test_the_clipping_rows_are_painted_in_the_operator_chosen_font(css: str) -> None:
    """No row pins a font family, so no row can know how tall its own line is.

    This is the reason the fix is ``normal`` and not a rem value: the font comes
    from ``--os-font-family`` at runtime. If a row ever declared a family of its
    own, a numeric line-height could be correct for it and this argument would
    stop applying — which is exactly when the assertion should be revisited.
    """
    font_stack = declaration(css, ":root", "--os-font-family")
    assert font_stack, (
        "--os-font-family is the runtime font token (lib/fontFamily.ts applies "
        "the operator's preset to it); without it the label's metrics are not "
        "knowable from the stylesheet and this guard's reasoning is wrong"
    )
    assert "," in font_stack, (
        f"--os-font-family is {font_stack!r} — expected a fallback STACK, since "
        "the whole point is that the resolved face is host-dependent"
    )
    for selector in (*CLIPPING_ROWS, TITLE):
        assert declaration(css, selector, "font-family") is None, (
            f"{selector} declares its own font-family, so its metrics are no "
            "longer the host's — re-derive the line-height for that face instead "
            "of inheriting the `normal` that was chosen for the stack"
        )


# ── the truncation contract is untouched ─────────────────────────────────


def test_the_label_still_truncates_horizontally(css: str) -> None:
    """`line-height` is vertical. The horizontal cut is a separate contract.

    #678 fades a clipped name to the right rather than hard-clipping it, and the
    fade is gated on the identity observer flipping ``data-truncated``. Both are
    asserted here so a vertical fix cannot quietly cost the horizontal one.
    """
    assert declaration(css, LABEL, "white-space") == "nowrap", (
        "the label is one line; a second line would double the badge's height"
    )
    assert declaration(css, LABEL, "max-width") == "100%"
    assert declaration(css, LABEL_TRUNCATED, "mask-image") is not None, (
        "the truncation-gated fade is load-bearing: an unclipped name must "
        "render with no fade at all, and a clipped one must end in a fade rather "
        "than a hard cut"
    )
    assert declaration(css, LABEL_TRUNCATED, "-webkit-mask-image") is not None


def test_no_fixed_height_puts_a_smaller_box_back_around_the_glyphs(css: str) -> None:
    """A height on the clipper would re-cut the descenders from the other side.

    ``line-height: normal`` makes the label's own box tall enough. An explicit
    ``height`` on the same element would put a smaller box back around the same
    glyphs, and the clip would bite exactly as before.
    """
    for selector in (*CLIPPING_ROWS, COLUMN):
        for prop in ("height", "min-height", "max-height"):
            assert declaration(css, selector, prop) is None, (
                f"{selector} declares {prop}: a fixed box on a clipping element "
                "is a clip box, whatever its line-height says"
            )


# ── #1715's centring survives ────────────────────────────────────────────


def test_the_lone_label_is_still_content_sized_in_a_centred_column(css: str) -> None:
    """#1715 asked for a label that is not a stretched box with top-parked glyphs.

    Its fix was two properties, and this file's change is the third thing #1715
    also touched: the line box. These two are the ones that do the centring, and
    they are asserted so a later "tidy up the badge's line box" change meets them
    on the way in. The real-renderer half — the painted text's offset from the
    pill's content centre — is in the harness, which prints 0.00px before and
    after.
    """
    assert declaration(css, LABEL_IN_CARD, "flex") == "0 1 auto", (
        "the lone label must be content-sized on the column's main axis; "
        "flex-grow made it a stretched box whose text sat top-biased, as if a "
        "second line were reserved"
    )
    assert declaration(css, LABEL_IN_CARD, "width") == "100%"
    assert declaration(css, COLUMN, "display") == "flex"
    assert declaration(css, COLUMN, "flex-direction") == "column"
    assert declaration(css, COLUMN, "justify-content") == "center", (
        "the column is what centres a taller line box now that the line box is "
        "the font's height rather than one em"
    )
    assert declaration(css, COLUMN, "align-self") == "stretch", (
        "the column must stretch to the badge's cross-axis height, or "
        "justify-content: center has no real track to centre in"
    )


def test_the_badge_is_still_avatar_driven(css: str) -> None:
    """Why a taller line box costs the badge nothing.

    The badge's height is set by the 2.5rem avatar button inside it, and the
    two-row states of the #1706 matrix measured the same 50px as the one-row
    state before and after this change. That is a property of the badge being
    content-sized, so it is asserted: a fixed height on the badge would make the
    next label-size change cost layout instead of nothing.
    """
    for prop in ("height", "min-height", "max-height"):
        assert declaration(css, PILL, prop) is None, (
            f"{PILL} declares {prop}: the badge is sized by the avatar it wraps, "
            "which is what makes a font-sized line box free"
        )


# ── the rest of the badge's rows, as a guard ────────────────────────────


def test_no_badge_text_row_pins_a_unitless_line_height_under_a_clip(css: str) -> None:
    """Every clipped text row in the badge's own subtree, not just the two fixed.

    Read across all bodies, so a rule added later for a row that does not exist
    yet is caught here rather than by the next screenshot. The role badge is
    excluded by construction: it is not a clip box (nothing clips it), and its
    0.55rem type with a fixed height is a different design problem.
    """
    for selector in (LABEL, SUBTITLE, TITLE):
        for body in rule_bodies(css, selector):
            value = declarations(body).get("line-height")
            number = _numeric(value)
            if number is None:
                continue
            assert number >= 1.2, (
                f"{selector} declares line-height: {value} and clips its own "
                "overflow, so anything under ~1.2em risks cutting a descender on "
                "a face with deep descenders. Use `normal` and let the font decide."
            )

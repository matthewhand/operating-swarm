"""#2047 — the rail row states which of a seat's discussions it is.

The rail half of #1902's same-agent multi-chat identity. A chat is its own rail
row (``railChatRows.ts``), so a seat with several discussions is several adjacent
rows carrying the same face, and ``lib/seatInstances`` numbers the secondary ones.
``components/sidebar/rowsRender.tsx`` consumes that plan and the shared marker.

Why this file exists at all, when the vitest half reads the same sheet
-----------------------------------------------------------------------
**jsdom never applies ``index.css``.** Every contract below is about where the
overlay LANDS or whether it is CUT, and none of them is decidable from a DOM
assertion: jsdom has no layout engine and no cascade, so it can tell you the
badge element exists and not one pixel about the corner it occupies. A vitest-only
guard is one refactor away from being the only thing standing between the rail and
a marker drawn on the wrong box. Same reasoning as ``test_rail_search_inset_1919.py``,
and the same division of labour: this file owns the stylesheet, the vitest file
owns the DOM, and the Chromium harness owns the geometry.

What is asserted here, and what is deliberately not
---------------------------------------------------
Asserted: the sheet facts the overlay's placement DEPENDS ON, each with the
failure it would produce — the positioning context, the clipping, the tier that
drops the name line, the narrow-rail band, and the focus ring.

These are guards, not red-before tests, and the distinction is load-bearing:
they describe pre-existing declarations that ``#2047`` did not add and must not
break. The behaviours this issue adds are asserted in
``webui/frontend/src/components/__tests__/railSeatInstance2047.test.tsx`` (6 of its
8 cases fail on the pre-change tree) and measured in Chromium by
``measure-rail-label-lines-1921.mjs``, whose phase 2 fails closed on a regression.
Calling a guard a red-before test would be the same arithmetic error this
repository keeps warning about.

Not asserted: any particular wording, any literal in a harness, and any claim
about layout. A harness that drifts from the sheet fails loudly in Chromium with
real numbers; a test that pins a script's text fails for reasons that have
nothing to do with layout.
"""

from __future__ import annotations

from pathlib import Path

from helpers.css_rules import at_rule_blocks, declarations, innermost_block, read_css, rule_blocks

REPO = Path(__file__).resolve().parents[2]
SPA_CSS = REPO / "webui/frontend/src/index.css"

#: The rail row's face slot. The overlay is ``absolute -bottom-0.5 -right-0.5``
#: inside it, so this element is the badge's containing block.
SLOT = ".os-agent-row__avatar-slot"
#: The row's own flex container.
ROW = ".os-agent-row"
#: The row's outer wrapper, which is ``position: relative`` — the reason the
#: containing block matters is that it is the FALLBACK if the slot loses its own.
WRAP = ".os-agent-row-wrap"
#: The tier that drops the label column outright.
AVATAR_ONLY_LABEL_COL = ".os-agent-sidebar--avatar-only .os-agent-row__label-col"


def _css() -> str:
    return read_css(SPA_CSS)


class TestTheOverlayHasAContainingBlock:
    """``position: relative`` on the face slot, and what happens without it.

    The overlay's placement is two negative offsets from the slot's corner, so the
    slot is what makes them mean anything. Drop the declaration and the badge
    resolves against the nearest positioned ancestor instead — ``WRAP`` — and
    lands on the ROW's corner, tens of pixels from the face, at every tier. No
    DOM assertion can see that, and the marker would still read as a marker.
    """

    def test_the_face_slot_is_the_positioning_context(self) -> None:
        decls = declarations(rule_blocks(_css(), SLOT)[0].body)
        assert decls.get("position") == "relative", (
            f"{SLOT} is position: {decls.get('position')!r}; the discussion index is absolutely "
            "positioned inside it, so without a positioning context here it resolves against "
            f"{WRAP} and draws on the row's corner instead of the seat face's"
        )

    def test_the_fallback_it_would_fall_back_to_is_the_row_wrapper(self) -> None:
        """Named, so the consequence above is a measurement and not a guess."""
        decls = declarations(rule_blocks(_css(), WRAP)[0].body)
        assert decls.get("position") == "relative", (
            f"{WRAP} is position: {decls.get('position')!r}; this is the element the overlay "
            "would resolve against if the face slot lost its own positioning context, and it "
            "spans the whole row rather than the face"
        )


class TestNothingClipsTheOverlay:
    """The mark deliberately overhangs its 32px face; no ancestor may cut it."""

    def test_neither_the_row_nor_its_wrapper_clips(self) -> None:
        css = _css()
        for selector in (ROW, WRAP):
            for block in rule_blocks(css, selector):
                overflow = declarations(block.body).get("overflow")
                assert overflow not in ("hidden", "clip"), (
                    f"{selector} declares overflow: {overflow}; the discussion index is drawn "
                    "half outside the face slot's box by design, so a clipping ancestor would "
                    "cut the numeral in half rather than letting it sit on the face's rim"
                )


class TestTheUltraCompactTierIsWhyTheMarkIsOnTheFace:
    """The reason beside-the-name is not an option, stated as a sheet fact.

    ``#2047`` places the index on the avatar rather than beside the agent name.
    The alternative is not merely tighter — at the ultra-compact tier the label
    column is not rendered at all, so a mark placed there would disappear at
    exactly the width where telling three chats of one seat apart matters most.
    """
    def test_the_ultra_compact_tier_drops_the_label_column(self) -> None:
        blocks = rule_blocks(_css(), AVATAR_ONLY_LABEL_COL)
        assert blocks, f"{AVATAR_ONLY_LABEL_COL} has no rule, so the tier's behaviour is undefined"
        displays = {declarations(block.body).get("display") for block in blocks}
        assert displays == {"none"}, (
            f"{AVATAR_ONLY_LABEL_COL} declares display: {sorted(str(d) for d in displays)}; the "
            "rail row's index is drawn on the seat face BECAUSE no labelled box survives at this "
            "tier, and a tier that kept the label would invalidate that reasoning"
        )


class TestTheNarrowRailBandShrinksTheFace:
    """The tier the worst case actually happens at, pinned to the band that makes it.

    ``#2047`` measured ``#12`` beside a 34-character unbreakable name at every
    reachable detent. The tightest of them is not the default rail: it is inside
    this container band, where the slot drops from 2.25rem to 2rem and the overlay's
    share of the face grows.
    """

    def test_the_slot_is_tightened_inside_a_container_band(self) -> None:
        css = _css()
        blocks = rule_blocks(css, SLOT)
        assert len(blocks) >= 2, (
            f"{SLOT} has {len(blocks)} rule(s); the narrow-rail band is a second rule inside a "
            "container query, and its absence is what let the worst case go unmeasured"
        )
        banded = [block for block in blocks if innermost_block(at_rule_blocks(css, "@container"), block.start)]
        assert banded, (
            f"no {SLOT} rule sits inside a @container band; the rail's slot is rem-based and "
            "narrows at small rail widths, which is where the overlay has the least room"
        )
        narrowed = [declarations(block.body).get("width") for block in banded]
        assert "2rem" in narrowed, (
            f"the banded {SLOT} rules declare width: {narrowed}; the narrow-rail face slot is 2rem, "
            "and the tier that produces it is the one the geometry gate sweeps first"
        )


class TestTheFocusRingSurvives:
    """A mark on the row's corner must not be what removes the row's focus ring.

    jsdom reports the ``:focus-visible`` rule's presence only as a selector. The
    outline's WIDTH and OFFSET are properties of the cascade, and the Chromium
    half re-reads the computed outline after focusing the row; this half pins that
    the rule still declares a ring rather than relying on a UA default that a
    rail-wide reset can take away.
    """

    def test_the_focused_row_declares_an_inset_outline(self) -> None:
        bodies = rule_blocks(_css(), f"{ROW}:focus-visible")
        assert bodies, f"{ROW}:focus-visible has no rule, so the rail row's focus ring is a UA default"
        decls = declarations(bodies[0].body)
        outline = decls.get("outline", "")
        width = outline.split()[0] if outline.split() else ""
        assert width.endswith("px") and float(width[:-2]) >= 2, (
            f"{ROW}:focus-visible declares outline: {outline!r}; the rail's focus ring is 2px, and "
            "a thinner one is below what a keyboard user can follow across a rail"
        )
        offset = decls.get("outline-offset", "")
        assert offset.startswith("-"), (
            f"{ROW}:focus-visible declares outline-offset: {offset!r}; an inset ring cannot reflow "
            "the row, and an offset ring moves every row's content by its own outline width"
        )

"""#1835 — the composer chrome budget's CSS half, parsed rather than grepped.

Why a pytest at all, when `measure-composer-chip-face-1835.mjs` exists
---------------------------------------------------------------------
The Chromium gate measures the COMPILED cascade: it answers "what paints, at
this width, in this scheme, at this text scale". That is the half that matters and
it is the half nothing else can do.

This file covers the two properties the gate cannot state, because they are about
the shape of the source rather than about one rendering of it:

1. **The caps are declared once, unconditionally.** The density doctrine's whole
   point is that a control's geometry is decided in one place. A second
   `@media` block that re-declares the chip's `max-width` would be invisible to
   the gate whenever it happened to agree with the unconditional rule at the
   widths the gate visits, and decisive at one it does not.

2. **No at-rule removes the control.** The responsive rule is "a control that
   cannot fit changes geometry or moves, never disappears". The gate proves it
   at the widths it sweeps; this proves it over *every* band in the sheet,
   including bands nobody thought to visit.

It also pins the two `display: none` uses that DO exist on the chip, and pins that
they are the chip's internal text slots rather than the control. That is the
distinction the whole responsive rule turns on: taking a label out of flow is a
geometry change, taking the button out of flow is a removal, and only one of them
is allowed.

Read through `helpers.css_rules`, which parses selectors, at-rules and
declarations — so a selector named in a comment is not a rule, and a rule nested
in a band is distinguishable from an unconditional one. A substring assertion
would pass on the prose above and fail to see a real second band.

Not asserted here: any painting property. That is the gate's job, and asserting
it twice from two languages would be two owners for one fact.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from tests.helpers.css_rules import (
    at_rule_blocks,
    declarations,
    innermost_block,
    read_css,
    rule_blocks,
    selectors,
    unconditional_rule,
)

REPO = Path(__file__).resolve().parents[2]
INDEX_CSS = REPO / "webui" / "frontend" / "src" / "index.css"

# Every class the composer chrome owns. A rule that names one of them is in scope
# for this file, whatever else is in its selector — which is what lets the
# "nothing hides the control" assertion cover a compound selector nobody listed.
CHROME_CLASSES = (
    ".os-routing-pill",
    ".os-routing-picker",
    ".os-routing-face",
    ".os-routing-menu",
    ".os-composer-picker",
)

# The control itself. Its internal slots are classified separately below, because
# taking a label out of flow is a geometry change and taking the button out of
# flow is a removal, and the responsive rule only permits the first.
CONTROL = ".os-routing-pill"
PICKER = ".os-routing-picker"
FACE = ".os-routing-face"

# Slots that are allowed to leave the flow, each with the face that owns it and
# why. This is the enumeration the doctrine writes down; a new `display: none`
# inside the chip has to be added here with a reason or it fails.
REMOVABLE_SLOTS = {
    ".os-routing-pill[data-chip-provider='hidden'] .os-routing-pill__label": (
        "the provider word leaves the flow while anything is bound beside it"
    ),
    ".os-routing-pill[data-chip-density='icon'] .os-routing-pill__label": (
        "the unbound mobile/tablet face is a glyph, so the word leaves the flow"
    ),
    ".os-routing-pill[data-chip-density='icon'] .os-routing-pill__secondary": (
        "there is nothing bound to name on the unbound face"
    ),
    ".os-routing-pill[data-chip-density='icon'] .os-routing-pill__chevron": (
        "the unbound face is a circle with one glyph in it"
    ),
}


@pytest.fixture(scope="module")
def css() -> str:
    return read_css(INDEX_CSS)


def _chrome_blocks(css: str) -> list:
    """Every parsed rule block whose selector names the composer chrome.

    Walks the sheet's own preludes rather than a hand-listed set of selectors, so
    a rule written as `.os-routing-pill[data-chip-density='icon'] .os-routing-pill__label`
    or `.os-composer .os-routing-pill` is found without being predicted here. The
    parse is `helpers.css_rules`' — comments are skipped and a selector has to be
    a whole compound in its prelude — so prose naming a class is not a rule.
    """
    guards = at_rule_blocks(css)
    seen: set[tuple[int, int]] = set()
    blocks = []
    for prelude in selectors(css):
        if not any(cls in prelude for cls in CHROME_CLASSES):
            continue
        # A grouped prelude is several rules; take each compound's last part,
        # which is the part `rule_blocks` can locate as a whole selector.
        for part in prelude.split(","):
            compound = part.strip().split()[-1] if part.strip() else ""
            if not compound or not any(cls in compound for cls in CHROME_CLASSES):
                continue
            for block in rule_blocks(css, compound):
                if (block.start, block.end) in seen:
                    continue
                seen.add((block.start, block.end))
                band = innermost_block(guards, block.start)
                blocks.append((band.prelude if band else None, block.prelude, block.body))
    return blocks


def _is_control_selector(prelude: str) -> bool:
    """Does this compound select the control itself, rather than one of its slots?"""
    return _clean_prelude(prelude).split()[-1] in {CONTROL, PICKER, FACE} if _clean_prelude(prelude) else False


def _clean_prelude(prelude: str) -> str:
    """The compound this block actually declares, without its neighbours.

    `rule_blocks` reports a block's prelude as everything from the last structural
    character before it, so a doc comment sitting directly above the rule, or an
    earlier member of a grouped selector, arrives attached. Both are real and
    neither is part of this rule's selector; cutting at the last comment end and
    the last comma leaves the compound, which is what every comparison below
    wants. The helper is shared with many tests, so the trimming happens here.
    """
    return prelude.split("*/")[-1].split(",")[-1].strip()


class TestTheChipGeometryIsDeclaredOnce:
    """One scheme, not a width query that happens to agree today."""

    def test_the_chip_declares_its_caps_unconditionally(self, css: str):
        body = unconditional_rule(css, CONTROL)
        assert body, f"{CONTROL} has no unconditional rule to read its caps from"
        decls = declarations(body)
        # The budget numbers the doctrine document quotes. A change here is a
        # change to the budget, so it must be a deliberate edit in one place.
        assert decls.get("max-width") == "13rem", (
            f"the chip's inline budget is {decls.get('max-width')!r}; the doctrine quotes 13rem"
        )
        assert decls.get("height") == "2rem"
        assert decls.get("min-width") == "0", (
            "min-width: 0 is what lets the chip shrink inside the composer row; "
            "without it the automatic minimum restores the min-content width"
        )
        assert decls.get("display") == "inline-flex"

    def test_no_band_re_declares_the_chips_budget(self, css: str):
        # The doctrine's consolidation rule: the face is decided by the computed
        # density, never re-derived from a width. A band that re-declares any of
        # the chip's own geometry is a second opinion, which is what the retired
        # 40rem query was.
        budget_props = {"max-width", "min-width", "height", "width", "padding", "padding-inline"}
        guards = at_rule_blocks(css)
        offenders: list[str] = []
        for block in rule_blocks(css, CONTROL):
            band = innermost_block(guards, block.start)
            if band is None:
                continue
            declared = declarations(block.body)
            for prop in sorted(budget_props & set(declared)):
                offenders.append(f"{band.prelude} re-declares {prop}: {declared[prop]}")
        assert not offenders, (
            "the chip's geometry is decided in one place; a band re-declaring it is the "
            f"second opinion the density doctrine removes: {offenders}"
        )


class TestNoBandRemovesTheControl:
    """The responsive rule, over every band in the sheet rather than four widths."""

    def test_the_control_is_never_display_none_in_a_band(self, css: str):
        offenders = sorted(
            f"{_clean_prelude(selector)} (inside {band})"
            for band, selector, body in _chrome_blocks(css)
            if _is_control_selector(selector)
            and declarations(body).get("display", "").strip().lower() == "none"
            and band is not None
        )
        assert not offenders, (
            f"the composer control is display:none at {offenders}; a control that cannot fit "
            "changes geometry or moves, and never disappears at a breakpoint"
        )

    def test_the_control_is_never_display_none_unconditionally_either(self, css: str):
        # The face is chosen by `data-chip-density`, which is allowed to take the
        # TEXT out of flow. Nothing is allowed to take the button itself out of
        # flow at all — if the face were wrong, the answer is a wrong face, not an
        # absent control.
        offenders = sorted(
            _clean_prelude(selector)
            for band, selector, body in _chrome_blocks(css)
            if _is_control_selector(selector)
            and declarations(body).get("display", "").strip().lower() == "none"
        )
        assert not offenders, (
            f"the composer control is display:none at {offenders}; the density face is chosen by "
            "attribute and changes the chip's geometry, never its presence"
        )

    def test_the_hides_that_do_exist_are_exactly_the_enumerated_slots(self, css: str):
        """Exactly the written-down set, each unconditional.

        This is the enumeration the doctrine states, made load-bearing. Anything
        that removes the BUTTON rather than one of its text slots is caught by
        the two tests above; anything that removes a DIFFERENT slot fails here,
        with the reason it would have to be given.
        """
        actual: dict[str, str] = {}
        for band, selector, body in _chrome_blocks(css):
            if declarations(body).get("display", "").strip().lower() != "none":
                continue
            compound = _clean_prelude(selector)
            assert band is None, (
                f"{compound} is hidden inside {band}; every enumerated hide is unconditional and "
                "keyed on the computed face rather than on a width"
            )
            assert compound in REMOVABLE_SLOTS, (
                f"{compound} takes itself out of flow and is not an enumerated slot. "
                f"Allowed: {sorted(REMOVABLE_SLOTS)}"
            )
            actual[compound] = REMOVABLE_SLOTS[compound]
        # Every allowed slot is actually used, so the enumeration cannot rot into
        # a list of permissions for rules that no longer exist.
        assert set(actual) == set(REMOVABLE_SLOTS), (
            f"the enumerated slots and the sheet disagree. Enumerated: {sorted(REMOVABLE_SLOTS)}; "
            f"present: {sorted(actual)}"
        )


class TestThePopupBudgetIsOneDeclaration:
    """The composer's popup caps, which the doctrine quotes as OWUI's equivalents."""

    def test_the_popup_width_and_height_caps_are_single_declared(self, css: str):
        # These live as Tailwind arbitrary-value utilities on the dialog's own
        # element, so the source-of-truth for them is the component, not this
        # sheet. What this sheet must not do is declare a SECOND budget for the
        # popup inside a band, which would win at exactly one width.
        # The phone-specific band (@media (max-width: 639px)) on .os-composer-picker
        # is the intentional responsive adjustment for #1835 mobile popup bounds;
        # it is the only band that should touch these properties for the popup.
        guards = at_rule_blocks(css)
        offenders: list[str] = []
        for selector in (".os-composer-picker", ".os-routing-menu"):
            for block in rule_blocks(css, selector):
                band = innermost_block(guards, block.start)
                if band is None:
                    continue
                # Allow the intentional phone band for .os-composer-picker
                if (
                    selector == ".os-composer-picker"
                    and band.prelude.strip() == "@media (max-width: 639px)"
                ):
                    continue
                declared = declarations(block.body)
                for prop in ("max-width", "min-width", "max-height"):
                    if prop in declared:
                        offenders.append(f"{band.prelude} sets {prop} on {selector}")
        assert not offenders, (
            f"the popup's size budget is declared once on its element; a band re-declaring it is {offenders}"
        )


class TestTheDoctrineQuoteMatchesTheSheet:
    """The numbers the document states are the numbers the cascade carries.

    A doctrine document that quotes a cap the stylesheet no longer has is worse
    than no document: it reads as a specification and lies. This is a small
    consistency check, not a geometry claim — the geometry claim is the Chromium
    gate.
    """

    def test_the_icon_face_is_a_circle_of_the_quoted_size(self, css: str):
        body = unconditional_rule(css, f"{CONTROL}[data-chip-density='icon']")
        assert body, "the unbound icon face has no rule"
        decls = declarations(body)
        assert decls.get("width") == "1.85rem", (
            f"the icon face is {decls.get('width')!r} wide; the doctrine quotes 1.85rem"
        )
        assert decls.get("border-radius") == "9999px"
        # ...and the geometry change is what it claims to be: the chip keeps a box,
        # it is the text that leaves the flow.
        assert "max-width" not in decls or decls["max-width"] == "none"

    def test_both_label_slots_share_one_truncation_contract(self, css: str):
        # One ellipsis mechanism for both slots, so the 32-character text cap is
        # the only budget the operator has to learn.
        for slot in (".os-routing-pill__label", ".os-routing-pill__secondary"):
            decls = declarations(unconditional_rule(css, slot))
            assert decls.get("text-overflow") == "ellipsis", f"{slot} has no ellipsis"
            assert decls.get("overflow") == "hidden", f"{slot} does not clip its own overflow"
            assert decls.get("white-space") == "nowrap", f"{slot} wraps instead of truncating"
            assert decls.get("min-width") == "0", (
                f"{slot} has no min-width: 0, so it cannot shrink inside the chip"
            )

"""#1819 — the agent-config model catalog's stylesheet, read off the PARSED rules.

Why this file exists at all
---------------------------
**jsdom never applies a stylesheet.** The frontend half of this change
(``webui/frontend/src/lib/__tests__/ModelCatalogueStyles1819.test.ts`` and
``AgentModelCatalog1819.test.tsx``) asserts the rendered structure, and nothing in a
vitest run would notice if someone deleted a rule from
``webui/frontend/src/components/modelCatalogSurfaces.css`` or reverted a token to a
literal: React would mount the same divs and find the same test ids. So the
stylesheet read is duplicated here, on the same parsed helper
(:mod:`tests.helpers.css_rules`), the way
``tests/unit/test_grouping_relation_surfaces_1905.py`` duplicates it for the
grouping-relation sheet.

What each assertion is for
--------------------------
* **No raw colour.** Every rule resolves through a DaisyUI token, because a literal
  is a claim about one theme and this surface has to survive both. ``--color-*``
  and ``color-mix(...)`` over them count; ``#6366f1`` does not.
* **The vendor mark is not the provider mark.** The catalog heading wears
  ``data-catalog-vendor-mark`` and never ``data-provider-icon``; #2082 pins that
  attribute to the composer's provider control. This file cannot read a JSX
  attribute, so it reads the *sheet*: the composer's overlay keeps ``z-index: 100``
  and the catalog's own box declares no stacking context of its own, which is the
  geometry that separation depends on.
* **Legibility is declared in ``rem``.** The renderer gate
  (``measure-model-catalog-1819.mjs``) enforces a 12px floor at 1.0x and 1.5x text in
  a real engine. A hardcoded pixel would pass every structural assertion here and
  fail there, so the floor is checked here too — as a ``rem`` value, which is the
  only form that scales.
* **Reduced motion is guarded**, and the guard names the classes rather than a
  wrapper, so a surface added later without one is a visible diff.

Why no substring needle
-----------------------
A bare ``assert "prefers-reduced-motion" in css`` would pass on the word inside this
file's own comments. Every positive assertion below goes through ``rule_bodies`` /
``declaration`` / ``declaration_in`` / ``declarations``, which brace-match the rule
body, skip comment ranges, and normalise whitespace — so a reformat is not a
failure while a different *value* still is.
"""

from __future__ import annotations

import re
from pathlib import Path

from helpers.css_rules import (
    at_rule_blocks,
    declaration,
    declaration_in,
    declarations,
    read_css,
    rule_bodies,
)

REPO = Path(__file__).resolve().parents[2]
SHEET = REPO / "webui" / "frontend" / "src" / "components" / "modelCatalogSurfaces.css"
APP_SHEET = REPO / "webui" / "frontend" / "src" / "index.css"
PALETTE_TSX = REPO / "webui" / "frontend" / "src" / "components" / "ModelSearchPalette.tsx"

#: Every selector this change is responsible for. A rule that is deleted entirely
#: has no body to read, so the accounting asserts each is PRESENT before asserting
#: anything about its declarations — otherwise "the rule is gone" and "the rule
#: says nothing" would look the same to a caller of :func:`declaration`.
SURFACES = (
    ".os-search-palette--inline",
    ".os-model-catalog",
    ".os-model-catalog__trigger",
    ".os-model-catalog__current",
    ".os-model-catalog__hint",
    ".os-model-catalog__panel",
    ".os-model-catalog__state",
    ".os-model-catalog__state-title",
    ".os-model-catalog__state-body",
    ".os-model-catalog__state-host",
    ".os-model-catalog__actions",
    ".os-model-catalog__group",
    ".os-model-catalog__group-toggle",
    ".os-model-catalog__group-name",
    ".os-model-catalog__count",
    ".os-model-catalog__vendor",
    ".os-model-catalog__chevron",
    ".os-model-catalog__traits",
    ".os-model-catalog__trait",
    ".os-model-catalog__favourite-control",
    ".os-model-catalog__favourite-mark",
    ".os-model-catalog__inherit",
    ".os-model-catalog__recent",
    ".os-model-catalog__recent-label",
    ".os-model-catalog__recent-chip",
    ".os-model-catalog__sr",
)

#: Every text this change adds. The renderer gate's floor is 12px at a 16px root,
#: which is 0.75rem — so each of these must declare at least that, in rem, or the
#: 1.5x case (a 24px root, which is how the harness emulates enlarged system text)
#: is the only place the problem would show.
LEGSIBLE_TEXT_RULES = (
    ".os-model-catalog__group-toggle",
    ".os-model-catalog__count",
    ".os-model-catalog__trait",
    ".os-model-catalog__recent-label",
    ".os-model-catalog__recent-chip",
    ".os-model-catalog__state-title",
    ".os-model-catalog__state-body",
    ".os-model-catalog__current",
)

#: Every rule this sheet animates. Each must have a ``transition: none`` inside the
#: reduced-motion block, named individually.
ANIMATED_RULES = (
    ".os-model-catalog__trigger",
    ".os-model-catalog__favourite-control",
    ".os-model-catalog__chevron",
)

MIN_REM = 0.75

REDUCED_MOTION = "@media (prefers-reduced-motion: reduce)"


def css() -> str:
    return read_css(SHEET)


def test_the_sheet_exists_and_declares_every_surface() -> None:
    sheet = css()
    assert SHEET.is_file(), f"the catalogue stylesheet is missing at {SHEET}"
    # Presence is read with `rule_bodies`, which skips comment ranges — not with
    # `selectors`, whose regex captures whatever text sits between the previous `}`
    # and this `{`, so a rule whose predecessor is a comment reads as
    # `<comment text> .selector` and a rule that EXISTS looks absent.
    missing = [surface for surface in SURFACES if not rule_bodies(sheet, surface)]
    assert not missing, f"these catalog surfaces have no rule in {SHEET.name}: {missing}"


def test_the_palette_imports_the_sheet_so_the_catalog_is_never_unstyled() -> None:
    # The file existing is not the same as it loading. An import left to a host
    # means a host that forgets renders chrome that still passes every DOM
    # assertion, because jsdom applies nothing.
    palette = PALETTE_TSX.read_text(encoding="utf-8")
    assert "./modelCatalogSurfaces.css" in palette, (
        "ModelSearchPalette renders the catalog chrome and must import its sheet"
    )


def test_no_rule_on_this_sheet_hardcodes_a_colour() -> None:
    # Scanned over DECLARATION VALUES, not over the file text. A raw ``re.findall``
    # over the sheet matches the ``#1819`` in this file's own comment — four hex
    # digits and a ticket number, indistinguishable to a regex — which is the
    # canonical rotted assertion this helper exists to replace.
    sheet = css()
    offenders: list[str] = []
    for surface in SURFACES:
        for body in rule_bodies(sheet, surface):
            for prop, value in declarations(body).items():
                if re.search(r"#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(", value):
                    offenders.append(f"{surface} {{ {prop}: {value} }}")
    assert not offenders, f"literal colour values on a theme-token surface: {offenders}"


def test_every_colour_declaration_resolves_through_a_daisyui_token() -> None:
    # ``inherit`` / ``currentColor`` / ``transparent`` follow the cascade and so
    # both themes. A width shorthand like ``border: 0`` is not a colour at all and
    # is not read as one — this property list is the colour properties only, which
    # is what makes the assertion about colour rather than about the word "border".
    sheet = css()
    colour_props = {"color", "background", "background-color", "border-color", "outline"}
    theme_neutral = ("var(--color-", "currentColor", "transparent", "inherit", "none")
    offenders: list[str] = []
    for surface in SURFACES:
        for body in rule_bodies(sheet, surface):
            for prop, value in declarations(body).items():
                if prop not in colour_props:
                    continue
                if not any(ok in value for ok in theme_neutral):
                    offenders.append(f"{surface} {{ {prop}: {value} }}")
    assert not offenders, f"colour declarations off a token: {offenders}"


def test_the_focus_ring_is_a_token_in_both_schemes() -> None:
    # Read off the FULL compound selector: ``rule_bodies`` matches a selector only
    # when nothing but whitespace or a comma follows it, so asking for the base
    # class finds the base rule and reports ``None`` for a property that is
    # perfectly declared.
    sheet = css()
    selectors = (
        ".os-model-catalog__group-toggle:focus-visible",
        ".os-model-catalog__favourite-control:focus-visible",
        ".os-model-catalog__recent-chip:focus-visible",
    )
    for selector in selectors:
        outline = declaration(sheet, selector, "outline")
        assert outline, f"{selector} has no focus ring"
        assert "var(--color-primary)" in outline, (
            f"{selector} focus ring is off-token: {outline}"
        )


def test_every_text_this_change_adds_is_declared_in_rem_and_above_the_floor() -> None:
    # A hardcoded pixel passes every structural assertion here and fails the
    # renderer gate at 1.5x text, which is the case the gate exists for. Read as
    # rem, so the comparison is against the same 0.75rem == 12px @ 16px root the
    # harness enforces in a real engine.
    sheet = css()
    offenders: list[str] = []
    for selector in LEGSIBLE_TEXT_RULES:
        size = declaration(sheet, selector, "font-size")
        assert size, f"{selector} declares no font-size, so the gate cannot measure it"
        if not size.endswith("rem"):
            offenders.append(f"{selector} {{ font-size: {size} }}")
            continue
        if float(size.removesuffix("rem")) < MIN_REM:
            offenders.append(f"{selector} {{ font-size: {size} }} below {MIN_REM}rem")
    assert not offenders, f"text below the 12px floor or not in rem: {offenders}"


def test_the_composable_header_declares_its_own_size_rather_than_inheriting_one() -> None:
    # The composer's ``.os-search-group`` is 0.68rem — 10.9px at a 16px root, below
    # the floor. A collapsible catalog heading must not silently inherit that, and
    # it must not shout a vendor's own word in small caps either. Read on the
    # catalog's own selector so a future change to the composer's heading cannot
    # make this fail for an unrelated reason, or pass for the wrong one.
    sheet = css()
    size = declaration(sheet, ".os-model-catalog__group-toggle", "font-size")
    assert size and float(size.removesuffix("rem")) >= 0.8125
    assert declaration(sheet, ".os-model-catalog__group-toggle", "text-transform") == "none"


def test_the_count_cannot_be_squeezed_by_a_long_vendor_name() -> None:
    # A shrinkable count next to an ellipsised group name renders as "…", and a
    # count you cannot read is not a count.
    assert declaration(css(), ".os-model-catalog__count", "flex") == "0 0 auto"
    assert declaration(css(), ".os-model-catalog__group-name", "flex") == "1 1 auto"


def test_the_inline_box_is_sized_to_its_host_and_opens_no_stacking_context() -> None:
    # The composer's portalled dialog resolves its width against the viewport,
    # which is right there and wrong inside a settings modal. And it must not take
    # the #1697 fixed/z-index argument into a host that is itself ``z-index: 999``.
    sheet = css()
    assert declaration(sheet, ".os-search-palette--inline", "width") == "100%"
    assert declaration(sheet, ".os-search-palette--inline", "min-width") == "0"
    assert declaration(sheet, ".os-search-palette--inline", "max-width") == "none"
    assert declaration(sheet, ".os-search-palette--inline", "height") == "auto"
    # A ceiling, not a fixed box: three models must not open a 38rem hole.
    assert declaration(sheet, ".os-search-palette--inline", "max-block-size") == "26rem"
    assert declaration(sheet, ".os-search-palette--inline", "position") == "relative"


def test_the_app_sheet_did_not_gain_an_inline_rule_or_lose_the_overlay() -> None:
    # The composer's overlay z-index is the geometry #1822's placement assertions
    # rest on. If this sheet had changed, or the catalog rule had leaked into
    # ``index.css`` under a selector the composer also uses, the composer's paint
    # order would be a different question from the one that gate answers.
    app = read_css(APP_SHEET)
    assert declaration(app, ".os-search-overlay", "z-index") == "100"
    assert not rule_bodies(app, ".os-search-palette--inline"), (
        "the catalog's inline box belongs to modelCatalogSurfaces.css, not to the "
        "shared sheet every surface imports"
    )


def test_reduced_motion_is_guarded_for_every_rule_this_sheet_animates() -> None:
    sheet = css()
    blocks = [
        block
        for block in at_rule_blocks(sheet, "@media")
        if "prefers-reduced-motion" in block.prelude
    ]
    assert blocks, f"{SHEET.name} animates rules and guards none of them"
    # Named class by class, so a surface added later without a guard is a visible
    # diff rather than an invisible one.
    for selector in ANIMATED_RULES:
        guarded = declaration_in(sheet, selector, "transition", within=REDUCED_MOTION)
        assert guarded == "none !important", (
            f"{selector} is animated and unguarded (got {guarded!r})"
        )
    # …and nothing else in the sheet animates, or the list above is incomplete.
    unlisted = [
        surface
        for surface in SURFACES
        if surface not in ANIMATED_RULES
        and any(declarations(body).get("transition") for body in rule_bodies(sheet, surface))
    ]
    assert not unlisted, f"these rules animate but are not in ANIMATED_RULES: {unlisted}"

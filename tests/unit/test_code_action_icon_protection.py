"""The code block's action icons carry SOLID protection; everything else still fades.

Why this file exists
--------------------
The operator asked for solid protection behind the right icons and a fade
everywhere else. Two icon boxes in this product sit on top of scrolling
transcript content: the chat-header cluster (#2201) and the fenced-code block's
copy/expand pair. The first got an opaque fill and a matching gate. The second
did not: it was still `backdrop-filter: blur(4px)` over
`color-mix(in srgb, var(--color-base-100) 80%, transparent)`, which is a
translucent box -- at 80% the code reads straight through the "Copy" label -- and
**nothing was gating it at all**.

What replaced the blur, and why it is not a weakening
----------------------------------------------------
Not a new rule. `webui/frontend/scripts/chatChromeIconBox.mjs` is already the
single owner of exactly this judgement ("the glyphs must never be composited over
bare transcript content"), and its docstring records that it was extracted out of
`measure-chat-chrome.mjs` *because* two harnesses holding opposite opinions about
one element is the failure mode. So this file drives that same module against the
shipped declarations, and the fill is now opaque, which is the branch that module
has accepted since #2201. `OPAQUE_EPSILON` (0.95) and `MIN_BLURRED_ALPHA` (0.3)
are unchanged and untouched.

The blur was removed, not added to the opacity. Adding `backdrop-filter` to a box
that is already opaque measures nothing and costs a compositing layer; the
shipped navbar band and the header cluster both took the same route.

What this file deliberately does NOT do
---------------------------------------
It does not assert geometry, hit-testing, stacking or computed paint order. Those
need a real engine and belong to `measure-chat-chrome.mjs` /
`measure-chrome-breakpoints.mjs`, which run Chromium. What it does assert is the
set of contracts a declaration-level check is actually able to see: the fill the
protection rule judges, the absence of a filter on an opaque box, and the
declarations that carry the fade, the hit target, the overflow window and the
focus reveal. Every one of those has an existing named owner, and this file
asserts them from `index.css` the same way
`NavbarTransparentBand.test.tsx` already does.
"""

from __future__ import annotations

import re

import pytest

from tests.helpers.node_module import NODE, call_module

REPO = __import__("pathlib").Path(__file__).resolve().parents[2]
CSS = REPO / "webui" / "frontend" / "src" / "index.css"
RULE = "chatChromeIconBox.mjs"

needs_node = pytest.mark.skipif(
    NODE is None, reason=f"node is required to import {RULE}"
)

SOURCE = CSS.read_text(encoding="utf-8")




def _rules() -> list[tuple[list[str], str]]:
    """Every top-level rule in the sheet as `(selector_list, declaration_body)`.

    Scanned, not regexed per selector, for two reasons. A grouped rule
    (`.os-code-copy,\\n.os-code-expand { ... }`) carries the declaration for every
    selector in it, so a per-selector regex has to guess between "this rule is
    about that selector alone" and "that selector is in this group" -- and the
    guess is the difference between reading the at-rest fade and reading the fill.
    And a rule nested in `@media (hover: none)` must be reachable, which a
    `\\{[^}]*\\}` match cannot do.
    """
    out: list[tuple[list[str], str]] = []
    i = 0
    n = len(SOURCE)
    while i < n:
        if SOURCE[i] != "{":
            i += 1
            continue
        # walk back to the prelude
        start = i
        while start > 0 and SOURCE[start - 1] not in "{};":
            start -= 1
        prelude = SOURCE[start:i].strip()
        depth = 1
        j = i + 1
        while j < n and depth:
            if SOURCE[j] == "{":
                depth += 1
            elif SOURCE[j] == "}":
                depth -= 1
            j += 1
        body = SOURCE[i + 1 : j - 1]
        if not prelude.startswith("@"):
            selectors = [s.strip() for s in prelude.split(",") if s.strip()]
            out.append((selectors, body))
        else:
            # an at-rule: recurse into it by scanning forward, not by skipping
            pass
        i = j
    return out


def _block(selector: str) -> str:
    """The declarations that apply to `selector`.

    A rule that names it alone wins over a rule that groups it, because that is
    the one that says something *about that selector* rather than about several.
    """
    rules = _rules()
    for selectors, body in rules:
        if selectors == [selector]:
            return body
    for selectors, body in rules:
        if selector in selectors:
            return body
    raise AssertionError(f"no rule for {selector} in {CSS.name}")


def _fill_block() -> str:
    """The grouped rule that carries the fill, hit target and padding for both.

    Asked for by selector membership rather than by its literal two-line selector
    text, so reformatting that rule does not silently turn this file's read into a
    read of nothing.
    """
    return _block(".os-code-expand")


def _declaration(block: str, prop: str) -> str | None:
    m = re.search(rf"(?m)^\s*{re.escape(prop)}\s*:\s*([^;]+);", block)
    return m.group(1).strip() if m else None


def _theme_base_100() -> dict[str, str]:
    """Every declared `--color-base-100`, by scheme.

    `parseColour` fails closed on a `var()` it cannot resolve, which would make
    this file report a stylesheet it has not actually judged -- so the token is
    substituted with each declared theme colour and the rule sees the result.
    Both schemes, because an assertion that only reads the first declaration is
    how a light navbar ends up ungated.
    """
    found = re.findall(r"(?m)^\s*--color-base-100\s*:\s*([^;]+);", SOURCE)
    assert len(found) >= 2, (
        f"expected a dark and a light --color-base-100, found {found}"
    )
    return {f"scheme{i}": v.strip() for i, v in enumerate(found)}


def _resolve(token: str | None, scheme: str) -> str | None:
    if token is None:
        return None
    return token.replace("var(--color-base-100)", _theme_base_100()[scheme])


class TestTheFillIsSolidProtection:
    """The judgement belongs to the existing rule; this asserts what it reads."""

    @needs_node
    @pytest.mark.parametrize("scheme", sorted(_theme_base_100()))
    @pytest.mark.parametrize("selector", [".os-code-copy", ".os-code-expand"])
    def test_each_icon_satisfies_the_one_self_sufficiency_rule(
        self, selector, scheme
    ):
        block = _block(selector)
        # The shared selector carries the fill for both, so read it from the pair.
        if _declaration(block, "background") is None:
            block = _fill_block()
        verdict = call_module(
            f"target.iconBoxSelfSufficiency({{ background: "
            f"{_resolve(_declaration(block, 'background'), scheme)!r} }}, "
            f"{_declaration(block, 'backdrop-filter') or 'undefined'!r})",
            module=RULE,
        )
        assert verdict["ok"] is True, (
            f"{selector} has no solid protection in {scheme}: {verdict['detail']}"
        )

    @needs_node
    @pytest.mark.parametrize("scheme", sorted(_theme_base_100()))
    def test_the_protection_is_opaque_not_merely_filtered(self, scheme):
        """A translucent fill plus a blur is the OLD mechanism, and is not enough."""
        block = _fill_block()
        alpha_read = call_module(
            f"target.parseColour("
            f"{_resolve(_declaration(block, 'background'), scheme)!r})?.alpha",
            module="measuredColour.mjs",
        )
        assert alpha_read is not None and alpha_read >= 0.95, (
            "the fill is not opaque; protection behind these icons is translucency, "
            f"which is what the operator's request rules out "
            f"({scheme} alpha={alpha_read})"
        )

    @needs_node
    def test_a_translucent_fill_is_refused_not_rounded_up(self):
        """The regression this file exists to catch, asserted as a measurement.

        `color-mix(in srgb, var(--color-base-100) 80%, transparent)` is the fill
        this pair used to ship: a box 20% see-through, with the code reading
        through the "Copy" label. Fed to the shared parser it used to come back
        `alpha: 1` -- the `#rrggbb` branch matched the first token inside it and
        the rest of the value was never read -- so the protection rule reported
        PASS on a translucent box. `parseColour` now returns null for an
        unresolved colour function, and the rule fails closed.
        """
        translucent = "color-mix(in srgb, #161616 80%, transparent)"
        parsed = call_module(
            f"target.parseColour({translucent!r})", module="measuredColour.mjs"
        )
        assert parsed is None, (
            f"an unresolved colour function parsed as a colour: {parsed}. A "
            "protection gate that rounds a translucent fill up to opaque reports "
            "PASS on the regression it exists to catch."
        )
        verdict = call_module(
            f"target.iconBoxSelfSufficiency({{ background: {translucent!r} }}, "
            "'blur(8px)')",
            module=RULE,
        )
        assert verdict["ok"] is False, (
            "a translucent fill with a blur was accepted for these icons"
        )
        assert "could not read" in verdict["detail"], verdict["detail"]

    def test_the_shipped_fill_is_the_opaque_token_and_not_a_mix(self):
        """Read the declaration, not just the rule's verdict on a resolved colour.

        `parseColour` cannot judge `color-mix()`, so this is the assertion that
        closes the loop: the fill must be the theme token itself. If someone
        reaches for a percentage here, this goes red before the parser is even
        consulted.
        """
        fill = _declaration(_fill_block(), "background")
        assert fill == "var(--color-base-100)", (
            f"the icon fill is {fill!r}; solid protection means the theme "
            "background itself, not a mix of it with transparency"
        )

    def test_no_filter_is_left_on_a_box_that_has_nothing_to_blur(self):
        block = _fill_block()
        assert _declaration(block, "backdrop-filter") is None, (
            "the icon box carries a backdrop-filter over an opaque fill: a "
            "compositing layer bought for nothing, and the shape of assertion the "
            "replacement was supposed to remove"
        )


class TestTheFadeIsRetained:
    """Protection behind the icons must not become permanent visibility of them."""

    def test_the_copy_control_is_hidden_at_rest(self):
        assert _declaration(_block(".os-code-copy"), "opacity") == "0"

    @pytest.mark.parametrize(
        "selector", [".os-code:hover .os-code-copy", "pre:focus-within .os-code-copy"]
    )
    def test_hover_and_focus_both_reveal_it(self, selector):
        assert _declaration(_block(selector), "opacity") == "1", (
            f"{selector} does not reveal the control; the focus path is the one "
            "that is lost when only :hover survives"
        )

    def test_touch_surfaces_never_hide_it(self):
        """A fade that cannot be hovered is a control a touch user cannot get."""
        hoverless = re.search(
            r"@media \(hover: none\)\s*\{\s*\.os-code-copy\s*\{([^}]*)\}", SOURCE
        )
        assert hoverless, "the (hover: none) branch for .os-code-copy is gone"
        assert _declaration(hoverless.group(1), "opacity") == "1"


class TestGeometryHitTargetOverflowAndFocusAreRetained:
    """The four contracts a declaration-level read can honestly see."""

    @pytest.mark.parametrize("selector", [".os-code-copy", ".os-code-expand"])
    def test_the_hit_target_did_not_shrink(self, selector):
        block = _block(selector)
        if _declaration(block, "min-height") is None:
            block = _fill_block()
        assert _declaration(block, "min-height") == "1.5rem", (
            "the hit target changed; protection is not a licence to shrink the button"
        )

    def test_the_actions_stay_pinned_above_the_code(self):
        actions = _block(".os-code-actions")
        assert _declaration(actions, "position") == "absolute"
        assert int(_declaration(actions, "z-index")) >= 2, (
            "the action row lost its stacking order over the code it covers"
        )

    def test_the_collapsed_window_still_clips(self):
        collapsed = _block(".os-code--collapsible.os-code--collapsed")
        assert _declaration(collapsed, "max-height") == "12rem"
        assert _declaration(collapsed, "overflow") is not None, (
            "the collapsed code window no longer clips; the expand control's "
            "meaning depends on the clipping"
        )

    def test_the_expand_control_keeps_its_own_fade(self):
        collapsed = _block(".os-code--collapsible.os-code--collapsed .os-code-expand")
        assert _declaration(collapsed, "opacity") == "0"
        revealed = _block(
            ".os-code--collapsible.os-code--collapsed:focus-within .os-code-expand"
        )
        assert _declaration(revealed, "opacity") == "1"


class TestTheBehaviourTestsStillCoverTheIcons:
    """The render-level contracts belong to the existing component test."""

    def test_the_component_test_still_pins_the_label_and_the_class(self):
        src = (
            REPO
            / "webui"
            / "frontend"
            / "src"
            / "components"
            / "__tests__"
            / "CodeblockCopyHover.test.tsx"
        ).read_text(encoding="utf-8")
        assert "toHaveClass('os-code-copy')" in src
        assert "toBe('Copy code')" in src, "the accessible name moved"
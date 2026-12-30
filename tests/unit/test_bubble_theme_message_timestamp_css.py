"""The clock's styling, in the half jsdom cannot reach.

Why this file exists, when there is a vitest for the same declarations
--------------------------------------------------------------------
``webui/frontend/src/lib/__tests__/bubbleThemeMessageTimestampCss.test.ts``
parses the sheet with the TypeScript helper. This file parses the same sheet
with the Python one. Neither can see the other, and the Python one is the half
that runs in the gate with no JavaScript in it at all.

More to the point: **jsdom never applies** ``index.css``. Not one declaration in
this repository's stylesheet reaches a vitest, so "the header-slot clock stays
hidden" and "the clock the IRC theme keeps is drawn in a token" are facts about
the sheet rather than about any rendered node. This is where they are asserted.

What is asserted, and why each one is a DECLARATION
----------------------------------------------------
A per-message timestamp is now a property of the bubble theme
(``showTimestamp``), and only IRC declares one. Two halves follow from that, and
neither is visible from a DOM assertion:

- The ``.os-bubble-meta`` slot is still rendered by every bubble row — it is
  where the "edited" hint lives — so the rule that keeps a clock out of it is
  load-bearing rather than historical. If it went, any theme whose placement is
  ``above`` would print a time on every message the moment it declared one.
- The one rule that DOES reveal a clock is keyed on
  ``[data-timestamp-placement]``, takes its colour from
  ``--color-base-content`` so both schemes read the same without a second
  palette, and declares no motion — a clock is the one piece of chrome that
  looks like it wants a tick-in, and ``prefers-reduced-motion`` should have
  nothing to switch off.

Values are read out of brace-matched rule bodies by ``tests/helpers/css_rules.py``,
which refuses a prefix match — a lookup for ``.os-bubble-time`` cannot be
satisfied by ``.os-bubble-time-inline`` — and skips comment ranges, so the
essays above a rule are never mistaken for the rule.

The rendered half — which themes print a clock at all — is
``src/components/__tests__/BubbleThemeMessageTimestamp.test.tsx``. Three
engines cannot see each other, which is why there are three.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from helpers.css_rules import (  # noqa: E402
    at_rule_blocks,
    declarations,
    read_css,
    rule,
    selectors,
)

CSS_PATH = Path(__file__).resolve().parents[2] / "webui/frontend/src/index.css"

# The rule that reveals a clock, keyed on placement rather than on theme, and
# the inline slot it reveals into.
PLACED = '.os-chat-transcript[data-timestamp-placement="inline"]'
REVEALED = f"{PLACED} .os-bubble-time"
REVEALED_SLOT = f"{PLACED} .os-bubble-time-inline"


def _css() -> str:
    return read_css(CSS_PATH)


def _clock_selectors() -> list[str]:
    """Every prelude in the sheet that styles a clock, element or slot."""
    found = [selector for selector in selectors(_css()) if ".os-bubble-time" in selector]
    assert found, "no rule in the sheet styles a clock at all"
    return found


class TestTheHeaderSlotClockStaysHidden:
    """The slot is still rendered, so the rule that empties it is load-bearing."""

    def test_the_meta_slot_clock_is_never_displayed(self):
        # `.os-bubble-meta` is the `above` placement. Every bubble row still
        # renders it, because the "edited" hint shares it — so this is the only
        # thing between a `above` theme and a clock on every message.
        body = rule(_css(), ".os-bubble-meta .os-bubble-time")
        decls = declarations(body)
        assert decls.get("display") == "none", (
            "the header-slot clock is no longer hidden: "
            f"display is {decls.get('display')!r}, so any theme with an `above` "
            "placement prints a time on every row the moment it declares one"
        )

    def test_no_theme_scoped_rule_reveals_a_clock(self):
        # The negative half. Claim one is satisfiable by a sheet that also holds
        # a higher-specificity rule putting the clock back under one named theme,
        # so the absence is asserted rather than assumed. A theme-scoped rule may
        # still place a clock in a grid column — the simple theme does — but may
        # not make one visible, because the only rule allowed to reveal a clock
        # is the placement-scoped one.
        offenders = [
            selector
            for selector in _clock_selectors()
            if "[data-bubble-theme" in selector
            and declarations(rule(_css(), selector)).get("display") is not None
        ]
        assert offenders == [], (
            "a theme-scoped rule sets display on a clock, so the clock is "
            f"visible in a theme that may not declare one: {offenders}"
        )


class TestTheClockIRCKeepsIsLegibleInBothSchemes:
    """The theme that keeps the time keeps a styling that works in either scheme."""

    def test_the_clock_is_revealed_in_flow_at_normal_weight(self):
        decls = declarations(rule(_css(), REVEALED))
        assert decls.get("display") == "inline", (
            f"the revealed clock declares no display, so it inherits the meta "
            f"slot's `none`: {decls!r}"
        )
        assert decls.get("font-weight") == "400", (
            f"the clock is drawn at weight {decls.get('font-weight')!r}, which "
            "competes with the message text beside it"
        )

    def test_the_colour_comes_from_a_token_rather_than_a_literal(self):
        # A raw hex would be a colour that is right in one scheme and wrong in
        # the other, and there is no second rule to catch it. `color-mix` off
        # `--color-base-content` is what the rest of the transcript chrome uses,
        # which is why this clock needs no scheme-specific override.
        color = declarations(rule(_css(), REVEALED)).get("color")
        assert color is not None, "the revealed clock declares no colour at all"
        assert "#" not in color and "rgb(" not in color and "hsl(" not in color, (
            f"the clock hard-codes a colour: {color!r}"
        )
        assert "var(--color-base-content)" in color, (
            f"the clock's ink is not derived from --color-base-content: {color!r}"
        )

    def test_the_digits_stay_in_columns(self):
        # A log column whose digits shift as the minutes change is not a column,
        # and `order: -1` is what puts the time ahead of the line's text in the
        # flex row. Asserted in the same body because that is where it lives.
        decls = declarations(rule(_css(), REVEALED_SLOT))
        assert decls.get("font-variant-numeric") == "tabular-nums", (
            f"the inline clock no longer uses tabular figures: {decls!r}"
        )
        assert decls.get("order") == "-1", (
            f"the inline clock is no longer ordered ahead of the text: {decls!r}"
        )
        assert decls.get("flex") == "0 0 auto", (
            f"the inline clock is no longer held at its intrinsic width: {decls!r}"
        )

    def test_nothing_about_a_clock_animates(self):
        # `prefers-reduced-motion` is respected by there being nothing to switch
        # off. A clock is the piece of chrome that looks like it wants a tick-in,
        # so this is stated rather than left to review.
        for selector in _clock_selectors():
            decls = declarations(rule(_css(), selector))
            for prop in ("animation", "transition", "animation-name", "transition-duration"):
                assert decls.get(prop) is None, (
                    f"{selector} animates ({prop}: {decls[prop]!r}); a clock has "
                    "nothing to animate, and a reduced-motion reader would get "
                    "the motion with no way to decline it"
                )

    def test_no_keyframes_are_defined_for_a_clock(self):
        # The other way a clock could start moving: a rule that animates nothing
        # of its own and borrows a named animation from elsewhere in the sheet.
        clock_keyframes = [
            block.prelude
            for block in at_rule_blocks(_css(), "@keyframes")
            if any(word in block.prelude.lower() for word in ("bubble", "clock", "time"))
        ]
        assert clock_keyframes == [], f"keyframes exist for a clock: {clock_keyframes}"
"""The separator's rule, in the half jsdom cannot reach (#2053).

Why this file exists, when there is a vitest for the same declarations
------------------------------------------------------------------
Two of them are not redundancy, they are the only halves that exist:

- ``webui/frontend/src/lib/__tests__/chatTimeSeparatorCss2053.test.ts`` parses
  the sheet with the TypeScript helper. This file parses the same sheet with the
  Python one. Neither can see the other, and the Python one is the one that runs
  in the gate that has no JavaScript in it at all.
- More to the point: **jsdom never applies** ``index.css``. Not one declaration
  in this repository's stylesheet reaches a vitest, so "the separator still draws
  a rule" is not a fact any DOM assertion can establish. It is a fact about
  ``index.css``, and this is where it is asserted.

What is asserted
----------------
``#2053`` removed the ``{n} hours since last message`` line from the transcript
separator. The rule itself is what has to survive, or a paused thread stops
looking paused and the change becomes the larger decision the issue rules out.
The declarations below are read out of brace-matched rule bodies by
``tests/helpers/css_rules.py``, which refuses a prefix match — so a lookup for
``.os-chat-time-separator`` cannot be satisfied by ``.os-chat-time-separator > time``
— and skips comment ranges, so the essay above the rule is not mistaken for the
rule.

The rendered half — the row exists, it says nothing in pixels, and it carries the
pause in its accessible name — is in
``src/features/chat/__tests__/ChatMessageList.timeSeparators1923.test.tsx``. The
geometry that even that cannot see, at 1.0x and 1.5x text and in both schemes,
is ``webui/frontend/scripts/measure-mobile-chrome-1917.mjs``. Three halves, three
engines, one claim.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from helpers.css_rules import declarations, read_css, rule, rule_blocks, selectors  # noqa: E402

CSS = Path(__file__).resolve().parents[2] / "webui/frontend/src/index.css"


def _separator() -> dict[str, str]:
    return declarations(rule(read_css(CSS), ".os-chat-time-separator"))


class TestTheSeparatorDrawsItsOwnRule:
    """The line is the whole point of keeping the row."""

    def test_the_border_that_makes_the_row_visible_is_declared(self):
        # Without a border of its own the row inherits none: `.os-chat-status`
        # draws its hairlines with pseudo-elements, not a border, and #2053
        # switched those off. A separator with no border has no height at all,
        # which is the same outcome as deleting the row.
        border = _separator().get("border-top")
        assert border is not None, "the separator declares no border of its own"
        assert "1px" in border, f"the separator's border is not a hairline: {border!r}"
        assert "solid" in border, f"the separator's border has no line style: {border!r}"

    def test_the_row_is_collapsed_to_the_border_rather_than_padding_around_nothing(self):
        # The paddings and gap `.os-chat-status` sets exist to keep text off the
        # hairlines. With no text they make a band with an empty middle.
        decls = _separator()
        assert decls.get("padding") == "0", (
            f"the separator keeps padding for a label it no longer has: {decls.get('padding')!r}"
        )
        assert decls.get("gap") == "0", f"the separator keeps a flex gap: {decls.get('gap')!r}"
        assert decls.get("height") == "0", (
            f"the separator's flex line is not collapsed to its border: {decls.get('height')!r}"
        )

    def test_the_flanking_hairlines_are_switched_off_in_one_rule(self):
        # `.os-chat-status::before/::after` are two short dashes either side of
        # a label. With no label they are two dashes with a gap between them,
        # which reads as a rendering fault rather than as a pause.
        blocks = rule_blocks(read_css(CSS), ".os-chat-time-separator::after")
        assert len(blocks) == 1, f"expected one rule for both hairlines, got {len(blocks)}"
        prelude = blocks[0].prelude
        assert ".os-chat-time-separator::before" in prelude, (
            f"only one of the two hairlines is suppressed: {prelude!r}"
        )
        assert declarations(blocks[0].body).get("content") == "none"

    def test_the_rule_has_room_around_it_on_both_sides(self):
        # A zero or negative margin welds the rule onto the bubble above it, and
        # the transcript is `space-y-1`, so a collapsed margin reads as a
        # rendering fault too.
        decls = _separator()
        top = decls.get("margin-top")
        assert top is not None and any(ch.isdigit() and ch != "0" for ch in top), (
            f"the separator has no vertical space above it: {top!r}"
        )
        assert decls.get("margin-bottom") == top, (
            f"the separator is not symmetric: top {top!r}, bottom {decls.get('margin-bottom')!r}"
        )


class TestTheRuleIsOneInkInBothSchemes:
    """A raw hex here is a colour that is right in one scheme and wrong in the other."""

    def test_no_property_hard_codes_a_colour(self):
        decls = _separator()
        for prop in ("color", "border-top"):
            value = decls.get(prop)
            assert value is not None, f"{prop} is unset on the separator"
            for literal in ("#", "rgb(", "hsl("):
                assert literal not in value, f"{prop} hard-codes a colour: {value!r}"
            assert "var(--color-base-content)" in value, (
                f"{prop} is not derived from a token: {value!r}"
            )

    def test_the_rule_is_the_same_ink_as_the_status_hairlines_beside_it(self):
        # A separator drawn noticeably heavier than the day marker next to it
        # reads as a different class of object rather than the same class at a
        # different moment.
        separator = _separator().get("border-top")
        status = declarations(rule(read_css(CSS), ".os-chat-status::after")).get("border-top")
        assert status is not None, "the status hairlines no longer declare a border-top"
        assert separator == status, (
            f"the separator is {separator!r} and the status hairline is {status!r}"
        )


class TestTheLabelShapedRulesAreGoneWithTheLabel:
    """Dead CSS that still reads like a live contract is a second source of truth."""

    def test_no_rule_still_styles_the_label_wrapper_the_row_dropped(self):
        # #2053 removed the `<span>` the separator used to wrap its duration in.
        # A surviving `> span > time` rule is not cosmetic: it is the reason
        # somebody would later add the span back and believe it was styled.
        stale = [s for s in selectors(read_css(CSS)) if ".os-chat-time-separator > span" in s]
        assert stale == [], f"a stale label-wrapper rule for the separator remains: {stale}"

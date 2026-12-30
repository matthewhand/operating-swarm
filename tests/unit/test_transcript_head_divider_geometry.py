"""The transcript's head divider, in the half jsdom cannot reach.

Why this file exists, when the vitest suites already cover the derivation
-------------------------------------------------------------------------
Two of the three engines, and they are not redundant:

- ``webui/frontend/src/lib/__tests__/chatTimelineHeadDivider.test.ts`` and
  ``ChatMessageList.initialDivider.test.tsx`` decide the DERIVATION and the RENDERED
  DOM. jsdom has no layout engine and never applies ``index.css``, so neither can
  see a single declaration. They can prove a divider row is not in the tree; they
  cannot prove that what remains at the head of the transcript is not leaving a
  gap where one used to be.
- ``webui/frontend/scripts/measure-mobile-chrome-1917.mjs`` measures the separator
  rule's geometry in a real engine, but its probe fixture is a transcript whose
  first row is the head — so before this change that harness would have measured
  a transcript that opens with ``--Today--``, and after it, the same fixture
  measures one that does not. Nothing in it asserted the head either way.

What is asserted here
---------------------
The stylesheet half of the operator's requirement. A divider is chrome, and the
day heading is drawn by ``.os-chat-status``: a label between two hairlines. Two
things follow from the head no longer carrying one, and neither is visible from a
DOM assertion:

- The hairlines exist to FLANK a label (``flex: 1 1 2rem``, capped at ``4rem``).
  With no label at the head they must not be able to render as a rule on their
  own, or a transcript with no divider at all would show a broken line at the top
  — the same failure ``#2053`` had to fix for the separator row by suppressing
  them with ``content: none``.
- The rule that draws the long-break separator must be untouched by this change.
  It is a different object with a different purpose, and ``#2053`` / ``#2072``
  landed on it deliberately; if suppressing the head had reached it, the line that
  makes a paused thread look paused would be gone.

Values are read out of brace-matched rule bodies by ``tests/helpers/css_rules.py``,
which refuses a prefix match and skips comment ranges, so a lookup for
``.os-chat-status`` cannot be satisfied by ``.os-chat-time-separator`` and the
essay above a rule is never mistaken for the rule.

The rendered half — no divider is emitted at the head — is the two vitest suites
above. A CSS rule with no component is a rule nothing draws, and a component with
no rule is a row with no chrome; both halves are needed.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from helpers.css_rules import (  # noqa: E402
    declarations,
    read_css,
    rule,
    rule_blocks,
    selectors,
)

CSS_PATH = Path(__file__).resolve().parents[2] / "webui/frontend/src/index.css"


def _css() -> str:
    return read_css(CSS_PATH)


def _strip_comments(prelude: str) -> str:
    """A selector with its leading comment removed.

    `selectors` returns whatever sits between the previous `}` and the `{`, which
    includes the comment block above the rule. Matching against that text means a
    comment can satisfy a needle it does not implement, so the comment is taken
    off first. This is the one place the two helpers are not enough, and it is a
    narrowing rather than a loosening: a class name that only appears in a
    comment is not a selector.
    """
    return re.sub(r"/\*[\s\S]*?\*/", " ", prelude)


class TestTheStatusChromeThatDrewTheHeadingIsUnchanged:
    """The day heading was ``.os-chat-status``; its geometry is still there for
    every status row that remains — a rate-limit line, a restore notice, a window
    notice — so nothing about it may be relaxed to accommodate the head."""

    def test_the_flabouring_hairlines_are_still_declared_and_token_derived(self):
        # `#2053` had to switch these off for the separator row because with no
        # label they become two short dashes either side of an empty gap. The day
        # heading has the same shape, and it is suppressed by not being emitted —
        # not by breaking the chrome every other status row still uses.
        decls = declarations(rule(_css(), ".os-chat-status::before"))
        assert decls.get("flex") == "1 1 2rem", (
            f"the status hairlines no longer flex to flank a label: {decls!r}"
        )
        assert decls.get("max-width") == "4rem", (
            f"the status hairlines are no longer capped: {decls.get('max-width')!r}"
        )
        border = decls.get("border-top")
        assert border is not None, "the status hairlines declare no border-top"
        assert "#" not in border and "rgb(" not in border and "hsl(" not in border, (
            f"the status hairlines hard-code a colour: {border!r}"
        )
        assert "var(--color-base-content)" in border, (
            f"the status hairlines are not drawn from a token: {border!r}"
        )

    def test_the_label_wrapper_is_still_styled_for_the_rows_that_keep_a_label(self):
        # A row with visible text is still a row with text, and this is what
        # centres it between the hairlines. Only the HEAD lost its label.
        decls = declarations(rule(_css(), ".os-chat-status > span"))
        assert decls.get("text-align") == "center", (
            f"a status row's own label is no longer centred: {decls!r}"
        )
        assert decls.get("max-width") is not None, (
            "a status row's label has no width ceiling"
        )

    def test_the_row_itself_is_still_a_usable_box(self):
        # The head losing a divider must not have changed what a status row is:
        # full width, no bubble max-width, and with breathing room around it.
        decls = declarations(rule(_css(), ".os-chat-status"))
        assert decls.get("width") == "100%", (
            f"a status row is no longer full width: {decls.get('width')!r}"
        )
        assert decls.get("max-width") == "none", (
            f"a status row has gained a max-width: {decls.get('max-width')!r}"
        )
        assert declarations(rule(_css(), ".os-chat-status")).get("padding") is not None, (
            "a status row lost its padding"
        )


class TestTheSeparatorRuleIsUntouched:
    """The long-break rule is a different object and must survive intact."""

    def test_it_still_draws_its_own_hairline(self):
        # If suppressing the head had reached this rule, a paused thread would
        # stop looking paused — the outcome #2053 rules out. Its own declarations
        # are asserted in tests/unit/test_time_separator_rule_css_2053.py; what
        # matters here is that the rule is still PRESENT and still in the sheet,
        # because this change touched the walk that emits the row.
        blocks = rule_blocks(_css(), ".os-chat-time-separator")
        assert len(blocks) == 1, (
            f"expected exactly one rule for the separator, found {len(blocks)}"
        )
        decls = declarations(blocks[0].body)
        assert "1px" in (decls.get("border-top") or ""), (
            f"the separator's border is no longer a hairline: {decls.get('border-top')!r}"
        )

    def test_it_still_hides_its_own_hairlines_so_it_reads_as_one_rule(self):
        # The reason a suppressed head cannot be fixed with CSS instead: the
        # separator solves the empty-middle problem the other way, by switching
        # off `::before`/`::after` in one rule. Both pseudo-elements, or one of
        # them would come back as a dash.
        blocks = rule_blocks(_css(), ".os-chat-time-separator::after")
        assert len(blocks) == 1, (
            f"expected one rule hiding the separator's hairlines, found {len(blocks)}"
        )
        assert "::before" in blocks[0].prelude, "the `::before` hairline is not suppressed"
        assert "::after" in blocks[0].prelude, "the `::after` hairline is not suppressed"
        assert declarations(blocks[0].body).get("content") == "none", (
            "the separator's flanking hairlines are no longer switched off"
        )

    def test_the_two_kinds_of_divider_are_still_distinguishable_in_css(self):
        # The head rule is gone, so a reader looking at the sheet should still be
        # able to tell the labelled heading from the unlabelled rule by class
        # alone. Asserted structurally: two distinct classes, and the separator's
        # is a subclass of the shared status geometry while the heading has no
        # rule of its own to be confused with it.
        status = rule(_css(), ".os-chat-status")
        separator = rule(_css(), ".os-chat-time-separator")
        assert status and separator, "one of the two divider chrome rules is missing"
        assert declarations(separator).get("height") == "0", (
            "the separator is no longer collapsed to its border"
        )


class TestNoDeadRuleIsLeftBehindByTheSuppression:
    """A rule whose only subject was the suppressed row is dead CSS that still
    reads like a live contract — the failure #2053's suite already caught once for
    the separator's label wrapper."""

    def test_no_rule_targets_a_head_only_marker_class(self):
        # The marker row carries no class of its own beyond `.os-chat-status` —
        # the transcript emits `data-testid`/`data-marker-kind`, which CSS cannot
        # select on. So the marker is styled purely by the shared status
        # geometry, and there is no marker-specific class for the suppression to
        # orphan. Asserted as an absence of a naming convention, matched against
        # the stripped selector rather than the raw prelude so the comment text
        # above each rule cannot satisfy or break it.
        offenders = [
            selector
            for selector in selectors(_css())
            if "timeline-marker" in _strip_comments(selector)
            or "os-chat-day-marker" in _strip_comments(selector)
        ]
        assert offenders == [], (
            "the stylesheet styles a marker class the transcript never renders: "
            f"{offenders}"
        )

    def test_no_rule_positions_a_divider_from_the_first_child_alone(self):
        # The other way a suppression leaves dead CSS: a rule scoped to the first
        # child of the transcript, which only the suppressed heading could ever
        # have matched. Nothing in the sheet may key on that position.
        offenders = [
            selector
            for selector in selectors(_css())
            if re.search(r"os-chat-messages[^,{]*>?\s*:first-child", _strip_comments(selector))
        ]
        assert offenders == [], (
            f"a rule targets the transcript's first child: {offenders}"
        )
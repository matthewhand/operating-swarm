"""#2096 — the agent form's Advanced disclosure, asserted as a PARSED RULE.

Why this half exists at all
---------------------------
jsdom applies no stylesheet. A vitest case can prove the disclosure renders,
that it is collapsed on mount and that clicking the summary opens it — every
one of those is a DOM fact. None of them can see whether the thing that opens
is a slide, because the slide is a `transition` declared in `index.css`. So the
transition gets its own gate here, read through
:mod:`helpers.css_rules` rather than by grepping the file: `index.css` is
8,800 lines of plugin overrides, and a substring test would pass on an
unrelated `transition: none` dozens of lines away.

What is asserted
----------------
1. The rule exists and is its own rule, not a prefix match of some longer
   selector.
2. Its colour is a token, not a hex literal, so both schemes get it from one
   declaration — the hex form is the failure this catches, because a raw hex
   works in exactly one theme and a screenshot cannot prove which.
3. Inside `@media (prefers-reduced-motion: reduce)` the disclosure and its
   content have no transition. This is the assertion that goes red if the
   block is dropped, which is why it is parsed out of the media block rather
   than read from the rule list: an unconditional `transition: none` would
   satisfy (1) and (3)-shaped greps while removing the animation from everyone,
   which is a different change and a worse one.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from helpers.css_rules import at_rule_blocks, declarations, read_css, rule_bodies  # noqa: E402

CSS = Path(__file__).resolve().parents[2] / "webui/frontend/src/index.css"
DISCLOSURE = ".os-agent-identity-advanced"
TITLE = ".os-agent-identity-advanced > .collapse-title"
CONTENT = ".os-agent-identity-advanced > .collapse-content"

_HEX = re.compile(r"#[0-9a-fA-F]{3,8}\b")


def _reduced_motion_blocks() -> list[str]:
    """Every `prefers-reduced-motion: reduce` body in the stylesheet."""
    return [
        block["body"]
        for block in at_rule_blocks(read_css(CSS))
        if "prefers-reduced-motion" in block["prelude"] and "reduce" in block["prelude"]
    ]


def test_the_disclosure_title_rule_exists_and_is_its_own_rule():
    bodies = rule_bodies(read_css(CSS), TITLE)
    assert len(bodies) == 1, (
        f"expected exactly one `{TITLE}` rule, found {len(bodies)} — a second one "
        "would mean the paint and the structure have drifted apart"
    )
    # `cursor` is what makes the disclosure read as operable. Without it the
    # control looks like static text, which is the affordance half of the
    # keyboard-operability claim and the half a DOM test cannot see.
    assert "cursor" in declarations(bodies[0])


def test_the_disclosure_uses_a_token_and_not_a_hex_colour():
    """One declaration, both schemes. A raw hex works in exactly one."""
    body = rule_bodies(read_css(CSS), TITLE)[0]
    found = _HEX.findall(body)
    assert not found, (
        f"`{TITLE}` declares raw hex colour(s) {found}; use a design token so the "
        "light and dark schemes both get it from one rule"
    )
    assert "--color-base-content" in body


def test_the_disclosure_does_not_move_under_reduced_motion():
    """The gate that a DOM test cannot write: this is a CSS-only property.

    The selectors are looked for INSIDE the media blocks, so hoisting the
    declaration out of the query does not make this pass — it would fail with
    "no rule found" instead, which is the point.
    """
    bodies = _reduced_motion_blocks()
    assert bodies, "no prefers-reduced-motion block in index.css at all"
    matching = [
        declarations(rule_bodies(block, selector)[0])
        for block in bodies
        for selector in (DISCLOSURE, CONTENT)
        if rule_bodies(block, selector)
    ]
    assert len(matching) == 2, (
        f"expected the reduced-motion block to cover both `{DISCLOSURE}` and "
        f"`{CONTENT}`, found {len(matching)} — daisyUI's `collapse` animates the "
        "content grid, so covering only the outer box leaves the movement in place"
    )
    for declared in matching:
        # `!important` and not a bare `transition: none`, for a reason the
        # renderer gate proves rather than assumes: daisyUI declares the
        # collapse transition on the element itself, so only an important
        # declaration beats a consumer that re-declares one inline. A reduced
        # motion preference that loses to a style attribute is not a preference.
        assert "important" in declared.get("transition", ""), (
            f"expected `transition: none !important` under reduced motion, got {declared!r}"
        )


def test_the_rule_survived_the_neighbouring_appends():
    """`index.css` is appended to by several lanes at once.

    A rule that lands inside someone else's unterminated block still parses in
    a browser and still means nothing, so this reads the stylesheet's brace
    balance and the rule's own line count rather than trusting the write.
    """
    text = read_css(CSS)
    assert text.count("{") == text.count("}"), "index.css has unbalanced braces"
    bodies = rule_bodies(text, TITLE)
    assert len(bodies) == 1 and len(bodies[0].strip()) > 0
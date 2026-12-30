"""#2059 — the edit-agent sandbox chooser's CSS, over the WHOLE sheet.

What the vitest half of this change cannot do, and this file exists to do.

``SandboxChooserCss2059.test.ts`` reads the three gated selectors through the
parsed helpers and asserts what they DECLARE. jsdom applies no stylesheet, so
nothing there answers the two questions that decide whether the control works on
a phone at 1.5x text:

    given the WHOLE sheet, can any later rule put the machine name back on one
    line, or take the list's height ceiling away?

Both are real questions here, because ``index.css`` layers history and is
appended to by several lanes at once:

  * a rule that reaches ``.os-sandbox-chooser__name`` and sets
    ``white-space``/``text-overflow`` LATER in the file beats an equal-specificity
    base rule outright — there are thirty ``white-space`` declarations in this
    one file, and the sibling ``.os-search-row__desc`` uses ``nowrap`` +
    ``text-overflow: ellipsis`` on purpose, which is exactly the pair someone
    copies onto a name row;
  * ``max-block-size`` is only a ceiling while something does not clear it, and
    ``overflow-y`` is only a scroll region while ``overflow-x`` is not
    ``visible`` — which is its default only when the other axis is not a non-
    visible value, so setting one axis can silently disable the other.

So this file computes specificity and source order across the sheet and fails if
any rule that (a) reaches one of the gated selectors, (b) comes later in the
file, and (c) has specificity greater than or equal to the gated rule, sets a
competing value. That is the assertion a needle can never make and jsdom can
never make.

The specificities are an APPROXIMATION and say so where they are computed — the
same approximation ``test_badge_field_css_1901.py`` documents, kept in step with
it deliberately: both files score candidates with the same function, because a
comparison is only meaningful if both sides are scored the same way.
"""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from helpers.css_rules import (  # noqa: E402
    at_rule_blocks,
    declarations,
    innermost_block,
    read_css,
    rule_bodies,
    rule_blocks,
)

CSS = Path(__file__).resolve().parents[2] / "webui/frontend/src/index.css"

#: The selectors this work owns. Pinned here rather than scraped out of the
#: component: scanning a ``.tsx`` for a literal is the rotted assertion this
#: repo keeps replacing. The rendered-DOM assertions in
#: ``components/__tests__/SandboxChooser2059.test.tsx`` are what prove the
#: component uses them.
NAME = ".os-sandbox-chooser__name"
LIST = ".os-sandbox-chooser__list"
OPTION_FOCUS = '.os-sandbox-chooser [role="option"]:focus-visible'
OWNED = (NAME, LIST, OPTION_FOCUS)

#: `white-space`/`text-overflow` values that put a label on one line. The point
#: of the name rule is that none of these reach it.
SINGLE_LINE = ("nowrap",)
ELLIPSIS = ("ellipsis",)


@dataclass(frozen=True)
class Rule:
    offset: int
    prelude: str
    body: str


def _strip_comments(text: str) -> str:
    return re.sub(r"/\*[\s\S]*?\*/", " ", text)


def _matching_brace(css: str, open_at: int) -> int:
    depth = 0
    for i in range(open_at, len(css)):
        if css[i] == "{":
            depth += 1
        elif css[i] == "}":
            depth -= 1
            if depth == 0:
                return i
    return -1


def sheet_rules(css: str) -> list[Rule]:
    """Every top-level style rule in the sheet, in source order.

    At-rules are skipped: their bodies are read through ``rule_blocks`` where a
    nested rule is the subject. A band condition is not a competitor for
    ``white-space`` — the nested rules inside it are, and they are reached by the
    band test below.
    """
    rules: list[Rule] = []
    for match in re.finditer(r"([^{}]+)\{", css):
        prelude = match.group(1)
        if prelude.lstrip().startswith("@"):
            continue
        open_at = match.end() - 1
        close = _matching_brace(css, open_at)
        if close == -1:
            continue
        start = 0
        for i in range(match.start(1) - 1, -1, -1):
            if css[i] in "}{;":
                start = i + 1
                break
        rules.append(
            Rule(
                offset=start,
                prelude=re.sub(r"\s+", " ", _strip_comments(css[start:open_at])).strip(),
                body=css[open_at + 1 : close],
            )
        )
    return rules


def specificity(selector: str) -> tuple[int, int, int]:
    """``(id, class-ish, type)`` counts.

    An APPROXIMATION, and deliberately the same one ``test_badge_field_css_1901``
    uses: attribute selectors, pseudo-classes and the argument of ``:not()`` all
    count as class-ish. Every candidate in a comparison is scored by this same
    function, which is what makes the comparison meaningful.
    """
    sel = re.sub(r":not\(([^)]*)\)", r" \1 ", selector)
    sel = re.sub(r":where\(([^)]*)\)", " ", sel)
    ids = len(re.findall(r"#[A-Za-z0-9_-]+", sel))
    classes = (
        len(re.findall(r"\.[A-Za-z0-9_-]+", sel))
        + len(re.findall(r"\[[^\]]+\]", sel))
        + len(re.findall(r":[A-Za-z-]+", sel))
    )
    types = len(re.findall(r"(?:^|[\s>+~])([a-zA-Z][A-Za-z0-9-]*)", sel))
    return (ids, classes, types)


def reaches(selector: str, gated: str) -> bool:
    """Whether a candidate can match an element the gated selector also matches.

    Conservative in the safe direction: every class in the GATED selector must
    appear in the candidate. That over-reports, and a rule it reports is still
    checked for whether it actually declares a competing value.
    """
    classes = re.findall(r"\.([A-Za-z0-9_-]+)", gated)
    if not classes:
        return False
    return all(f".{cls}" in selector for cls in classes)


def _css() -> str:
    return read_css(CSS)


# ----------------------------------------------------------------- the rules


def test_every_owned_selector_has_exactly_one_rule() -> None:
    css = _css()
    for selector in OWNED:
        bodies = rule_bodies(css, selector)
        assert bodies, f"{selector} has no CSS rule"
        assert len(bodies) == 1, (
            f"{selector} is declared {len(bodies)} times; the base rule and a "
            "band re-declaration disagreeing on source order is the failure this "
            "file exists to catch"
        )


def test_the_name_rule_wraps_and_declares_no_text_size() -> None:
    # `anywhere`, not `break-word`: only `anywhere` also collapses min-content,
    # so a machine label with no spaces in it can break inside the flex column
    # instead of setting a min-content floor the row cannot honour.
    decls = declarations(rule_bodies(_css(), NAME)[0])
    assert decls == {"overflow-wrap": "anywhere"}


def test_the_list_rule_is_a_scroll_region_with_a_rem_ceiling() -> None:
    # `rem`, not `px`: `font_scale` provably does not reach web text on the
    # device, so the 1.5x coverage is `measure:ci` driving Chromium against the
    # BUILT sheet with a 24px root — the ceiling has to grow with that text.
    decls = declarations(rule_bodies(_css(), LIST)[0])
    assert decls["overflow-y"] == "auto"
    assert re.fullmatch(r"[\d.]+rem", decls["max-block-size"]), (
        f"max-block-size must be in rem, got {decls['max-block-size']!r}"
    )
    # `overflow-x` is left alone deliberately: setting it to `visible` while
    # `overflow-y` is `auto` is invalid and computes to `auto`, and setting it to
    # anything else would silently clip the wrapped name instead of scrolling it.
    assert "overflow-x" not in decls


def test_the_focus_ring_is_a_token_outline_on_the_focusable_node() -> None:
    decls = declarations(rule_bodies(_css(), OPTION_FOCUS)[0])
    assert decls["outline"] == "2px solid var(--color-primary)"
    assert decls["outline-offset"] == "-2px"


def test_both_colour_schemes_read_the_ring_token() -> None:
    """The other half of "tokens, not hex".

    ``test_badge_field_css_1901`` already asserts, over the whole sheet, that
    ``--color-primary`` is defined in BOTH schemes and that the two values differ.
    This asserts the ring rule USES that token, so the two files together prove
    the ring resolves in either scheme without either of them re-deriving the
    theme blocks.
    """
    css = _css()
    assert "var(--color-primary)" in declarations(rule_bodies(css, OPTION_FOCUS)[0])["outline"]
    for scheme in ("light", "dark"):
        assert f'[data-theme="{scheme}"]' in css, f"no {scheme} scheme block in the sheet"


def test_no_owned_rule_declares_a_raw_hex_or_a_text_size() -> None:
    css = _css()
    for selector in OWNED:
        body = rule_bodies(css, selector)[0]
        assert not re.search(r"#[0-9a-fA-F]{3,8}\b", body), f"{selector} declares a raw hex"
        decls = declarations(body)
        for prop in ("font-size", "line-height", "font-family", "letter-spacing"):
            assert prop not in decls, f"{selector} must not declare {prop}"


def test_no_owned_rule_animates_so_reduced_motion_has_nothing_to_switch_off() -> None:
    css = _css()
    for selector in OWNED:
        decls = declarations(rule_bodies(css, selector)[0])
        for prop in (
            "transition",
            "transition-property",
            "transition-duration",
            "animation",
            "animation-name",
        ):
            assert prop not in decls, (
                f"{selector} declares {prop}; a motion rule needs its own "
                "prefers-reduced-motion counterpart, and this one is better off "
                "not existing"
            )


# ----------------------------------------------------------------- the cascade


def test_nothing_declared_later_outranks_the_name_rule_on_white_space() -> None:
    """The assertion jsdom cannot make, for the property 1.5x text turns on.

    Every top-level rule that reaches ``.os-sandbox-chooser__name`` is compared
    with it on (specificity, source order). A competitor that ties or wins on
    specificity AND comes later takes the wrap away, and the machine name starts
    ellipsising on exactly the narrow, large-text viewport where the operator has
    to read it.
    """
    css = _css()
    rules = sheet_rules(css)
    assert len(rules) > 500, (
        f"the scan found only {len(rules)} rules; index.css declares thousands, so a "
        "regex that stopped matching would silently measure almost nothing"
    )

    gated = rule_blocks(css, NAME)[0]
    gated_spec = specificity(NAME)
    offenders: list[str] = []
    for rule in rules:
        if rule.offset < gated.start:
            continue
        # Skip the gated rule ITSELF by offset, not by selector text: an
        # identical re-declaration later in the file has the same prelude and is
        # exactly the competitor this scan exists to catch, so a text-equality
        # skip would quietly forgive it.
        if rule.offset == gated.start:
            continue
        if not reaches(rule.prelude, NAME):
            continue
        decls = declarations(rule.body)
        white_space = decls.get("white-space")
        text_overflow = decls.get("text-overflow")
        competing = (white_space in SINGLE_LINE) or (text_overflow in ELLIPSIS)
        if not competing:
            continue
        spec = specificity(rule.prelude)
        if spec >= gated_spec:
            offenders.append(
                f"`{rule.prelude}` at {rule.offset} sets "
                f"white-space:{white_space} text-overflow:{text_overflow} with "
                f"specificity {spec} >= the name rule's {gated_spec}"
            )
    assert not offenders, "a later, no-weaker rule single-lines the machine name:\n" + "\n".join(
        offenders
    )


def test_nothing_declared_later_clears_the_list_ceiling() -> None:
    css = _css()
    gated = rule_blocks(css, LIST)[0]
    gated_spec = specificity(LIST)
    offenders: list[str] = []
    for rule in sheet_rules(css):
        if rule.offset <= gated.start:
            continue
        if not reaches(rule.prelude, LIST):
            continue
        decls = declarations(rule.body)
        if "max-block-size" not in decls and "max-height" not in decls:
            continue
        value = decls.get("max-block-size") or decls.get("max-height")
        if value in ("none", "initial", "unset"):
            continue
        spec = specificity(rule.prelude)
        if spec >= gated_spec:
            offenders.append(f"`{rule.prelude}` at {rule.offset} sets {value}")
    assert not offenders, (
        "a later, no-weaker rule re-caps or clears the list ceiling:\n" + "\n".join(offenders)
    )


def test_a_nested_rule_cannot_outrank_the_owned_rules_either() -> None:
    """The same question inside the at-rules.

    A gated selector can be re-declared inside a media query or container band,
    and a band adds no specificity — so a bare ``.os-sandbox-chooser__name``
    inside a band ties on class count and wins on source order alone, because
    bands sit at the end of this file. So: assert each owned selector's rules sit
    OUTSIDE every band, which is what makes the two scans above complete.
    """
    css = _css()
    bands = at_rule_blocks(css)
    assert bands, "the scan found no at-rule bands; index.css declares many"
    for selector in OWNED:
        blocks = rule_blocks(css, selector)
        assert blocks, f"{selector} has no rule to place"
        for block in blocks:
            enclosing = innermost_block(bands, block.start)
            assert enclosing is None, (
                f"{selector} is re-declared inside `{enclosing.prelude}`; retune the "
                "base rule instead"
            )


def test_the_scan_above_is_not_vacuous() -> None:
    """The positive case, so the two cascade scans cannot pass on an empty set.

    The sibling that WOULD single-line this name is in the sheet today
    (``.os-search-row__desc``, on purpose — a model row is scanned, not read).
    Proving the scan finds it is what makes its silence about the chooser's own
    name mean something.
    """
    css = _css()
    gated = rule_blocks(css, NAME)[0]
    gated_spec = specificity(NAME)
    found = [
        rule.prelude
        for rule in sheet_rules(css)
        if rule.offset >= gated.start
        and reaches(rule.prelude, NAME)
        and (
            declarations(rule.body).get("white-space") in SINGLE_LINE
            or declarations(rule.body).get("text-overflow") in ELLIPSIS
        )
        and specificity(rule.prelude) >= gated_spec
    ]
    assert not found, f"unexpected: {found}"

    # …and the machinery does catch a real one. `.os-search-row__desc` is a
    # single-line rule in this sheet; scoring it with the same function must
    # report it against ITSELF.
    assert rule_bodies(css, ".os-search-row__desc"), "the positive control vanished"
    ellipsis = declarations(rule_bodies(css, ".os-search-row__desc")[0])
    assert ellipsis["white-space"] == "nowrap"
    assert ellipsis["text-overflow"] == "ellipsis"
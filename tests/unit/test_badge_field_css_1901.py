"""#1901 — the cascade, over the whole sheet.

What the vitest half of this change cannot do, and this file exists to do.

``badgeFieldCss1901.test.ts`` reads the three gated selectors and the working
ring's rule through the parsed helpers and asserts what they DECLARE. jsdom
applies no stylesheet, so nothing there — and nothing a browser-less test can
say at all — answers the question that decides whether the feature works:

    given the WHOLE sheet, does ``display: none`` actually win on those three
    rows?

It is a real question here, because ``index.css`` layers history and the three
rows are each declared more than once:

  * ``.os-navbar-identity-title`` has no rule of its own today, so nothing can
    outrank the gated one except a rule added later;
  * ``.os-navbar-identity-subtitle`` sets ``display: inline-flex`` and is itself
    declared twice, so the gated rule has to out-specify it AND come later;
  * ``.os-agent-role-badge`` sets ``display: inline-flex`` and is re-declared
    once per role for colour — thirty-odd rules that set ``color``, and a badge
    that gained one that also set ``display`` would silently un-hide the row.

So this file computes specificity and source order across the sheet and fails if
any rule that (a) reaches one of the three rows, (b) comes later in the file, and
(c) has specificity greater than or equal to the gated rule, sets a competing
``display``. That is the assertion a needle can never make and jsdom can never
make.

The specificities are an APPROXIMATION and say so where they are computed. The
comparison only has to be fair — every candidate is scored the same way — for
"does this rule outrank the gated one" to be answerable, and a false negative
here means a rule that would have un-hidden the row is not reported, which is
the direction the sheet's own structure is checked against separately below.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

import pytest

from helpers.css_rules import declarations, rule_blocks, selectors

REPO_ROOT = Path(__file__).resolve().parents[2]
INDEX_CSS = REPO_ROOT / "webui" / "frontend" / "src" / "index.css"

HIDDEN_ATTRIBUTE = "data-os-badge-hidden"
WORKING_RING = ".os-agent-pill:has([data-avatar-active='true'])"

# The three rows, and the exact compound the gated rule uses for each. Read from
# the sheet below and checked against this table, so a rename on either side is
# red here rather than being a toggle that paints nothing.
GATED_ROWS: dict[str, str] = {
    "profileTitle": ".os-navbar-identity-title",
    "roleAddress": ".os-agent-pill__address",
    "workspace": (
        ".os-navbar-identity-text .os-navbar-identity-subtitle"
        ":not(.os-agent-pill__bottom)"
    ),
}


@dataclass(frozen=True)
class Rule:
    offset: int
    prelude: str
    body: str


@pytest.fixture(scope="module")
def css() -> str:
    return INDEX_CSS.read_text(encoding="utf-8")


def _strip_comments(source: str) -> str:
    return re.sub(r"/\*[\s\S]*?\*/", " ", source)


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


def gated_group(css: str) -> Rule:
    """The single grouped rule the three fields share, comments stripped.

    Located by brace-matching from the first attribute selector rather than by
    selector lookup, because the group's prelude spans four lines and its leading
    block comment contains commas and class names — either of which a text split
    would mistake for part of the selector.
    """
    at = css.index(f"html[{HIDDEN_ATTRIBUTE}~=")
    open_at = css.index("{", at)
    close = _matching_brace(css, open_at)
    assert close != -1, "the gated rule is unterminated"
    start = 0
    for i in range(at - 1, -1, -1):
        if css[i] in "}{;":
            start = i + 1
            break
    prelude = re.sub(r"\s+", " ", _strip_comments(css[start:open_at])).strip()
    return Rule(offset=start, prelude=prelude, body=css[open_at + 1 : close])


def sheet_rules(css: str) -> list[Rule]:
    """Every top-level style rule in the sheet, in source order.

    At-rules are skipped: their bodies are read through `rule_blocks` where a
    nested rule is the subject, and a band condition is not a competitor for
    ``display`` — the nested rules inside it are, and they are reached by the
    `rule_blocks` scan in the test that needs them.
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

    Attribute selectors, pseudo-classes and the argument of ``:not()`` all count
    as class-ish. ``:has()`` takes the specificity of its most specific argument
    per spec, and the only argument in this sheet is an attribute selector, so
    counting it as class-ish is both correct here and the conservative
    direction. Every candidate in a comparison is scored by this same function,
    which is what the comparison needs.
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


def reaches(selector: str, row: str) -> bool:
    """Whether a selector can match an element the row's compound also matches.

    Conservative in the safe direction: it checks that every class in the row's
    compound appears in the candidate. That over-reports — a candidate naming a
    class plus an unrelated one counts as reaching — and a rule it reports is
    still checked for whether it actually declares a competing ``display``.
    """
    return all(f".{cls}" in selector for cls in re.findall(r"\.([A-Za-z0-9_-]+)", row))


# ------------------------------------------------------------------ the group


def test_the_gated_rule_is_one_group_of_three_so_the_fields_cannot_diverge(
    css: str,
) -> None:
    # One body, three compounds. Three rules would mean the workspace row could
    # be re-tuned without the other two and the pane would then claim to filter
    # three fields while filtering two.
    compounds = [c.strip() for c in gated_group(css).prelude.split(",") if "~=" in c]
    assert len(compounds) == len(GATED_ROWS)
    for field, row in GATED_ROWS.items():
        match = next((c for c in compounds if f"~='{field}'" in c), None)
        assert match is not None, f"the group must carry a compound for {field}"
        # …and the compound is exactly the row this file says the field names,
        # modulo the `html[…]` gate. A selector hiding a different row under
        # this field's name is a toggle that paints nothing.
        assert match.replace(f"html[{HIDDEN_ATTRIBUTE}~='{field}']", "").strip() == row


def test_the_gated_rule_declares_display_none_and_nothing_else(css: str) -> None:
    # Asserted on the whole body rather than per field, so a second declaration
    # under any of the three compounds is red: a hide rule that also sets, say,
    # `visibility` is a rule that does not hide.
    assert declarations(gated_group(css).body) == {"display": "none"}


def test_display_none_is_what_takes_a_control_out_of_the_tab_order(css: str) -> None:
    # The workspace row is a BUTTON that opens the editor. `visibility: hidden`
    # leaves it focusable and `opacity: 0` leaves it clickable, so both would
    # leave a control on the badge's only keyboard path that looks absent. The
    # assertion is on the value, so swapping in either is red.
    assert declarations(gated_group(css).body)["display"] == "none"


# ----------------------------------------------------------------- the cascade


def test_nothing_declared_later_outranks_the_gated_rule_on_any_of_the_three_rows(
    css: str,
) -> None:
    """The assertion jsdom cannot make.

    Every top-level rule in the sheet that reaches one of the three rows is
    compared with the gated rule on (specificity, source order). A competitor
    that ties or wins on specificity AND comes later in the file takes
    ``display`` back, and the toggle then does nothing at all — in a browser, in
    a way no browser-less test and no needle-shaped assertion can see.
    """
    group = gated_group(css)
    rules = sheet_rules(css)
    assert len(rules) > 500, (
        f"the scan found only {len(rules)} rules; index.css declares thousands, so "
        "a regex that stopped matching would silently measure almost nothing"
    )

    offenders: list[str] = []
    for field, row in GATED_ROWS.items():
        gated = next(c.strip() for c in group.prelude.split(",") if f"~='{field}'" in c)
        gated_spec = specificity(gated)
        for rule in rules:
            if rule.offset < group.offset or rule.prelude == gated:
                continue
            if not reaches(rule.prelude, row):
                continue
            display = declarations(rule.body).get("display")
            if display is None or display == "none":
                continue
            spec = specificity(rule.prelude)
            if spec >= gated_spec:
                offenders.append(
                    f"{field}: `{rule.prelude}` at {rule.offset} sets display:{display} "
                    f"with specificity {spec} >= the gated rule's {gated_spec}"
                )
    assert not offenders, "a later, no-weaker rule takes display back:\n" + "\n".join(
        offenders
    )


def test_a_nested_rule_cannot_outrank_the_gated_rule_either(css: str) -> None:
    """The same question inside the at-rules.

    A gated row can be re-declared inside a media query or a container band, and
    a band is a place somebody reaches for when a badge "looks wrong at one
    width". The band condition does not add specificity, so a bare
    ``.os-navbar-identity-title`` inside a band ties the gated rule's class count
    only if it also lands later in the file — which it does, because bands sit
    at the end. So this asserts the gated rule WINS on class count against every
    class-only rival, banded or not.
    """
    group = gated_group(css)
    for field, row in GATED_ROWS.items():
        gated = next(c.strip() for c in group.prelude.split(",") if f"~='{field}'" in c)
        gated_spec = specificity(gated)
        for block in rule_blocks(css, "." + re.findall(r"\.([A-Za-z0-9_-]+)", row)[0]):
            # `rule_blocks` reports the prelude INCLUDING a leading block
            # comment, and this sheet's rules carry long ones. Scored raw, a
            # comment's own `.class` and `#id` look-alikes outrank everything and
            # the comparison is meaningless — so the comment goes first.
            prelude = re.sub(r"\s+", " ", _strip_comments(block.prelude)).strip()
            # The gated group itself is the rule being defended, and
            # `rule_blocks` reports a group's prelude whole — so the skip is on
            # the attribute, not on string equality with one compound.
            if HIDDEN_ATTRIBUTE in prelude:
                continue
            if "display" not in declarations(block.body):
                continue
            # Each compound of a grouped rival is its own rule as far as the
            # cascade is concerned, so each is scored on its own.
            for compound in (c.strip() for c in prelude.split(",")):
                if not compound:
                    continue
                assert specificity(compound) < gated_spec, (
                    f"{field}: `{compound}` (offset {block.start}) ties or beats the "
                    f"gated rule and could take display back"
                )


def test_the_gated_rule_beats_the_base_display_it_has_to_outrank(css: str) -> None:
    """The positive case, so the scan above is not vacuous.

    ``.os-navbar-identity-subtitle`` IS declared with a competing ``display`` in
    this sheet, one class lower. The gated rule has to beat it, and that is
    computed rather than assumed — and it is the `html[…]` type selector that
    buys the extra class count.
    """
    base = [
        declarations(block.body)["display"]
        for block in rule_blocks(css, ".os-navbar-identity-subtitle")
        if "display" in declarations(block.body)
    ]
    assert base, "the base rule this has to outrank is expected to set display"
    assert set(base) == {"inline-flex"}, (
        f"expected the only competing display to be inline-flex, found {set(base)} — "
        "if that changed, the specificity arithmetic above needs rechecking"
    )
    gated = next(
        c.strip() for c in gated_group(css).prelude.split(",") if "~='workspace'" in c
    )
    assert specificity(gated) > specificity(".os-navbar-identity-subtitle")
    assert gated.startswith(f"html[{HIDDEN_ATTRIBUTE}~='workspace']")


# ----------------------------------------------------------------- the ring


def test_the_working_ring_paints_outside_the_box_and_animates_nothing(css: str) -> None:
    blocks = rule_blocks(css, WORKING_RING)
    assert len(blocks) == 1, "exactly one rule may draw the working ring"
    decls = declarations(blocks[0].body)
    # #2110: this used to assert `dashed`, because the dash WAS the non-colour
    # channel. That premise is gone and the assertion moved with it — see
    # `test_the_working_ring_says_working_without_colour` below, which now
    # carries the same intent against the geometry that replaced the dash.
    parts = decls.get("outline", "").split()
    assert len(parts) == 3, f"width, style and colour, and nothing else: {parts}"
    assert parts[2].startswith("var("), "the ring's colour must come from a token"
    assert decls.get("outline-offset") == "1px", "painted outside the border box"
    # Not in layout, so the badge's measured box is the same working or idle —
    # which is what lets the `measure:ci` badge gates measure one geometry.
    assert "border" not in decls and "border-width" not in decls
    assert "padding" not in decls and "margin" not in decls
    # No motion at all, so the indicator cannot be switched off by a
    # reduced-motion user. A `prefers-reduced-motion` guard here would be
    # evidence that there was motion to guard.
    assert "animation" not in decls and "transition" not in decls


def test_the_working_ring_says_working_without_colour(css: str) -> None:
    """The property the dash was pinned for, asserted on what replaced it.

    Why this test exists at all: ``lib/badgeFields.ts`` exempts "busy" from the
    badge's field toggles, and that exemption is only honest if something says
    "busy" to somebody who cannot see colour — because under
    ``prefers-reduced-motion`` the avatar's own pulse is ``animation: none
    !important`` and the ring is the entire signal. The dash used to be that
    channel: a shape difference, readable with no colour perception at all.

    #2110 replaced it with a solid hairline, on the measured grounds that a
    ``2px dashed`` ring at 60% measured 2.03:1 in dark and 2.71:1 in light —
    under the floor, in both schemes, which is a louder way of saying nothing.
    So the channel has to be carried by the GEOMETRY instead, and this asserts
    the three properties that make it one:

      * the ring is ``solid``, because a dash pattern is a motion signifier and
        this ring is deliberately motionless — a static dash reads as a stalled
        animation, most pointedly for the reduced-motion user it exists for;
      * it is no WIDER than the badge's own border, so a working badge reads as
        a badge with a SECOND hairline rather than as one with a thicker edge;
      * and it stands a clear gap outside that border, so the two hairlines are
        two objects and not one blur.

    All three are properties, not literals: a wider ring, a ring at any offset
    but 0, or a dash pattern are each red here.
    """
    ring = declarations(rule_blocks(css, WORKING_RING)[0].body)
    parts = ring.get("outline", "").split()
    assert len(parts) == 3
    assert parts[1] == "solid", (
        f"the ring is {parts[1]!r}: a dash pattern promises motion this rule "
        "deliberately never produces, and reads as a stalled animation"
    )
    width = re.fullmatch(r"([\d.]+)px", parts[0])
    assert width is not None, f"the ring's width must be a length, got {parts[0]!r}"
    # The badge declares `border` as a shorthand and `declarations()` does not
    # expand shorthands, so the width is read out of the shorthand rather than
    # from a `border-width` key that this stylesheet never writes.
    badge_border = declarations(rule_blocks(css, ".os-agent-pill")[0].body).get("border")
    badge_width = re.match(r"([\d.]+)px", badge_border or "")
    assert badge_width is not None, f"the badge's own border width, got {badge_border!r}"
    assert float(width.group(1)) <= float(badge_width.group(1)), (
        f"the ring is {width.group(1)}px against the badge's own "
        f"{badge_width.group(1)}px border; a ring wider than the edge it "
        "imitates is a thicker edge, not a second hairline"
    )
    offset = re.fullmatch(r"([\d.]+)px", ring.get("outline-offset", ""))
    assert offset is not None and float(offset.group(1)) >= 0.75, (
        f"the ring stands {ring.get('outline-offset')!r} off the badge's border; "
        "under 0.75px of bare surface between them the two hairlines are one blur"
    )


def test_the_working_ring_adds_no_stacking_trigger(css: str) -> None:
    # #1719 and #1879 shipped the same defect twice: a stacking trigger on the
    # wrong element trapped this badge behind the transcript. The badge's own
    # `transform` and `z-index` are #1879's and are load-bearing — it is a
    # stacking context at 31 on purpose — so those are PINNED below rather than
    # banned. What must not happen is a NEW trigger, and the one that bit twice
    # was `backdrop-filter` on the band the badge used to live inside.
    BANNED = {
        "backdrop-filter",
        "filter",
        "perspective",
        "mix-blend-mode",
        "isolation",
        "will-change",
        "contain",
        "mask",
        "clip-path",
    }
    # `transform` and `z-index` join the list for the RING only, and they are the
    # sharpest two. The badge's own `transform` is the load-bearing percentage
    # anchor #2093 settled, so a LATER rule setting `transform` on the same element
    # OVERRIDES that anchor instead of composing with it — the badge stops being
    # centred by its own height, and an animated one would be motion no
    # reduced-motion guard covers, because the guard is on the badge's own
    # `transition`. Both are banned on the badge's rule too, and there they are
    # PINNED as #1879's rather than banned.
    RING_BANNED = BANNED | {"transform", "z-index"}
    ring = declarations(rule_blocks(css, WORKING_RING)[0].body)
    assert sorted(RING_BANNED & set(ring)) == [], (
        f"the ring must not create a context or move the badge: "
        f"{sorted(RING_BANNED & set(ring))}"
    )

    badge = declarations(rule_blocks(css, ".os-agent-pill")[0].body)
    assert sorted(BANNED & set(badge)) == [], (
        "no stacking trigger may be added to the badge itself"
    )
    # …and the levels #1719 / #1879 settled are still the levels. A ring that
    # needed a `z-index` of its own to be seen would be red here.
    assert badge.get("z-index") == "31"
    # The badge's vertical anchor is a FRACTION of its own height, and its
    # magnitude is greater than half — so the badge still overlaps the navbar band
    # rather than hanging clear below it. Asserted as a property, not as the
    # literal 50%: #2093 moved it to 87.5% because at 50% the badge's lower edge
    # painted over the first transcript row of every chat (measured at 12.59px at
    # the role tier, 10.20px with a single label). The clearance that change bought
    # is asserted where it can be measured — in a real browser, by
    # `scripts/measure-chat-chrome.mjs`, which fails below 2px.
    #
    # The `> 50` half is the part this file is really guarding: a `calc()` offset,
    # or anchoring the badge's bottom on the edge, would satisfy "is a fraction"
    # and silently re-break #1879.
    anchor = re.fullmatch(r"translate\(-50%,\s*(-?[\d.]+)%\)", badge.get("transform", ""))
    assert anchor is not None, f"the badge must stay centred by a percentage anchor, got {badge.get('transform')!r}"
    assert abs(float(anchor.group(1))) > 50
    band = declarations(rule_blocks(css, ".os-chat-header")[0].body)
    assert band.get("z-index") == "30"
    # The band must be a stacking context so the badge's level is decided in the
    # PANE's context, beside it, and never underneath it — and it must get there
    # from `position: relative` + `z-index` alone. It used to also carry a
    # `backdrop-filter` (the glass tint it used to paint); the band paints nothing
    # now, so a trigger here would only trap descendants again.
    assert sorted(BANNED & set(band)) == [], (
        f"no stacking trigger may sit on the band: {sorted(BANNED & set(band))}"
    )


def test_the_working_ring_takes_a_token_defined_in_both_colour_schemes(css: str) -> None:
    ring = declarations(rule_blocks(css, WORKING_RING)[0].body)
    outline = ring.get("outline", "")
    assert "var(--color-primary)" in outline
    assert not re.search(r"#[0-9a-fA-F]{3,8}\b", outline), "theme tokens, not raw hex"

    themes = re.findall(r'@plugin "daisyui/theme"\s*\{(.*?)\n\}', css, re.S)
    assert len(themes) == 2, "one daisyui theme block per colour scheme"
    values = []
    for theme in themes:
        hit = re.search(r"--color-primary:\s*([^;]+);", theme)
        assert hit is not None, "both schemes must define --color-primary"
        values.append(hit.group(1).strip())
    # A single value copied into both schemes would be a token the other scheme
    # cannot read, and one screenshot would not show it.
    assert values[0] != values[1]


def test_neither_new_rule_declares_a_text_size(css: str) -> None:
    # The gated rows disappear or they do not, and neither state may depend on
    # the text scale — `font_scale` does not reach web text on the device, so
    # the measured 1.0× / 1.5× coverage is `measure:ci` driving Chromium against
    # the BUILT sheet with a 24px root. This is the property that keeps that
    # coverage meaningful for these two rules.
    bodies = [gated_group(css).body, rule_blocks(css, WORKING_RING)[0].body]
    for body in bodies:
        decls = declarations(body)
        for prop in ("font-size", "line-height", "font-family", "letter-spacing"):
            assert prop not in decls, f"{prop} must not be set by a #1901 rule"
    assert not re.search(r"#[0-9a-fA-F]{3,8}\b", gated_group(css).body)

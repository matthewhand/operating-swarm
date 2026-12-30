"""The group-relation caption on a rail row, read off the PARSED stylesheet.

Why this file exists at all
---------------------------
The vitest half (``webui/frontend/src/components/__tests__/RailGroupRelationRow.test.tsx``)
mounts the real rail and finds the caption. **jsdom never applies a stylesheet**,
so nothing in that run would notice if the caption had been given a background,
a border or a literal hue — the DOM would be byte-identical either way — or if
``white-space: nowrap`` had been deleted and the caption quietly became a second
line box in the rail name's line at the narrow tiers. The React assertions cover
the *markup*; this file covers the *cascade*, and the two exist because one
language's DOM is not the other's cascade. Same split, same reason, as
``tests/unit/test_grouping_relation_surfaces_1905.py``.

What each assertion is for
--------------------------
* **No painted box.** ``AGENTS.md`` §3 puts role colour on
  ``.os-agent-role-badge`` alone and forbids it reaching a rail row, and a
  relation is a structural property rather than a state — the one coloured box in
  the whole taxonomy is ``.os-rig-unconfigured``, which is a *state*. A border or
  a fill on the rail caption would also be the affordance §3 names as wrong.
* **Every colour resolves through a theme token.** A literal is a claim about one
  theme; this surface has to survive both of the operator's themes.
* **One line box, always.** ``#1921`` measured that every rail label occupies
  exactly one line box at every reachable tier. A caption allowed to wrap would
  make a group's row taller than a seat's for the same content, and it would do
  so only on the rows nobody measures by hand.

Why no substring needle
-----------------------
A bare ``assert "nowrap" in css`` would pass on the word inside this file's own
comments, and on the word inside any other rule. Every positive assertion goes
through :func:`rule_bodies` / :func:`declaration` / :func:`declarations`, which
brace-match a rule body and skip comment ranges, so a reformat is not a failure
while a different *value* still is.
"""

from __future__ import annotations

import re
from pathlib import Path

from helpers.css_rules import declaration, declarations, read_css, rule_bodies

REPO = Path(__file__).resolve().parents[2]
SHEET = REPO / "webui" / "frontend" / "src" / "index.css"

#: The two selectors the caption renders. Asserted for presence first: a rule
#: deleted entirely has no body to read, so without that step "the rule is gone"
#: and "the rule says nothing" would be indistinguishable to ``declaration()``.
SURFACES = (".os-rail-relation", ".os-rail-relation__name")

#: The name rule — the one that paints the words. The wrapper only lays out.
NAME_RULE = ".os-rail-relation__name"


def css() -> str:
    return read_css(SHEET)


def test_the_sheet_declares_every_surface_the_caption_renders() -> None:
    sheet = css()
    missing = [surface for surface in SURFACES if not rule_bodies(sheet, surface)]
    assert not missing, f"the group-relation caption has no rule for: {missing}"


def test_the_caption_paints_nothing_and_outlines_nothing() -> None:
    """A rail row gains no fill, no border, no ring.

    ``AGENTS.md`` §3: role colour belongs only on ``.os-agent-role-badge`` and
    must never reach a rail row. A relation is the other thing a hue would be
    tempting to mean, and ``concurrent`` and ``sequential`` are opposites, so one
    hue could not carry both without the colour becoming the signal instead of
    the words. ``box-shadow`` and ``outline`` are included because an inset ring
    is the shape a "left border" takes in this stylesheet and it is the same
    affordance by another name.
    """
    sheet = css()
    for surface in SURFACES:
        for body in rule_bodies(sheet, surface):
            declared = declarations(body)
            forbidden = [
                prop
                for prop in declared
                if prop.startswith("background")
                or prop.startswith("border")
                or prop in {"box-shadow", "outline"}
            ]
            assert not forbidden, f"{surface} paints a box: {forbidden}"


def test_every_colour_on_the_caption_resolves_through_a_theme_token() -> None:
    sheet = css()
    for surface in SURFACES:
        for body in rule_bodies(sheet, surface):
            for prop, value in declarations(body).items():
                if prop in {"color", "background", "background-color", "border", "border-left"}:
                    assert "var(--color-" in value, f"{surface} {{ {prop}: {value} }} bypasses the tokens"


def test_no_declaration_on_the_caption_hardcodes_a_colour() -> None:
    # Scanned over DECLARATION VALUES, not the file text: a raw regex over the
    # sheet matches ticket numbers in its own comments, which is the rotted
    # assertion this helper exists to replace.
    sheet = css()
    offenders: list[str] = []
    for surface in SURFACES:
        for body in rule_bodies(sheet, surface):
            for prop, value in declarations(body).items():
                if re.search(r"#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(", value):
                    offenders.append(f"{surface} {{ {prop}: {value} }}")
    assert not offenders, f"literal colour values on a theme-token surface: {offenders}"


def test_the_caption_can_truncate_inside_its_own_box() -> None:
    """``min-width: 0`` on **both** of the caption's boxes.

    Both are flex items, and a flex item's default ``min-width: auto`` refuses to
    shrink below its content. Without it the caption does not truncate -- it
    pushes whatever sits beside it off the end of the row, which is #1309's shape
    exactly. On the name span the consequence is visible as a lost ellipsis; on the
    wrapper it is invisible in the DOM and only a real engine sees it.

    This assertion exists because mutation M16 -- deleting ``min-width: 0`` from
    the wrapper alone -- left every other assertion here green. The renderer gate
    caught it; the cascade read did not, and a stylesheet rule is exactly what this
    file is for.
    """
    sheet = css()
    for selector in SURFACES:
        assert declaration(sheet, selector, "min-width") == "0", (
            f"{selector} has no min-width: 0, so the caption cannot truncate and will push its row instead"
        )


def test_the_caption_cannot_take_a_second_line_box() -> None:
    """``#1921``'s contract, on the caption.

    The rail name is one line box at every reachable tier. A caption that could
    wrap would be the second, which would make a group's row a different height
    from a seat's for identical content — and only on the rows nobody re-measures
    by hand. Truncation is the row's existing answer (``text-overflow:
    ellipsis``), so the caption takes it too rather than inventing a wrap.
    """
    sheet = css()
    assert declaration(sheet, NAME_RULE, "white-space") == "nowrap"
    assert declaration(sheet, NAME_RULE, "overflow") == "hidden"
    assert declaration(sheet, NAME_RULE, "text-overflow") == "ellipsis"


def test_the_caption_is_legible_at_the_size_it_claims() -> None:
    """A relation rendered too small is a relation nobody reads.

    0.5rem is the floor and it is a floor, not a target: this reads the value and
    compares it, so shrinking the caption has to be a deliberate edit that fails
    here rather than a quiet one nobody notices.
    """
    sheet = css()
    size = declaration(sheet, NAME_RULE, "font-size")
    assert size is not None, f"{NAME_RULE} has no font-size, so its height is unstated"
    rems = float(re.sub(r"[^0-9.]", "", size))
    assert rems >= 0.5, f"{NAME_RULE} font-size {size} is below the legible floor"
    assert declaration(sheet, NAME_RULE, "font-weight") == "600"


def test_the_caption_declares_no_motion() -> None:
    """Nothing here animates today.

    Asserted as the absence of a declaration on these two rules rather than as
    the absence of the word from the file, because ``index.css`` is one large
    sheet with plenty of legitimate transitions in it.
    """
    sheet = css()
    for surface in SURFACES:
        assert declaration(sheet, surface, "transition") is None, f"{surface} animates"
        assert declaration(sheet, surface, "animation") is None, f"{surface} animates"
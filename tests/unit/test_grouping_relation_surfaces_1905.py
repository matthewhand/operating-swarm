"""#1905 — the grouping-relation surfaces, read off the PARSED stylesheet.

Why this file exists at all
---------------------------
**jsdom never applies a stylesheet.** The frontend half of this change
(``webui/frontend/src/lib/__tests__/GroupingRelationStyles1905.test.ts`` and the
``RigTopologyView`` suite) asserts the rendered structure, and nothing in a vitest
run would notice if someone deleted a rule from
``webui/frontend/src/components/groupingRelationSurfaces.css`` or reverted a
token to a literal: the React tests would still mount the same divs and find the
same class names. So the *stylesheet* read is duplicated here, on the same parsed
helper (:mod:`tests.helpers.css_rules`), the way
``tests/unit/test_viewport_height_unit_1948.py`` duplicates it.

What each assertion is for
--------------------------
* **No raw colour.** Every rule on this surface has to resolve through a DaisyUI
  token, because a literal is a claim about one theme and this file has to survive
  both operator themes. ``--color-*`` and ``color-mix(...) over --color-*`` count;
  ``#6366f1`` does not.
* **The relation is a word, not a hue.** ``.os-composer-relation__name`` and
  ``.os-rig-relation__name`` carry no ``background``, no ``border`` and no
  ``color`` that is a literal. This is the same rule ``AGENTS.md`` §3 states for
  the role badge — role colour belongs only on ``.os-agent-role-badge`` and must
  never reach a row — applied to the one other thing that might have been
  tempting to colour: the relation.
* **Both relations are marked differently, not differently coloured.** The
  ``handoff`` and ``as_tool`` grants get a solid and a dashed left rule, so the
  distinction survives monochrome; the channel name is in the text beside each.
* **Reduced motion is guarded.** The block exists, and it covers the surfaces
  rather than one of them, so a surface added later without a guard is a visible
  diff rather than an invisible one.

Why no substring needle
-----------------------
A bare ``assert "prefers-reduced-motion" in css`` would pass on the word inside
this file's own comments. Every positive assertion below goes through
:func:`rule_bodies` / :func:`declaration_in` / :func:`declarations`, which
brace-match the rule body, skip comment ranges, and normalise whitespace — so a
reformat is not a failure while a different *value* still is.
"""

from __future__ import annotations

import re
from pathlib import Path

from helpers.css_rules import (
    declaration,
    declaration_in,
    declarations,
    read_css,
    rule_bodies,
)

REPO = Path(__file__).resolve().parents[2]
SHEET = REPO / "webui" / "frontend" / "src" / "components" / "groupingRelationSurfaces.css"

#: Every selector this change is responsible for. A rule that is deleted entirely
#: has no body to read, so the accounting below asserts the rule is PRESENT before
#: asserting anything about its declarations — otherwise "the rule is gone" and
#: "the rule says nothing" would look the same to a caller of :func:`declaration`.
SURFACES = (
    ".os-composer-relation",
    ".os-composer-relation__name",
    ".os-composer-relation__short",
    ".os-composer-relation__summary",
    ".os-composer-relation__note",
    ".os-rig-relation",
    ".os-rig-relation__name",
    ".os-rig-relation__short",
    ".os-rig-unconfigured",
    ".os-rig-grants",
    ".os-rig-grants__caption",
    ".os-rig-grants__list",
    ".os-rig-grant",
    ".os-rig-grant__channel",
    ".os-rig-grant__target",
)

#: The two relations' name rules. Neither may carry colour of its own.
RELATION_NAME_RULES = (".os-composer-relation__name", ".os-rig-relation__name")


def css() -> str:
    return read_css(SHEET)


def test_the_sheet_exists_and_declares_every_surface() -> None:
    sheet = css()
    assert SHEET.is_file(), f"the relation stylesheet is missing at {SHEET}"
    # Presence is read with `rule_bodies`, which skips comment ranges. It is not
    # read with `selectors`: that helper's regex captures whatever text sits
    # between the previous `}` and this `{`, so a rule whose predecessor is a
    # comment reads as `<comment text> .selector` and a rule that EXISTS looks
    # absent. That is the "a needle that passes on a comment" failure inverted.
    missing = [surface for surface in SURFACES if not rule_bodies(sheet, surface)]
    assert not missing, f"these relation surfaces have no rule in {SHEET.name}: {missing}"


def test_the_composer_imports_the_sheet_so_the_pane_is_never_unstyled() -> None:
    # The composer renders the topology without the settings pane's chunk. If the
    # sheet were only imported by the pane, the editor would get unstyled markup —
    # and the relation caption, which is the whole design, would silently lose its
    # sizing. This reads the import, because "the file exists" is not "it loads".
    composer = (REPO / "webui" / "frontend" / "src" / "components" / "TeamComposer.tsx").read_text(encoding="utf-8")
    view = (REPO / "webui" / "frontend" / "src" / "components" / "RigTopologyView.tsx").read_text(
        encoding="utf-8"
    )
    assert "./groupingRelationSurfaces.css" in composer
    assert "./groupingRelationSurfaces.css" in view


def test_no_rule_on_this_sheet_hardcodes_a_colour() -> None:
    # A literal colour is a claim about one theme, and this surface has to survive
    # both. Tokens (``--color-*``) and ``color-mix`` over them do; hex does not.
    #
    # Scanned over DECLARATION VALUES, not over the file text. A raw `re.findall`
    # over the sheet matches the `#1905` in this file's own comment — four hex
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
    sheet = css()
    offenders: list[str] = []
    for surface in SURFACES:
        for body in rule_bodies(sheet, surface):
            for prop, value in declarations(body).items():
                if prop in {"color", "background", "background-color", "border", "border-left"}:
                    if "var(--color-" not in value:
                        offenders.append(f"{surface} {{ {prop}: {value} }}")
    assert not offenders, f"colour declarations that bypass the theme tokens: {offenders}"


def test_the_relation_is_named_in_words_not_painted() -> None:
    # The relation is a structural property, so it is carried by a word. Colouring
    # it would make the hue the signal — which is the mistake the role badge
    # already learned to avoid, since role colour belongs only on
    # `.os-agent-role-badge` and must never reach a rail row.
    sheet = css()
    for selector in RELATION_NAME_RULES:
        for body in rule_bodies(sheet, selector):
            declared = declarations(body)
            for forbidden in ("background", "background-color", "border", "border-left"):
                assert forbidden not in declared, (
                    f"{selector} declares {forbidden}; the relation must not be a painted box"
                )
        # And it is still legible: a relation rendered in a vanishing size is a
        # relation nobody reads.
        assert declaration(sheet, selector, "font-weight") == "600"


def test_both_grant_channels_are_marked_differently_not_merely_differently_coloured() -> None:
    # `handoff` and `as_tool` are different relationships — `rig_topology.py` maps
    # them to `delegates_to` and `collaborates_with` — so they get a solid and a
    # dashed left rule. A dash pattern is a SHAPE, so the distinction survives
    # monochrome; the channel name in the text beside each survives a screen
    # reader. Only the hue would not.
    sheet = css()
    handoff = declaration(sheet, '.os-rig-grant[data-grant-channel="handoff"]', "border-left")
    as_tool = declaration(sheet, '.os-rig-grant[data-grant-channel="as_tool"]', "border-left")
    assert handoff is not None and as_tool is not None, "a grant channel lost its mark"
    assert handoff != as_tool, "both grant channels carry the same mark"
    assert "dashed" in as_tool and "dashed" not in handoff


def test_unconfigured_is_the_only_painted_box_and_it_borrows_the_warning_token() -> None:
    # A *state*, not a relation — which is the only reason it may take a token
    # hue without turning a hue into a meaning.
    sheet = css()
    declared = declarations(rule_bodies(sheet, ".os-rig-unconfigured")[0])
    assert "var(--color-warning)" in declared.get("border", "")
    assert "var(--color-warning)" in declared.get("background-color", "")
    # And no other rule on the sheet paints a box.
    for surface in SURFACES:
        if surface == ".os-rig-unconfigured":
            continue
        for body in rule_bodies(sheet, surface):
            flat = declarations(body)
            assert not any(prop.startswith("background") for prop in flat), (
                f"{surface} paints a background; only an unconfigured state may"
            )


def test_reduced_motion_is_guarded_on_every_relation_surface() -> None:
    # Asserted on the parsed block, not on the word: the string appears in this
    # sheet's own comments, where a substring needle would happily find it.
    # `declaration_in` is comment-aware AND reads the value, so it answers both
    # "is there a guard" and "does it cover this surface" in one question — which
    # a grouped selector list cannot, because a grouped prelude reads as one
    # string with newlines in it.
    sheet = css()
    assert rule_bodies(sheet, "@media (prefers-reduced-motion: reduce)"), (
        "there is no prefers-reduced-motion block on the relation surfaces"
    )
    for surface in (".os-composer-relation", ".os-rig-relation", ".os-rig-unconfigured", ".os-rig-grant"):
        guarded = declaration_in(
            sheet, surface, "transition", within="@media (prefers-reduced-motion: reduce)"
        )
        assert guarded == "none !important", (
            f"{surface} is not covered by the reduced-motion guard (read {guarded!r})"
        )


def test_no_animation_is_declared_outside_the_guard() -> None:
    # Nothing on these surfaces should move at all. An `@keyframes` here would be
    # motion with no reduced-motion story, and this is the assertion that keeps
    # one from being added quietly.
    sheet = css()
    assert "@keyframes" not in sheet, "the relation surfaces declare a keyframe; nothing here should move"
    for selector in (".os-composer-relation", ".os-rig-relation", ".os-rig-unconfigured", ".os-rig-grant"):
        assert declaration(sheet, selector, "transition") is None, (
            f"{selector} declares an unconditional transition"
        )
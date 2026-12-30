"""The `Modal` height chain: a box that pins its own height has to hand a
definite one to its content region.

The defect
----------
`Modal`'s `wizard` size is `h-[85vh] overflow-hidden flex flex-col`: the box
takes a definite height from the viewport and clips its own overflow, which is
only safe if the content region below it takes the leftover. It did not. The
region sat in that flex column as a plain `flex-basis: auto` child with the
automatic minimum size still applied, so it sized itself to its own content —
never shorter than its content, and never able to shrink to the leftover. Every
`height: 100%` beneath it therefore resolved against an indefinite height and
computed to `auto`, and a wrapper carrying `overflow-y-auto` grew to fit its
content and never scrolled. The form was clipped past the bottom of the dialog
instead, and nothing inside the dialog could reach it.

Measured, in Chromium, at 1.5x text in an 800px window: the wrapper reported
`scrollHeight === clientHeight` (1167 == 1167) with `scrollTop` pinned at 0, and
the first field sat at y=721 in a viewport 800 tall. `npm run measure:ci` owns
that claim — a class list cannot distinguish a region that scrolls from one that
cannot, and jsdom has no layout engine at all.

What is asserted here
--------------------
The contract the stylesheet depends on, so the next size added to the map cannot
silently reintroduce the same break. Every entry that pins a definite height AND
hides its own overflow must be paired with the flex contract on the rendered
`.modal-content`. This reads the class strings out of the source, so it fails on
the class list itself rather than passing on a comment that mentions it.

Two entries are deliberately exempt, and saying why is the point of the rule
rather than an exception to it:

* `sm`/`md`/`lg`/`xl`/`2xl` cap with `max-h-[90vh] overflow-y-auto`. Those boxes
  are not flex columns and they scroll THEMSELVES, so nothing below them needs a
  definite height — the content region is free to be as tall as its content,
  which is what makes the box scroll.
* `sheet` is `h-full max-h-full ... overflow-hidden`, whose height comes from the
  sheet's own host. `AgentConfigSidepane` passes `flex min-h-0 max-w-sm flex-col`
  as `className`, so it is a flex column too and takes the contract as well.
  Its content region does not read the height (it holds no `h-full` descendant),
  so the contract is inert there — which `measure-agent-identity-2096` confirms
  by measuring the sidepane's disclosure and action-row rectangles unchanged
  across the two trees.
"""

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
MODAL = REPO / "webui" / "frontend" / "src" / "components" / "DaisyUI" / "Modal.tsx"

# Tailwind height utilities that make an axis definite: a viewport/length unit
# in brackets, or `h-full` (which resolves against a definite ancestor).
DEFINITE_HEIGHT = re.compile(r"(?:^|\s)h-(?:\[[^\]]+\]|full|100)(?:\s|$)")
OVERFLOW_HIDDEN = re.compile(r"(?:^|\s)overflow-hidden(?:\s|$)")
SIZE_ENTRY = re.compile(r"^\s*(?:'([^']+)'|(\w+)):\s*'([^']*)'", re.MULTILINE)


def _source() -> str:
    return MODAL.read_text(encoding="utf-8")


def _size_classes() -> dict:
    """The `sizeClasses` map, read as the class strings it assigns.

    Parsed rather than substring-matched so an entry added for a different
    reason cannot satisfy the height rule with a class mentioned in a comment.
    """
    block = re.search(r"const sizeClasses = \{(.*?)\n  \}", _source(), re.DOTALL)
    assert block, "Modal.tsx no longer declares `sizeClasses`; this rule cannot be read"
    out = {}
    for quoted, bare, classes in SIZE_ENTRY.findall(block.group(1)):
        out[quoted or bare] = classes
    assert out, "no size entries parsed out of `sizeClasses`"
    return out


def _modal_content_classes() -> str:
    """The className on the `.modal-content` div, as the browser receives it."""
    match = re.search(r'<div className="([^"]*\bmodal-content\b[^"]*)">', _source())
    assert match, "Modal.tsx no longer renders a `.modal-content` div"
    return match.group(1)


def test_every_size_is_accounted_for_in_the_map():
    """Guards the parser above against silently matching nothing.

    A regex that finds no entries would make `test_pinned_height_boxes_...`
    vacuously true, which is the shape of a gate that measures nothing.
    """
    classes = _size_classes()
    assert set(classes) >= {"sm", "md", "lg", "xl", "2xl", "wizard", "sheet"}, (
        f"sizeClasses lost entries: {sorted(classes)}"
    )


def test_pinned_height_boxes_get_a_definite_content_region():
    """The fix, as an invariant rather than a diff.

    Red before it: the `wizard` entry pins `h-[85vh]` and hides its overflow,
    and `.modal-content` carried neither `flex-1` nor `min-h-0`, so the region
    sized itself to its content and every `h-full` beneath it computed to
    `auto`.
    """
    content = _modal_content_classes()
    offenders = []
    for name, classes in _size_classes().items():
        if not (DEFINITE_HEIGHT.search(classes) and OVERFLOW_HIDDEN.search(classes)):
            continue
        missing = [u for u in ("flex-1", "min-h-0") if u not in content]
        if missing:
            offenders.append(f"{name}={classes!r} is missing {missing} on .modal-content")
    assert not offenders, (
        "a box that pins its height and clips its overflow must hand a definite "
        "one to .modal-content, or every h-full below it resolves to auto: "
        + "; ".join(offenders)
    )


def test_scroll_y_cap_sizes_do_not_claim_the_contract():
    """The sizes that scroll the box itself are excluded from the rule.

    Not an exemption for convenience: `max-h-[90vh] overflow-y-auto` with no
    flex column means the box scrolls, so a content region as tall as its
    content is exactly right. If one of these ever becomes a flex column the
    rule above will start covering it, and this test is what will say so.
    """
    for name, classes in _size_classes().items():
        self_scrolling = re.search(r"(?:^|\s)overflow-y-auto(?:\s|$)", classes)
        flex_column = re.search(r"(?:^|\s)flex(?:\s|$)", classes)
        assert not (self_scrolling and flex_column), (
            f"size {name!r} both scrolls itself and declares a flex column, so it "
            "needs the pinned-height contract too — extend the rule, do not exempt it"
        )


def test_the_content_region_is_not_turned_into_a_flex_container():
    """`flex-1` sets `flex: 1 1 0%`, which is inert unless the parent is a flex
    container — and `display: flex` here would NOT be inert.

    `AgentConfigSidepane` declares `flex-1` on its own root and passes
    `flex min-h-0 max-w-sm flex-col` to the box. If `.modal-content` became a
    flex container, that `flex-1` would start resolving against the dialog chrome
    instead of doing nothing, moving a different surface's layout from a change
    made for this one. `measure-agent-identity-2096` reads the computed
    `display` for both hosts and fails if it is not `block`.
    """
    content = _modal_content_classes()
    assert "modal-content" in content
    for utility in ("flex ", "flex-col", "grid"):
        assert utility not in content, (
            f".modal-content carries {utility!r}, which is a layout change for "
            "every host that renders one — not a no-op"
        )
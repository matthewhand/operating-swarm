"""Parsed CSS rule reads, for the properties that really do live in a stylesheet.

Why this exists
---------------
``assert "grid-template-columns: repeat(2, minmax(0, 1fr))" in css`` is the
canonical rotted assertion in this repo. It breaks the moment the grid is
re-tuned (it was, in #1262) even though the *behaviour* is intact, and it
passes when the same declaration shows up on some unrelated selector — in a
6,400-line ``index.css`` there are four different ``white-space: pre-wrap``
declarations, so the old pin could not tell the composer's from a routine
dry-run card's.

:func:`rule_bodies` brace-matches each rule body, so nested ``@media`` /
``@container`` / ``@keyframes`` blocks are read whole rather than truncated at
the first ``}``. :func:`declarations` normalises whitespace, so a reformat or
a value written with different spacing is not a failure while a *different
value* still is.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

__all__ = [
    "read_css",
    "rule_bodies",
    "rule",
    "declarations",
    "declaration",
    "declaration_in",
    "selectors",
    "CssBlock",
    "rule_blocks",
    "at_rule_blocks",
    "innermost_block",
    "unconditional_rule",
    "width_range",
]

_AT_RULE = re.compile(r"@[\w-]+")


def read_css(path: Path | str) -> str:
    return Path(path).read_text(encoding="utf-8")


def _balanced_bodies(css: str, selector: str) -> list[str]:
    """Every brace-matched body whose prelude ends with ``selector``."""
    out: list[str] = []
    for match in re.finditer(re.escape(selector), css):
        at = match.end()
        # The selector must be a whole compound in its prelude: only whitespace
        # then `{` (or `,` for a grouped selector) may follow. That rejects
        # `.os-fav-tile` matching inside `.os-fav-tile .os-stacked-avatars`,
        # `.os-fav-tile:hover`, and `.os-fav-grid--active` — three different
        # rules that a plain substring would all satisfy.
        tail = at
        while tail < len(css) and css[tail] in " \t\r\n":
            tail += 1
        if tail >= len(css) or css[tail] not in "{,":
            continue
        open_at = css.find("{", at)
        if open_at == -1:
            continue
        close_at = _matching_brace(css, open_at)
        if close_at == -1:
            continue
        out.append(css[open_at + 1 : close_at])
    return out


def _matching_brace(css: str, open_at: int) -> int:
    depth = 0
    for i in range(open_at, len(css)):
        char = css[i]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return i
    return -1


def rule_bodies(css: str, selector: str) -> list[str]:
    """All bodies for ``selector`` in source order (a repeated selector gives many)."""
    return _balanced_bodies(css, selector)


def rule(css: str, selector: str) -> str:
    """The first body for ``selector``, or ``''``."""
    bodies = _balanced_bodies(css, selector)
    return bodies[0] if bodies else ""


def selectors(css: str) -> list[str]:
    """Every selector/at-rule prelude in the sheet, in source order."""
    out: list[str] = []
    for match in re.finditer(r"([^{}]+)\{", css):
        prelude = match.group(1).strip()
        if prelude:
            out.append(prelude)
    return out


def declaration_in(css: str, selector: str, prop: str, *, within: str) -> str | None:
    """``prop`` on the rule for ``selector`` inside the body of ``within``.

    For nested rules — a ``prefers-reduced-motion`` block that carries a media
    guard on every one of its selectors.
    """
    for body in _balanced_bodies(css, within):
        for inner in _balanced_bodies(body, selector):
            value = declarations(inner).get(prop.lower())
            if value is not None:
                return value
    return None


def declarations(body: str) -> dict[str, str]:
    """``{'white-space': 'pre-wrap'}`` for a rule body, comments stripped.

    Chunks containing a brace are skipped: a body taken from an at-rule still
    holds the nested rule's selector text, and a pseudo-class in that selector
    (``html:not(...)``) would otherwise be parsed as a declaration whose
    property is ``html``.

    Custom properties (``--os-viewport-h: 100dvh``) come back like any other
    property. They used to be dropped by the property pattern below, which made
    ``declaration(css, ":root", "--os-anything")`` answer ``None`` —
    indistinguishable from "this rule does not set it", and the wrong answer for
    a stylesheet whose design-token vocabulary is entirely custom properties.
    Strictly additive: no key that used to be returned changes.
    """
    body = re.sub(r"/\*.*?\*/", " ", body, flags=re.S)
    flat = re.sub(r"\s+", " ", body)
    out: dict[str, str] = {}
    for decl in flat.split(";"):
        if ":" not in decl or "{" in decl:
            continue
        prop, _, value = decl.partition(":")
        prop = prop.strip().lower()
        if not re.fullmatch(r"(--[a-z0-9-]+|-?[a-z][a-z0-9-]*)", prop):
            continue
        out[prop] = value.strip()
    return out


def declaration(css: str, selector: str, prop: str) -> str | None:
    """The value ``prop`` takes in the *first* body for ``selector``.

    ``None`` when the rule or the declaration is absent, so callers can assert
    on the absence explicitly rather than on a substring not appearing.
    """
    body = rule(css, selector)
    if not body:
        return None
    return declarations(body).get(prop.lower())


# ── the band locator ────────────────────────────────────────────────────
#
# The functions above answer "what does this rule say". The four below answer
# "which at-rule is this rule inside, and what does that at-rule MEAN", which is
# the only way a test can state a band as a fact rather than as a copy of its
# text. They are the Python twin of the same four in
# ``webui/frontend/src/lib/__tests__/helpers/cssRules.ts``, so the frontend and
# backend halves of one contract read the sheet the same way.
#
# Why not ``indexOf`` the condition and slice to the brace: when a band is
# re-tuned, the OLD condition text often still exists on a NEIGHBOURING band, so
# ``indexOf`` returns a real offset and the test asserts against a neighbour's
# declarations without saying anything is wrong. And when a band is deleted
# outright, ``indexOf`` returns -1 and the slice yields a one-character "band"
# no assertion can tell from a real one.


@dataclass(frozen=True)
class CssBlock:
    """A brace-matched block, with the offsets a band query needs.

    ``start``/``end`` are what make band queries answerable: feed ``start`` to
    :func:`innermost_block` to learn which at-rule encloses a rule, so "is this
    rule inside the one-column band" is a containment question over parsed
    structure rather than a guess about how far into the file the band text sits.
    """

    prelude: str
    body: str
    start: int
    end: int

    def __getitem__(self, key: str):
        """Subscript access, so a caller written against the TypedDict
        shape this helper used to have keeps working.

        Two access styles on one type is a compatibility shim, not a design.
        It exists because callers in the tree index these blocks and main's
        shape is attribute access; the alternative is editing every caller,
        which is a larger change than the subject that needed it.
        """
        if key not in ('prelude', 'body', 'start', 'end',):
            raise KeyError(key)
        return getattr(self, key)


def _comment_ranges(css: str) -> list[tuple[int, int]]:
    return [
        (m.start(), m.end()) for m in re.finditer(r"/\*.*?\*/", css, flags=re.S)
    ]


def _in_comment(ranges: list[tuple[int, int]], offset: int) -> bool:
    return any(start <= offset < end for start, end in ranges)


def _prelude_start(css: str, at: int) -> int:
    for i in range(at - 1, -1, -1):
        if css[i] in "}{;":
            return i + 1
    return 0


def rule_blocks(css: str, selector: str) -> list[CssBlock]:
    """Every brace-matched block whose prelude ends with ``selector``.

    The offset-carrying twin of :func:`rule_bodies`. Comments are skipped, and the
    selector has to be a whole compound in its prelude — only whitespace then
    ``{`` (or ``,`` for a grouped selector) may follow — which is what rejects
    ``.os-rail-search`` matching inside ``.os-rail-search__input``.
    """
    comments = _comment_ranges(css)
    out: list[CssBlock] = []
    from_at = 0
    while True:
        at = css.find(selector, from_at)
        if at == -1:
            break
        from_at = at + len(selector)
        if _in_comment(comments, at):
            continue
        open_at = css.find("{", at)
        if open_at == -1:
            break
        tail = from_at
        while tail < len(css) and css[tail] in " \t\r\n":
            tail += 1
        if tail >= len(css) or css[tail] not in "{,":
            continue
        close_at = _matching_brace(css, open_at)
        if close_at == -1:
            continue
        out.append(
            CssBlock(
                prelude=css[_prelude_start(css, at) : tail].strip(),
                body=css[open_at + 1 : close_at],
                start=at,
                end=close_at + 1,
            )
        )
    return out


def at_rule_blocks(css: str, name: str = "") -> list[CssBlock]:
    """Every at-rule block — ``@container``, ``@media``, ``@supports`` — in order.

    THE way to find a responsive band. Pass ``name`` (e.g. ``"@container"``) to
    restrict.
    """
    comments = _comment_ranges(css)
    pattern = (
        re.escape(name) + r"([^{]*)\{"
        if name
        else r"@[\w-]+([^\{]*)\{"
    )
    out: list[CssBlock] = []
    for m in re.finditer(pattern, css):
        if _in_comment(comments, m.start()):
            continue
        open_at = m.end() - 1
        close_at = _matching_brace(css, open_at)
        if close_at == -1:
            continue
        out.append(
            CssBlock(
                prelude=css[m.start() : open_at].strip(),
                body=css[open_at + 1 : close_at],
                start=m.start(),
                end=close_at + 1,
            )
        )
    return out


def innermost_block(blocks: list[CssBlock], offset: int) -> CssBlock | None:
    """The block in ``blocks`` that most tightly encloses ``offset``.

    "Most tightly" is the largest ``start`` whose range still contains the
    offset, which is the innermost block when the ranges are properly nested.
    """
    best: CssBlock | None = None
    for block in blocks:
        if offset < block.start or offset > block.end:
            continue
        if best is None or block.start > best.start:
            best = block
    return best


def unconditional_rule(css: str, selector: str) -> str:
    """The body of the UNCONDITIONAL rule for ``selector``, or ``''``.

    :func:`rule` answers with the FIRST body, which is the wrong one as soon as a
    selector is also declared inside an at-rule — and both workarounds are worse
    than asking the containment question:

    * reading the first finds a ``prefers-reduced-motion`` rule that only cancels
      a transition, so "this element has no background" becomes indistinguishable
      from "this element has none";
    * merging every body in source order lets a ``@supports not`` FALLBACK
      overwrite the very declaration it is a fallback for.

    Comments are skipped (via :func:`rule_blocks`), so a selector named in prose
    is never read as a rule. The Python twin of ``unconditionalRule`` in
    ``webui/frontend/src/lib/__tests__/helpers/cssRules.ts``.
    """
    guards = at_rule_blocks(css)
    for block in rule_blocks(css, selector):
        if innermost_block(guards, block.start) is None:
            return block.body
    return ""


def width_range(prelude: str) -> dict[str, float]:
    """The px bounds a width condition declares, ``{}`` when it declares none.

    ``"(max-width: 118px)"`` → ``{"max": 118}``; ``"(min-width: 89px) and
    (max-width: 117px)"`` → ``{"min": 89, "max": 117}``. ``rem`` resolves against
    the 16px root the app already assumes, so ``(max-width: 9rem)`` reads 144.

    This is what lets a test state what a band must MEAN — "its ceiling is the
    one-column detent" — instead of restating its text. A band re-tuned to a
    different range then fails the assertion with a number to look at, rather
    than passing against a copy of the old bounds nothing keeps in sync.
    """

    def read(feature: str) -> float | None:
        m = re.search(rf"\(\s*{feature}\s*:\s*([\d.]+)\s*(px|rem)\s*\)", prelude)
        if not m:
            return None
        return float(m.group(1)) * (16 if m.group(2) == "rem" else 1)

    lo, hi = read("min-width"), read("max-width")
    return {**( {"min": lo} if lo is not None else {}), **( {"max": hi} if hi is not None else {})}


# --- added for this branch's tests -----------------------------------------
# `width_px`: the px value a media condition declares, or None when it
# declares none. Needed because these claims are about WHICH band applies —
# the control is only enlarged below 640px — so the band's own bound is part
# of the assertion rather than a detail.

def width_px(condition: str, feature: str = "max-width") -> float | None:
    """The px value a media condition declares, or ``None``.

    ``"(max-width: 118px)"`` -> ``118.0``; ``"(max-width: 48rem)"`` -> ``768.0``,
    resolving ``rem`` against the 16px root the app already assumes. A condition
    with no such feature (``"(hover: hover)"``) returns ``None`` rather than 0,
    so "declares no width bound" and "is bounded to nothing" stay distinct.
    """
    match = re.search(rf"{re.escape(feature)}\s*:\s*([\d.]+)(px|rem)", condition)
    if not match:
        return None
    return float(match.group(1)) * (16 if match.group(2) == "rem" else 1)

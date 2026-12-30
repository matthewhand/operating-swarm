"""Structural reads of a TS/TSX module's *declarations*, for python source pins.

The twin of ``webui/frontend/src/lib/__tests__/helpers/tsSource.ts``, in the same
way ``tests/helpers/css_rules.py`` twins ``helpers/cssRules.ts``.

Why this exists
---------------
Two backend tests asserted on substrings of a frontend file, and both had to be
rewritten without any behaviour changing:

    assert '${path} — branch: ${branch}' in agentWorkspace.ts
    assert 'aria-label="Edit agent"' in chat_surface()

The subtitle was decomposed from one template literal into named parts joined by
``BADGE_LABEL_SEPARATOR``; the pencil's accessible name became
``aria-label={pillEdit.label}``, resolved by ``agentPillChrome``. The strings still
exist in the codebase -- they moved to the module that owns them. A needle cannot
follow a move, so both tests were reported as "pre-existing failures" for hours
instead of being repaired.

So this module reads the declaration: the **value** of an exported ``const``, and
the **body** of a named function. Both are answers a caller can act on and neither
is a copy of a line of source text. Reading ``BADGE_LABEL_SEPARATOR`` tells you
what the module joins with; copying ``${path} — branch: ${branch}`` only tells you
what it used to.

What this module deliberately does NOT do
-----------------------------------------
**It does not read JSX.** That is not an oversight to be finished later; it is a
measurement. There is no TypeScript parser in the python environment and the
backend CI job installs no node, so a TSX read here has to be a hand-rolled
tokenizer. One was written, and it was measured against the compiler:

* on ``App.tsx`` the compiler counts **74** JSX elements (26 opening, 48
  self-closing); the tokenizer counted **72** with one guard set and **44** with
  another -- with no error either time.

A helper whose entire job is to be right about structure cannot return a wrong
count quietly, and every guard added to close one hole was a new place for the
next file to slip through: a ``//`` inside a URL blanked a template literal's own
closing backtick, and a ``"`` inside ``/[\\0*?"<>|\\s]/`` opened a string that ran
on for 8,700 characters. One file in the tree is outright unreadable -- a quote in
JSX text is indistinguishable from the start of a literal.

So the JSX reads live on the **frontend**, which has the compiler the build uses:
``helpers/tsSource.ts`` parses with it, and
``ViewportHeightUnit1948.test.ts`` already reads ``App.tsx``'s shell that way. The
python twin keeps the half only python can do -- ``index.css``, which jsdom never
applies -- and the two halves now each use a real parser instead of one of them
using a regex.

What remains here is bounded and verified: string, template and regex literals are
tracked (so a mention in a comment cannot satisfy a pin, and a ``//`` in a URL is
not a comment), and :class:`JsxScanError` is raised rather than a partial answer
returned when a literal does not close.
"""

from __future__ import annotations

import re
from pathlib import Path

__all__ = [
    "JsxScanError",
    "strip_comments",
    "exported_string",
    "function_body",
]


class JsxScanError(ValueError):
    """Raised when the scanner cannot read a module it was handed.

    The alternative -- returning what it managed to find -- is how a test ends up
    asserting "the declaration is absent" about a declaration that is present. A
    short answer is indistinguishable from a correct one at the call site, so the
    scanner refuses rather than guesses.
    """


# --------------------------------------------------------------------------
# Literals and comments
# --------------------------------------------------------------------------


def _skip_literal(source: str, i: int) -> int:
    """``i`` points at a quote character; return the index just past the literal.

    Raises :class:`JsxScanError` when the literal never closes. An unterminated
    literal means every offset after it is misreported, so continuing would hand
    the caller a confident wrong answer.
    """
    quote = source[i]
    start = i
    n = len(source)
    i += 1
    while i < n:
        if source[i] == "\\":
            i += 2
            continue
        if quote == "`" and source[i] == "$" and i + 1 < n and source[i + 1] == "{":
            depth = 1
            i += 2
            while i < n and depth:
                nested = _skip_atomic(source, i)
                if nested is not None:
                    i = nested
                    continue
                if source[i] == "{":
                    depth += 1
                elif source[i] == "}":
                    depth -= 1
                i += 1
            continue
        if source[i] == quote:
            return i + 1
        i += 1
    raise JsxScanError(
        f"unterminated {quote!r} literal opened at offset {start} "
        f"(line {source.count(chr(10), 0, start) + 1}); refusing to report a "
        f"partial read rather than a wrong one"
    )


def _skip_regex_literal(source: str, i: int) -> int:
    """``i`` points at the ``/`` that opens a regex; return the index past its flags."""
    n = len(source)
    i += 1
    in_class = False
    while i < n:
        ch = source[i]
        if ch == "\\":
            i += 2
            continue
        if ch == "\n":
            # Not a regex after all -- a `/` inside a broken construct. Stop here
            # rather than running to EOF, so the caller's comment checks still work.
            return i
        if ch == "[":
            in_class = True
        elif ch == "]":
            in_class = False
        elif ch == "/" and not in_class:
            i += 1
            while i < n and source[i].isalpha():
                i += 1
            return i
        i += 1
    return n


#: After these characters a ``/`` is DIVISION; after anything else it opens a
#: regex literal. The standard heuristic, and the reason this module needs it:
#: ``isValidFolderPath`` is ``/[\\0*?"<>|\\s]/.test(...)``, and that lone ``"``
#: made the scanner believe a string ran on for 8,700 characters. A division
#: cannot open a string and a regex can, so telling them apart is what keeps the
#: read correct.
_DIVISION_AFTER = frozenset(")]}")


def _previous_significant(source: str, i: int) -> str:
    """The last non-space, non-comment character before ``i``, or ``''``."""
    j = i - 1
    n = len(source)
    while j >= 0:
        ch = source[j]
        if ch.isspace():
            j -= 1
            continue
        if ch == "/" and j + 1 < n and source[j + 1] == "*":
            close = source.rfind("*/", 0, j)
            if close == -1:
                return ""
            j = close - 1
            continue
        if ch == "/" and j > 0 and source[j - 1] == "/":
            j = source.rfind("\n", 0, j)
            continue
        return ch
    return ""


def _is_regex_start(source: str, i: int) -> bool:
    """Does the ``/`` at ``i`` open a regex literal rather than a division?"""
    previous = _previous_significant(source, i)
    if previous == "":
        return True
    if previous in _DIVISION_AFTER:
        return False
    if previous.isalnum() or previous in "_$":
        return False
    return True


def _skip_atomic(source: str, i: int) -> int | None:
    """Advance past the string, template or regex literal at ``i``, else None.

    ONE place that knows what an "atomic" chunk of TS source is. This guard was
    copy-pasted into six scan loops during development and three of the six had
    already drifted, each omission a silent wrong answer waiting for the right
    file. One helper, every call site, no drift.
    """
    if i >= len(source):
        return None
    char = source[i]
    if char in "\"'`":
        return _skip_literal(source, i)
    if char == "/" and i + 1 < len(source) and source[i + 1] not in "/*" and _is_regex_start(source, i):
        # A `//` or `/*` is a comment, never a regex, and every caller has already
        # blanked the comments -- `strip_comments` preserves offsets, so a blanked
        # comment cannot look like a `/` any more.
        return _skip_regex_literal(source, i)
    return None


def strip_comments(source: str | Path) -> str:
    """Blank out real comments, preserving every offset.

    Offsets are preserved because :func:`function_body` reports line numbers and
    every caller reports the file it read; replacing a comment with spaces of the
    same length keeps a reported range pointing at the same characters in the
    original. Comment *contents* are blanked rather than deleted so a constant name
    or a label mentioned in prose cannot satisfy a pin.

    The pass tracks literals **and** regex literals, and that is load-bearing
    rather than decorative. The first version did neither, and failed twice, both
    times producing a confident wrong answer rather than an error:

    * not tracking strings, so the ``//`` in a template literal
      `` `http://127.0.0.1:4173${PATH}` `` blanked the rest of the line --
      including that literal's own closing backtick -- after which every later
      read believed a template ran on to the next backtick in the file;
    * not tracking regex literals, so the ``"`` inside
      ``/[\\0*?"<>|\\s]/.test(...)`` opened a string that ran on for 8,700
      characters and swallowed a block comment whole.
    """
    if isinstance(source, Path):
        source = source.read_text(encoding="utf-8")
    out = list(source)
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        skipped = _skip_atomic(source, i)
        if skipped is not None:
            i = skipped
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            while i < n and source[i] != "\n":
                out[i] = " "
                i += 1
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "*":
            out[i] = out[i + 1] = " "
            i += 2
            while i < n and not (source[i] == "*" and i + 1 < n and source[i + 1] == "/"):
                if source[i] != "\n":
                    out[i] = " "
                i += 1
            if i < n:
                out[i] = " "
                if i + 1 < n:
                    out[i + 1] = " "
                i += 2
            continue
        i += 1
    return "".join(out)


# --------------------------------------------------------------------------
# Module-level declarations
# --------------------------------------------------------------------------

_EXPORTED_CONST = re.compile(
    r"export\s+const\s+(?P<name>[A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*"
    r"(?P<value>'(?:[^'\\]|\\.)*'|\"(?:[^\"\\]|\\.)*\")"
)
_FUNCTION = re.compile(
    r"(?:^|\n)[ \t]*(?:export\s+)?(?:async\s+)?function\s+"
    r"(?P<name>[A-Za-z_$][A-Za-z0-9_$]*)"
)


def _unquote(raw: str) -> str:
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in "\"'":
        return raw[1:-1]
    return raw


def exported_string(source: str | Path, name: str) -> str | None:
    """The value of an exported ``const`` declared as a string literal.

    Reading the VALUE is the point. A caller that needs to know what a module joins
    with should ask the module, not copy the template literal that uses it. Returns
    ``None`` when the name is absent or its initializer is not a string literal, so
    a caller that expected one fails on ``None`` rather than on a coincidence.
    """
    text = strip_comments(source)
    for match in _EXPORTED_CONST.finditer(text):
        if match.group("name") == name:
            return _unquote(match.group("value"))
    return None


def function_body(source: str | Path, name: str) -> str | None:
    """The body text of a named top-level function declaration.

    Scoped to the function on purpose: a file-wide substring can be satisfied by
    any other function, or by a comment. This is the same scoping argument
    :mod:`helpers.py_ast` makes with ``awaited_call_count``.
    """
    text = strip_comments(source)
    match = _FUNCTION.search(text)
    while match is not None:
        if match.group("name") == name:
            return _brace_body(text, _body_open_brace(text, match.end()))
        match = _FUNCTION.search(text, match.end())
    return None


def _body_open_brace(text: str, after_name: int) -> int:
    """The ``{`` that opens the body, or ``-1`` when the declaration has none.

    Not ``text.index('{', after_name)``, and not "the first ``{`` at depth 0".
    Two things sit between the name and the body and both use braces:

    * a destructured parameter default -- ``function f({ a } = { a: 1 })``;
    * an object return type -- ``function f(): { a: string } { ... }``.

    Both are recognised by what FOLLOWS their closing brace. A parameter default is
    followed by ``)``; a return-type literal is followed by the body's ``{``, or by
    ``;`` on an overload that declares no body, or by ``=>``. A body is followed by
    neither, because what follows it is statements.
    """
    depth = 0
    i = after_name
    n = len(text)
    while i < n:
        ch = text[i]
        skipped = _skip_atomic(text, i)
        if skipped is not None:
            i = skipped
            continue
        if ch in "([<":
            depth += 1
            i += 1
            continue
        if ch in ")]>":
            if depth == 0:
                return -1
            depth -= 1
            i += 1
            continue
        if ch == "{" and depth == 0:
            close = _matching_brace(text, i)
            if close is None:
                return i
            after = close + 1
            while after < n and text[after].isspace():
                after += 1
            if after < n and text[after] == "{":
                # A return-type literal: the body is the brace behind it.
                i = after
                continue
            if after < n and text[after] in ";=":
                # `;` is an overload signature; `=` is an arrow body opener.
                return after if text[after] == "=" else -1
            if text[after : after + 2] == "=>":
                return -1
            return i
        if ch == ";" and depth == 0:
            return -1
        i += 1
    return -1


def _matching_brace(text: str, open_brace: int) -> int | None:
    """The index of the ``}`` closing ``text[open_brace]``, or ``None``."""
    depth = 0
    i = open_brace
    n = len(text)
    while i < n:
        ch = text[i]
        skipped = _skip_atomic(text, i)
        if skipped is not None:
            i = skipped
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return None


def _brace_body(text: str, open_brace: int) -> str | None:
    """The ``{...}`` at ``open_brace``, brace-matched past strings and templates."""
    if open_brace < 0 or open_brace >= len(text) or text[open_brace] != "{":
        return None
    depth = 0
    i = open_brace
    n = len(text)
    while i < n:
        ch = text[i]
        skipped = _skip_atomic(text, i)
        if skipped is not None:
            i = skipped
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[open_brace : i + 1]
        i += 1
    return None
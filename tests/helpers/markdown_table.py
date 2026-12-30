"""Markdown table rows read by COLUMN NAME, for the registries that are tables.

Why this exists
---------------
``SCREENSHOTS.md`` is a registry, and its registry-ness is the table: a PNG is
listed when a ROW carries its path in the **File** cell and says in the **Used
in** cell where (or that nowhere). Both were being asked of the raw file text::

    if rel not in registry and path.name not in registry:
        ...
    row = next(line for line in registry.splitlines() if f"`{rel}`" in line)
    used_ok = any(m in row.lower() for m in ("none", "registry-only", "unused"))

Three ways that is the wrong shape, all of which had already bitten this repo:

1. **A mention is not a row.** ``rel not in registry`` is satisfied by the path
   appearing in a sentence in the prose above the table, or in the prose below
   it. The registry's own prose names directories (``docs/screenshots/skills/``)
   and the convention section names filenames, so a bare containment test can
   pass with no row at all.
2. **A row is not a column.** ``f"`{rel}`" in line`` accepts the path appearing
   anywhere in the row — including in the *What it shows* text of some other
   file's row. The file under test is then graded by a neighbour's description.
3. **A substring of the row is not the cell.** ``any(m in row.lower() ...)``
   matches ``registry-only`` in a Status column, or inside the What-it-shows
   prose, so the honesty check the whole test exists for can be satisfied by
   decoration rather than by the Used-in claim.

So this module reads the table: split the row into cells, read a cell BY HEADER
NAME, and expose which section each row belongs to. A registry that reshuffles
its columns, or adds a table with a different shape, is still read correctly
because nothing here knows a column index.

Used by ``tests/unit/test_screenshot_registry.py``.
"""

from __future__ import annotations

import re
from collections.abc import Iterator
from dataclasses import dataclass

__all__ = ["RaggedRow", "TableRow", "ragged_rows", "table_rows", "section_of"]

_HEADING = re.compile(r"^(?P<hashes>#{1,6})\s+(?P<title>.+?)\s*#*\s*$")
_DELIMITER_CELL = re.compile(r"^:?-{3,}:?$")


@dataclass(frozen=True)
class TableRow:
    """One data row of one markdown table."""

    #: Nearest preceding ATX heading, verbatim (e.g. ``Current captures``).
    section: str
    #: Column header -> cell text, with surrounding whitespace and the wrapping
    #: code span removed from the value.
    cells: dict[str, str]
    #: 1-based line of the row in the file the text came from.
    line: int

    def cell(self, name: str) -> str:
        """The named cell, or ``''`` when this row's table has no such column.

        Empty rather than raising: a table with a different shape is a fact about
        the document, and the caller decides whether it matters.
        """
        return self.cells.get(name, "")


@dataclass(frozen=True)
class RaggedRow:
    """One data row whose cell count is not its table's header width."""

    #: Nearest preceding ATX heading, verbatim -- which table went wrong.
    section: str
    #: 1-based line of the row in the file the text came from.
    line: int
    #: Cells the row actually has.
    found: int
    #: Cells the table's header declares.
    expected: int


def section_of(line: int, headings: list[tuple[int, str]]) -> str:
    """The nearest heading at or above ``line`` (1-based)."""
    current = ""
    for at, title in headings:
        if at <= line:
            current = title
        else:
            break
    return current


def _split_row(line: str) -> list[str]:
    """Split a ``| a | b |`` row into cells, ignoring a pipe inside a code span."""
    text = line.strip()
    if text.startswith("|"):
        text = text[1:]
    if text.endswith("|"):
        text = text[:-1]
    cells: list[str] = []
    current: list[str] = []
    in_code = False
    for char in text:
        if char == "`":
            in_code = not in_code
            current.append(char)
            continue
        if char == "|" and not in_code:
            cells.append("".join(current).strip())
            current = []
            continue
        current.append(char)
    cells.append("".join(current).strip())
    return cells


def _unwrap(value: str) -> str:
    """`` `a/b.png` `` -> ``a/b.png``; ``**x**`` -> ``x``.

    The registry writes every File cell as a code span, and a backtick-quoted
    value is the strongest possible statement that the cell is a filename rather
    than prose that mentions one. Unwrapping makes the comparison an equality
    rather than a containment.
    """
    value = value.strip()
    if len(value) >= 2 and value.startswith("`") and value.endswith("`"):
        inner = value[1:-1]
        if "`" not in inner:
            return inner
    if len(value) >= 4 and value.startswith("**") and value.endswith("**"):
        return value[2:-2]
    return value


def _walk(text: str) -> Iterator[tuple[str, int, list[str], list[str]]]:
    """Yield ``(section, line, header, cells)`` for every pipe-table data line.

    One walk, so the row reader and the raggedness reader cannot disagree about
    where a table starts. A line that is neither a header nor a delimiter of the
    table above it is yielded too -- deciding what to do about a row of the
    wrong width is the caller's, because :func:`table_rows` and
    :func:`ragged_rows` want opposite things from it.
    """
    lines = text.splitlines()
    headings: list[tuple[int, str]] = []
    for index, line in enumerate(lines, start=1):
        match = _HEADING.match(line)
        if match:
            headings.append((index, match.group("title")))

    header: list[str] | None = None
    index = 0
    while index < len(lines):
        line = lines[index]
        number = index + 1
        if not line.lstrip().startswith("|"):
            header = None
            index += 1
            continue
        cells = _split_row(line)
        if all(_DELIMITER_CELL.match(cell) for cell in cells if cell):
            # The delimiter confirms the row above it is really a header.
            index += 1
            continue
        if header is None:
            header = cells
            index += 1
            continue
        yield section_of(number, headings), number, header, cells
        index += 1


def table_rows(text: str) -> list[TableRow]:
    """Every data row of every pipe table in ``text``.

    A table is a header row, a ``| --- |`` delimiter, then data rows; a run of
    non-table lines ends it. Header names are taken verbatim so a caller looks a
    column up by the word the document uses.
    """
    return [
        TableRow(
            section=section,
            cells={
                name: _unwrap(value) for name, value in zip(header, cells, strict=True)
            },
            line=number,
        )
        for section, number, header, cells in _walk(text)
        if len(cells) == len(header)
    ]


def ragged_rows(text: str) -> list[RaggedRow]:
    """Every data row whose cell count is not its table's header width.

    :func:`table_rows` drops a ragged row rather than zipping it onto headers
    that do not line up, so a short row is not a row with a mis-read cell -- it
    is *no row at all*, and every lookup by that row's key reports the file it
    was written for as missing. For a PNG there is a second symptom (the
    registry's coverage test goes red); for anything else in a registry table --
    an animation, a demo asset, an announce still -- a ragged row is completely
    invisible, because nothing else reads those tables. That asymmetry is why the
    shape needs its own reader rather than being inferred from a coverage test.
    """
    return [
        RaggedRow(section=section, line=number, found=len(cells), expected=len(header))
        for section, number, header, cells in _walk(text)
        if len(cells) != len(header)
    ]
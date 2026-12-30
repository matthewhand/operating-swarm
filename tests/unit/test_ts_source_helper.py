"""The TS structural reader the python source pins are rewritten onto.

These are the properties the rotted substring pins could not have. Each case is a
shape a real edit in this repo produced or could produce, so a helper that answered
it wrongly would put a wrong answer into a test.

There is deliberately no JSX reader here. One was written, measured against the
TypeScript compiler, and deleted: it counted 44 elements in ``App.tsx`` where the
compiler counts 74, and 72 under a different guard set, with no error either time.
See ``tests/helpers/ts_source.py`` for the measurement.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from helpers.ts_source import (
    JsxScanError,
    exported_string,
    function_body,
    strip_comments,
)

# --------------------------------------------------------------------------
# Comments and literals
# --------------------------------------------------------------------------


def test_a_constant_named_only_in_a_comment_cannot_satisfy_a_read():
    source = """
    // export const BADGE_LABEL_SEPARATOR = ' — '
    /* export const OTHER = 'x' */
    const SEP = 1
    """
    stripped = strip_comments(source)
    assert "BADGE_LABEL_SEPARATOR" not in stripped
    assert "export const OTHER" not in stripped


def test_strip_comments_preserves_offsets():
    """Callers report line numbers, so a stripped comment keeps its length."""
    source = "a\n/* two chars of prose */\nb\n"
    stripped = strip_comments(source)
    assert len(stripped) == len(source)
    assert stripped.count("\n") == source.count("\n")


def test_a_url_inside_a_template_literal_does_not_hide_its_own_end():
    """The `//` in a URL is not a comment.

    Regression. The first version was not string-aware, so it blanked the `//` in
    `http://127.0.0.1:4173${PATH}` through the end of the line -- including that
    literal's own closing backtick -- and every later read believed a template ran
    on to the next backtick in the file.
    """
    source = (
        "export const URL = `http://127.0.0.1:4173${PATH}`\n"
        "export const AFTER = 'kept'\n"
    )
    assert "127.0.0.1" in strip_comments(source)
    assert exported_string(source, "AFTER") == "kept"


def test_a_regex_literal_is_not_mistaken_for_a_string():
    """The `"` in a character class must not open a string.

    Regression, and the one that mattered: `agentWorkspace.ts` validates a folder
    with `/[\\0*?"<>|\\s]/.test(...)`, and that lone `"` opened a string which ran
    on for 8,700 characters, swallowing a block comment and every declaration in
    it. The module then read as "the separator is not declared" -- a confident wrong
    answer about a declaration that is present.
    """
    source = (
        "export const SEP = ' — '\n"
        "function valid(value: string): boolean {\n"
        "  if (/[\\0*?\"<>|\\s]/.test(value)) return false\n"
        '  // a comment with a " inside\n'
        "  return true\n"
        "}\n"
    )
    assert exported_string(source, "SEP") == " — "
    body = function_body(source, "valid")
    assert body is not None
    assert "return true" in body


def test_a_division_is_not_mistaken_for_a_regex():
    """`a / b` is division: read as a regex it would skip the rest of the file."""
    assert exported_string("export const R = total / count\nexport const A = 'kept'\n", "A") == "kept"


def test_a_brace_inside_a_regex_does_not_close_a_body():
    """`/[{]/` holds a `}` that would otherwise end the function body early."""
    source = (
        "function escape(value: string): string {\n"
        "  return value.replace(/[{]/g, '')\n"
        "}\n"
        "export const AFTER = 'kept'\n"
    )
    body = function_body(source, "escape")
    assert body is not None
    assert "return value.replace" in body
    assert exported_string(source, "AFTER") == "kept"


def test_an_unterminated_literal_is_refused():
    """A caller must never receive a short answer and believe it complete."""
    with pytest.raises(JsxScanError):
        strip_comments('export const A = "unterminated\n')


# --------------------------------------------------------------------------
# Exported constants
# --------------------------------------------------------------------------


def test_exported_string_reads_the_value_not_a_use_of_it():
    assert exported_string("export const BADGE_LABEL_SEPARATOR = ' — '\n", "BADGE_LABEL_SEPARATOR") == " — "


def test_exported_string_is_none_for_a_name_that_is_absent_or_not_a_string():
    source = "export const N = 1\nexport const S = 'a'\n"
    assert exported_string(source, "MISSING") is None
    assert exported_string(source, "N") is None
    assert exported_string(source, "S") == "a"


def test_exported_string_does_not_read_a_declaration_in_a_comment():
    source = "/** export const SEP = 'not it' */\nexport const SEP = ' — '\n"
    assert exported_string(source, "SEP") == " — "


def test_exported_string_reads_a_type_annotated_declaration():
    assert exported_string("export const MAX: number = 3\nexport const S = 'a'\n", "S") == "a"


# --------------------------------------------------------------------------
# Function bodies
# --------------------------------------------------------------------------


def test_function_body_is_scoped_to_the_named_function():
    source = (
        "export function other(): string {\n"
        "  return 'from other'\n"
        "}\n"
        "export function named(): string {\n"
        "  return 'from named'\n"
        "}\n"
    )
    body = function_body(source, "named")
    assert body is not None
    assert "from named" in body
    assert "from other" not in body, "the read leaked into a sibling function"


def test_function_body_finds_the_body_not_a_destructured_parameter():
    body = function_body("export function f({ a } = { a: 1 }) {\n  return a\n}\n", "f")
    assert body is not None
    assert "return a" in body


def test_function_body_finds_the_body_not_an_object_return_type():
    body = function_body("export function f(): { a: string } {\n  return { a: 'x' }\n}\n", "f")
    assert body is not None
    assert "return { a: 'x' }" in body


def test_function_body_is_none_for_a_signature_with_no_implementation():
    source = "export function f(a: string): void;\nexport function g() {\n  return 1\n}\n"
    assert function_body(source, "f") is None
    assert function_body(source, "g") is not None


def test_function_body_does_not_read_a_mention_in_prose():
    source = "/**\n * function named() { not a body }\n */\nexport function other() {\n  return 1\n}\n"
    assert function_body(source, "named") is None


# --------------------------------------------------------------------------
# The contract the converted pins depend on
# --------------------------------------------------------------------------


def test_the_modules_this_suite_reads_parse():
    """What the converted source pins actually ask of these two reads.

    Not a coverage boast: these are the two files
    ``test_navbar_workspace_subtitle`` and ``test_req140_navbar_edit_hover`` read,
    and each must yield the declaration the pin then asserts on. If a future edit
    pushes one into a shape this scanner cannot read, this fails naming the file
    instead of the pin failing downstream with a wrong answer.
    """
    src = Path(__file__).resolve().parents[2] / "webui" / "frontend" / "src"

    workspace = src / "lib" / "agentWorkspace.ts"
    assert exported_string(workspace, "BADGE_LABEL_SEPARATOR") == " — "
    body = function_body(workspace, "formatNavbarWorkspaceSubtitle")
    assert body is not None
    assert "formatBranchSuffix" in body

    chrome = src / "features" / "chat" / "agentPillChrome.ts"
    resolver = function_body(chrome, "resolveAgentPillChrome")
    assert resolver is not None
    assert "label: 'Edit agent'" in resolver
"""`docs/cli.md` cannot claim a command or a flag the binary does not have.

#2198 asks for a CLI usage section whose value is that it cannot drift silently
from the CLI. A prose document drifts silently by construction: nothing fails
when a verb is renamed or an option is dropped, and the first person to notice is
an automation author whose cron job broke.

So the drift itself is the invariant. Every ``os …`` invocation the document
shows in a ``console`` block is parsed out of the Markdown and resolved against
the **real Typer application** — the command tree Click actually builds — and
every long option it uses must be declared on that command. The exit-code table
is checked against the one table the code shares
(:data:`swarm.cli.llm_profiles.EXIT_CLASSES`), because a second table in prose
is a table that will disagree.

Asserted on structure, not on source text: the assertions walk the parsed command
tree, so a flag that merely appears in a comment or a docstring cannot satisfy
them. See ``docs/cli.md`` §3 and §4 for the documented behaviour this pins.

Why the contracts layer: this is a repository invariant about the documentation
and the built command surface, not a unit test of either. It executes no database
and no HTTP, and it is not a claim of speed.
"""

from __future__ import annotations

import re
import shlex
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]
DOC = REPO / "docs" / "cli.md"

# A console block: ```console ... ```. Only those blocks are treated as claims
# that a command was run; prose elsewhere in the document may mention a command
# in a sentence without spelling out a full invocation.
CONSOLE_BLOCK = re.compile(r"```console\n(.*?)```", re.DOTALL)

# A prompt line: `$ os session dump --agent codey`, and its continuations.
PROMPT_LINE = re.compile(r"^\s*\$\s+(os(?:-cli)?\s+.*)$")

# A documented invocation may wrap onto continuation lines ending in a backslash.
CONTINUATION = re.compile(r"\\\s*$")


def _documented_invocations() -> list[tuple[int, str]]:
    """Every ``$ os …`` invocation in a console block, joined across line wraps."""
    text = DOC.read_text(encoding="utf-8")
    found: list[tuple[int, str]] = []
    for block in CONSOLE_BLOCK.finditer(text):
        pending: str | None = None
        pending_line = 0
        for offset, raw in enumerate(block.group(1).splitlines()):
            line_no = text[: block.start(1)].count("\n") + offset + 1
            if pending is not None:
                pending = f"{pending} {raw.strip()}"
                if CONTINUATION.search(raw):
                    continue
                found.append((pending_line, pending.strip()))
                pending = None
                continue
            match = PROMPT_LINE.match(raw)
            if not match:
                continue
            command = match.group(1).strip()
            if CONTINUATION.search(command):
                pending, pending_line = command, line_no
            else:
                found.append((line_no, command))
    return found


def _shell_words(command: str) -> list[str]:
    """The documented command's own words, without its shell plumbing.

    A recipe line may pipe into ``jq`` or redirect into a file. Those belong to
    the shell, not to the CLI, so everything from the first pipe/redirect is
    dropped before the words are read; otherwise the test would demand that
    ``swarm`` declare a ``jq`` subcommand. Line-continuation backslashes are
    removed for the same reason: a ``\\`` is not an argument.
    """
    head = re.split(r"\||&&|;|<|>", command, maxsplit=1)[0]
    return shlex.split(head.replace("\\", " "))


def _cli_tree() -> dict:
    """The real command tree, built by Click from the real Typer application."""
    import typer.main
    from swarm.core.swarm_cli import app

    return typer.main.get_command(app)


def _resolve(root: dict, words: list[str]) -> tuple[object, list[str]]:
    """Walk to the command that owns the invocation; return it and the leftovers.

    The walk has to tell a subcommand from a positional argument, because the
    document contains both and they look identical once split into words:
    ``os session dump`` descends into a subcommand, while ``os remotes operate``
    passes ``operate`` as the command's first ``action`` argument. A word is
    descended into only when the node reached so far actually declares it as a
    subcommand; anything else is an argument of that command.
    """
    node = root
    index = 0
    while index < len(words):
        children = getattr(node, "commands", None) or {}
        word = words[index]
        if not children or word.startswith("-"):
            break
        if word not in children:
            break
        node = children[word]
        index += 1
    return node, words[index:]


def _is_option(param) -> bool:
    """True when this parameter is an option rather than a positional argument.

    Detected from the parameter's own option strings, not from its class. The
    tree Click builds from a Typer app holds ``typer.core.TyperArgument`` /
    ``TyperOption``, which descend from neither ``click.Argument`` nor
    ``click.Option`` and expose no ``param_type`` — an isinstance or param_type
    check here reports every command as taking no argument, and the test goes
    quietly blind. A positional's ``opts`` is its bare name; an option's starts
    with a dash.
    """
    return any(str(opt).startswith("-") for opt in (getattr(param, "opts", None) or []))


def _takes_positional(node) -> bool:
    """True when this command declares at least one positional argument."""
    return any(not _is_option(param) for param in getattr(node, "params", []) or [])


def _split_options(leftovers: list[str]) -> tuple[set[str], list[str]]:
    """Split leftover words into the long options used and the positionals left.

    An option's value is consumed with it. Without that, ``--agent hermes``
    reports ``hermes`` as a stray positional and a correct document looks broken —
    which is the failure mode that teaches people to ignore this kind of test.
    """
    options: set[str] = set()
    positionals: list[str] = []
    index = 0
    while index < len(leftovers):
        word = leftovers[index]
        if word.startswith("--") and len(word) > 2:
            options.add(word.split("=", 1)[0])
            if "=" not in word and index + 1 < len(leftovers):
                index += 1  # the next word is this option's value
        elif word.startswith("-") and len(word) > 1:
            index += 1  # a short flag or a cluster; not worth unpacking
        else:
            positionals.append(word)
        index += 1
    return options, positionals


def _positional_leftovers(node, leftovers: list[str]) -> list[str]:
    """Leftover words that are neither options nor arguments this command takes."""
    _, positionals = _split_options(leftovers)
    if _takes_positional(node):
        return []
    return positionals


#: Options Click adds to every command itself. They are real and usable, but they
#: are not declared parameters, so a declared-options check that ignored them
#: would report `--help` as a documented lie.
CLICK_BUILTIN_OPTIONS = {"--help"}


def _declared_options(command) -> set[str]:
    """Every long option this command accepts, including Click's own."""
    options: set[str] = set(CLICK_BUILTIN_OPTIONS)
    for parameter in getattr(command, "params", []) or []:
        for opt in getattr(parameter, "opts", []) or []:
            if opt.startswith("--"):
                options.add(opt)
        for opt in getattr(parameter, "secondary_opts", []) or []:
            if opt.startswith("--"):
                options.add(opt)
    return options


INVOCATIONS = _documented_invocations()


def test_the_document_actually_shows_invocations() -> None:
    """Control: a parser that finds nothing would make every other case vacuous."""
    assert len(INVOCATIONS) >= 15, (
        f"only {len(INVOCATIONS)} `os …` invocations parsed out of {DOC.name}; "
        "the console-block contract this file depends on has changed shape"
    )
    assert any("session dump" in command for _, command in INVOCATIONS), (
        "the §4 recipe that reads canonical history is no longer in a console block, "
        "so this file would stop guarding the most important documented claim"
    )


@pytest.mark.parametrize(
    ("line", "command"), INVOCATIONS, ids=[f"L{line}" for line, _ in INVOCATIONS]
)
def test_documented_command_exists(line: int, command: str) -> None:
    """Every command path the document shows must exist in the built tree."""
    words = _shell_words(command)
    assert words and words[0] in {"os", "os-cli"}, f"L{line}: not an `os` invocation: {command!r}"
    root = _cli_tree()
    first = words[1]
    if first.startswith("-"):
        # `os --help` addresses the root itself; there is no command word to check.
        return
    assert first in root.commands, (
        f"docs/cli.md L{line} documents `{command}`, but `os {first}` is not a command. "
        f"Known commands: {sorted(root.commands)}"
    )
    node, leftovers = _resolve(root, words[1:])
    stray = _positional_leftovers(node, leftovers)
    assert not stray, (
        f"docs/cli.md L{line} documents `{command}`, but `{node.name}` takes no positional "
        f"argument and has no subcommand {stray}. Either the document invented a command, "
        "or a verb was renamed."
    )


@pytest.mark.parametrize(
    ("line", "command"), INVOCATIONS, ids=[f"L{line}" for line, _ in INVOCATIONS]
)
def test_documented_option_exists(line: int, command: str) -> None:
    """Every long option the document shows must be declared on the owning command."""
    words = _shell_words(command)
    node, leftovers = _resolve(_cli_tree(), words[1:])
    declared = _declared_options(node)
    used, _ = _split_options(leftovers)
    missing = sorted(option for option in used if option not in declared)
    assert not missing, (
        f"docs/cli.md L{line} documents `{command}` with option(s) {missing} that "
        f"`{node.name}` does not declare. Declared: {sorted(declared)}"
    )


def test_exit_table_matches_the_shared_table() -> None:
    """§3's table must be the code's table, not a second one in prose."""
    from swarm.cli.llm_profiles import EXIT_CLASSES

    text = DOC.read_text(encoding="utf-8")
    section = text.split("### The published table", 1)[1].split("###", 1)[0]
    documented = {
        int(match.group(1))
        for match in re.finditer(r"^\|\s*(\d+)\s*\|", section, re.MULTILINE)
    }
    assert documented, "the §3 exit table could not be parsed out of the document"
    assert documented == set(EXIT_CLASSES), (
        "docs/cli.md §3 documents exit codes "
        f"{sorted(documented)} but swarm.cli.llm_profiles.EXIT_CLASSES is "
        f"{sorted(EXIT_CLASSES)}. A second exit table in prose is one that will "
        "disagree with the code."
    )

"""#1865 §4 — the canonical-database critical sections are *present*, and this
repository cannot prove they are *held*.

The question #1865 §4 asks is exact:

> **Concurrency.** A lock held across a read and a write is not the same as a retry
> loop around one. Check the critical sections are actually held, and say what the
> blast radius is.

The honest answer has two halves, and this file is the half that can be checked in
this repository.

What the code does
------------------
Three write paths own the canonical thread. Each opens ``transaction.atomic()`` and
takes a row lock with ``select_for_update()`` **inside** it, so the lock spans the
read and every write that follows:

- ``chat_db.replace_db_thread`` — ``src/swarm/core/chat_db.py:663-664``. Delete and
  insert of the whole thread, so two callers cannot interleave and leave a thread
  half-deleted.
- ``chat_db.mirror_json_record_to_django`` — ``:754-755``. The cache-to-canonical
  direction, where a check-then-replace split would be a TOCTOU that deletes a
  concurrent canonical write.
- ``chat_repository.sync_transcript`` locks the conversation in either
  the existing-only branch or the get-or-create branch, then locks its
  messages. Three call sites give two locks on any successful path.

The first two keep ``get_or_create_session`` **outside** the atomic block, and say
why rather than asserting a preference:

> ``get_or_create`` stays outside that block. A concurrent insert's ``IntegrityError``
> aborts the surrounding PostgreSQL transaction, and Django cannot recover the row
> from inside it. (``chat_db.py:650-652``, repeated at ``:744-747``.)

**``sync_transcript`` does not.** It calls ``get_or_create_session`` at
``chat_repository.py:258``, inside its own ``transaction.atomic()``. That is the one
divergence this file finds, and it is recorded below with its blast radius rather
than left for the next reader to trip over.

## The limit, which is the other half of the finding

**Nothing in this suite can show the lock is taken.** Tests run on SQLite:
``database_config.django_databases`` returns
``"ENGINE": "django.db.backends.sqlite3"`` when no ``DATABASE_URL`` is set
(``:147-155``), and Django's SQLite backend does not implement
``select_for_update``. Two threads against one SQLite test database share a
connection, so a lost-update demonstration cannot be built here at all — not as a
missing test, but as a backend that cannot express the interleaving.

So the audit question splits:

- *"is the lock still in the code"* — answerable, and pinned below.
- *"is the lock actually taken at the database"* — **not answerable in this repository
  as configured.** A behavioural proof needs PostgreSQL with two connections. That is
  a decision and a test-infrastructure change, not a lint fix, so nothing here
  pretends to it.

That split is why these are structural assertions rather than behavioural ones. The
failure being guarded is the *removal of a mechanism* — a one-token edit
(``select_for_update()`` → ``get()``) that no behavioural test in a SQLite-backed
suite could see. Asserting the shape of the code is not a weaker guard here; it is
the only guard that exists.

## What is NOT pinned, deliberately

The blast radius of the INSERT case itself — a concurrent first-creation of the same
conversation id — is prose at three places and is not asserted, because asserting
prose about an ``IntegrityError`` path would be exactly the decorative assertion
#1865 is about. ``KNOWN_INSIDE_ATOMIC`` below is the exception: it pins the
*divergence*, with the cost written into the failure message, so the day the call
moves out the test says so instead of going quietly green.
"""

from __future__ import annotations

import ast
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
CHAT_DB = REPO / "src" / "swarm" / "core" / "chat_db.py"
CHAT_REPOSITORY = REPO / "src" / "swarm" / "core" / "chat_repository.py"

#: (file, function, row locks its critical section must take)
OWNED_WRITE_PATHS: tuple[tuple[Path, str, int], ...] = (
    (CHAT_DB, "replace_db_thread", 1),
    (CHAT_DB, "mirror_json_record_to_django", 1),
    (CHAT_REPOSITORY, "sync_transcript", 3),
)

#: The one path that keeps `get_or_create_session` inside its atomic block, and the
#: reason it has not been moved. Deliberately a *recorded divergence*, not a
#: tolerated one: when somebody moves the call out, this entry is what fails.
KNOWN_INSIDE_ATOMIC: dict[tuple[str, str], str] = {
    ("chat_repository.py", "sync_transcript"): (
        "observed 2026-10-06 on e165f01e9. blast radius: narrow and real. "
        "get_or_create only raises IntegrityError when the conversation does not "
        "exist yet, so the divergence is a concurrent FIRST creation of the same id; "
        "then the loser's IntegrityError aborts its own transaction.atomic() block, "
        "every write after it is skipped, and the caller's enclosing transaction is "
        "poisoned with it — which is the consequence chat_db.py:650-652 and :744-747 "
        "warn about for the other two paths. The fix is to hoist the call above the "
        "`with`, exactly as replace_db_thread already does; it is not made here "
        "because it is a canonical write path and no PostgreSQL test in this "
        "repository can prove the difference either way."
    ),
}

#: Calls that look the row up rather than read its state, so they may precede the
#: lock without having read anything the lock was supposed to protect.
LOOKUPS = frozenset({"get_or_create_session", "get_or_create"})


def _function(path: Path, name: str) -> ast.FunctionDef:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef) and node.name == name:
            return node
    raise AssertionError(
        f"{path.name} no longer defines {name}(). The write path this pins is the "
        "canonical-database boundary; if it moved, this test must be re-pointed at "
        "the new owner rather than deleted."
    )


def _atomic_with_nodes(fn: ast.FunctionDef) -> list[ast.With]:
    """Every `with transaction.atomic():` in `fn`, however `atomic` was imported.

    Resolved by structure rather than by the `transaction` name: the local import
    inside the function body means a name match would miss it, and #1865 §3 is about
    assertions that only see the shape they were written for.
    """
    out: list[ast.With] = []
    for node in ast.walk(fn):
        if not isinstance(node, ast.With):
            continue
        for item in node.items:
            call = item.context_expr
            if isinstance(call, ast.Call) and getattr(call.func, "attr", "") == "atomic":
                out.append(node)
    return out


def _callee(node: ast.AST) -> str:
    """The last attribute or name of a call target: `a.b()` -> `b`, `b()` -> `b`.

    Both spellings matter and getting it wrong is what made an earlier draft of this
    file vacuous: `get_or_create_session(...)` is a bare `Name`, so matching only on
    `.attr` found nothing and the assertion could not fail.
    """
    if isinstance(node, ast.Attribute):
        return node.attr
    if isinstance(node, ast.Name):
        return node.id
    return ""


def _calls(stmt: ast.AST, callee: str) -> bool:
    return any(
        isinstance(n, ast.Call) and _callee(n.func) == callee for n in ast.walk(stmt)
    )


class TestCanonicalWritePathsLockTheRowInsideTheTransaction:
    def test_every_owned_write_path_locks_inside_its_transaction(self):
        for path, name, expected in OWNED_WRITE_PATHS:
            fn = _function(path, name)
            blocks = _atomic_with_nodes(fn)
            assert blocks, (
                f"{path.name}:{name}() no longer opens `with transaction.atomic():`. "
                "The row lock that made its read and its write one critical section is "
                "gone with it, and a retry loop is not a substitute: it can be starved, "
                "and it does not stop a second writer reading a value the first is about "
                "to replace."
            )
            total = sum(
                1
                for block in blocks
                for n in ast.walk(block)
                if isinstance(n, ast.Call) and _callee(n.func) == "select_for_update"
            )
            assert total == expected, (
                f"{path.name}:{name}() takes {total} select_for_update() call(s) inside "
                f"transaction.atomic(), expected {expected}. A lock held across a read "
                "and a write is not the same as a retry loop around one, and this is "
                "the assertion that says which one is in the code."
            )

    def test_sync_transcript_locks_across_both_conversation_paths(self):
        (block,) = _atomic_with_nodes(_function(CHAT_REPOSITORY, "sync_transcript"))
        branch = next(
            stmt for stmt in block.body
            if isinstance(stmt, ast.If) and isinstance(stmt.test, ast.Name)
            and stmt.test.id == "require_existing"
        )
        assert any(_calls(stmt, "select_for_update") for stmt in branch.body)
        assert any(_calls(stmt, "select_for_update") for stmt in branch.orelse)
        later = block.body[block.body.index(branch) + 1:]
        assert any(_calls(stmt, "select_for_update") for stmt in later)

    def test_nothing_that_reads_row_state_runs_before_the_lock(self):
        """The lock has to arrive before the first read, not after it.

        A `select_for_update()` that follows an `is_retired(chat)` check is a lock
        that came too late: the check already read state a concurrent writer can
        change before the lock is taken. A row *lookup* is allowed first — it reads
        nothing about the row's state — and that distinction is the difference between
        an assertion that can fail and one that only fires on a rewrite.
        """
        for path, name, _expected in OWNED_WRITE_PATHS:
            fn = _function(path, name)
            for block in _atomic_with_nodes(fn):
                body = block.body
                lock_at = next(
                    (
                        index
                        for index, stmt in enumerate(body)
                        if _calls(stmt, "select_for_update")
                    ),
                    None,
                )
                assert lock_at is not None, (
                    f"{path.name}:{name}() opens a transaction whose body never locks "
                    "the conversation row"
                )
                early = body[:lock_at]
                offenders = [
                    index
                    for index, stmt in enumerate(early)
                    if not _calls(stmt, "get_or_create")
                    and not _calls(stmt, "get_or_create_session")
                ]
                assert not offenders, (
                    f"{path.name}:{name}() runs statement(s) {offenders} inside its "
                    f"transaction before the row lock at statement {lock_at}. Whatever "
                    "those read was read outside the critical section, which is the "
                    "window this lock exists to close."
                )


class TestTheConcurrentInsertEscapeHatch:
    def test_get_or_create_is_outside_the_transaction_except_where_recorded(self):
        """`get_or_create` outside `atomic()` — the one place with no row to lock.

        A concurrent INSERT cannot be made safe by `select_for_update`, because there
        is no row yet. The chosen answer is to let the `IntegrityError` escape the
        caller's transaction rather than try to recover inside it, and that answer is
        only correct while the call sits outside the `atomic()` block. Moving it
        inside is a plausible-looking edit that turns a recoverable `IntegrityError`
        into an unrecoverable aborted transaction.
        """
        found: set[tuple[str, str]] = set()
        for path, name, _expected in OWNED_WRITE_PATHS:
            fn = _function(path, name)
            for block in _atomic_with_nodes(fn):
                for stmt in block.body:
                    if _calls(stmt, "get_or_create") or _calls(
                        stmt, "get_or_create_session"
                    ):
                        found.add((path.name, name))

        assert found == set(KNOWN_INSIDE_ATOMIC), (
            "the set of canonical write paths that call get_or_create_session() "
            f"inside transaction.atomic() changed: found {sorted(found)}, recorded "
            f"{sorted(KNOWN_INSIDE_ATOMIC)}. "
            + (
                "A path left KNOWN_INSIDE_ATOMIC has been fixed — delete its entry "
                "and its cost note, and say so in the commit: a concurrent insert's "
                "IntegrityError no longer aborts that transaction. "
                if found < set(KNOWN_INSIDE_ATOMIC)
                else "A new path now does this. If that is deliberate, add it here "
                "with the reason; if it is not, hoist the call above the `with` the "
                "way replace_db_thread already does. "
            )
            + "The invariant is stated twice in chat_db.py, at lines 650-652 and "
            "744-747."
        )

    def test_the_recorded_divergence_carries_its_cost(self):
        """An acknowledgement without a stated consequence is a shrug."""
        for key, note in KNOWN_INSIDE_ATOMIC.items():
            assert note.strip(), f"{key} is recorded as diverging with no explanation"
            assert "IntegrityError" in note, (
                f"{key} is recorded as diverging from the get_or_create invariant "
                "without naming the failure that makes the invariant exist"
            )
            assert key in {
                (path.name, name) for path, name, _ in OWNED_WRITE_PATHS
            }, (
                f"{key} is recorded as a divergence on a write path this file does not "
                "pin, so the note is claiming something nothing checks"
            )


def test_the_limit_is_real_and_this_file_does_not_hide_it():
    """SQLite cannot execute `select_for_update`, so the behavioural half is absent.

    Asserted so the structural assertions above cannot later be mistaken for a
    behavioural proof: if the test database ever becomes one that *can* express the
    interleaving, this fails and asks for the stronger test rather than letting the
    structural one quietly become the whole story.
    """
    config = (REPO / "src" / "swarm" / "core" / "database_config.py").read_text(
        encoding="utf-8"
    )
    assert "django.db.backends.sqlite3" in config, (
        "database_config.django_databases no longer names the sqlite3 engine. If the "
        "test database is now one that can hold a row lock across two connections, "
        "these structural assertions are no longer the strongest available and the "
        "lost-update behaviour needs a real concurrency test — add it, do not delete "
        "this."
    )
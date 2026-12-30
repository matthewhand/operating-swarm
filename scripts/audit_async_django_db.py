"""Audit the async ``django_db`` markers, and say which of them can actually leak.

Why this exists as a script rather than a paragraph
---------------------------------------------------
Two numbers for this defect disagree, and picking the convenient one is how a
class of bug stays invisible:

* "14 of 75 files carrying ``pytest.mark.asyncio`` also carry ``django_db``" --
  a *file-level* count. A file qualifies if the string appears anywhere in it:
  on a synchronous test, on a test already marked ``transaction=True``, or in a
  comment. It is not wrong about the files, only about what is wrong with them.
* the count of async test *functions* carrying a **plain** marker -- the number
  of tests that actually run under a wrapper whose rollback does not reach
  their writes.

Neither is the number that matters. The number that matters is how many of those
tests reach the database at all, and **no marker scan can produce it**:

    async def make_authenticated_headers(username):
        user = await User.objects.acreate(username=username)

``tests/test_asgi_routing.py`` writes nothing inline. Fourteen of its async
tests carry a plain marker, and nine of them mint a ``User`` (plus a session
row) through that one module-level helper. Scanning the test bodies reports
zero writes and the file looks clean; running it leaks nine users. The write is
real either way -- it is just one call away, which is a call-graph question and
not a syntax question.

The five that do not call the helper are not thereby safe to leave alone: they
are the ones a marker can be *deleted* from, and the difference between those
five and the other nine is a call, not a keyword.

So this script resolves module-level helpers one level deep, which covers this
tree's shape (a helper per file, not a helper calling a helper), and reports
four tiers:

* ``WRITES``/``READS``  -- the access is in the test body;
* ``via helper(...)``    -- the access is in a module-level helper the test calls;
* ``CONNECTION?``       -- no table is touched, but ``channels`` may open the
  connection anyway (see :data:`CONNECTION`). A prompt to measure, not a verdict;
* ``no database``        -- nothing on the path reaches the database; the marker
  is pure cost.

Three of those four tiers are decidable from the source, and the third is the
one that is cheap to get wrong.

Only the third tier can have its marker *deleted* rather than converted, and
deleting it is only sound because an unmarked test is refused database access
with a ``RuntimeError`` -- asserted in
``tests/core/test_async_django_db_isolation.py``.

Where the marker is read from, and why that had to be widened
-------------------------------------------------------------
A mark can reach a test four ways, and pytest honours all four: on the function,
on the class that holds it, on that class's base, and from a module- or
class-level ``pytestmark``. This script originally read one -- the function's own
``decorator_list`` -- and so reported a test as carrying **no** ``django_db`` at
all when its mark was on the enclosing class.

That is the dangerous direction for this particular script. "No marker found" is
the input to "nothing to do here", while the truth was "already marked, already
rolled back": on this tree the plain-marker tier counted 1 test before the repair
and 29 after, and ``transaction=True`` counted 36 before and 98 after. Every one
of those 97 extra findings is a test that was correctly configured all along and
invisible to the scan.

The four placements and the ``pytestmark`` list are asserted per placement in
``tests/unit/test_async_django_db_marker_placement.py``, with single-property
mutations, so a return to function-only resolution is red rather than quiet.

Why the leak matters, in one line
---------------------------------
``ActivityEventRow`` is append-only and the whole suite writes to it. A test
elsewhere that queries it unfiltered sees rows it did not create, passes in
isolation, and fails only in a whole-tree run -- which is how a test in one file
becomes a flake in another and neither file explains the other.

Usage
-----
    python scripts/audit_async_django_db.py [--tree tests] [--verbose]
"""

from __future__ import annotations

import argparse
import ast
import pathlib
import re
import sys

ASYNC_MARKERS = {"asyncio", "anyio", "trio"}

#: What *writing* to the database looks like. ``force_login``/``login`` are in
#: here because a session write is a database write, and the helpers that mint an
#: authenticated session are the most common way these tests touch it.
#:
#: Every ORM verb appears twice, bare and ``a``-prefixed. The first version of
#: this regex listed only the bare verbs, and paid for it: Django's async ORM
#: exposes ``aget_or_create`` and it is a *write*, but ``aget_or_create`` did not
#: match, so ``tests/test_consumers.py``'s
#: ``test_authenticated_connection_accepted`` -- which really does mint a
#: ``User`` -- was reported "no database" and would have had its marker deleted.
#: The failure mode is the dangerous direction: the script would have argued for
#: the conversion that cannot work, and the test's ``RuntimeError`` would have
#: been read as an unrelated flake.
WRITES = re.compile(
    r"objects\.a?(create|create_user|get_or_create|update_or_create|bulk_create"
    r"|get_or_set|set|setdefault)"
    r"|\.asave\(|\.save\(|force_login|\blogin\(|_user\("
)

#: What *reading* the database looks like. Kept separate from :data:`WRITES`
#: because the two are different arguments: a read cannot leak a row, so it does
#: not make a plain marker unsafe, but it does mean the marker is load-bearing
#: and must not be deleted. A verdict of "no database" has to mean neither.
READS = re.compile(
    r"objects\.a?(get|filter|exclude|all|first|last|count|exists|aggregate|values|values_list"
    r"|latest|earliest|order_by|annotate|in_bulk|iterator)"
    r"|\.aget\(|\.afirst\(|\.alast\(|\.acount\(|\.aexists\("
)


def touches(body: str) -> str:
    """``'writes'`` / ``'reads'`` / ``'reads+writes'`` / ``''`` for one body of source."""
    writes = bool(WRITES.search(body))
    reads = bool(READS.search(body))
    if writes and reads:
        return "reads+writes"
    if writes:
        return "writes"
    if reads:
        return "reads"
    return ""


#: Reaching the *connection*, which is database access without touching a table.
#:
#: ``channels`` does this in two places and neither is visible in a test's own
#: text: ``database_sync_to_async`` calls ``close_old_connections()`` in its
#: thread handler *before* the wrapped function runs, and ``Consumer.dispatch``
#: awaits ``aclose_old_connections()`` on every message. So a websocket test
#: reaches the database by disconnecting, and a test whose subject is an
#: in-memory cache hit still reaches it by calling the accessor.
#:
#: Seven tests in this tree were classified "no database" on the strength of a
#: source scan and had their marker deleted. All seven passed in isolation and
#: all seven failed a whole-tree run with "Database access not allowed", which is
#: the most expensive way to learn this: the classification is only wrong in the
#: run nobody re-runs by hand.
#:
#: **This pattern is a prompt, not a verdict, and it is deliberately
#: over-inclusive.** It cannot tell a communicator that is drained from one that
#: is not: ``test_http_requests_still_served`` and
#: ``test_unknown_ws_path_does_not_route`` both match here and both genuinely
#: execute zero SQL, measured, because neither ever reaches a consumer -- one is
#: an HTTP GET and the other raises out of the router before the consumer
#: exists. A script that reported those two as needing a marker would be wrong in
#: the safe direction, which is not an improvement: a reader who finds one
#: confident false positive stops trusting the tier, including where it is right.
#: So it says "check this" and names the measurement that decides:
#: ``tests/core/test_async_django_db_deletions_execute_no_sql.py``.
CONNECTION = re.compile(
    r"WebsocketCommunicator|AsyncCommunicator|HttpCommunicator"
    r"|communicator\s*\.\s*(disconnect|wait|send|receive)"
    r"|\.(fetch|save|delete|apply_message_edit)_conversation\("
)


def reaches_connection(body: str) -> bool:
    return bool(CONNECTION.search(body))


def decorator_facts(decorator: ast.expr) -> tuple[str, bool]:
    """``(marker name, is transaction=True)``.

    Reading the marker as a *name* drops the keyword, which silently counts an
    already-converted test as unconverted -- the first version of this script did
    exactly that and over-reported by 8.
    """
    target = decorator.func if isinstance(decorator, ast.Call) else decorator
    parts, cursor = [], target
    while isinstance(cursor, ast.Attribute):
        parts.append(cursor.attr)
        cursor = cursor.value
    if isinstance(cursor, ast.Name):
        parts.append(cursor.id)
    name = ".".join(reversed(parts))
    kwargs = getattr(decorator, "keywords", [])
    value = next((k.value for k in kwargs if k.arg == "transaction"), None)
    is_txn = bool(kwargs) and isinstance(value, ast.Constant) and value.value is True
    return name, is_txn


def pytestmark_facts(stmts: list[ast.stmt]) -> list[tuple[str, bool]]:
    """Marker facts from a module's or class's ``pytestmark`` assignment.

    ``pytestmark`` is pytest's own way of applying marks to everything below it,
    as a single object or as a list. A version of this script that read only a
    function's decorators reported a file whose marks came from here as carrying
    no marker at all, and the recommendation that follows from "no marker" is to
    delete the marker -- so the miss argued for a change that would have broken
    the test.
    """
    facts: list[tuple[str, bool]] = []
    for stmt in stmts:
        targets = (
            stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]
            if isinstance(stmt, ast.AnnAssign) else []
        )
        if not any(isinstance(t, ast.Name) and t.id == "pytestmark" for t in targets):
            continue
        value = stmt.value
        items = value.elts if isinstance(value, ast.List | ast.Tuple) else [value]
        found = [decorator_facts(item) for item in items if item is not None]
        # Two ``django_db`` marks in one list: the later one is applied last and so
        # is the effective one. Keeping the first would report a test as plain
        # when pytest has it wrapped transactionally, which recommends a
        # conversion to a test that is already safe.
        db_marks = [f for f in found if f[0].endswith("django_db")]
        if db_marks:
            found = [f for f in found if not f[0].endswith("django_db")] + [db_marks[-1]]
        facts.extend(found)
    return facts


def base_class_names(class_node: ast.ClassDef) -> list[str]:
    """The bare names of a class's bases, so a mark on a base can be inherited."""
    return [
        b.id
        for b in class_node.bases
        if isinstance(b, ast.Name)
    ]


def module_helpers(tree: ast.Module, lines: list[str]) -> dict[str, str]:
    """Module-level functions, mapped to their source text."""
    return {
        node.name: "\n".join(lines[node.lineno - 1 : node.end_lineno])
        for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
    }


def _class_marks(
    class_node: ast.ClassDef, inherited: dict[str, list[tuple[str, bool]]]
) -> list[tuple[str, bool]]:
    """Every mark that applies inside a class: its own, its bases', and its ``pytestmark``."""
    marks: list[tuple[str, bool]] = [decorator_facts(d) for d in class_node.decorator_list]
    marks.extend(pytestmark_facts(class_node.body))
    for base in base_class_names(class_node):
        marks.extend(inherited.get(base, ()))
    return marks


def _collect_marks(tree: ast.Module) -> dict[str, list[tuple[str, bool]]]:
    """Marks per class name, base classes first so inheritance resolves in one pass."""
    inherited: dict[str, list[tuple[str, bool]]] = {}
    for node in tree.body:
        if not isinstance(node, ast.ClassDef):
            continue
        marks = [decorator_facts(d) for d in node.decorator_list]
        marks.extend(pytestmark_facts(node.body))
        for base in base_class_names(node):
            marks.extend(inherited.get(base, ()))
        inherited[node.name] = marks
    return inherited


def audit(root: pathlib.Path) -> list[tuple[str, int, str, str]]:
    findings = []
    for path in sorted(root.rglob("test_*.py")):
        text = path.read_text(encoding="utf-8")
        tree = ast.parse(text)
        lines = text.splitlines()
        helpers = module_helpers(tree, lines)
        class_marks = _collect_marks(tree)
        module_marks = pytestmark_facts(tree.body)

        for node in ast.walk(tree):
            if not isinstance(node, ast.AsyncFunctionDef):
                continue
            # A mark can arrive on the function, on the class that holds it, on
            # that class's base, or from a module- or class-level ``pytestmark``.
            # pytest honours all four, so all four are resolved here; reading
            # only ``decorator_list`` reported an inherited mark as no mark.
            enclosing = next(
                (
                    _class_marks(owner, class_marks)
                    for owner in ast.walk(tree)
                    if isinstance(owner, ast.ClassDef) and node in owner.body
                ),
                [],
            )
            facts = (
                [decorator_facts(d) for d in node.decorator_list]
                + enclosing
                + module_marks
            )
            names = [n for n, _ in facts]
            if not any(n.split(".")[-1] in ASYNC_MARKERS for n in names):
                continue
            db = next(((n, txn) for n, txn in facts if n.endswith("django_db")), None)
            if db is None:
                continue
            if db[1]:
                findings.append((str(path), node.lineno, node.name, "transaction=True"))
                continue

            body = "\n".join(lines[node.lineno - 1 : node.end_lineno])
            own = touches(body)
            reached = sorted(h for h in helpers if h in body and touches(helpers[h]))
            if own or reached:
                if own:
                    verdict = own.upper()
                else:
                    kinds = sorted({touches(helpers[h]) for h in reached})
                    verdict = f"via {','.join(reached)} ({'+'.join(kinds)})"
            elif reaches_connection(body) or any(
                reaches_connection(helpers[h]) for h in helpers if h in body
            ):
                verdict = "connection? -- measure it"
            else:
                verdict = "no database"
            findings.append((str(path), node.lineno, node.name, verdict))
    return findings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--tree", default="tests", help="root to scan (default: tests)")
    parser.add_argument("--verbose", action="store_true", help="list every finding")
    args = parser.parse_args(argv)

    findings = audit(pathlib.Path(args.tree))
    plain = [f for f in findings if f[3] != "transaction=True"]
    txn = [f for f in findings if f[3] == "transaction=True"]

    # Three tiers, counted separately. Folding "reached through a helper" into
    # "no database" reported 21 of 21 as database-free on the line above a
    # count of 10 helper-reaching tests, which is arithmetic a reader should not
    # have to notice before trusting the number.
    #
    # A read is counted with a write, not with "no database": a read cannot leak
    # a row, but the marker it needs cannot be deleted either, and a script that
    # called it database-free would recommend exactly the wrong conversion.
    inline = sum(1 for f in plain if "WRITES" in f[3] or "READS" in f[3])
    via_helper = sum(1 for f in plain if f[3].startswith("via "))
    connection_only = sum(1 for f in plain if f[3].startswith("connection?"))
    database_free = sum(1 for f in plain if f[3] == "no database")

    print(f"async tests on django_db(transaction=True): {len(txn)}  (already safe)")
    print(f"async tests on a PLAIN django_db marker:      {len(plain)}  in "
          f"{len({f[0] for f in plain})} files")
    print(f"    reach the database inline:               {inline}")
    print(f"    reach it through a module-level helper:  {via_helper}")
    print(f"    MIGHT reach only the connection:         {connection_only}")
    print(f"    look database-free (check, do not trust):{database_free}")
    print()
    print("Only the last tier can have its marker deleted rather than converted.")
    print("A marker on a test that reaches the database becomes transaction=True")
    print("(it needs its own writes visible); a marker on one that does not is")
    print("pure cost, and removing it is sound because an unmarked test is refused")
    print("database access -- see tests/core/test_async_django_db_isolation.py.")
    print()
    print("The 'might reach only the connection' tier is a prompt, not a verdict.")
    print("channels opens the connection without touching a row: a test whose")
    print("subject is an in-memory cache hit, or a socket refused at the handshake,")
    print("still reaches the database by disconnecting. Those tests pass unmarked")
    print("in isolation and fail a whole-tree run, so the classification is only")
    print("wrong in the run nobody re-runs by hand. The tier is over-inclusive on")
    print("purpose -- it cannot tell a drained communicator from an undrained one --")
    print("so the deciding step is a measurement, not this summary:")
    print("tests/core/test_async_django_db_deletions_execute_no_sql.py")
    print()
    print("The tiers are NOT the same count, and none of them is the file count.")
    print("A file qualifies for the file count if the string 'django_db' appears")
    print("anywhere in it; that number over-reports, because a file mixes")
    print("transactions, writes, reads, database-free tests and synchronous tests.")
    print("The number that decides anything is per test, and the number that cannot")
    print("be read off the source at all is the via-helper tier: those tests are")
    print("clean in their own text and mint rows anyway.")

    if args.verbose:
        print()
        current = None
        for path, lineno, name, verdict in findings:
            if path != current:
                current = path
                print(path)
            print(f"    {lineno:>5}  {verdict:<26} {name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
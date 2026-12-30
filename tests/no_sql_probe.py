"""Pytest plugin: fail a named test if it executes a single SQL statement.

Loaded explicitly (``-p no_sql_probe``) by
``tests/core/test_async_django_db_deletions_execute_no_sql.py``; never loaded by
an ordinary run, so it costs nothing in the gate.

Why this exists at all
----------------------
Three async tests had their ``django_db`` marker *deleted* on the argument that
they reach no database. Deleting a marker is only sound if unmarked access is
genuinely impossible, and "it passes unmarked" does not establish that. Seven
more were classified the same way and were wrong: they reach the *connection*
without reaching a row, because channels' ``database_sync_to_async`` and its
per-dispatch ``aclose_old_connections()`` both open it. Those failures only
appear in a whole-tree run, and a marker that is load-bearing in one run and
gratuitous in the next is worse than no marker.

So the three deletions are measured instead: unblock the database for them and
fail them in teardown if any statement ran at all. A raise in teardown is
outside the product's ``try/except``, so a query swallowed on the way out is
caught too.

Why ``CursorWrapper.execute`` and not ``connection.execute_wrapper``
------------------------------------------------------------------
Django connections are thread-local, and every ORM call on these paths runs
through ``sync_to_async`` on a worker thread holding its *own* connection
object. Two earlier versions of this probe wrapped a single connection -- and
then the ``connection_created`` signal -- and both reported zero SQL for a test
that demonstrably mints a ``User``. A measurement that cannot see a query nobody
doubts exists is not a measurement. This hooks the point every connection's
statements pass through, on every thread.

The control is in this file too, and it is asserted *to* execute SQL. Blindness
is therefore a failure of the suite, not a silent pass.
"""

import pytest

#: Tests whose marker was deleted. Each is asserted to execute no SQL.
#:
#: Only three, and each is here for a reason that is not "it looks database-free":
#:   - a cookie-less HTTP GET of /login/ renders a template and authenticates
#:     nobody, so no session is loaded and no row is read;
#:   - a websocket path ``URLRouter`` refuses raises before any consumer object
#:     exists, so channels' per-dispatch connection housekeeping never runs;
#:   - the MoA fingerprint test calls the view's non-streaming helper directly,
#:     which consumes a generator, sanitizes text, counts tokens and builds a
#:     dict -- no ORM, no session, no rate limiter.
ZERO_SQL = (
    "tests/test_asgi_routing.py::TestAsgiWiring::test_http_requests_still_served",
    "tests/test_asgi_routing.py::TestWebsocketGating::test_unknown_ws_path_does_not_route",
    "tests/api/test_moa_api.py::test_chat_completions_moa_fingerprint",
)

#: A test that really does write. Asserted *to* execute SQL, so a probe that
#: cannot see statements fails the suite instead of endorsing three clean
#: results.
CONTROL = (
    "tests/test_consumers.py::TestWebsocketIntegration::test_authenticated_connection_accepted"
)

_ZERO_NAMES = {node.rsplit("::", 1)[-1] for node in ZERO_SQL}
_CONTROL_NAME = CONTROL.rsplit("::", 1)[-1]


@pytest.fixture(autouse=True)
def _zzz_zero_sql_probe(request, django_db_blocker, monkeypatch):
    if request.node.name not in _ZERO_NAMES | {_CONTROL_NAME}:
        yield
        return

    from django.db.backends import utils as db_utils

    seen: list[str] = []
    for cls in (db_utils.CursorWrapper, db_utils.CursorDebugWrapper):
        for verb in ("execute", "executemany"):
            original = getattr(cls, verb)

            def wrapper(self, sql, *a, _o=original, **kw):
                seen.append(str(sql)[:160])
                return _o(self, sql, *a, **kw)

            monkeypatch.setattr(cls, verb, wrapper)

    django_db_blocker.unblock()
    yield
    django_db_blocker.restore()

    if request.node.name == _CONTROL_NAME:
        assert seen, (
            "CONTROL FAILED: a test that mints a User was measured as executing no "
            "SQL, so the probe is blind and the zero-SQL results for the other ten "
            "tests prove nothing."
        )
        print(f"\nno_sql_probe CONTROL OK: {len(seen)} statements, e.g. {seen[:1]}")
    else:
        assert not seen, (
            f"SQL EXECUTED in {request.node.nodeid}: {seen}. Its django_db marker "
            "was deleted on the ground that this path reaches no database. That is "
            "no longer true, so the marker has to come back -- or the query has to "
            "go, whichever is the real intent."
        )

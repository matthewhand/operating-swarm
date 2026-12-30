"""The marker deletions are load-bearing: those tests execute no SQL.

Three async tests had their ``django_db`` marker deleted, on the ground that the
paths they exercise never reach the database. That ground has to be measured, not
assumed, and "it still passes unmarked" does not establish it. Seven other tests
were classified the same way and were wrong: they reach the *connection* without
reaching a row, because channels' ``database_sync_to_async`` and its per-dispatch
``aclose_old_connections()`` both open it. Those seven passed in isolation and
failed a whole-tree run, which is the shape of mistake a marker scan cannot catch
and a single-file run cannot reproduce.

So this runs the three in a subprocess under ``tests/no_sql_probe.py``, which
unblocks the database and fails a test in teardown if any statement ran, and it
runs a control alongside them that is asserted *to* execute SQL. A probe that
cannot see statements therefore fails here rather than endorsing three clean
results -- which is not hypothetical: two earlier versions of the probe wrapped
one connection, and then the ``connection_created`` signal, and both reported zero
SQL for a test that demonstrably mints a ``User``.

Why a subprocess: the probe monkeypatches ``CursorWrapper.execute`` and unblocks
the database for the duration of a test, which is a global change with no business
existing during a whole-suite run. Confining it to a child process keeps it
honest and keeps it out of everyone else's way.

The separate, cheaper half of the argument -- that an unmarked test is *refused*
database access, so a query appearing on one of these paths also reds the
ordinary gate -- is asserted in
``tests/core/test_async_django_db_isolation.py``.
"""

import os
import pathlib
import subprocess
import sys
import tempfile

import pytest

from no_sql_probe import CONTROL, ZERO_SQL

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]


def _run_probe(node_ids: list[str]) -> subprocess.CompletedProcess:
    """Run the probe plugin over ``node_ids`` in a child interpreter."""
    env = dict(os.environ)
    # `-p` is resolved while the command line is preparsed, which is before pytest
    # applies `pythonpath = src tests`, so the plugin directory has to be on
    # PYTHONPATH here rather than relied on from the ini.
    env["PYTHONPATH"] = os.pathsep.join(
        [str(REPO_ROOT / "src"), str(REPO_ROOT / "tests"), env.get("PYTHONPATH", "")]
    ).rstrip(os.pathsep)
    # A basetemp of its own: the parent run may hold a --basetemp, and sharing it
    # would have the child writing into the directory the parent is still using.
    with tempfile.TemporaryDirectory(prefix="os-nosql-") as basetemp:
        return subprocess.run(
            [
                sys.executable,
                "-m",
                "pytest",
                "-p",
                "no_sql_probe",
                "-q",
                "--no-cov",
                # The control reports how many statements it saw by printing.
                # pytest captures stdout from a passing test, so without this the
                # parent cannot tell a control that ran from one that was skipped.
                "--capture=no",
                "-o",
                "log_cli=false",
                "-o",
                "addopts=",
                f"--basetemp={basetemp}",
                *node_ids,
            ],
            cwd=REPO_ROOT,
            env=env,
            capture_output=True,
            text=True,
            timeout=600,
        )


@pytest.mark.timeout(300)
def test_the_marker_deletions_execute_no_sql_and_the_probe_can_see_sql():
    result = _run_probe([*ZERO_SQL, CONTROL])

    assert result.returncode == 0, (
        "the zero-SQL probe did not pass over the tests whose django_db marker was "
        "deleted.\n"
        "Read the two failure kinds separately:\n"
        "  * 'CONTROL FAILED' means the probe is blind, so every other result below "
        "is meaningless and the probe has to be fixed before anything is concluded.\n"
        "  * 'SQL EXECUTED in ...' names a test that reached the database, so its "
        "classification was wrong.\n\n"
        f"{result.stdout[-4000:]}\n{result.stderr[-2000:]}"
    )
    assert "CONTROL OK" in result.stdout, (
        "the control test did not report executing SQL, so the probe cannot see "
        f"statements and the three results beside it are not evidence.\n{result.stdout}"
    )

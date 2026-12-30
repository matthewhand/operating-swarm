"""The gate must measure the tree it is sitting in, and say so when it does not.

The failure this exists to name
-------------------------------
An editable install writes a ``.pth`` file into ``site-packages`` holding an
*absolute* path to the checkout that was installed. Reuse that virtualenv from
a second checkout and any interpreter started **without** ``PYTHONPATH`` --
which is exactly what the blueprint-discovery tests do, deliberately, so that
nothing has imported the package yet -- resolves ``swarm`` from the *original*
checkout. Nothing in the import looks unusual, and nothing in the output records
which tree answered.

The two tests that noticed it were
``tests/core/test_agent_router_import_cycle.py`` and
``tests/core/test_blueprint_discovery_module_identity_1679.py``, both of which
run their subject in a fresh child interpreter under a minimal environment. In
the parent process nothing is wrong, because ``pytest.ini``'s ``pythonpath = src
tests`` puts this checkout first. So the contamination is invisible in-process
and only bites in the subprocess -- which is why it read as flake rather than as
a broken environment: two extra failures that no change to the tree explained and
no re-run cleared, on a review where the circulating count of "pre-existing
failures" was already wrong.

Measured, on this repository: the same whole-tree run in an isolated virtualenv
failed 2 tests, and the same run against another checkout's virtualenv failed
those 2 plus these 2.

The property asserted here is not "the imports work". It is the one a reviewer is
relying on: **the code these tests exercised came from this checkout.** It holds
or it does not, it is the same on every run, and when it does not hold it is the
explanation for the runs that did move.

Why the child interpreter, and not ``swarm.__file__``
-----------------------------------------------------
Checking ``swarm.__file__`` in-process passes in precisely the contaminated case
-- ``pytest.ini``'s ``pythonpath`` wins there. Only the subprocess sees what the
discovery tests see. So the child is the assertion, and the in-process import is
kept alongside it because a *second* contamination shape (a stray module on
``PYTHONPATH``, or a second checkout's ``src`` on ``sys.path``) is real and would
otherwise be missed by the child alone.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]

# Reports the resolved location of `swarm` and nothing else, so a passing child
# produces no output for a caller to accidentally match against.
_PROBE = (
    "import json, pathlib, swarm\n"
    "print(json.dumps({'swarm_file': str(pathlib.Path(swarm.__file__).resolve())}))\n"
)


def _child_env() -> dict[str, str]:
    """The environment a fresh interpreter gets here: no ``PYTHONPATH``.

    Mirrors the discovery tests' ``_run_child`` on purpose. Passing the parent's
    environment would re-introduce ``PYTHONPATH`` and make the probe blind to
    the very case it exists to catch.
    """
    return {
        "PATH": "/usr/bin:/bin:/usr/local/bin",
        "HOME": os.environ.get("HOME", "/root"),
    }


def test_a_fresh_interpreter_resolves_swarm_from_this_checkout():
    """The check the discovery tests silently depend on, made explicit.

    ``cwd`` is this repository, as it is for them: ``src/`` is not importable
    from the root, so nothing but the interpreter's own configuration can supply
    the package. That is what makes the result a statement about the
    virtualenv rather than about the working directory.
    """
    proc = subprocess.run(
        [sys.executable, "-c", _PROBE],
        capture_output=True,
        text=True,
        timeout=120,
        env=_child_env(),
        cwd=str(REPO_ROOT),
        check=False,
    )
    assert proc.returncode == 0, (
        "a fresh interpreter could not import swarm at all, so the subprocess "
        f"tests in this suite are measuring nothing:\n{proc.stdout}\n{proc.stderr}"
    )
    resolved = Path(json.loads(proc.stdout.strip().splitlines()[-1])["swarm_file"]).resolve()
    assert resolved.is_relative_to(REPO_ROOT), (
        f"a fresh interpreter resolved swarm to {resolved}, which is outside "
        f"{REPO_ROOT}. Subprocess-based tests (the blueprint-discovery pair, and "
        f"anything else that spawns one) are therefore importing a different "
        f"checkout than the one you are reading, and their failures say nothing "
        f"about your change. This is the editable install's .pth: it holds an "
        f"absolute path to whichever checkout ran `uv sync`, so a virtualenv "
        f"reused across checkouts carries the first one with it. Run `uv sync` in "
        f"this checkout and use its .venv."
    )


def test_no_sys_path_entry_offers_a_competing_swarm_package():
    """The same hazard reached the other way round: a shadow on ``sys.path``.

    The child probe above cannot see a second checkout's ``src/`` when this one
    is already ahead of it in ``sys.path``, and that ordering is silent. So the
    parent's own path is checked for any entry that could win later.

    Only entries that actually contain a ``swarm`` package are reported: foreign
    paths in general are normal and unremarkable, and a check noisy enough to
    cry wolf is a check that gets deleted.
    """
    shadowing = []
    for entry in sys.path:
        if not entry:
            # The empty string is "the current directory", which under pytest is
            # the rootdir -- inside this checkout by construction.
            continue
        entry_path = Path(entry)
        try:
            offers_swarm = (entry_path / "swarm" / "__init__.py").is_file()
        except OSError:
            continue
        if not offers_swarm:
            continue
        try:
            resolved = entry_path.resolve()
        except OSError:
            continue
        # is_relative_to rather than startswith: "/repo" must not count as
        # inside "/repo-other", and a false negative here is this test's whole
        # job.
        if not resolved.is_relative_to(REPO_ROOT):
            shadowing.append(str(resolved))

    assert not shadowing, (
        f"these sys.path entries each contain a swarm package outside {REPO_ROOT}: "
        f"{shadowing}. Any of them could win the import, and nothing in the run "
        f"output records which one did."
    )

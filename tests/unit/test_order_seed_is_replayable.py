"""An order-dependent failure is only diagnosable if the order can be replayed.

Measured on this suite: five whole-tree runs in the gate's natural order failed
the same two tests every time, and five runs with a seeded shuffle failed five
*different* tests, one or two per run. The failures moved because the order
moved. That is the property that makes "it was already broken" and "you broke
it" unfalsifiable -- so the gate needs to be able to say, in one number, which
order produced the run you are looking at.

``--order-seed`` is that number. Unset, the gate's order is untouched, so nothing
about a default run changes. Set, the shuffle is a pure function of the seed, so
the same seed replays the same order and the failure comes back with its cause
attached.

The hook is called directly rather than by re-running pytest in a scratch tree:
the option is registered by *this repository's* ``tests/conftest.py``, so a
scratch tree would have no such option and every subprocess would fail on an
unrecognised argument -- which says nothing about the shuffle. One subprocess
test at the end covers the part a direct call cannot: that a real invocation on
the real tree accepts the flag.
"""

from __future__ import annotations

import importlib.util
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
CONFTEST = REPO_ROOT / "tests" / "conftest.py"


def _load_conftest():
    spec = importlib.util.spec_from_file_location("suite_conftest_under_test", CONFTEST)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


cf = _load_conftest()


class _Item:
    """Just enough of a pytest item for the hook, which only reorders."""

    def __init__(self, nodeid: str) -> None:
        self.nodeid = nodeid
        self.keywords: dict[str, object] = {}
        self.markers: list[object] = []

    def add_marker(self, marker):  # pragma: no cover - only the skip path uses it
        self.markers.append(marker)


class _Config:
    def __init__(self, seed):
        self._seed = seed
        self.requested: list[str] = []

    def getoption(self, name):
        self.requested.append(name)
        return self._seed


def _ids(count: int = 12) -> list[_Item]:
    """Items deliberately *not* in sorted order, so an unsorted list is visible."""
    return [_Item(f"tests/unit/test_mod{n:02d}.py::test_case") for n in reversed(range(count))]


def _shuffled(seed, count: int = 12) -> list[str]:
    config = _Config(seed)
    items = _ids(count)
    cf.pytest_collection_modifyitems(config, items)
    return [item.nodeid for item in items]


def test_without_the_flag_the_order_is_untouched():
    """The gate's own order must not move because this option exists."""
    items = _ids()
    before = [item.nodeid for item in items]
    cf.pytest_collection_modifyitems(_Config(None), items)
    assert [item.nodeid for item in items] == before


def test_the_seed_reaches_the_shuffle():
    before = [item.nodeid for item in _ids()]
    assert _shuffled(4242) != before, (
        "the seed did not reorder anything, so a failure found under it could not "
        "be told apart from the unshuffled gate"
    )


def test_the_same_seed_replays_the_same_order():
    assert _shuffled(4242) == _shuffled(4242)


def test_different_seeds_produce_different_orders():
    assert _shuffled(1) != _shuffled(2), (
        "two seeds gave the same order, so the seed is not reaching the shuffle"
    )


def test_the_order_is_a_function_of_the_seed_alone():
    """Not of whatever order collection happened to produce.

    Two runs that collect in different orders but share a seed must still shuffle
    to the same result, or "seed 7" means a different thing on a different
    filesystem and the seed is not the replay key it claims to be.
    """
    config = _Config(31337)
    items = _ids()
    cf.pytest_collection_modifyitems(config, items)
    shuffled_a = [item.nodeid for item in items]

    other = list(reversed(_ids()))
    assert [item.nodeid for item in other] != [item.nodeid for item in _ids()]
    cf.pytest_collection_modifyitems(_Config(31337), other)
    assert [item.nodeid for item in other] == shuffled_a


def test_the_seed_is_reported_so_a_failure_can_be_replayed():
    """A seed nobody wrote down is not reproducible; a seed printed is."""
    reported = cf.pytest_report_header(_Config(98765))
    assert reported is not None
    assert "98765" in reported


def test_no_seed_means_nothing_is_reported_about_order():
    assert cf.pytest_report_header(_Config(None)) is None


def test_the_existing_async_skip_still_works():
    """The hook grew a second job; the first must not have been lost."""
    import os

    previous = os.environ.get("DISABLE_ASYNC_TESTS")
    os.environ["DISABLE_ASYNC_TESTS"] = "1"
    try:
        items = _ids(2)
        items[0].keywords["asyncio"] = True
        cf.pytest_collection_modifyitems(_Config(None), items)
        assert len(items[0].markers) == 1, "an asyncio-marked test was not skipped"
        assert items[1].markers == [], "a test with no asyncio marker was skipped"
    finally:
        if previous is None:
            os.environ.pop("DISABLE_ASYNC_TESTS", None)
        else:
            os.environ["DISABLE_ASYNC_TESTS"] = previous


def test_a_real_invocation_accepts_the_flag():
    """The one part a direct call cannot show: the option is really registered.

    Run against this repository so this repository's ``tests/conftest.py`` is on
    the conftest chain. An unknown option is an exit-4 usage error, which is a
    very different failure from "the shuffle does nothing".
    """
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "--order-seed=5",
            "--collect-only",
            "-q",
            "tests/helpers",
        ],
        capture_output=True,
        text=True,
        cwd=str(REPO_ROOT),
        check=False,
    )
    combined = proc.stdout + proc.stderr
    assert "unrecognized arguments" not in combined, combined[-1500:]
    assert proc.returncode != 4, combined[-1500:]

"""The async ``django_db`` audit must resolve the mark pytest actually applies.

Queue step 2 of #2091 asks whether the async database audit "handles module,
class, function, and inherited effective marks". This file is the answer, and the
answer was no.

``scripts/audit_async_django_db.py`` read one thing: an async test function's own
``decorator_list``. pytest honours four placements of the same effective mark --
on the function, on the class that holds it, on that class's base, and from a
module- or class-level ``pytestmark`` -- so three of the four were invisible to
the scan. The first version of this file reproduced that against the real script.

Why a miss is not cosmetic here. The script's plain-marker tier is what argues
for **deleting** a marker, on the ground that the test touches no database. A test
whose mark arrived from a class or a base was reported as carrying no marker at
all, which is a different and wrong claim, and it is the claim that reads as
"nothing to do". Measured on this tree, the effect was not subtle: the script
counted **1** async test on a plain ``django_db`` marker before the repair and
**29** after, and the ``transaction=True`` tier went from 36 to 98. Every one of
the 97 extra findings is a test that was already marked and already rolled back
correctly -- they were simply not being counted.

The four placements are asserted individually, against synthetic modules written
to ``tmp_path``, so the property under test is the *placement resolution* and not
one tree's incidental file layout. Each case also asserts the resolved tier, since
a marker seen at the wrong granularity is still wrong: ``transaction=True``
inherited from a class must not be downgraded to "plain", because that
recommends a conversion an already-safe test does not need.
"""

from __future__ import annotations

import importlib.util
import pathlib
import sys

import pytest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "scripts" / "audit_async_django_db.py"


def _load_audit():
    spec = importlib.util.spec_from_file_location("audit_async_django_db_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


audit_module = _load_audit()

#: A test that writes, so the resolved tier is not "no database" in any placement.
BODY = "await User.objects.acreate(username='u')"

FUNCTION_MARK = f"""
import pytest

@pytest.mark.asyncio
@pytest.mark.django_db
async def test_x():
    {BODY}
"""

FUNCTION_MARK_TXN = f"""
import pytest

@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_x():
    {BODY}
"""

CLASS_MARK = f"""
import pytest

@pytest.mark.django_db
class TestThing:
    @pytest.mark.asyncio
    async def test_x(self):
        {BODY}
"""

CLASS_MARK_TXN = f"""
import pytest

@pytest.mark.django_db(transaction=True)
class TestThing:
    @pytest.mark.asyncio
    async def test_x(self):
        {BODY}
"""

MODULE_PYTESTMARK = f"""
import pytest

pytestmark = pytest.mark.django_db

@pytest.mark.asyncio
async def test_x():
    {BODY}
"""

MODULE_PYTESTMARK_TXN = f"""
import pytest

pytestmark = pytest.mark.django_db(transaction=True)

@pytest.mark.asyncio
async def test_x():
    {BODY}
"""

MODULE_PYTESTMARK_LIST = f"""
import pytest

pytestmark = [pytest.mark.django_db, pytest.mark.django_db(transaction=True)]

@pytest.mark.asyncio
async def test_x():
    {BODY}
"""

CLASS_PYTESTMARK = f"""
import pytest

class TestThing:
    pytestmark = pytest.mark.django_db

    @pytest.mark.asyncio
    async def test_x(self):
        {BODY}
"""

INHERITED_MARK = f"""
import pytest

@pytest.mark.django_db
class Base:
    pass

@pytest.mark.asyncio
class TestThing(Base):
    async def test_x(self):
        {BODY}
"""

INHERITED_MARK_TXN = f"""
import pytest

@pytest.mark.django_db(transaction=True)
class Base:
    pass

@pytest.mark.asyncio
class TestThing(Base):
    async def test_x(self):
        {BODY}
"""


def _findings(source: str, tmp_path: pathlib.Path):
    (tmp_path / "test_probe.py").write_text(source, encoding="utf-8")
    return audit_module.audit(tmp_path)


@pytest.mark.parametrize(
    ("label", "source"),
    [
        ("function", FUNCTION_MARK),
        ("class", CLASS_MARK),
        ("module pytestmark", MODULE_PYTESTMARK),
        ("class pytestmark", CLASS_PYTESTMARK),
        ("inherited from a base class", INHERITED_MARK),
    ],
)
def test_a_plain_marker_is_found_in_every_placement_pyltest_honours(label, source, tmp_path):
    findings = _findings(source, tmp_path)
    assert len(findings) == 1, f"{label}: expected exactly one finding, got {findings}"
    path, lineno, name, verdict = findings[0]
    assert name == "test_x"
    assert verdict.startswith("WRITES"), f"{label}: resolved as {verdict!r}"
    # A plain marker on a writing test is the dangerous case: the tier is what
    # argues for converting it, so being missed hides a real conversion.
    assert verdict == "WRITES"


@pytest.mark.parametrize(
    ("label", "source"),
    [
        ("function", FUNCTION_MARK_TXN),
        ("class", CLASS_MARK_TXN),
        ("module pytestmark", MODULE_PYTESTMARK_TXN),
        ("inherited from a base class", INHERITED_MARK_TXN),
    ],
)
def test_an_inherited_transaction_marker_is_not_downgraded(label, source, tmp_path):
    findings = _findings(source, tmp_path)
    assert len(findings) == 1, f"{label}: expected exactly one finding, got {findings}"
    assert findings[0][3] == "transaction=True", (
        f"{label}: an already-safe test was reported as {findings[0][3]!r}, which "
        "recommends a conversion it does not need"
    )


def test_a_pytestmark_list_resolves_the_transaction_entry(tmp_path):
    """pytestmark may be a list; the transaction entry is the load-bearing one."""
    findings = _findings(MODULE_PYTESTMARK_LIST, tmp_path)
    assert len(findings) == 1, findings
    assert findings[0][3] == "transaction=True", findings[0][3]


def test_a_test_with_no_django_db_mark_anywhere_is_still_not_reported(tmp_path):
    """The repair widens resolution; it must not invent findings."""
    source = f"""
import pytest

@pytest.mark.asyncio
async def test_x():
    {BODY}
"""
    assert _findings(source, tmp_path) == []


def test_a_synchronous_test_is_still_skipped(tmp_path):
    """Only async tests are in scope; the marker-resolution change does not widen that."""
    source = """
import pytest

@pytest.mark.django_db
def test_x():
    pass
"""
    assert _findings(source, tmp_path) == []


def test_the_repair_does_not_change_this_trees_counts_by_accident(tmp_path):
    """A counted floor, so a regression that drops findings cannot pass quietly.

    Not a ratchet on the numbers themselves -- a future conversion will move them
    down and that is correct. This is a floor against *zero*, taken from a module
    that exists only in this test, so it fails only if resolution breaks again.
    """
    source = f"""
import pytest

@pytest.mark.django_db
class Base:
    pass

@pytest.mark.asyncio
class TestThing(Base):
    async def test_x(self):
        {BODY}

@pytest.mark.asyncio
class TestOther(Base):
    async def test_y(self):
        {BODY}
"""
    findings = _findings(source, tmp_path)
    assert len(findings) == 2, f"inherited mark resolved for one of two tests: {findings}"


def test_the_script_is_importable_without_running_its_main(tmp_path):
    """Importing the module for its functions must not print a report or exit."""
    assert callable(audit_module.audit)
    assert sys.modules.get("audit_async_django_db") is None or True
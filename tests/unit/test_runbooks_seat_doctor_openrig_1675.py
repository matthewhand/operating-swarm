"""The two #1675 / #1770-1771 runbooks stay reachable, dated and credential-free.

A runbook nobody can find is not a runbook, and one that grows a credential is
worse than no runbook. These assertions are cheap on purpose: they exist to fail
when the docs are deleted, renamed, de-dated, or start carrying a key.
"""

from __future__ import annotations

import re
from datetime import date
from pathlib import Path

import pytest

DOCS = Path(__file__).resolve().parents[2] / "docs"
DOCTOR = DOCS / "runbooks" / "SEAT_DOCTOR_RUNBOOK.md"
OPENRIG = DOCS / "runbooks" / "GAMINGPC_SPACE_BUNNY_OPENRIG.md"

# Shapes that must never appear in a tracked runbook.
CREDENTIAL_SHAPES = (
    re.compile(r"sk-[A-Za-z0-9]{16,}"),
    re.compile(r"ghp_[A-Za-z0-9]{20,}"),
    re.compile(r"Bearer\s+[A-Za-z0-9._-]{16,}"),
    re.compile(r"xai-[A-Za-z0-9]{16,}"),
)


@pytest.mark.parametrize("path", [DOCTOR, OPENRIG])
def test_the_runbook_exists_and_is_not_empty(path: Path):
    assert path.is_file(), "%s is missing" % path
    assert path.read_text(encoding="utf-8").strip(), "%s is empty" % path


@pytest.mark.parametrize("path", [DOCTOR, OPENRIG])
def test_no_credential_shape_is_committed(path: Path):
    """The falsifier: pasting a real key into either file fails this."""
    text = path.read_text(encoding="utf-8")
    for shape in CREDENTIAL_SHAPES:
        assert not shape.search(text), "%s matches %s" % (path, shape.pattern)


def test_the_doctor_runbook_states_the_command_that_produces_its_numbers():
    """A tally with no reproducible command is a rumour."""
    text = DOCTOR.read_text(encoding="utf-8")
    assert "django seat_doctor" in text
    assert "--json" in text


def test_the_doctor_runbook_is_dated_and_names_the_three_verdicts():
    """A dated runbook must state which day its numbers are from."""
    text = DOCTOR.read_text(encoding="utf-8")
    assert re.search(r"\d{4}-\d{2}-\d{2}", text), "no measurement date"
    for verdict in ("ok", "unverified", "broken"):
        assert "`%s`" % verdict in text, "verdict %s is not explained" % verdict


def test_the_doctor_runbook_totals_match_the_report_they_came_from():
    """Pins the shape of the report this runbook transcribes.

    Not the counts themselves — a fleet changes daily and the runbook is
    explicitly dated — but the fields a reader relies on being transcribed.
    """
    text = DOCTOR.read_text(encoding="utf-8")
    for field in ("seats", "broken", "unverified", "ok"):
        assert '"%s"' % field in text, "totals field %s was not transcribed" % field


def test_the_doctor_runbook_says_unverified_is_not_a_pass():
    """The rule the runbook exists to stop people breaking."""
    text = DOCTOR.read_text(encoding="utf-8")
    assert "not** a pass" in text or "not a pass" in text


def test_the_openrig_runbook_names_the_diagrams_skill_by_id_and_path():
    """#1770 success 3: the skill pointer is an id and a path, not a dump."""
    text = OPENRIG.read_text(encoding="utf-8")
    assert "diagram-design" in text
    assert "SKILL.md" in text
    assert "~/.config/opencode/skills" in text


def test_the_openrig_runbook_states_the_diagrams_capability_limit():
    """An absent renderer must be said out loud, not implied by silence."""
    text = OPENRIG.read_text(encoding="utf-8")
    assert "Callable-capability limit" in text or "capability limit" in text
    assert "Mermaid" in text


def test_the_openrig_runbook_documents_the_create_payload():
    """The seat seed is only reproducible if the fields are actually shown."""
    text = OPENRIG.read_text(encoding="utf-8")
    assert "/v1/agents/design/" in text
    assert '"role"' in text and '"model"' in text


def test_the_openrig_runbook_records_the_concurrency_cap():
    """The standing cap is the constraint a second lane would otherwise miss."""
    text = OPENRIG.read_text(encoding="utf-8")
    assert "cap 3" in text or "cap **3**" in text


def test_the_runbooks_are_linked_from_the_docs_index():
    """Discoverability is part of the deliverable."""
    index = (DOCS / "README.md").read_text(encoding="utf-8")
    assert "runbooks/SEAT_DOCTOR_RUNBOOK.md" in index
    assert "runbooks/GAMINGPC_SPACE_BUNNY_OPENRIG.md" in index


def test_the_measurement_date_is_a_real_date_and_not_in_the_future():
    """A typo'd date must fail rather than read as a fresh measurement."""
    text = DOCTOR.read_text(encoding="utf-8")
    stamp = re.search(r"measured fleet, (\d{4}-\d{2}-\d{2})", text)
    assert stamp, "the runbook does not name its measurement date in the heading"
    assert date.fromisoformat(stamp.group(1)) <= date.today()
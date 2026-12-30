"""#1741 — the Open WebUI structural reference, and the claims that can rot.

The note at ``docs/design/1741-owui-structure-reference.md`` exists to answer a
research ticket: *what to steal, what to skip* for three surfaces — settings,
automations, calendar. A reference note that quietly rots is worse than no note,
because the next reader cannot tell which half is still true. The failure this
file exists to prevent is the one the companion note already suffered twice: a
**path claim** and a **negative claim**, both of which read as plausible and
both of which were only ever checked once, by hand, against one pinned revision.

Contracts enforced here, each chosen because it can be decided *offline*:

- **The revision correction stays pinned.** §0 claims Open WebUI had **no**
  ``automation``/``calendar`` path at ``d870386d7`` and many at ``8bd8b4fa``.
  That asymmetry is the document's reason to exist; if a future edit erases it,
  the note silently reverts to being wrong about two thirds of its scope, and
  the only symptom is that §2/§3 cite paths a reader cannot find.
- **Every section that cites Open WebUI paths declares the revision it means.**
  A path with no revision beside it is the exact defect §0 was written about.
- **Every OpenRig counterpart named in the note exists in this repository.**
  This is the anti-fiction guard. The note's value is the mapping between an
  upstream shape and *ours*; a mapping to a component that was renamed or
  deleted is a claim with nothing behind it, and it is invisible in review.
- **The four non-goals from the ticket each have a row.** The ticket forbids
  wholesale chat-skin copying and requires OpenRig terminology; a note that
  drops the non-goal table has quietly stopped being bound by them.
- **Each of the three surfaces names at least one follow-up issue, distinctly.**
  The ticket's success criterion 3. Distinct across surfaces, so one issue cannot
  be cited three times and count as three.

What is deliberately **not** enforced: nothing here fetches upstream, and
nothing re-derives the tree counts. Those were measured once by read-only HTTP
against the two SHAs the note pins, and a guard that needed the network would
fail for reasons unrelated to this document. The note's §8 says so in prose, and
this file keeps that claim honest by keeping the pins visible.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
NOTE = REPO / "docs" / "design" / "1741-owui-structure-reference.md"

# The two revisions the note measures at. Both are asserted as literals so a
# rename or a "let's just use main" edit fails here rather than in a reader's
# terminal three months from now.
OLD_REV = "d870386d7da7c1335ebab32158028e21006b8806"  # 2024-11-25: no automations/calendar
NEW_REV = "8bd8b4fac5e059578ac0c74b3c18d11139f88b7d"  # 2026-09-21, v0.11.4: both present

# Sections that quote Open WebUI paths must say which revision they are at. §0
# is the measurement table and §1/§6/§7/§8 do not quote upstream source, so they
# are deliberately not in this list.
REVISION_SCOPED = ("## 2.", "## 3.", "## 4.", "## 5.")

# Our own components the note names as the OpenRig counterpart of an upstream
# shape. Existence is the assertion; the prose around them is reviewable by hand.
COUNTERPARTS = (
    "webui/frontend/src/components/RoutineBuilderChrome.tsx",
    "webui/frontend/src/components/RoutineEditorDialog.tsx",
    "webui/frontend/src/components/AgentCalendarView.tsx",
)


def note_text() -> str:
    assert NOTE.is_file(), f"#1741's reference note is missing: {NOTE}"
    return NOTE.read_text(encoding="utf-8")


def section(text: str, heading_prefix: str) -> str:
    """The body of a top-level section, up to the next one."""
    start = text.index(heading_prefix)
    rest = text[start + len(heading_prefix):]
    nxt = rest.find("\n## ")
    return rest if nxt == -1 else rest[:nxt]


def test_note_exists_and_declares_both_pinned_revisions() -> None:
    text = note_text()
    assert OLD_REV in text, "the older pinned revision is gone; §0's correction is unanchored"
    assert NEW_REV in text, "the newer pinned revision is gone; §2-§5 have no anchor"


def test_revision_correction_is_still_stated_as_a_path_count() -> None:
    """§0 must keep both counts, or the note stops explaining its own scope.

    Written as a count on both sides because that is the shape of the claim: it
    is about the *tree*, and a hand-written 'the paths are in the other note'
    would satisfy a weaker test while losing the evidence.
    """
    s0 = section(note_text(), "## 0.")
    assert "truncated: false" in s0, "§0 dropped the tree-completeness caveat"
    assert re.search(r"\b856\b", s0), "§0 no longer states the old tree's entry count"
    assert re.search(r"\b5340\b", s0), "§0 no longer states the new tree's entry count"
    assert re.search(r"\*\*0\*\*", s0), "§0 no longer says the old revision had zero such paths"
    assert "46" in s0, "§0 no longer states how many such paths the new revision has"


def test_every_path_citing_section_declares_its_revision() -> None:
    text = note_text()
    for prefix in REVISION_SCOPED:
        body = section(text, prefix)
        assert re.search(r"at `" + NEW_REV[:7], body), (
            f"{prefix} cites Open WebUI paths without naming the revision they were read at; "
            "a path with no revision beside it is the defect §0 was written about"
        )


def test_named_openrig_counterparts_exist() -> None:
    """Anti-fiction guard: the mapping must point at files that are really here."""
    text = note_text()
    cited = set(re.findall(r"webui/frontend/src/[\w./-]+\.tsx?", text))
    assert cited, "the note names no OpenRig counterpart, so it is mapping nothing"
    for rel in sorted(cited):
        assert (REPO / rel).is_file(), (
            f"the note names {rel} as our counterpart and the file does not exist; "
            "either the component moved or the note has drifted from the tree"
        )
    for rel in COUNTERPARTS:
        assert rel in cited, f"{rel} was expected as an OpenRig counterpart and is no longer named"


def test_each_ticket_non_goal_has_a_row() -> None:
    s6 = section(note_text(), "## 6.")
    for phrase in ("chat/rail skin", "OpenRig terminology", "structure over pixel-matching", "Private repo only"):
        assert phrase in s6, f"§6 dropped the non-goal row for {phrase!r}; the ticket forbids it explicitly"


def test_forbidden_upstream_branding_is_absent() -> None:
    """``Grok Bot`` may appear once, in §6, and nowhere else.

    The ticket names it as terminology this repository must not adopt, so quoting
    it while stating the prohibition is the note *honouring* the ticket. The
    failure this guards is a second mention — a title, a proposed UI string, or a
    copy-pasted upstream label — which is adoption. So the count is pinned at one
    and its section is pinned, rather than the word being banned outright: a
    blanket ban would have pushed the note into euphemism and made the non-goal
    less clear, not more.
    """
    text = note_text()
    s6 = section(text, "## 6.")
    assert s6.count("Grok Bot") == 1, "§6 must state the terminology non-goal exactly once, by name"
    assert text.count("Grok Bot") == 1, (
        "'Grok Bot' appears outside the §6 non-goal row that forbids it; the ticket "
        "requires OpenRig/Operating Swarm terminology in anything shipped"
    )


def test_each_surface_names_a_distinct_follow_up_issue() -> None:
    """Success criterion 3: at least one concrete follow-up per surface."""
    s7 = section(note_text(), "## 7.")
    rows = [line for line in s7.splitlines() if line.startswith("| **")]
    surfaces = [row.split("**")[1] for row in rows]
    assert set(surfaces) == {"settings pane", "automations", "calendar"}, (
        f"§7 must have exactly one row per ticket surface; found {sorted(surfaces)}"
    )
    per_surface: dict[str, set[int]] = {}
    for row in rows:
        surface = row.split("**")[1]
        numbers = {int(n) for n in re.findall(r"/issues/(\d+)", row)}
        assert numbers, f"§7's {surface} row names no follow-up issue"
        per_surface.setdefault(surface, set()).update(numbers)
    overlaps = (
        (per_surface["settings pane"] & per_surface["automations"])
        | (per_surface["settings pane"] & per_surface["calendar"])
        | (per_surface["automations"] & per_surface["calendar"])
    )
    assert not overlaps, (
        f"issue(s) {sorted(overlaps)} are cited as the follow-up for more than one surface; "
        "criterion 3 asks for one per surface, not the same issue counted three times"
    )


def test_calendar_row_records_the_correction_to_the_earlier_audit() -> None:
    """The note corrects a real earlier error; the correction must not be lost.

    The first audit of #1741 searched only this lane's own batch and
    `docs/project/roadmap.md` and recorded "calendar -> no issue found". Four
    calendar issues in fact exist. If that sentence is deleted, the next audit
    repeats the same bounded search and reaches the same wrong answer.
    """
    s7 = section(note_text(), "## 7.")
    assert "no issue found" in s7, (
        "§7 must keep naming the earlier audit's wrong answer, or the same "
        "lane-bounded search gets run again and returns it again"
    )
    assert re.search(r"#286\b", s7) and re.search(r"#1755\b", s7), (
        "the calendar row must cite the calendar follow-ups by number; they are the "
        "evidence that the earlier 'no issue found' was a search artifact"
    )
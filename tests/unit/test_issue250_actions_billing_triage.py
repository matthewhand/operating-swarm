"""#250 — source-lock: CONTRIBUTING triages no-steps Actions failures to the account.

Process/docs only. Jobs that die in seconds with no executed steps are an
account-level Actions condition (the spending limit is the usual suspect), not
a code regression, and the contributor has to be told that before they start
debugging workflow YAML.

**Premise update, and why.** The old wording spelled the symptom as
"instant-fail" / "no job logs" / "actions spending limit" / "not code", and
asserted those literals. The consolidated `CONTRIBUTING.md` says the same thing
more carefully — a no-step failure has *possible* billing or spending-limit
causes, and empty steps alone do not establish a cause *or a test result*. That
deliberate hedge is better than the old flat claim, so the assertions below
target the property the test always protected (a contributor is told where to
look and told not to over-read empty steps) instead of the retired wording. They
still fail if the paragraph is deleted, reworded away, or claims a cause.
"""

from pathlib import Path

import re

REPO = Path(__file__).resolve().parents[2]
CONTRIBUTING = REPO / "CONTRIBUTING.md"


def _ci_failure_triage_paragraph(text: str) -> str:
    """The one bullet that triages a hosted Actions failure.

    Anchored on "Actions" rather than on the whole file so an unrelated
    paragraph cannot satisfy the assertions below.
    """
    paragraphs = [block.strip() for block in text.split("\n\n") if block.strip()]
    candidates = [p for p in paragraphs if "Actions" in p and "steps" in p]
    assert candidates, (
        "CONTRIBUTING.md no longer triages a no-step Actions failure anywhere; "
        "the account-level cause (billing / spending limits) must stay "
        "documented for contributors"
    )
    return candidates[0]


def test_contributing_names_the_account_level_cause_of_a_no_step_failure():
    paragraph = _ci_failure_triage_paragraph(CONTRIBUTING.read_text(encoding="utf-8"))
    lowered = paragraph.lower()
    assert "billing" in lowered or "spending" in lowered, paragraph
    assert "no executed steps" in lowered or "no steps" in lowered, paragraph


def test_contributing_forbids_reading_empty_steps_as_a_verdict():
    """The half that matters: empty steps are not a cause and not a result.

    A paragraph that names billing without this hedge teaches the next
    contributor to diagnose from an empty run, which is the exact drift this
    test exists to prevent.
    """
    paragraph = _ci_failure_triage_paragraph(CONTRIBUTING.read_text(encoding="utf-8"))
    lowered = paragraph.lower()
    hedges = [
        "do not establish",
        "does not establish",
        "alone do not",
        "not a test result",
    ]
    assert any(hedge in lowered for hedge in hedges), (
        f"the triage paragraph must say empty steps do not establish a cause: {paragraph}"
    )
    # "unexecuted" is deliberately NOT accepted as the hedge: the same paragraph
    # says hosted checks should be reported as unexecuted, so accepting it would
    # let a flat "billing is the cause" sentence pass this test — which is
    # exactly the over-claim this assertion exists to refuse.
    assert "always a code regression" not in lowered, paragraph


def test_contributing_points_at_the_account_settings_not_the_yaml():
    """The actionable half: where to look instead of debugging the workflow."""
    paragraph = _ci_failure_triage_paragraph(CONTRIBUTING.read_text(encoding="utf-8"))
    lowered = paragraph.lower()
    assert "account settings" in lowered or "annotations" in lowered, paragraph


def test_triage_guidance_is_one_bullet_not_a_scattered_claim():
    """One place to fix it: two competing triage bullets is how they drift."""
    text = CONTRIBUTING.read_text(encoding="utf-8")
    bullets = [line for line in text.splitlines() if "Actions" in line and "steps" in line]
    assert len(bullets) == 1, f"expected exactly one Actions triage line, found {bullets}"
    assert not re.search(r"instant[- ]fail", text, re.I), (
        "the retired 'instant-fail' wording is back; either restore the whole "
        "old paragraph or keep the current hedge — a half-restored mix is the "
        "worst of both"
    )
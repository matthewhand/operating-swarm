"""The suggestions JSON contract: one schema, 3–4 chips, nothing fabricated.

The chip boundaries used to be a permissive 1–5 parser with a newline fallback,
so a model reply of ``- first\\n- second`` became two clickable chips. These
cases pin the strict contract instead: a payload is either the structured
``{"suggestions": [str, ...]}`` (or the bare string array in-module owners hold)
or it is dropped, never split into chips and never padded to look complete.
"""

from __future__ import annotations

import re
from pathlib import Path

from swarm.core.suggestions import (
    MAX_SUGGESTIONS,
    MIN_SUGGESTIONS,
    SUGGESTIONS_COUNT,
    SUGGESTIONS_KEY,
    clamp_suggestions_count,
    parse_suggestion_result,
    parse_suggestions,
    run_suggestions,
)

REPO = Path(__file__).resolve().parents[3]
FRONTEND_VALIDATOR = REPO / "webui" / "frontend" / "src" / "lib" / "suggestions.ts"

THREE = ["Ask about setup", "Try a demo", "List the risks"]
FOUR = [*THREE, "Show the timeline"]
FIVE = [*FOUR, "Compare the options"]
SIX = [*FIVE, "Start over"]


def test_contract_bounds_are_three_and_four():
    assert (MIN_SUGGESTIONS, MAX_SUGGESTIONS) == (3, 4)
    assert MIN_SUGGESTIONS <= SUGGESTIONS_COUNT <= MAX_SUGGESTIONS
    assert SUGGESTIONS_KEY == "suggestions"


def test_three_and_four_chips_are_accepted():
    assert parse_suggestions({SUGGESTIONS_KEY: THREE}) == THREE
    assert parse_suggestions({SUGGESTIONS_KEY: FOUR}) == FOUR


def test_json_string_payload_is_decoded_then_validated():
    assert parse_suggestions('{"suggestions": ["Alpha", "Beta", "Gamma"]}') == [
        "Alpha",
        "Beta",
        "Gamma",
    ]


def test_bare_string_array_is_accepted_because_owners_already_hold_one():
    assert parse_suggestions(THREE) == THREE
    assert parse_suggestions('["Alpha", "Beta", "Gamma"]') == ["Alpha", "Beta", "Gamma"]


def test_free_form_text_is_never_split_into_chips():
    assert parse_suggestions("not json and no lines") == []
    assert parse_suggestions("- first\n- second\n- third") == []
    assert parse_suggestions("Alpha\nBeta\nGamma") == []
    assert parse_suggestions("{suggestions: [Alpha, Beta, Gamma]}") == []


def test_two_chips_are_rejected_rather_than_padded():
    assert parse_suggestions(["One", "Two"]) == []
    assert parse_suggestions({SUGGESTIONS_KEY: ["Only one"]}) == []
    # Nothing is invented to reach three.
    assert len(parse_suggestions({SUGGESTIONS_KEY: ["One", "Two"]})) < MIN_SUGGESTIONS


def test_more_than_four_chips_are_bounded_to_the_first_four():
    assert parse_suggestions(SIX) == FOUR
    assert parse_suggestions(FIVE) == FOUR
    assert parse_suggestions({SUGGESTIONS_KEY: SIX}) == FOUR


def test_alias_keys_are_not_part_of_the_schema():
    for alias in ("prompts", "chips", "options", "follow_ups"):
        assert parse_suggestions({alias: THREE}) == []


def test_non_string_member_fails_the_whole_payload():
    assert parse_suggestions({SUGGESTIONS_KEY: ["One", "Two", {"text": "Three"}]}) == []
    assert parse_suggestions({SUGGESTIONS_KEY: ["One", "Two", 3]}) == []
    assert parse_suggestions({SUGGESTIONS_KEY: ["One", "Two", None]}) == []
    # The three cases above all shorten the list below the floor, so they cannot
    # tell "the whole payload failed" apart from "the bad member was skipped" --
    # skipping also leaves two chips. These two have enough good chips to
    # satisfy 3-4 on their own, so only failing the payload can drop them. The
    # mutation control M7 restores the skip and must go red here.
    assert parse_suggestions({SUGGESTIONS_KEY: ["One", "Two", "Three", 4]}) == []
    assert parse_suggestions({SUGGESTIONS_KEY: ["One", "Two", "Three", {"text": "Four"}]}) == []
    # The validator must examine the *whole* payload, not stop validation once
    # its four visible chips are collected.
    assert parse_suggestions({SUGGESTIONS_KEY: [*FOUR, {"text": "Five"}]}) == []
    assert parse_suggestions({SUGGESTIONS_KEY: [*FOUR, None]}) == []


def test_duplicates_do_not_pad_a_short_list_into_the_minimum():
    assert parse_suggestions(["Same", "same", "SAME"]) == []
    assert parse_suggestions(["Same", "same", "Other"]) == []


def test_empty_and_untrusted_inputs_are_honest_omissions():
    for raw in (
        None,
        "",
        "   ",
        [],
        {},
        {"nope": 1},
        {SUGGESTIONS_KEY: []},
        {SUGGESTIONS_KEY: ["", "  ", "\t"]},
        {SUGGESTIONS_KEY: "Alpha\nBeta\nGamma"},
        {SUGGESTIONS_KEY: {"alpha": 1}},
        42,
        True,
        object(),
    ):
        assert parse_suggestions(raw) == [], raw


def test_whitespace_is_collapsed_and_long_chips_are_capped():
    chips = parse_suggestions(["  Ask   about   setup ", "B" * 200, "Third"])
    assert chips[0] == "Ask about setup"
    assert chips[1] == "B" * 79 + "…"
    assert len(chips[1]) == 80
    assert chips[2] == "Third"


def test_clamped_count_stays_inside_the_contract():
    assert clamp_suggestions_count(None) == SUGGESTIONS_COUNT
    assert clamp_suggestions_count(3) == 3
    assert clamp_suggestions_count("4") == 4
    assert clamp_suggestions_count(1) == MIN_SUGGESTIONS
    assert clamp_suggestions_count(9) == MAX_SUGGESTIONS
    assert clamp_suggestions_count(-2) == MIN_SUGGESTIONS
    assert clamp_suggestions_count("not a number") == SUGGESTIONS_COUNT
    assert clamp_suggestions_count("4garbage") == SUGGESTIONS_COUNT
    assert clamp_suggestions_count("4.9") == SUGGESTIONS_COUNT
    assert clamp_suggestions_count("  +4  ") == MAX_SUGGESTIONS
    assert clamp_suggestions_count(3.7) == MIN_SUGGESTIONS
    # int(float("inf")) raises OverflowError without the defensive guard.
    assert clamp_suggestions_count(float("inf")) == SUGGESTIONS_COUNT
    assert clamp_suggestions_count(float("-inf")) == SUGGESTIONS_COUNT


def test_generation_asks_for_the_clamped_count():
    asked: list[str] = []

    def suggest_fn(_agent, prompt):
        asked.append(prompt)
        return {SUGGESTIONS_KEY: FOUR}

    assert run_suggestions(mode="kickstart", suggest_fn=suggest_fn, count=9) == FOUR
    assert "exactly 4" in asked[-1]
    assert run_suggestions(mode="kickstart", suggest_fn=suggest_fn, count=1) == FOUR
    assert "exactly 3" in asked[-1]


def test_run_never_surfaces_a_free_form_dump(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    assert (
        run_suggestions(
            mode="continue",
            suggest_fn=lambda _agent, _prompt: "- first\n- second\n- third",
        )
        == []
    )
    assert (
        run_suggestions(
            mode="continue",
            suggest_fn=lambda _agent, _prompt: {SUGGESTIONS_KEY: ["one", "two"]},
        )
        == []
    )


def test_frontend_mirror_declares_the_same_bounds():
    """The two validators must not drift into different contracts.

    Cross-language, so the only available check reads the exported constants;
    the behavioural cases for the mirror live in its own vitest suite.
    """
    source = FRONTEND_VALIDATOR.read_text(encoding="utf-8")
    for name, expected in (
        ("MIN_SUGGESTIONS", MIN_SUGGESTIONS),
        ("MAX_SUGGESTIONS", MAX_SUGGESTIONS),
        ("SUGGESTIONS_COUNT", SUGGESTIONS_COUNT),
    ):
        found = re.search(rf"export const {name} = (\d+)", source)
        assert found, f"{name} missing from the frontend mirror"
        assert int(found.group(1)) == expected, name


def test_decision_keeps_distinct_labels_and_complete_multiline_prompts():
    options = [
        {"label": "Start narrowly", "prompt": "Start with this pilot.\n\nKeep my current configuration."},
        {"label": "Compare approaches", "prompt": "Compare the remaining approaches with examples."},
        {"label": "Request evidence", "prompt": "Show me the evidence for each choice before deciding."},
    ]
    decision = {"heading": "How should we proceed?", "options": options}
    raw = {"suggestions": THREE, "decision": decision}

    assert parse_suggestion_result(raw) == raw
    assert parse_suggestion_result(raw, decision=False) == {"suggestions": THREE}


def test_invalid_decision_keeps_the_compatible_chips():
    options = [
        {"label": "Same choice", "prompt": "Try one approach."},
        {"label": "SAME CHOICE", "prompt": "Try a different approach."},
        {"label": "Choose another route", "prompt": "Then compare results."},
    ]
    raw = {"suggestions": THREE, "decision": {"heading": "How should we proceed?", "options": options}}

    assert parse_suggestion_result(raw) == {"suggestions": THREE}

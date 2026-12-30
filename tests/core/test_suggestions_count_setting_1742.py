"""#1742 Success 3: "exactly 3 or 4 options (**configurable within that range**)".

The landed #2177 slice made the bounds a contract - ``clamp_suggestions_count``
owns 3-4 and both the generation site and ``GET .../suggestions/?count=`` go
through it - and its own proof recorded the gap honestly: *"`count` is
configurable only where it already had an owner ... No new settings surface was
added for it."* The contract existed; the operator could not choose.

So the missing behaviour here is a **stored per-seat choice**, on one row, with
every interface reading and writing that same row:

* the store persists and clamps it, and a row that was never written reads as
  the contract default rather than as ``None``;
* the post-turn socket frame asks for the seat's own count, so chips and the
  editor cannot disagree;
* the REST query answers the stored count when it names none, and clamps when it
  names one;
* the REST settings payload publishes the same number;
* the CLI can write it and prints the row the server stored.

Every case asserts a returned value or a stored row. Nothing here reads a
source file's text: a grep-guard can only tell that a string is absent, which is
how the old "2-5" copy survived in the very prompt the frontend showed.
"""

from __future__ import annotations

import json

import pytest

from swarm.core import agent_settings as store
from swarm.core.agent_settings import (
    KEY_SUGGESTIONS_COUNT,
    KEY_USE_SUGGESTIONS,
    get_settings,
    is_use_suggestions,
    raw_settings,
    suggestions_count_for,
    update_settings,
)
from swarm.core.suggestions import (
    MAX_SUGGESTIONS,
    MIN_SUGGESTIONS,
    SUGGESTIONS_COUNT,
    clamp_suggestions_count,
    suggestions_payload_for_turn,
)

AGENT = "codey"


@pytest.fixture(autouse=True)
def _isolated_store(tmp_path, monkeypatch):
    """This lane's own settings file, and a cold cache either side of it."""
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    yield
    store.reset_agent_settings_cache()


def _suggestion_seat(answers):
    """A seat whose ``suggest`` records the prompt and answers the count asked.

    Two observables in one stub, which is why it is written this way and not as a
    fixed list: the prompt names the requested count in words, and the number of
    chips that comes back is the specialist's answer to that request. Returning
    a constant would have hidden the very defect these cases exist to catch --
    this file's first version returned a *helper function* instead of a payload,
    the parser correctly rejected it as not-the-contract, and two cases failed
    while the product was right.
    """

    seat = type("Seat", (), {})()
    seat.name = "ideas"
    seat.role = "suggestions"

    def suggest(prompt):
        answers.append(prompt)
        wanted = MAX_SUGGESTIONS if f"exactly {MAX_SUGGESTIONS}" in prompt else MIN_SUGGESTIONS
        return json.dumps({"suggestions": [f"chip {i}" for i in range(1, wanted + 1)]})

    seat.suggest = suggest
    return seat


# ---------------------------------------------------------------------------
# The stored row: default, choice, and the clamp that owns the bounds
# ---------------------------------------------------------------------------


def test_a_seat_that_never_chose_reads_the_contract_default():
    assert suggestions_count_for(AGENT) == SUGGESTIONS_COUNT == MIN_SUGGESTIONS
    # Published, not merely computed for the caller: the editor reads the same
    # number off this row.
    assert get_settings(AGENT)[KEY_SUGGESTIONS_COUNT] == MIN_SUGGESTIONS


def test_a_chosen_count_round_trips_through_the_store():
    update_settings(AGENT, {KEY_SUGGESTIONS_COUNT: MAX_SUGGESTIONS})
    assert raw_settings(AGENT)[KEY_SUGGESTIONS_COUNT] == MAX_SUGGESTIONS
    assert suggestions_count_for(AGENT) == MAX_SUGGESTIONS
    assert get_settings(AGENT)[KEY_SUGGESTIONS_COUNT] == MAX_SUGGESTIONS


@pytest.mark.parametrize(
    ("asked", "kept"),
    [
        (1, MIN_SUGGESTIONS),        # below the contract
        (0, MIN_SUGGESTIONS),
        (-4, MIN_SUGGESTIONS),
        (5, MAX_SUGGESTIONS),        # above the contract
        (99, MAX_SUGGESTIONS),
        ("4", MAX_SUGGESTIONS),      # a JSON string is still an ask
        ("9", MAX_SUGGESTIONS),
        (None, MIN_SUGGESTIONS),     # no ask at all
        ("", MIN_SUGGESTIONS),
        ("not a number", MIN_SUGGESTIONS),
        (3.7, MIN_SUGGESTIONS),      # truncated to 3 by the owner, never rounded up
    ],
)
def test_every_ask_lands_inside_the_contract(asked, kept):
    """The store never persists a number the validator would refuse.

    ``3.7`` is the interesting row: the owner truncates rather than rounds, so a
    seat asking for "a bit more than three" gets exactly three and never four.
    """
    update_settings(AGENT, {KEY_SUGGESTIONS_COUNT: asked})
    kept_now = get_settings(AGENT)[KEY_SUGGESTIONS_COUNT]
    assert kept_now == kept
    assert MIN_SUGGESTIONS <= kept_now <= MAX_SUGGESTIONS
    assert kept_now == clamp_suggestions_count(asked)


def test_a_hand_edited_row_is_clamped_on_read_without_being_rewritten():
    """A row edited behind the store's back reads honestly and is not saved."""
    path = store.settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"schema": 1, "agents": {AGENT: {KEY_SUGGESTIONS_COUNT: 42}}}),
        encoding="utf-8",
    )
    store.reset_agent_settings_cache()
    assert suggestions_count_for(AGENT) == MAX_SUGGESTIONS
    # Read-time is read-time: nothing was written to repair it.
    assert json.loads(path.read_text(encoding="utf-8"))["agents"][AGENT][
        KEY_SUGGESTIONS_COUNT
    ] == 42


def test_an_unrelated_save_leaves_the_choice_alone():
    update_settings(AGENT, {KEY_SUGGESTIONS_COUNT: MAX_SUGGESTIONS})
    update_settings(AGENT, {KEY_USE_SUGGESTIONS: True})
    assert suggestions_count_for(AGENT) == MAX_SUGGESTIONS
    assert is_use_suggestions(AGENT) is True


def test_the_choice_is_per_seat_not_installation_wide():
    update_settings(AGENT, {KEY_SUGGESTIONS_COUNT: MAX_SUGGESTIONS})
    assert suggestions_count_for("someone-else") == MIN_SUGGESTIONS


def test_an_unknown_seat_asks_for_the_default_rather_than_failing():
    """A caller with no seat yet still needs a legal number, not an exception."""
    assert suggestions_count_for(None) == MIN_SUGGESTIONS
    assert suggestions_count_for("") == MIN_SUGGESTIONS
    assert suggestions_count_for("   ") == MIN_SUGGESTIONS


def test_an_unknown_key_is_still_refused_by_the_same_write():
    """The new key widened nothing: the allow-list gate is untouched."""
    with pytest.raises(ValueError, match="Unknown agent setting"):
        update_settings(AGENT, {"suggestions_countt": 4})


# ---------------------------------------------------------------------------
# The post-turn frame: the socket path asks for this seat's own count
# ---------------------------------------------------------------------------


def _suggestion_seat(answers):
    """A seat whose ``suggest`` records the prompt and answers the count asked.

    Two observables in one stub, which is why it is written this way and not as a
    fixed list: the prompt names the requested count in words, and the number of
    chips that comes back is the specialist's answer to that request. Returning
    a constant would have hidden the very defect these cases exist to catch --
    this file's first version returned a *helper function* instead of a payload,
    the parser correctly rejected it as not-the-contract, and two cases failed
    while the product was right.
    """

    seat = type("Seat", (), {})()
    seat.name = "ideas"
    seat.role = "suggestions"

    def suggest(prompt):
        answers.append(prompt)
        wanted = MAX_SUGGESTIONS if f"exactly {MAX_SUGGESTIONS}" in prompt else MIN_SUGGESTIONS
        return json.dumps({"suggestions": [f"chip {i}" for i in range(1, wanted + 1)]})

    seat.suggest = suggest
    return seat


def test_the_post_turn_frame_asks_for_the_seats_own_count():
    answers: list[str] = []
    update_settings(
        AGENT, {KEY_USE_SUGGESTIONS: True, KEY_SUGGESTIONS_COUNT: MAX_SUGGESTIONS}
    )
    payload = suggestions_payload_for_turn(
        AGENT,
        [{"role": "user", "content": "hi"}, {"role": "assistant", "content": "hello"}],
        agents=[_suggestion_seat(answers)],
    )
    assert payload is not None
    assert len(payload["suggestions"]) == MAX_SUGGESTIONS
    assert "exactly 4" in answers[0]


def test_the_post_turn_frame_defaults_to_three_when_no_choice_is_stored():
    answers: list[str] = []
    update_settings(AGENT, {KEY_USE_SUGGESTIONS: True})
    payload = suggestions_payload_for_turn(
        AGENT,
        [{"role": "user", "content": "hi"}, {"role": "assistant", "content": "hello"}],
        agents=[_suggestion_seat(answers)],
    )
    assert payload is not None
    assert len(payload["suggestions"]) == MIN_SUGGESTIONS
    assert "exactly 3" in answers[0]


def test_the_toggle_off_answer_is_unchanged_by_the_count():
    """A count on a seat that shows no chips is not a licence to show chips."""
    answers: list[str] = []
    update_settings(AGENT, {KEY_SUGGESTIONS_COUNT: MAX_SUGGESTIONS})
    assert (
        suggestions_payload_for_turn(
            AGENT,
            [{"role": "user", "content": "hi"}, {"role": "assistant", "content": "hello"}],
            agents=[_suggestion_seat(answers)],
        )
        is None
    )
    assert answers == []
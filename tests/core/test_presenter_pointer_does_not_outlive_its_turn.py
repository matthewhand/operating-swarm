"""The pointer must be *absent* between turns, not merely empty.

This is the second half of the speaker-pointer fix, and the half that is easy to
believe is already true.

`install_presenter` sets the `ContextVar`; `reset_presenter` wrote a string back
into whatever holder was current and left the holder **installed**. So after the
first turn in a context, "a turn is installed" stopped being a question with a
yes/no answer -- it became permanently yes, in that context, for the life of the
process.

That matters because `note_presenter` writes into whatever holder it finds. It
refuses when there is none, so a permanently-installed holder turns the refusal
off: a handoff arriving with no turn running at all gets recorded, into a holder
left over from a turn that has ended, and the callee that answered *that* turn
goes on presenting every later one.

**Measured on `main`, before this fix**, with a check on both places the value can
survive -- the `ContextVar` holder and the module-level fallback -- run after every
test in a whole-tree run:

```
DIRTY_AFTER tests/core/test_demo_path_presenter_scope.py::test_the_demo_path_names_the_seat_it_presents_as
           holder='engineer' installed=yes unscoped=''
```

`installed=yes` with no turn running, holding a callee's name, and the test
inherited it: its row recorded `'engineer'` where its own socket said
`'demo-seat'`. No other test in the tree was dirty, and the pointer was clean again
at session end -- which is what makes it an ordering bug rather than a permanent
one, and why it passes in every single-file run.

The two directions are asserted separately, because either alone says nothing: a
pointer that is *never* installed would pass "a turn reads its own seat" and fail
the scoped case, and a pointer that is never removed would pass every scoped case
and fail this one.
"""

import pytest

from swarm.core.speaker_attribution import (
    _POINTER,
    _UNSCOPED,
    current_presenter,
    install_presenter,
    moved_presenter,
    note_presenter,
    reset_presenter,
)

SEAT = "chatbot"


@pytest.fixture(autouse=True)
def _no_pointer_carried_in():
    """Start and end with nothing installed.

    One process and one ``ContextVar`` scope for the whole suite is precisely the
    production shape of this bug -- a long-lived server is one context holding
    many turns -- so without this each test would report its predecessor's
    leftovers as its own.
    """
    _POINTER.set(None)
    _UNSCOPED.presented_by = ""
    yield
    _POINTER.set(None)
    _UNSCOPED.presented_by = ""


def test_a_turn_that_ends_takes_its_holder_with_it():
    """The claim. Absent again, not merely blank."""
    assert _POINTER.get() is None, "a previous test left a holder installed"
    token = install_presenter()
    assert _POINTER.get() is not None
    note_presenter("callee")
    reset_presenter(token)
    assert _POINTER.get() is None, (
        "the holder outlived its turn: reset_presenter blanked it instead of "
        "removing it, so every later handoff in this context still found a holder "
        "to write into and the callee kept presenting"
    )


def test_a_scoped_handoff_is_recorded_and_confined():
    """The control. Without it, "never installed" would satisfy the test above."""
    token = install_presenter()
    try:
        assert note_presenter("callee") == "callee"
        assert moved_presenter() == "callee"
        assert current_presenter(SEAT) == "callee"
    finally:
        reset_presenter(token)
    assert moved_presenter() == "", "the pointer outlived its turn"
    assert current_presenter(SEAT) == SEAT


def test_a_handoff_after_a_turn_ends_is_refused():
    """The consequence, stated as behaviour rather than as state."""
    token = install_presenter()
    note_presenter("callee")
    reset_presenter(token)
    assert note_presenter("late-callee") == "", (
        "a handoff arriving with no turn installed was recorded, which means the "
        "holder was never removed and the earlier callee is still presenting"
    )
    assert current_presenter(SEAT) == SEAT


def test_a_nested_turn_gets_its_own_holder_and_returns_the_outer_one():
    """Restoring the previous *holder*, not a string.

    A string cannot carry this: restoring one writes into whatever holder is
    current at reset time, so for a nested turn that is the outer turn's -- the
    inner turn's callee would leak outwards instead of being confined. Holder
    identity is what makes that difference observable.
    """
    outer_token = install_presenter()
    outer_holder = _POINTER.get()
    inner_token = install_presenter()
    inner_holder = _POINTER.get()
    assert inner_holder is not outer_holder, (
        "a nested turn reused the enclosing turn's holder, so a handoff inside it "
        "would move the outer turn's speaker"
    )
    note_presenter("inner-callee")
    assert current_presenter(SEAT) == "inner-callee"
    reset_presenter(inner_token)
    assert _POINTER.get() is outer_holder, (
        "resetting the inner turn put back the wrong object; the enclosing turn's "
        "holder is the one that must come back"
    )
    assert moved_presenter() == "", (
        "the inner turn's callee is still presenting after the inner turn ended"
    )
    assert current_presenter(SEAT) == SEAT
    note_presenter("outer-callee")
    assert current_presenter(SEAT) == "outer-callee", (
        "the outer turn's own handoff no longer moves its own pointer, so what "
        "came back is not the outer turn's holder"
    )
    reset_presenter(outer_token)
    assert _POINTER.get() is None
    assert current_presenter(SEAT) == SEAT


def test_a_run_that_raises_still_leaves_the_pointer_absent():
    """The path a ``finally`` exists for: the turn ends badly, not at all.

    A pointer left installed by a failed turn is the worst case of this bug,
    because the failure is silent and the next turn reads a speaker nobody chose.
    """
    token = install_presenter()
    try:
        note_presenter("callee")
        raise RuntimeError("the turn blew up after the handoff")
    except RuntimeError:
        pass
    finally:
        reset_presenter(token)
    assert _POINTER.get() is None
    assert current_presenter(SEAT) == SEAT
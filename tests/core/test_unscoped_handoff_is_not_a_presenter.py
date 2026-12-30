"""An unscoped handoff must not become the next turn's speaker.

``speaker_attribution`` holds the turn's presenter in a mutable object inside a
``ContextVar``, and falls back to a module-level ``_UNSCOPED`` instance when no
turn has installed a holder. The fallback's comment claimed a handoff observed
outside a turn "cannot leak between sockets". It can: ``note_presenter`` wrote
through the singleton, and nothing in the tree ever reset it, so the callee that
answered one turn became the speaker for every later turn in the process.

That is the exact failure the ``ContextVar`` is there to prevent, reached by
writing to the one place that is not per-turn. It shows up in this suite as an
order-dependent failure and is invisible in any single-file run:

    tests/unit/blueprints/test_sdlc_handoff_graph_run.py   leaves _UNSCOPED = 'engineer'
    tests/core/test_handoff_notice.py                leaves _UNSCOPED = 'engineer'
    tests/core/test_demo_path_presenter_scope.py     then reads 'engineer'

so the demo test asserts ``'engineer' == 'demo-seat'`` and fails in a whole-tree
run while passing on its own.

Every assertion here is about the *absence* of cross-turn state, so each is paired
with a case that proves the mechanism is alive -- a refusal that cannot fail is
indistinguishable from a module that does nothing at all.
"""

import asyncio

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

CALLEE = "engineer"
SEAT = "chatbot"


@pytest.fixture(autouse=True)
def _no_pointer_carried_in():
    """Start and end with no turn's pointer installed.

    Needed, because ``install_presenter`` *sets* rather than scopes: the holder
    stays in the ``ContextVar`` after ``reset_presenter`` puts the previous value
    back into it. Without this fixture each test inherits the previous test's
    holder, and "no turn installed" stops meaning what it says -- the first
    version of this file failed exactly that way, on ``'engineer' == ''``.
    """
    _POINTER.set(None)
    _UNSCOPED.presented_by = ""
    yield
    _POINTER.set(None)
    _UNSCOPED.presented_by = ""


def test_an_unscoped_handoff_is_refused():
    """The refusal. ``test_a_scoped_handoff_is_recorded`` is the control."""
    assert note_presenter(CALLEE) == "", (
        "note_presenter accepted a handoff with no turn installed, so it wrote to "
        "the process-level fallback"
    )
    assert moved_presenter() == ""
    assert _UNSCOPED.presented_by == "", (
        f"the module-level fallback holds {_UNSCOPED.presented_by!r}; it is shared "
        "by every socket in the process, so one unscoped handoff would make that "
        "callee the speaker for every later turn"
    )


def test_a_scoped_handoff_is_recorded():
    """The control: a real turn still moves the pointer, and loses it on exit."""
    token = install_presenter()
    try:
        assert note_presenter(CALLEE) == CALLEE
        assert moved_presenter() == CALLEE
        assert current_presenter(SEAT) == CALLEE
    finally:
        reset_presenter(token)
    assert moved_presenter() == "", "the pointer outlived its turn"


def test_an_unscoped_handoff_does_not_reach_another_task():
    """A different socket's turn. ``ContextVar`` isolation is the whole design."""
    assert note_presenter(CALLEE) == ""

    async def another_socket() -> tuple[str, str]:
        return moved_presenter(), current_presenter(SEAT)

    assert asyncio.run(another_socket()) == ("", SEAT), (
        "a handoff recorded with no turn installed reached a different task's "
        "turn, so the seat the operator is talking to lost to a callee that "
        "answered some other socket"
    )


def test_two_unscoped_handoffs_stay_independent():
    """The regression as a whole: two handoffs, neither leaving a trace."""
    assert note_presenter("callee-one") == ""
    assert note_presenter("callee-two") == ""
    assert moved_presenter() == "", (
        "an unscoped handoff is still being recorded somewhere; two of them "
        "should leave the same nothing as one"
    )
    assert current_presenter(SEAT) == SEAT


def test_a_turn_after_an_unscoped_handoff_reads_its_own_seat():
    """The property the demo path depends on, stated directly."""
    assert note_presenter(CALLEE) == ""
    token = install_presenter()
    try:
        assert current_presenter(SEAT) == SEAT, (
            "a freshly installed turn inherited a presenter from outside itself; "
            "the socket's own seat should answer for it"
        )
        assert note_presenter("callee-in-turn") == "callee-in-turn"
        assert current_presenter(SEAT) == "callee-in-turn", (
            "the pointer the turn installed is not the one being written to"
        )
    finally:
        reset_presenter(token)
    assert current_presenter(SEAT) == SEAT, "the turn's callee outlived the turn"


def test_nothing_can_still_write_the_process_level_fallback():
    """The structural half: no code path is left that writes it."""
    import inspect

    import swarm.core.speaker_attribution as module

    writers = [
        line.strip()
        for line in inspect.getsource(module).splitlines()
        if "_UNSCOPED" in line
        and "=" in line
        and not line.strip().startswith(("#", '"', "*"))
        and not line.strip().endswith("or _UNSCOPED")
    ]
    assert writers == ["_UNSCOPED = SpeakerPointer()"], (
        "something can still write to the process-level fallback:\n" + "\n".join(writers)
    )
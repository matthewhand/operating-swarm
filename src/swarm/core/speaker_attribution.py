"""Who produced a transcript row -- provenance, so a reader can answer one question.

Every assistant row used to be structurally single-identity: it carried a role
and a body, and which seat had produced it was reconstructed at render time from
whatever seat the page happened to have open. Two rows from two seats were
indistinguishable, and a row from a seat the operator had navigated away from was
relabelled with the new one.

``produced_by`` is the **producer** -- which seat's turn generated this row's
text. It is deliberately *not* defaulted from the socket's seat: on a seat graph
the answering seat and the seat the operator opened are different identities, and
conflating them is the defect. A responder that cannot name a producer records
``""``, and every projection omits the key entirely rather than substituting a
plausible value. Silence is a valid answer -- a roster aggregate has N producers
and therefore none of its own, and a canned reply has none.

One home, so a key cannot be spelled three ways and quietly dropped on one of the
three whitelists it has to cross (the Django column, the ``chat_store`` JSON
cache, the HTTP/WS projection).

## The presenter

``speaker_agent_id`` answers a different question: who the operator is *talking
to*. It is the conversation's own seat unless a handoff moved it, and it is what
the bubble's avatar should answer to. Collapsing the two identities into one
agent-shaped field is precisely how a row ends up painting the producer's face
when the operator expected the presenter's.

## Silence when a speaker cannot be resolved

The presenter is the one identity that is *resolved* rather than left blank,
because the conversation's seat is not a fallback standing in for a failed lookup
-- it is the definition of who is speaking. Everything else here refuses to
guess: an unnamed value is ``""``, and every projection omits the key rather than
substituting.

## The pointer, and why it is an object

The turn-scoped pointer is how a control transfer that happens deep inside an
openai-agents run reaches the transcript row that run is about to write. It is set
from ``ToolPhaseHooks.on_handoff`` -- the same callback that announces the
transfer -- because the SDK routes a handoff edge through ``on_handoff`` and an
``Agent.as_tool`` invocation through ``on_tool_start``. **There is no
``on_handoff`` for a subtask**, so a silent subtask has no callback that could move
the pointer. The handoff-versus-subtask discriminator falls out of the SDK's own
routing rather than from a flag this code sets.

It is a mutable object held in a ``ContextVar``, not a re-bound variable:
``on_handoff`` is awaited from ``asyncio.gather``, whose tasks each get a *copy* of
the context, so a ``set()`` inside the callback mutates the copy and is lost when
the task ends. The value held by reference survives that, while the ContextVar
still decides *which* pointer belongs to which turn.
"""

from __future__ import annotations

import logging
from contextvars import ContextVar
from typing import Any

logger = logging.getLogger(__name__)

__all__ = [
    "MAX_ID_LEN",
    "PRESENTER_KEY",
    "PRODUCER_KEY",
    "SpeakerPointer",
    "current_presenter",
    "install_presenter",
    "meta_producer",
    "meta_producer_patch",
    "moved_presenter",
    "normalize_id",
    "note_presenter",
    "presenter_from_turn",
    "producer_from_turn",
    "reset_presenter",
]

#: Turn key naming the PRODUCER of a row's text.
PRODUCER_KEY = "produced_by"
#: Turn key naming the PRESENTER of a row -- the seat the operator is addressed by.
PRESENTER_KEY = "speaker_agent_id"
#: Matches the ``ChatMessage`` column width. An id longer than this is a bug
#: upstream, not something to silently store: it is truncated so the row still
#: saves, and the truncation is visible in the value.
MAX_ID_LEN = 255


def normalize_id(value: Any) -> str:
    """A bounded, non-empty identity or ``""``.

    Anything that is not a non-blank string has no identity. It does not get a
    placeholder, a seat guessed from context, or the type coerced into one --
    those are the guesses this module exists to refuse.
    """
    if not isinstance(value, str):
        return ""
    trimmed = value.strip()
    return trimmed[:MAX_ID_LEN] if trimmed else ""


def producer_from_turn(turn: Any) -> str:
    """The producer named on one turn dict, or ``""``."""
    if not isinstance(turn, dict):
        return ""
    return normalize_id(turn.get(PRODUCER_KEY))


def meta_producer(meta: Any) -> str:
    """The producer a blueprint named on its chunk ``meta`` side channel.

    ``meta`` already rides the turn (``final_message["_meta"]``) for the CLI
    fingerprint, so a seat that knows which of its seats answered says so there
    rather than in the message body.
    """
    if not isinstance(meta, dict):
        return ""
    return normalize_id(meta.get(PRODUCER_KEY))


def meta_producer_patch(seat: Any) -> dict[str, Any]:
    """The ``meta`` fragment that names ``seat`` as the producer.

    Empty for a seat that has no name, so the chunk carries no key at all rather
    than a key with a blank value -- which reads downstream as "the runtime had an
    answer and it was the empty one".
    """
    seat_id = normalize_id(seat)
    return {PRODUCER_KEY: seat_id} if seat_id else {}


class SpeakerPointer:
    """The turn's presenter, as mutable state.

    Mutable on purpose. ``on_handoff`` is awaited from ``asyncio.gather``, and
    gather's tasks each get a *copy* of the context -- so re-binding a
    ``ContextVar`` inside the callback would mutate the copy and be lost when the
    task ends, leaving a real transfer invisible to the row that has to record it.
    A value held by reference survives that, and the ContextVar still decides
    *which* holder belongs to which turn, so two sockets running turns
    concurrently cannot move each other's speaker.

    Same shape as ``SafetySession``: a mutable object in a ``ContextVar``, mutated
    by the hooks, read by the emitter.
    """

    __slots__ = ("presented_by",)

    def __init__(self) -> None:
        #: The callee that took over, or ``""`` for "no transfer".
        self.presented_by = ""


#: The turn's holder. ``None`` outside any turn that installed one, which is what a
#: callback arriving with no turn installed has to cope with.
_POINTER: ContextVar[SpeakerPointer | None] = ContextVar("swarm_speaker_pointer", default=None)
#: Read-only stand-in for a callback that fires with no turn installed. Never
#: written to, and that is the point: a handoff observed outside a turn has no row
#: to move a pointer *for*, so recording it anywhere would be recording it for a
#: turn that has not started yet.
_UNSCOPED = SpeakerPointer()


def _pointer() -> SpeakerPointer:
    return _POINTER.get() or _UNSCOPED


def presenter_from_turn(turn: Any) -> str:
    """The presenter named on one turn dict, or ``""``."""
    if not isinstance(turn, dict):
        return ""
    return normalize_id(turn.get(PRESENTER_KEY))


def install_presenter() -> SpeakerPointer | None:
    """Install a fresh pointer for this turn. Pair with :func:`reset_presenter`.

    Returns the *previous holder* -- or ``None`` if no turn had installed one --
    and swaps in a fresh holder rather than re-binding a value. The holder is what
    survives the SDK's per-task context copies, so the thing to restore is the
    holder itself, not a string read out of it: restoring a string writes into
    whatever holder happens to be current at reset time, which is not necessarily
    the one this install replaced.

    Installed per turn rather than reused, because a reused pointer would mean
    the previous turn's handoff still owns the speaker. A serialised consumer runs
    consecutive turns in one task, so without this a turn that handed off would
    leave its callee speaking into the next turn's first row.

    **The holder is removed on reset, not blanked.** Returning ``None`` for the
    outermost turn and restoring that is what keeps "a turn is installed" an
    answerable question instead of a permanent state. With the holder left in
    place, every later handoff in the same context finds one whether or not a turn
    is running -- and since ``note_presenter`` writes into whatever holder it
    finds, the callee that answered one turn goes on presenting the next. Measured
    on ``main`` with a per-test check on both places the value can survive: the
    pointer was found still installed and still holding a callee's name, and one
    test's row recorded that callee as its own seat.
    """
    previous = _POINTER.get()
    _POINTER.set(SpeakerPointer())
    return previous


def note_presenter(seat: Any) -> str:
    """Record that control transferred to ``seat``. Returns the id it took.

    An unnameable callee is **not** evidence: the pointer stays where it was
    rather than moving to a blank, because a handoff we cannot name has not told us
    who is speaking, and guessing is worse than admitting it. Returns ``""`` so
    the caller can tell the two apart.

    **A handoff observed with no turn installed is also not evidence**, and is
    refused here rather than recorded. The pointer is turn state: there is no turn
    to move it for, and the only place it could be recorded is the module-level
    ``_UNSCOPED``, which is shared by every socket in the process. Writing there
    makes the callee that answered *some other* turn the speaker for the next one,
    permanently -- two sockets moving each other's speaker, which is the one thing
    holding the value by reference in a ``ContextVar`` exists to prevent. Measured:
    two suites that drive a real handoff without installing a pointer
    (``test_sdlc_handoff_graph_run``, ``test_handoff_notice``) left ``_UNSCOPED``
    holding a callee for the rest of the session, and a later test recording a
    different seat read that callee instead.
    """
    seat_id = normalize_id(seat)
    if not seat_id:
        logger.debug("speaker pointer not moved: handoff carried no callee name")
        return ""
    holder = _POINTER.get()
    if holder is None:
        logger.debug(
            "speaker pointer not moved: handoff observed with no turn installed"
        )
        return ""
    holder.presented_by = seat_id
    return seat_id


def moved_presenter() -> str:
    """The handoff callee that moved the pointer, or ``""``.

    Distinct from :func:`current_presenter` on purpose: this answers "did a
    handoff move the speaker", and the producer ladder needs to know that
    separately from "who is presenting". ``current_presenter`` substitutes the
    conversation's seat, which is the wrong answer to a question about whether a
    transfer happened.
    """
    return _pointer().presented_by


def current_presenter(conversation_seat: Any = "") -> str:
    """The presenter for the row being written.

    A handoff that named its callee wins. Otherwise the conversation's own seat
    *is* the presenter -- not a fallback standing in for a failed lookup, which is
    why this is the one identity resolved rather than left blank.
    """
    moved = _pointer().presented_by
    if moved:
        return moved
    return normalize_id(conversation_seat)


def reset_presenter(previous: SpeakerPointer | None) -> None:
    """Put back the holder the enclosing turn held, or remove this turn's.

    ``None`` means there was no enclosing turn, and that is the case worth being
    careful about: putting the holder back means the pointer is *absent* again, so
    a handoff arriving with no turn installed is refused -- which is what
    ``note_presenter`` does -- rather than recorded into a holder left over from a
    turn that has already ended.
    """
    _POINTER.set(previous)

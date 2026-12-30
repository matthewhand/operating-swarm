"""#1743 — the one filter seam every transport that runs a seat executes.

The websocket turn (``chat/stubs_mixin.py``) already gated the rig's
``filter_in``/``filter_out`` seats. Nothing else did: the OpenAI-compatible API
(``views/chat_views.py``, the sync half of ``views/responses_views.py``), the
async ``/v1/responses`` worker, and durable background jobs
(``core/chat_jobs.py``, through ``responses_views._consume_blueprint``) all drove
``blueprint_instance.run(...)`` and published or persisted whatever came back.
A rig that had configured a filter seat was reported as filtered and was not.

This module is that seam. It resolves the seat through
:mod:`swarm.core.filter_dispatch` — the same ``filter@<rig>`` resolution, the
same ``turn_filter_seats`` source for the invocable handle, the same
:func:`check_filter` verdict — and it is a **sibling**, not a second owner:
:meth:`swarm.chat.stubs_mixin.StubsMixin._filter_in_blocks_prompt` and
``_filter_out_blocks_reply`` call these two functions rather than repeating
them, so the websocket turn and the REST transports cannot drift into two
answers about the same rig.

What each transport does with a verdict is its own business, because only it
knows its wire format: this module decides *whether the text may be published*
and returns the refusal line, never a status code, a persisted row or a byte.

Ordering is the security property, and it is why the gate sits here rather than
at the end of a request:

* **input** is asked **before** the blueprint is run, so a refused prompt costs
  no model call and no tool call;
* **output** is asked **before** the text is returned to the caller, so a
  withheld reply is never persisted, never written to the response record and
  never streamed.

Absence is still nothing. ``resolve_filter`` reports ``no_rig``/``unknown_role``
for a rig with no such seat, every gate here returns "no filter applies", and an
install that configured no filter behaves exactly as before (A-125). A *declared*
filter that cannot be consulted fails closed instead — see
:data:`swarm.core.filter_verdict.FAIL_CLOSED_WHEN_CONFIGURED` (A-124).
"""

from __future__ import annotations

import logging
from collections.abc import Mapping
from typing import Any

logger = logging.getLogger(__name__)

__all__ = [
    "FilterBlocked",
    "gate_turn_input",
    "gate_turn_output",
    "output_gate_engaged",
]


class FilterBlocked(RuntimeError):
    """A configured filter refused this turn.

    ``str(exc)`` is the operator-visible line, so a caller whose failure channel
    is an exception (a durable job's ``error``, a REST error body) reports the
    filter's own reason instead of a generic 500. It is deliberately *not* an
    ``APIException``: this module does not own any transport's error vocabulary.
    """

    def __init__(self, notice: str, role: str = "", code: str = "") -> None:
        super().__init__(notice)
        self.notice = notice
        self.role = role
        self.code = code


async def _ask(
    role: str,
    *,
    seat_id: Any,
    messages: Any,
    params: Mapping[str, Any] | None,
    seats: Any,
) -> Any:
    """``check_filter`` for *role*, or ``None`` when no filter applies.

    The late imports are the pattern the sibling websocket gate already uses:
    ``filter_dispatch`` pulls the rig stores in, and the seat answer is read off
    the module at call time so a caller (or a test) can install it there.
    """
    from swarm.core.filter_dispatch import (
        bound_filter_seat,
        check_filter,
        live_filter_dispatch,
        live_filter_seat_answer,
    )

    found = live_filter_dispatch(role, seat_id, seats=seats)
    if found.absent and seats is not None:
        from swarm.core.agent_roles import find_role_agent
        from swarm.core.filter_dispatch import FilterDispatch

        agent = find_role_agent(seats, role)
        if agent is not None:
            found = FilterDispatch(
                role=role,
                address=f"{role}@{seat_id or 'standalone'}",
                rig=str(seat_id or "standalone"),
                filter_id=getattr(agent, "name", None) or getattr(agent, "id", None) or role,
                seat=agent,
                error=None,
            )
    if found.absent:
        return None
    with bound_filter_seat(found.seat):
        return await check_filter(
            role,
            seat_id=seat_id,
            messages=messages,
            params=params,
            dispatch=found,
            seat_answer=live_filter_seat_answer,
        )


async def _report_no_action(on_no_action: Any, subject: str, verdict: Any) -> None:
    if on_no_action is None:
        return
    try:
        result = on_no_action(subject, verdict)
        if hasattr(result, "__await__"):
            await result
    except Exception:  # noqa: BLE001 - a status surface must not fail the turn
        logger.debug("filter status line could not be delivered", exc_info=True)


async def gate_turn_input(
    *,
    seat_id: Any,
    messages: Any,
    params: Mapping[str, Any] | None = None,
    seats: Any = None,
    on_no_action: Any = None,
) -> str | None:
    """The refusal line if this rig's ``filter_in`` withholds the prompt.

    ``None`` means **run the turn**: no filter seat is configured, or the filter
    allowed, or it decided nothing in a case that is not a configured-filter
    defect. A string means do not run it, and the string is what the operator
    should read.

    ``seats`` is the invocable-seat map for this turn and comes from the caller
    as ``turn_filter_seats(blueprint_instance)`` — the blueprint's own agents,
    the source the sibling ``gate`` role uses. ``None`` and ``{}`` both mean
    "this harness has no team map"; they are not errors.
    """
    from swarm.core.agent_roles import ROLE_FILTER_IN

    try:
        verdict = await _ask(
            ROLE_FILTER_IN, seat_id=seat_id, messages=messages, params=params, seats=seats
        )
    except Exception:  # noqa: BLE001 - the harness failed, not the filter
        logger.info("filter-in check failed; the turn proceeds unchanged", exc_info=True)
        return None

    if verdict is None:
        return None
    if verdict.blocks_turn:
        return verdict.withhold_notice() or "Filter in blocked this prompt."
    if not verdict.acted:
        # Only a filter that *decided nothing* is worth a status line. An allowed
        # verdict is the turn working, and saying otherwise would put "took no
        # action" on every successful turn of a filtered rig.
        await _report_no_action(on_no_action, "prompt", verdict)
    return None


async def gate_turn_output(
    *,
    seat_id: Any,
    text: Any,
    params: Mapping[str, Any] | None = None,
    seats: Any = None,
    on_no_action: Any = None,
) -> tuple[str, bool]:
    """``(text_to_publish, withheld)`` for this reply.

    The second element is the fact a transport needs and a string cannot carry:
    ``withheld`` is true only when the rig's ``filter_out`` stopped this reply,
    so a caller can tell a refusal from a rewrite. The published text is the
    filter's own notice in that case and the untouched reply otherwise — the
    withheld reply itself is never returned, never persisted and never streamed.
    """
    from swarm.core.agent_roles import ROLE_FILTER_OUT

    body = str(text or "")
    if not body.strip():
        return body, False
    try:
        # The reply is judged as it stands rather than from a message list: a
        # transport calls this before the row exists, so re-reading canonical
        # messages here would judge the previous turn.
        verdict = await _ask(
            ROLE_FILTER_OUT,
            seat_id=seat_id,
            messages=[{"role": "assistant", "content": body}],
            params=params,
            seats=seats,
        )
    except Exception:  # noqa: BLE001 - the harness failed, not the filter
        logger.info("filter-out check failed; the reply is unchanged", exc_info=True)
        return body, False

    if verdict is None:
        return body, False
    if verdict.blocks_turn:
        logger.info(
            "filter-out withheld a reply from %s (%s); it is not being published",
            seat_id,
            verdict.code or verdict.signal,
        )
        return (
            verdict.withhold_notice() or "This reply was withheld by the rig's output filter.",
            True,
        )
    if not verdict.acted:
        await _report_no_action(on_no_action, "reply", verdict)
    return body, False


def output_gate_engaged(seat_id: Any, *, seats: Any = None) -> bool:
    """True when this rig has a ``filter_out`` seat, so a stream must be buffered.

    A streaming transport can only publish a partial answer it has already put on
    the wire, and a verdict that arrives afterwards is not protection. When this
    returns true the caller buffers the reply, filters the complete text, and
    emits it once. When it returns false the stream is passed through chunk by
    chunk exactly as before — the no-filter stream path is untouched, which is
    what keeps this from being a latency tax on every install (A-123).

    Resolution only: no seat is asked and no decision model is spent.
    """
    from swarm.core.agent_roles import ROLE_FILTER_OUT
    from swarm.core.filter_dispatch import live_filter_dispatch

    try:
        if not live_filter_dispatch(ROLE_FILTER_OUT, seat_id, seats=seats).absent:
            return True
        if seats is not None:
            from swarm.core.agent_roles import find_role_agent
            if find_role_agent(seats, ROLE_FILTER_OUT) is not None:
                return True
        return False
    except Exception:  # noqa: BLE001 - an unreadable store must not wedge a stream
        logger.info("filter-out resolution failed; the stream is unchanged", exc_info=True)
        return False
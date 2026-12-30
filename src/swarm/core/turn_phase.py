"""the turn-phase frame producer: ``tool_status`` and ``handoff``.

Two peer channels pass through here, and they have opposite doctrine, so they
stay two frames rather than one frame with a flag:

``tool_status``
    a subtask in flight on the current seat. Silent about *who* — a subagent
    invoked with ``Agent.as_tool`` must not become the user-facing speaker.
``handoff``
    control transferring to another agent, which *does* become the
    user-facing speaker and so must be announced in chat. See
    :func:`emit_handoff` and :mod:`swarm.core.handoff_notice`.

The rest of this docstring is about ``tool_status``, whose shape took the
longest to get right.

The ``tool_status`` websocket frame has been fully understood by the client for
a long time (``webui/frontend/src/lib/chatWs.ts`` parses it into
``ChatWsEvent.kind === 'tool_status'``, ``useChatWsDispatcher`` routes it to
``upsertToolCall``, ``ToolCallPopup`` renders it). Nothing in ``src/`` ever
*produced* one outside demo replay: the only producer, ``tool_executor``'s
``handle_tool_calls``, has no caller anywhere in the package, and its emit path
bailed on ``uses_swarm_approval()`` — which is true for ``api`` channels only,
so CLI and remote seats could never report a tool in flight either.

This module is the live producer: an ``AgentHooksBase`` implementation, set on
the SDK ``Agent``'s ``hooks`` field, that turns tool start/end into the frame
the SPA already renders. It is the missing half of the "waiting on a model" vs
"a tool call is in flight" distinction.

Two facts about openai-agents 0.3.3 shape everything here. Both were read, not
remembered:

1. **The hook signature carries no id.** ``AgentHooksBase.on_tool_start(self,
   context, agent, tool)`` and ``AgentHooksBase.on_tool_end(self, context,
   agent, tool, result)`` — ``agents/lifecycle.py:110-127`` — receive no
   ``tool_call_id`` *argument*; only the ``Tool`` and a context. Meanwhile the
   client's ``ToolCallState.id`` (``webui/frontend/src/lib/safety.ts:11``) is
   used as an opaque upsert key inside ``upsertToolCall``, and the frame is
   dropped outright by the parser if ``id`` is empty
   (``chatWs.ts:267``). So a key must be minted here.

   Because the SDK fans a batch of parallel tool calls out through
   ``asyncio.gather`` (``agents/_run_impl.py:717-726`` and
   ``agents/_run_impl.py:809+``), two ``read_file`` calls in one turn genuinely
   overlap. A name-derived key would make the second call overwrite the first
   in the client's ``upsertToolCall`` reducer, and the first call would never
   reach a terminal status — its badge would hang forever. Hence
   ``agent_id + tool_name + monotonic counter``.

2. **Start and end share no back-reference.** ``on_tool_end`` fires from
   ``agents/_run_impl.py:787-796`` with the same ``tool_context`` object it was
   started with, but the *key we minted* is not recoverable from it, so
   :class:`ToolPhaseHooks` keeps a small in-flight map and pops it on end. A
   fresh key on end would create a second row in the client instead of
   updating the first.

   Corollary worth knowing (it is why the map falls back to object identity):
   the ``context`` the SDK passes is a real ``ToolContext`` carrying
   ``tool_call_id`` for *function* tools (``agents/tool_context.py:28``,
   built at ``agents/_run_impl.py:748-752``), but the plain
   ``RunContextWrapper`` for hosted computer / local-shell tools
   (``agents/_run_impl.py:1285`` and ``agents/_run_impl.py:1388``). The map
   therefore prefers the SDK's own call id and degrades to ``id(context)``,
   holding a reference to the context so the id cannot be recycled while the
   entry is live.

The hooks are a strict no-op when no :class:`~swarm.core.safety.SafetySession`
is installed, or when its ``emit_fn`` is ``None``, and they never raise: a
status frame must never be the reason a turn fails.
"""

from __future__ import annotations

import itertools
import json
import logging
from typing import Any

from agents.lifecycle import AgentHooksBase

from swarm.tool_executor import (
    COMMAND_DENIED_RESULT_PREFIX,
    DENIED_RESULT_PREFIX,
    ERROR_RESULT_KEY,
    emit_tool_status,
)

logger = logging.getLogger(__name__)

__all__ = [
    "ToolPhaseHooks",
    "attach_turn_phase_hooks",
    "emit_handoff",
    "emit_seat_running",
    "terminal_status_for",
]

#: Frame type naming the participant a single-active turn is actually running.
SEAT_RUNNING_TYPE = "seat_running"


def _tool_name(tool: Any) -> str:
    """The name the LLM saw. Every ``Tool`` in the SDK's union has ``.name``
    (``agents/tool.py:69`` for ``FunctionTool``; the hosted ones expose it as a
    property), but a bare callable can reach here, so fall back."""
    return str(getattr(tool, "name", None) or getattr(tool, "__name__", None) or "tool")


def _agent_name(agent: Any) -> str:
    """The seat name for ``agent``, or ``""`` when it carries none.

    ``Agent.name`` is an ordinary string field on the SDK dataclass, so a real
    agent always has one. A stand-in object — a test double, or a factory
    handing back a proxy — may not, and a frame naming two blanks is worse
    than no frame.
    """
    return str(getattr(agent, "name", None) or "").strip()


async def emit_seat_running(seat_id: str) -> None:
    """Announce the participant this turn is running, as its **node/member id**.

    A team send names the *seat* (``sdlc_handoff``, often empty for ``?team=``),
    while the runtime decides which participant answers. Without this frame a
    client has one candidate — the blueprint — and has to guess, which is how a
    forced-sequence graph animates whichever face the composer last named.

    Emitted from ``on_start`` rather than on the final chunk, because the whole
    point is that the correct face is animating *while* the participant
    generates: a frame that arrives with the last token has nothing left to
    animate. ``on_start`` also covers a mid-run handoff for free — the callee
    starts its own run, so its announcement needs no second mechanism.

    Reporting only. Nothing here influences which agent runs; the seat is read
    off the agent the SDK handed the hook.

    Strictly no-op with no session or no ``emit_fn``, and never raises: an
    announcement is chrome, and chrome must not be the reason a turn fails.
    """
    seat = str(seat_id or "").strip()
    if not seat:
        # An empty id resolves no rail row and no header face, so a frame
        # carrying one says "the runtime chose the empty seat" — worse than
        # silence.
        return
    try:
        from swarm.core.safety import current_safety_session, maybe_await
    except Exception:
        return
    session = current_safety_session()
    if session is None or session.emit_fn is None:
        return
    await maybe_await(
        session.emit_fn(
            {
                "type": SEAT_RUNNING_TYPE,
                "seat_id": seat,
                # The seat the operator opened, kept separate: "the graph ran
                # ba" and "the operator is on sdlc_handoff" are different facts,
                # and a client collapsing them cannot tell a handoff from a
                # same-seat reply.
                "agent_id": session.agent_id or "",
            }
        )
    )


async def emit_handoff(handoff_id: str, source_name: str, target_name: str) -> None:
    """Send one ``handoff`` frame on the current session's ``emit_fn``.

    A *separate* frame from ``tool_status``, and the split is the whole point.
    :func:`~swarm.tool_executor.emit_tool_status` reports a subtask that has to
    stay silent; this announces a control transfer that must not. One frame with
    a status flag could not tell the client which of the two it was looking at,
    and a client that had to guess would either leak subagents into chat or
    swallow the handoffs.

    It lives here rather than beside ``emit_tool_status`` in ``tool_executor``
    because that module is the tool-approval layer, and a handoff is not a tool.
    The session gate is the same one: no session, or no ``emit_fn``, means no
    frame, and nothing here can raise — an announcement must never be the reason
    a turn fails.
    """
    try:
        from swarm.core.safety import current_safety_session, maybe_await
    except Exception:
        return
    session = current_safety_session()
    if session is None or session.emit_fn is None:
        return
    from swarm.core.handoff_notice import handoff_notice_text

    text = handoff_notice_text(source_name, target_name)
    if not text:
        return
    await maybe_await(
        session.emit_fn(
            {
                "type": "handoff",
                "id": handoff_id,
                "text": text,
                "from_agent": source_name,
                "to_agent": target_name,
                "agent_id": session.agent_id,
            }
        )
    )


def _inflight_key(context: Any) -> tuple[str, str]:
    """A stable per-invocation identity used only to correlate start → end.

    Background wrappers emit the actual SDK id; ordinary tool phases still use
    a synthetic scoped id. Include invocation context to keep parallel hooks
    distinct even when a provider reuses IDs.
    """
    call_id = getattr(context, "tool_call_id", None)
    if call_id:
        return (str(id(context)), str(call_id))
    return ("ctx", str(id(context)))


def _json_error_key(result: str) -> bool:
    try:
        parsed = json.loads(result)
    except (TypeError, ValueError):
        return False
    return isinstance(parsed, dict) and ERROR_RESULT_KEY in parsed


def terminal_status_for(result: Any) -> str:
    """``done``, or ``error`` when ``result`` carries a terminal sentinel.

    The sentinels are the exact strings the repo already writes into tool
    results — this adds no new vocabulary:

    * ``DENIED_RESULT_PREFIX`` — the swarm-approval denial from
      ``tool_executor._maybe_deny_tool``, and the identical strings from
      ``core.safety._wrap_callable`` and ``core.tool_gate.gate_wrap_callable``
      (those two return the denial as the tool's *value*, so it reaches the
      SDK's ``on_tool_end`` verbatim).
    * ``COMMAND_DENIED_RESULT_PREFIX`` — the command-allowlist denial.
    * an ``error`` key — every failure result this repo appends is
      ``{"error": ...}`` (missing tool, malformed tool call, tool exception),
      which reaches the hook either as a ``dict`` (the SDK hands the raw
      Python return value to ``on_tool_end``; see
      ``agents/tool.py:445``) or as its JSON text.

    Both denial sentinels map to ``error`` rather than to the client's
    ``denied`` status: from the hooks' point of view both are "this call is
    over and produced no usable output". A caller that wants the finer
    distinction can read the sentinel off the result.
    """
    if isinstance(result, dict):
        if result.get("status") == "backgrounded":
            return "backgrounded"
        return "error" if ERROR_RESULT_KEY in result else "done"
    if isinstance(result, str):
        head = result.lstrip()
        if head.startswith(DENIED_RESULT_PREFIX) or head.startswith(
            COMMAND_DENIED_RESULT_PREFIX
        ):
            return "error"
        if '"status": "backgrounded"' in result or '"status":"backgrounded"' in result:
            return "backgrounded"
        return "error" if _json_error_key(result) else "done"
    return "done"


class ToolPhaseHooks(AgentHooksBase):
    """Emit the existing ``tool_status`` frame around each SDK tool call.

    Attach with :func:`attach_turn_phase_hooks` rather than constructing
    directly — that keeps the install idempotent and hooks any agent whose
    ``hooks`` another decorator already claimed.
    """

    def __init__(self, previous: AgentHooksBase | None = None) -> None:
        #: Chained ahead of every callback, so an existing hook still sees the
        #: run. ``None`` on every agent in ``src/`` today (nothing in the
        #: package assigns ``agent.hooks``); kept so that stops being
        #: load-bearing.
        self.previous = previous
        self._seq = itertools.count()
        # mapkey -> (context_ref, emitted_id). The context reference is pinned
        # so the ``id(context)`` fallback in ``_inflight_key`` cannot be
        # recycled by a later tool call while this entry is still open.
        self._inflight: dict[tuple[str, str], tuple[Any, str]] = {}

    # -- SDK callbacks ----------------------------------------------------
    # Signatures verified against agents/lifecycle.py:110-127.

    async def on_start(self, context: Any, agent: Any) -> None:
        """Name the participant before it generates anything.

        The SDK gathers this hook ahead of the agent's first model call, so the
        announcement lands while the first token is still in flight rather than
        snapping into place after the last one. It is also the one hook that
        fires for *every* participant in a handoff chain, which is why the
        callee needs no separate announcement path.
        """
        await self._forward("on_start", context, agent)
        try:
            await emit_seat_running(_agent_name(agent))
        except Exception:
            logger.debug("seat announcement skipped", exc_info=True)

    async def on_end(self, context: Any, agent: Any, output: Any) -> None:
        await self._forward("on_end", context, agent, output)

    async def on_handoff(self, context: Any, agent: Any, source: Any) -> None:
        """Announce the control transfer in chat.

        The SDK calls this on the hooks of the agent *doing* the handing off
        (``agents/_run_impl.py:978-982``)::

            await agent.hooks.on_handoff(context_wrapper, agent=new_agent, source=agent)

        so ``source`` is the caller and ``agent`` is the callee that is about to
        become the user-facing speaker.

        Announcing nothing here is exactly why a handoff used to be invisible:
        the turn stopped being this seat's turn and no chrome ever said why, so
        the transcript read as though the seat had simply gone quiet.
        """
        if self.previous is not None:
            await self._forward("on_handoff", context, agent, source)
        # The speaker pointer moves here, BEFORE the announce gate and before the
        # name check below. Whether a frame could be emitted has no bearing on who
        # ended up speaking, so a session-less channel still records the
        # transfer; and ``note_presenter`` refuses to move the pointer for an
        # unnamed callee, which is the honest answer rather than leaving the
        # previous speaker in place as if nothing had happened.
        try:
            from swarm.core.speaker_attribution import note_presenter

            note_presenter(_agent_name(agent))
        except Exception:
            logger.debug("speaker pointer not moved on handoff", exc_info=True)
        try:
            session = self._session()
            if session is None:
                return
            source_name = _agent_name(source)
            target_name = _agent_name(agent)
            if not source_name or not target_name:
                return
            await emit_handoff(
                f"{session.agent_id or '-'}:handoff:{source_name}->{target_name}"
                f":{next(self._seq)}",
                source_name,
                target_name,
            )
        except Exception:
            logger.debug("turn-phase on_handoff emit skipped", exc_info=True)

    async def on_llm_start(
        self,
        context: Any,
        agent: Any,
        system_prompt: str | None,
        input_items: list[Any],
    ) -> None:
        await self._forward(
            "on_llm_start", context, agent, system_prompt, input_items
        )

    async def on_llm_end(self, context: Any, agent: Any, response: Any) -> None:
        await self._forward("on_llm_end", context, agent, response)

    async def on_tool_start(self, context: Any, agent: Any, tool: Any) -> None:
        if self.previous is not None:
            await self._forward("on_tool_start", context, agent, tool)
        try:
            session = self._session()
            if session is None:
                return
            name = _tool_name(tool)
            call_id = getattr(context, "tool_call_id", None)
            # Only a real background wrapper uses the native call ID; ordinary
            # hooks retain their scoped synthetic identity contract.
            emitted_id = (call_id if getattr(tool, "_os_background_wrapped", False) is True
                          and isinstance(call_id, str) and call_id.strip()
                          else f"{session.agent_id or '-'}:{name}:{next(self._seq)}")
            self._inflight[_inflight_key(context)] = (context, emitted_id)
            await emit_tool_status(emitted_id, name, "running")
        except Exception:
            logger.debug("turn-phase on_tool_start emit skipped", exc_info=True)

    async def on_tool_end(
        self, context: Any, agent: Any, tool: Any, result: Any
    ) -> None:
        try:
            # Pop first: a terminal frame must be emitted even if the chained
            # hook below raises.
            pinned = self._inflight.pop(_inflight_key(context), None)
            if self.previous is not None:
                await self._forward("on_tool_end", context, agent, tool, result)
            session = self._session()
            if session is None:
                return
            name = _tool_name(tool)
            emitted_id = (
                pinned[1]
                if pinned is not None
                else f"{session.agent_id or '-'}:{name}:{next(self._seq)}"
            )
            await emit_tool_status(emitted_id, name, terminal_status_for(result))
        except Exception:
            logger.debug("turn-phase on_tool_end emit skipped", exc_info=True)

    # -- internals --------------------------------------------------------

    async def _forward(self, name: str, *args: Any) -> None:
        """Delegate one callback to a previously-installed hook, if any.

        A broken third-party hook must not be able to fail the run, and must
        not be able to fail *our* frame either.
        """
        hook = getattr(self.previous, name, None)
        if hook is None:
            return
        try:
            await hook(*args)
        except Exception:
            logger.debug("chained agent hook %s raised", name, exc_info=True)

    @staticmethod
    def _session() -> Any:
        from swarm.core.safety import current_safety_session

        return current_safety_session()


def attach_turn_phase_hooks(agent: Any) -> Any:
    """Give ``agent`` a :class:`ToolPhaseHooks`, chaining any existing hooks.

    ``Agent.hooks`` is an ordinary dataclass field (``agents/agent.py:204``,
    type-checked in ``__post_init__`` at ``agents/agent.py:339-346``), so this
    *sets* the attribute on the existing agent — it never wraps, proxies, or
    replaces the object, which would break the identity checks the SDK and the
    blueprint layers do on the agent.

    Idempotent: an agent that already carries our hooks is returned untouched,
    so a shared post-construction sequence can call it unconditionally.
    """
    if agent is None:
        return agent
    existing = getattr(agent, "hooks", None)
    if isinstance(existing, ToolPhaseHooks):
        return agent
    try:
        agent.hooks = ToolPhaseHooks(previous=existing)
    except Exception:
        # A frozen/slotted agent, or a stand-in object that is not a real SDK
        # Agent at all (persona_swarm's coordinator, test doubles). Losing a
        # status frame is always preferable to failing a turn here.
        logger.debug("turn-phase hook attach skipped for %r", agent, exc_info=True)
    return agent

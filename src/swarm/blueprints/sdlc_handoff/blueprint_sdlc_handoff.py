"""sdlc_handoff — the seat actually runs the handoff graph it builds.

REQ-156 example blueprint. openai-agents ``handoff`` edges are the product: each
seat gets **only** the next hop, and this blueprint *walks* them. The topology is
executed through ``Runner.run`` from the graph's entry seat, so a turn can
genuinely transfer between seats and ``on_handoff`` fires.

Variants:
    pipeline / forced-sequence   BA → Engineer → Tester (one-way)
    skeptic_loop / circular-skeptic   last skeptic punts back to Engineer

Sequencing stays the seats' own instructions: :func:`_seat_instructions` reads
the declared hops off the graph, so a variant cannot bypass the topology with a
hard-coded order — and the model is reached through the graph's edges rather
than by a flat prompt.

CLI and remote harnesses are **not** injected into this graph. They stay
native sessions and may sit on a mixed team (see the example pack).

Deterministic grammar (no LLM — same idea as ``software_dev``)::

    status | graph     report declared + live wiring (a report, not a run)
    variant <name>     switch pipeline vs skeptic_loop (also ``params.variant``)

Config block ``sdlc_handoff`` (optional)::

    {"sdlc_handoff": {"variant": "pipeline"}}
"""

from __future__ import annotations

import logging
import os
from typing import Any, ClassVar

from agents import Runner

from swarm.blueprints.common import cli_fusion_support as support
from swarm.blueprints.common import unavailable_seat as unavailable
from swarm.core.kind_bases import ApiKindBase, TeamKindBase
from swarm.core.speaker_attribution import meta_producer_patch
from swarm.core.turn_phase import attach_turn_phase_hooks
from swarm.core.handoff_graph import (
    AS_TOOL_CHANNEL,
    EDGE_CHANNELS,
    HANDOFF_CHANNEL,
    PIPELINE_GRAPH_ID,
    SKEPTIC_LOOP_GRAPH_ID,
    assert_edges_match,
    build_agents,
    format_graph,
    live_edge_records,
    load_example_graph,
    tool_name_for,
)

logger = logging.getLogger(__name__)

#: Appended to every seat's system prompt. The graph nodes each carry a working
#: instruction ("Capture Intent, Success, Constraints, Owner"), and a model
#: handed a work item will sometimes answer with the *artifact* that instruction
#: describes — a `---BEGIN BRIEF---` block restating the user's ask instead of
#: an answer to it. That reads as a leaked internal plan, not a turn. The seat
#: still produces the artifact when asked; it just must not substitute it for
#: the reply.
_ANSWER_THE_USER = (
    "\n\nYour reply goes straight to the person who asked. Answer their question "
    "in this persona's voice. Do not restate their request back to them, do not "
    "emit your working notes / brief / plan as the answer, and do not describe "
    "this graph or these seats. Produce a brief, plan, or handoff only when the "
    "person explicitly asks for one."
)

VARIANT_ALIASES = {
    "pipeline": PIPELINE_GRAPH_ID,
    "forced-sequence": PIPELINE_GRAPH_ID,
    "forced_sequence": PIPELINE_GRAPH_ID,
    PIPELINE_GRAPH_ID: PIPELINE_GRAPH_ID,
    "skeptic_loop": SKEPTIC_LOOP_GRAPH_ID,
    "skeptic-loop": SKEPTIC_LOOP_GRAPH_ID,
    "circular": SKEPTIC_LOOP_GRAPH_ID,
    "circular-skeptic": SKEPTIC_LOOP_GRAPH_ID,
    "circular_skeptic": SKEPTIC_LOOP_GRAPH_ID,
    SKEPTIC_LOOP_GRAPH_ID: SKEPTIC_LOOP_GRAPH_ID,
}


class SdlcHandoffBlueprint(TeamKindBase):
    """API-only SDLC handoff graph: forced pipeline or circular skeptic."""

    metadata: ClassVar[dict[str, Any]] = {
        "name": "sdlc_handoff",
        "title": "SDLC handoff graph (BA / Engineer / Tester)",
        "description": (
            "Example openai-agents handoff graph: forced BA → Engineer → Tester, "
            "plus a circular skeptic that can punt back. API/blueprint only — "
            "CLI and remote harnesses stay native. Not extra Grok Bot seats."
        ),
        "version": "0.1.0",
        "author": "Operating Swarm Team",
        "tags": ["sdlc", "handoff", "openai-agents", "demo", "ba", "engineer", "tester"],
        "aliases": ["sdlc-handoff", "sdlc_pipeline"],
        "workflow": "handoff",
        "required_mcp_servers": [],
        "env_vars": [],
        "agents": [
            {"name": "ba", "role": "default", "seat": "ba"},
            {"name": "engineer", "role": "engineer", "seat": "engineer"},
            {"name": "tester", "role": "default", "seat": "tester"},
            {"name": "skeptic", "role": "skeptic", "seat": "skeptic"},
        ],
    }

    def __init__(self, blueprint_id: str = "sdlc_handoff", config=None, config_path=None, **kwargs):
        super().__init__(blueprint_id, config=config, config_path=config_path, **kwargs)
        self._params: dict[str, Any] = {}
        self._agents: dict[str, Any] = {}
        self._graph_id: str = PIPELINE_GRAPH_ID

    def set_params(self, params: dict[str, Any] | None) -> None:
        self._params = dict(params or {})
        self._agents = {}

    def _cfg(self) -> dict[str, Any]:
        block = (self._config or {}).get("sdlc_handoff") or {}
        return block if isinstance(block, dict) else {}

    def resolve_variant(self) -> str:
        raw = (
            self._params.get("variant")
            or self._cfg().get("variant")
            or PIPELINE_GRAPH_ID
        )
        key = str(raw).strip().lower().replace(" ", "-")
        if key not in VARIANT_ALIASES:
            raise ValueError(
                f"Unknown sdlc_handoff variant {raw!r}. "
                f"Use pipeline or skeptic_loop."
            )
        return VARIANT_ALIASES[key]

    def graph(self):
        graph_id = self.resolve_variant()
        self._graph_id = graph_id
        return load_example_graph(graph_id)

    def _build_agents(self) -> dict[str, Any]:
        if self._agents:
            return self._agents
        graph = self.graph()
        self._agents = build_agents(graph)
        return self._agents

    def _last_user_text(self, messages: list[dict[str, Any]]) -> str:
        for m in reversed(messages or []):
            if (m.get("role") or "user") == "user" and m.get("content"):
                return str(m["content"]).strip()
        return support.render_prompt(messages).strip()

    def _parse(self, messages: list[dict[str, Any]]) -> tuple[str, str]:
        params = dict(self._params)
        action = str(params.get("action") or "").strip().lower()
        text = self._last_user_text(messages)
        if action in ("status", "graph", "edges", "who", "variant"):
            if action == "variant" and text:
                self._params["variant"] = text.strip()
                self._agents = {}
            return "graph", text
        if action:
            return "chat", text
        parts = text.split(None, 1)
        head = (parts[0].lower() if parts else "").rstrip(":")
        rest = parts[1] if len(parts) > 1 else ""
        if head in ("status", "graph", "edges", "who"):
            return "graph", rest
        if head == "variant" and rest:
            self._params["variant"] = rest.strip()
            self._agents = {}
            return "graph", rest
        return "chat", text

    def _status_text(self) -> str:
        graph = self.graph()
        agents = self._build_agents()
        assert_edges_match(graph, agents)
        # Records, not bare pairs: the silent channel's rows in this dump carry
        # the tool name the completeness check compared, so an operator auditing
        # a graph that looks right can see what was actually certified.
        live = {
            channel: live_edge_records(agents, channel=channel)
            for channel in EDGE_CHANNELS
        }
        body = format_graph(graph, live=live)
        return (
            f"{body}\nThis is a wiring report, not a run: a chat turn starts at the "
            f"entry seat ({graph.entry}) and walks the edges above."
        )

    def _seat_id(self) -> str:
        """Which seat a *targeted* turn starts from.

        Only ever names a node the graph declares, and only when the caller asked
        for a seat explicitly; otherwise the graph's own entry runs. What happens
        after the first turn is the topology's business, never this.
        """
        graph = self.graph()
        known = set(graph.node_ids())
        params = dict(self._params)
        for key in ("seat", "target", "agent"):
            raw = str(params.get(key) or "").strip()
            if raw and raw not in {"all", "*"} and raw in known:
                return raw
        return graph.entry

    def _seat_instructions(self, seat: str) -> str:
        graph = self.graph()
        node = graph.node_map().get(seat)
        name = node.name if node else seat
        role = node.role if node else "default"
        extra = (node.instructions if node else "") or ""
        parts = [
            f"You are {name} (seat {seat}, role {role}) on the SDLC handoff graph."
        ]
        for channel, lead in (
            (HANDOFF_CHANNEL, "hand off only to"),
            (AS_TOOL_CHANNEL, "consult as a subtask, by tool"),
        ):
            targets = graph.outgoing(seat, channel=channel)
            if not targets:
                continue
            named = ", ".join(
                tool_name_for(target) if channel == AS_TOOL_CHANNEL else target
                for target in targets
            )
            parts.append(
                f"When this seat is done, {lead}: {named}. Do not skip seats or "
                "invent others."
            )
        if len(parts) == 1:
            parts.append("This seat has no further programmatic peer. Finish and stop.")
        parts.append("Reply as this persona.")
        return "".join(parts) + (f" {extra}" if extra else "") + _ANSWER_THE_USER

    def _llm_client_kwargs(self) -> tuple[str, dict[str, Any]]:
        profile = self.get_llm_profile(self.llm_profile_name)
        from swarm.core.llm_provider import (
            is_privategpt_provider,
            privategpt_client_kwargs,
            profile_client_kwargs,
        )

        model_name = (profile or {}).get("model")
        if not isinstance(model_name, str) or not model_name.strip() or "${" in model_name:
            raise RuntimeError(
                "No LLM model configured. Save the profile model in Settings."
            )
        if is_privategpt_provider((profile or {}).get("provider")):
            pgpt_kwargs = privategpt_client_kwargs(profile)
            return str(model_name), pgpt_kwargs
        client_kwargs = profile_client_kwargs(profile)
        return str(model_name), client_kwargs

    def _graph_model(self) -> Any:
        """The SDK model every seat in the graph runs on.

        One model instance shared by the whole graph: a transfer carries the model
        across, and two instances would mean the same turn billed against two
        gateways depending on which seat happened to answer.
        """
        # Keeps the named failure for "no model configured" — the shared refusal,
        # not a KeyError from deep inside the SDK.
        self._llm_client_kwargs()
        return self._get_model_instance(self._resolve_llm_profile())

    def _graph_input(self, messages: list[dict[str, Any]]) -> str:
        """What the first seat is handed.

        The seats' own instructions carry the topology (see
        :func:`_seat_instructions`), so the turn text is only the person's
        request — never a flattened script of the sequence, which is what would
        let a seat skip its declared hop.
        """
        text = self._last_user_text(messages)
        return text or "Begin this seat's work."

    def _max_turns(self) -> int:
        """Enough turns to traverse the topology, and stop.

        A forced sequence needs one turn per seat. The circular-skeptic variant
        can revisit seats, so the ceiling is seats + 1 rather than seats: enough
        to see the punt-back and still terminate.
        """
        return len(self.graph().nodes) + 1

    def _prepare_graph(self) -> tuple[Any, str]:
        """Build the graph, validate it, and dress every seat to run on it."""
        graph = self.graph()
        agents = self._build_agents()
        # Validated here, not only by the `graph` verb: a turn must not walk a
        # graph that is not fully wired.
        assert_edges_match(graph, agents)
        model = self._graph_model()
        for seat, agent in agents.items():
            agent.instructions = self._seat_instructions(seat)
            agent.model = model
            # The announced channel announces. ``on_handoff`` is the only producer
            # of the chat notice, and it only fires for an agent that carries the
            # hooks — so without this a real transfer on this seat moved control
            # and said nothing, which is the gap the announce-side frame fixed and
            # this seat was not wired into. Strictly a no-op when no safety session
            # is installed, so a turn never fails over a frame.
            attach_turn_phase_hooks(agent)
        start = self._seat_id()
        if start not in agents:
            raise RuntimeError(
                f"seat {start!r} is declared by {graph.id} but is not an API seat "
                "in the built graph, so the turn has nowhere to start."
            )
        return agents[start], start

    async def _run_graph(self, messages: list[dict[str, Any]]) -> tuple[str, str]:
        """Execute the declared topology through the SDK. Returns (text, seat)."""
        start_agent, start = self._prepare_graph()
        result = await Runner.run(
            start_agent, self._graph_input(messages), max_turns=self._max_turns()
        )
        # The seat that actually answered, which is not necessarily the one that
        # started the turn.
        last = getattr(result, "last_agent", None)
        seat = str(getattr(last, "name", None) or start)
        output = getattr(result, "final_output", None)
        if not output:
            raise RuntimeError("the graph run produced no final answer")
        return str(output), seat

    async def run(self, messages: list[dict[str, Any]], **_kwargs) -> Any:
        action, _text = self._parse(messages)
        test_mode = os.environ.get("SWARM_TEST_MODE", "").lower() in ("1", "true", "yes")
        if action == "graph":
            try:
                body = self._status_text()
            except Exception as exc:
                logger.warning("sdlc_handoff graph status failed: %s", exc)
                body = f"sdlc_handoff: could not load example graph ({exc})"
                if not test_mode:
                    body += "\nCLI/remote harnesses stay native; only API gets this graph."
            yield support.message_chunk(
                body,
                final=True,
                meta=support.backend_meta(["sdlc_handoff", self._graph_id]),
            )
            return

        # Resolved once and reused: the seat that answers is the producer of
        # this row, and re-resolving it twice could name two different seats if
        # ``params`` were mutated between the two reads. ``_run_graph`` may
        # reassign it to the node that actually answered.
        seat = self._seat_id()
        try:
            body, seat = await self._run_graph(messages)
        except Exception as exc:
            logger.warning("sdlc_handoff graph run failed: %s", exc)
            yield unavailable.cannot_answer_chunk(
                self.blueprint_id or "sdlc_handoff",
                why=(
                    f"the {seat} seat's graph run raised "
                    f"{type(exc).__name__}: {str(exc)[:200]}"
                ),
                remedy=(
                    "check the seat's LLM profile (Settings → LLM profiles) has a "
                    "model and base URL the provider accepts, then send the "
                    "message again; `graph` still reports the wiring offline"
                ),
                backends=["sdlc_handoff", seat],
            )
            return
        # ``produced_by`` is the seat whose turn wrote ``body`` -- not the
        # ``sdlc_handoff`` websocket seat the operator opened, and not
        # ``graph.entry`` unless that is what answered. Without it the row
        # carries no producer and every reader falls back to the seat it
        # currently has selected, which is wrong for all but the entry seat.
        yield support.message_chunk(
            body,
            final=True,
            meta={
                **support.backend_meta(["sdlc_handoff", seat]),
                **meta_producer_patch(seat),
            },
        )


if __name__ == "__main__":
    import asyncio

    async def _main() -> None:
        bp = SdlcHandoffBlueprint()
        async for chunk in bp.run([{"role": "user", "content": "graph"}]):
            msgs = chunk.get("messages") if isinstance(chunk, dict) else None
            if msgs:
                print(msgs[0].get("content") or "")

    asyncio.run(_main())

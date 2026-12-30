"""Declarative openai-agents peer graphs (REQ-156).

A graph is nodes plus directed edges, and an edge carries a **channel**:

``handoff``
    Control transfers to the callee, which becomes the user-facing speaker. So
    the transfer is announced in chat (:mod:`swarm.core.handoff_notice`).
``as_tool``
    The callee runs a silent subtask and hands its answer back. It never speaks
    in chat and never becomes the user-facing speaker.

Building the graph attaches **only** the declared edges — that is the topology
LLM-only freestyle cannot enforce.

Why both channels live in one document, and why nothing here may default to one
of them: the builder and the validator used to read the document through a
``channel="handoff"`` default, so an ``as_tool`` edge was validated, round-tripped
through :meth:`HandoffGraph.edges`, and then wired to nothing — while the
validator compared that truncated graph against *the same truncated view* and
reported agreement. Two halves of one blind spot. Hence the two rules this module
now holds to:

* every reader names its channel (:meth:`HandoffGraph.declared_edges` with no
  ``channel`` returns the whole document, and :meth:`HandoffGraph.outgoing`
  refuses to guess);
* every channel in :data:`EDGE_CHANNELS` has a wirer and a live reader, and a
  channel that has neither is an error rather than a silent skip;
* on the silent channel the validator reads the callee by **agent identity**, not
  by tool name (see :func:`_agent_wrapped_by`), and a tool wearing the
  :data:`AS_TOOL_PREFIX` that resolves to no callee is a reported shortcoming
  rather than a counted edge.

Limit (document up front): programmatic handoff / as-tool graphs run inside
**API / blueprint** agents. CLI and remote harnesses stay native sessions; they
can sit on a mixed team but cannot be *injected* into this graph as edge
sources.
"""

from __future__ import annotations

import inspect
import json
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

#: Announced control transfer. The callee becomes the user-facing speaker.
HANDOFF_CHANNEL = "handoff"
#: Silent subtask. The callee answers its caller and never speaks in chat.
AS_TOOL_CHANNEL = "as_tool"

GRAPH_VARIANTS = ("forced-sequence", "circular-skeptic")
NODE_KINDS = ("api", "cli", "remote")
#: Read as a module global at call time, never captured as a default argument:
#: a channel added here has to reach the builder and the validator too.
EDGE_CHANNELS = (HANDOFF_CHANNEL, AS_TOOL_CHANNEL)

#: Prefix on the tool name an ``as_tool`` edge is wired under. This module both
#: mints the name (via :func:`tool_name_for`) and reads the *callee* back out of
#: the wired tool, so the two vocabularies cannot drift — but the name is what it
#: is: a label. The ``Agent`` an ``as_tool`` tool runs is read structurally, by
#: identity, in :func:`_agent_wrapped_by`; the prefix is reserved vocabulary that
#: this module owns, so a *foreign* tool wearing it is a detectable impostor
#: rather than an edge.
AS_TOOL_PREFIX = "as_tool_"

#: How many links of the SDK's invoke-closure chain :func:`_agent_wrapped_by`
#: walks before giving up. The chain read out of the installed SDK is
#: ``_on_invoke_tool`` -> ``_on_invoke_tool_impl`` -> ``Agent.as_tool.<locals>.
#: run_agent``, so the agent sits three links down; the budget is 5 to leave room
#: for one extra wrapper (a decorator, a tracing shim) without letting the walk
#: roam a caller's whole closure graph.
_AS_TOOL_CLOSURE_WALK = 5

EXAMPLE_PACK_RELATIVE = Path("docs") / "examples" / "openai-agents-handoff-graphs"

PIPELINE_GRAPH_ID = "sdlc-pipeline"
SKEPTIC_LOOP_GRAPH_ID = "sdlc-skeptic-loop"

DEMO_ROSTER_IDS = (
    "demo-sdlc-pipeline",
    "demo-sdlc-skeptic-loop",
    "demo-bridge",
    "demo-harness-kinds",
)

# REQ-135 showoff names. Mode A = kind + backend. Mode B = role/persona.
# Do not mix modes in one roster without intent (demo-bridge is the mix).
MODE_A_MEMBER_NAMES = {
    "grok-cli": "Grok CLI",
    "antigravity-cli": "Antigravity CLI",
    "litellm-api": "LiteLLM API",
    "hermes-remote": "Hermes Remote",
    "openmousbot-remote": "OpenMousBot Remote",
}
MODE_B_MEMBER_NAMES = {
    "cos": "Chief of Staff",
    "ba": "BA",
    "engineer": "Engineer",
    "tester": "Tester",
    "skeptic": "Skeptic",
}
# Documented alternate only — not the default seed.
MODE_B_FUNNY_NAMES = {
    "cos": "Ringmaster",
    "ba": "Requirements Nag",
    "engineer": "Code Monkey",
    "tester": "QA Hawk",
    "skeptic": "Professional Doubter",
}


def repo_root() -> Path:
    """Walk up from this file to the checkout that holds the example pack."""
    here = Path(__file__).resolve()
    for parent in (here, *here.parents):
        if (parent / EXAMPLE_PACK_RELATIVE).is_dir() and (parent / "pyproject.toml").is_file():
            return parent
    return here.parents[3] if len(here.parents) > 3 else here.parent


def example_pack_dir() -> Path:
    return repo_root() / EXAMPLE_PACK_RELATIVE


@dataclass(frozen=True)
class HandoffNode:
    """One seat in a programmatic graph (API) or a mixed-team placeholder."""

    id: str
    name: str
    role: str = "default"
    kind: str = "api"
    instructions: str = ""


@dataclass(frozen=True)
class HandoffEdge:
    """Directed programmatic edge. ``channel`` is handoff or as_tool."""

    source: str
    target: str
    channel: str = "handoff"


@dataclass(frozen=True)
class HandoffGraph:
    """Validated graph spec used to wire openai-agents ``Agent.handoffs``."""

    id: str
    name: str
    variant: str
    entry: str
    nodes: tuple[HandoffNode, ...]
    edges: tuple[HandoffEdge, ...]
    description: str = ""

    def node_ids(self) -> tuple[str, ...]:
        return tuple(n.id for n in self.nodes)

    def node_map(self) -> dict[str, HandoffNode]:
        return {n.id: n for n in self.nodes}

    def declared_edges(self, *, channel: str | None = None) -> frozenset[tuple[str, str]]:
        """Edges this document declares, all channels unless one is named.

        ``channel=None`` is the **whole document on purpose**. It is what
        completeness is measured against: if the unfiltered view were still
        handoff-only, every check built on it would inherit the blind spot that
        let a declared ``as_tool`` edge go unwired without comment.
        """
        return frozenset(
            (e.source, e.target)
            for e in self.edges
            if channel is None or e.channel == channel
        )

    def outgoing(self, source: str, *, channel: str) -> tuple[str, ...]:
        """Targets of *source* on *channel*.

        ``channel`` is a required keyword. The handoff-only default this used to
        carry is how a whole channel came to be read as "no outgoing edges"
        instead of "edges nobody wired", so the caller now says which peer channel
        it means.
        """
        return tuple(
            e.target for e in self.edges if e.source == source and e.channel == channel
        )


def tool_name_for(target_id: str) -> str:
    """The tool name an ``as_tool`` edge to *target_id* is wired under.

    One place mints it and one place reads it back, so the two can never drift
    into two vocabularies that happen to look similar.
    """
    return f"{AS_TOOL_PREFIX}{target_id}"


def _require_str(raw: dict[str, Any], key: str, *, allow_empty: bool = False) -> str:
    value = raw.get(key)
    if value is None:
        raise ValueError(f"Missing {key!r}.")
    text = str(value).strip()
    if not text and not allow_empty:
        raise ValueError(f"{key!r} must be a non-empty string.")
    return text


def normalize_node(raw: Any) -> HandoffNode:
    if not isinstance(raw, dict):
        raise ValueError("Each node must be an object.")
    node_id = _require_str(raw, "id")
    name = str(raw.get("name") or node_id).strip() or node_id
    kind = str(raw.get("kind") or "api").strip().lower()
    if kind not in NODE_KINDS:
        raise ValueError(f"Node {node_id!r} kind must be one of {', '.join(NODE_KINDS)}.")
    role = str(raw.get("role") or "default").strip() or "default"
    instructions = str(raw.get("instructions") or "").strip()
    return HandoffNode(
        id=node_id,
        name=name,
        role=role,
        kind=kind,
        instructions=instructions,
    )


def normalize_edge(raw: Any) -> HandoffEdge:
    if not isinstance(raw, dict):
        raise ValueError("Each edge must be an object.")
    source = str(raw.get("from") or raw.get("source") or "").strip()
    target = str(raw.get("to") or raw.get("target") or "").strip()
    if not source or not target:
        raise ValueError("Each edge needs from/to (or source/target).")
    channel = str(raw.get("channel") or "handoff").strip().lower()
    if channel not in EDGE_CHANNELS:
        raise ValueError(f"Edge channel must be one of {', '.join(EDGE_CHANNELS)}.")
    return HandoffEdge(source=source, target=target, channel=channel)


def normalize_graph(raw: dict[str, Any]) -> HandoffGraph:
    """Validate a graph document. Raises ValueError on a bad spec."""
    if not isinstance(raw, dict):
        raise ValueError("Graph must be an object.")
    graph_id = _require_str(raw, "id")
    name = str(raw.get("name") or graph_id).strip() or graph_id
    variant = str(raw.get("variant") or "").strip()
    if variant not in GRAPH_VARIANTS:
        raise ValueError(f"variant must be one of {', '.join(GRAPH_VARIANTS)}.")
    entry = _require_str(raw, "entry")
    nodes_in = raw.get("nodes")
    edges_in = raw.get("edges")
    if not isinstance(nodes_in, list) or not nodes_in:
        raise ValueError("nodes must be a non-empty array.")
    if not isinstance(edges_in, list):
        raise ValueError("edges must be an array.")
    nodes = tuple(normalize_node(n) for n in nodes_in)
    ids = [n.id for n in nodes]
    if len(ids) != len(set(ids)):
        raise ValueError("Node ids must be unique.")
    if entry not in ids:
        raise ValueError(f"entry {entry!r} is not a node id.")
    edges = tuple(normalize_edge(e) for e in edges_in)
    known = set(ids)
    for edge in edges:
        if edge.source not in known or edge.target not in known:
            raise ValueError(
                f"Edge {edge.source}->{edge.target} references an unknown node."
            )
        if edge.source == edge.target:
            raise ValueError(f"Self-loop is not allowed: {edge.source}.")
        source_kind = next(n.kind for n in nodes if n.id == edge.source)
        if source_kind != "api":
            raise ValueError(
                f"Programmatic {edge.channel} edges may only start from kind=api "
                f"(got {source_kind!r} on {edge.source!r}). CLI/remote stay native."
            )
    return HandoffGraph(
        id=graph_id,
        name=name,
        variant=variant,
        entry=entry,
        nodes=nodes,
        edges=edges,
        description=str(raw.get("description") or "").strip(),
    )


def load_graph(path: str | Path) -> HandoffGraph:
    payload = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError(f"{path} root must be an object.")
    return normalize_graph(payload)


def load_example_graph(graph_id: str) -> HandoffGraph:
    path = example_pack_dir() / f"{graph_id}.json"
    if not path.is_file():
        raise FileNotFoundError(f"Example graph not found: {path}")
    return load_graph(path)


def load_example_roster(roster_id: str) -> dict[str, Any]:
    path = example_pack_dir() / f"{roster_id}.json"
    if not path.is_file():
        raise FileNotFoundError(f"Example roster not found: {path}")
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError(f"{path} root must be an object.")
    return payload


def graph_to_json(graph: HandoffGraph) -> dict[str, Any]:
    return {
        "id": graph.id,
        "name": graph.name,
        "variant": graph.variant,
        "entry": graph.entry,
        "description": graph.description,
        "nodes": [
            {
                "id": n.id,
                "name": n.name,
                "role": n.role,
                "kind": n.kind,
                "instructions": n.instructions,
            }
            for n in graph.nodes
        ],
        "edges": [
            {"from": e.source, "to": e.target, "channel": e.channel} for e in graph.edges
        ],
    }


def _default_instructions(node: HandoffNode, graph: HandoffGraph) -> str:
    if node.instructions:
        return node.instructions
    handoff_targets = graph.outgoing(node.id, channel=HANDOFF_CHANNEL)
    tool_targets = graph.outgoing(node.id, channel=AS_TOOL_CHANNEL)
    if not handoff_targets and not tool_targets:
        return (
            f"You are {node.name}. You have no further programmatic handoff. "
            "Finish the work for this seat and stop."
        )
    parts = [f"You are {node.name}."]
    if handoff_targets:
        parts.append(
            f"When your seat is done, hand off only to: {', '.join(handoff_targets)}. "
            "Do not skip ahead or invent other seats."
        )
    if tool_targets:
        parts.append(
            "You may call "
            + ", ".join(tool_name_for(target) for target in tool_targets)
            + " to consult a peer on a subtask. A consulted peer answers you "
            "privately; it does not take over the conversation."
        )
    return " ".join(parts)


def _as_tool_description(target: HandoffNode) -> str:
    """The description the caller model reads when deciding to consult *target*.

    Written from the edge, so the callee's name and the subtask framing are both
    visible at the point of the decision. Naming the channel is deliberate too:
    a peer reached this way is a silent subtask, not a speaker change.
    """
    return (
        f"Consult {target.name} (seat {target.id}, role {target.role}) on a "
        "subtask. It runs quietly and returns its answer to you; it does not "
        "reply in the conversation. Use it for a scoped question or a piece of "
        "work, and carry on as the speaker afterwards."
    )


def _wire_handoff(
    source: Any, targets: list[tuple[HandoffNode, Any]], graph: HandoffGraph
) -> tuple[list[Any], str]:
    """``Agent.handoffs`` for the announced channel."""
    from agents import handoff

    return [handoff(agent) for _node, agent in targets], "handoffs"


def _wire_as_tool(
    source: Any, targets: list[tuple[HandoffNode, Any]], graph: HandoffGraph
) -> tuple[list[Any], str]:
    """``Agent.tools`` for the silent channel, via ``Agent.as_tool``."""
    return (
        [
            agent.as_tool(
                tool_name=tool_name_for(node.id),
                tool_description=_as_tool_description(node),
            )
            for node, agent in targets
        ],
        "tools",
    )


#: Which ``Agent`` field each channel writes. A channel in :data:`EDGE_CHANNELS`
#: with no entry here is a channel this module cannot build, and
#: :func:`build_agents` refuses the graph rather than half-wiring it.
_CHANNEL_WIRERS = {
    HANDOFF_CHANNEL: _wire_handoff,
    AS_TOOL_CHANNEL: _wire_as_tool,
}


def build_agents(graph: HandoffGraph) -> dict[str, Any]:
    """Create openai-agents ``Agent`` objects with **only** the declared edges.

    Both channels are wired, each to its own mechanism, and each from an
    explicit ``channel=`` read of the document. A channel this module has no
    wirer for raises :class:`ValueError` naming it: a graph that is only partly
    buildable is the defect, not a starting point.
    """
    from agents import Agent

    nodes = graph.node_map()
    agents: dict[str, Any] = {}
    for node in graph.nodes:
        if node.kind != "api":
            continue
        agents[node.id] = Agent(
            name=node.id,
            instructions=_default_instructions(node, graph),
        )
    for node in graph.nodes:
        if node.id not in agents:
            continue
        for channel in EDGE_CHANNELS:
            wirer = _CHANNEL_WIRERS.get(channel)
            if wirer is None:
                raise ValueError(
                    f"No wiring for edge channel {channel!r} in {graph.id}; "
                    f"wired channels are {', '.join(sorted(_CHANNEL_WIRERS))}. "
                    "Refusing to build a graph that would drop declared edges."
                )
            targets = [
                (nodes[target], agents[target])
                for target in graph.outgoing(node.id, channel=channel)
                if target in agents
            ]
            if not targets:
                continue
            wired, attribute = wirer(agents[node.id], targets, graph)
            setattr(agents[node.id], attribute, wired)
    return agents


@dataclass(frozen=True, order=True)
class LiveEdge:
    """One edge found on a live ``Agent``, with the label the check compared.

    ``tool_name`` is the tool name the silent channel is wired under — the string
    :func:`assert_edges_match` compares and :func:`format_graph` prints. It is
    empty on channels that carry no tool (the announced channel hands over
    through ``Handoff.agent_name`` instead), which is itself the point: the two
    channels must not render the same way.

    ``target`` is ``""`` when the tool could not be tied to any seat in the graph
    by :func:`_agent_wrapped_by`. Such a record is an impostor, not an edge: a
    look-alike name is a *label*, never a callee.
    """

    source: str
    target: str
    tool_name: str = ""

    def pair(self) -> tuple[str, str]:
        """The edge pair, for callers that compare against the declared set."""
        return (self.source, self.target)


def _agent_wrapped_by(tool: Any) -> Any | None:
    """The ``Agent`` that *tool* actually runs, or ``None`` if it has none.

    Read from the SDK, not guessed. ``Agent.as_tool`` (openai-agents
    ``agents/agent.py``, ``Agent.as_tool``) declares its inner coroutine
    ``async def run_agent(context, input)`` **inside the method body**, so the
    agent it was called on is a free variable of that closure. The returned
    ``FunctionTool`` keeps the closure through its ``on_invoke_tool`` attribute,
    which ``agents.tool.function_tool`` wraps twice:
    ``_on_invoke_tool`` -> ``_on_invoke_tool_impl`` -> ``run_agent``, whose
    cells hold the ``Agent``. That three-link chain is the structural handle and
    it resolves by **identity** (``is``), which is what lets the validator tell a
    wired callee from a tool that merely borrows its name.

    ``FunctionTool`` itself carries no agent field — its dataclass fields are
    ``name``, ``description``, ``params_json_schema``, ``on_invoke_tool``,
    ``strict_json_schema``, ``is_enabled`` and the two guardrail lists — so this
    walk is the route, and a bounded breadth-first walk keeps it from wandering
    into arbitrary caller closures. It returns ``None`` for a tool that was not
    produced by ``Agent.as_tool``, which is the honest answer for a look-alike
    and is reported rather than assumed away.
    """
    try:
        from agents import AgentBase
    except Exception:  # pragma: no cover - the SDK is a hard dependency
        return None
    frontier: list[Any] = [getattr(tool, "on_invoke_tool", None)]
    seen: set[int] = set()
    for _ in range(_AS_TOOL_CLOSURE_WALK):
        following: list[Any] = []
        for function in frontier:
            if not inspect.isfunction(function) or id(function) in seen:
                continue
            seen.add(id(function))
            for cell in getattr(function, "__closure__", None) or ():
                try:
                    value = cell.cell_contents
                except ValueError:  # an empty cell: a name referenced but unbound
                    continue
                if isinstance(value, AgentBase):
                    return value
                if inspect.isfunction(value):
                    following.append(value)
        frontier = following
    return None


def _live_handoff_records(agents: dict[str, Any]) -> tuple[LiveEdge, ...]:
    """Read ``Agent.handoffs`` (``Handoff.agent_name``) back into records.

    The announced channel needs no identity probe: ``handoff`` objects name the
    agent they hand to (``Handoff.agent_name``), and ``build_agents`` sets that
    name from the seat id it resolved the ``Agent`` under.
    """
    found: list[LiveEdge] = []
    for source, agent in agents.items():
        for item in getattr(agent, "handoffs", None) or []:
            target = getattr(item, "agent_name", None)
            if target:
                found.append(LiveEdge(source=str(source), target=str(target)))
    return tuple(found)


def _live_as_tool_records(agents: dict[str, Any]) -> tuple[LiveEdge, ...]:
    """Read ``Agent.tools`` on the silent channel, resolving each callee by identity.

    Every tool carrying :data:`AS_TOOL_PREFIX` is reported, including the ones
    that resolve to nothing: an unattributable tool becomes a ``LiveEdge`` with
    ``target=""``, which :func:`edge_report` counts as a shortcoming and
    :func:`format_graph` prints as an impostor. What this reader will **not** do
    is read the callee back out of the tool's name — that was the defect: name
    equality is not identity, so a foreign ``as_tool_engineer`` satisfied the
    ``ba -> engineer`` completeness check without ``engineer`` ever running.
    """
    by_identity = {id(agent): str(seat) for seat, agent in agents.items()}
    found: list[LiveEdge] = []
    for source, agent in agents.items():
        for item in getattr(agent, "tools", None) or []:
            name = str(getattr(item, "name", "") or "")
            if not name.startswith(AS_TOOL_PREFIX):
                continue
            found.append(
                LiveEdge(
                    source=str(source),
                    target=by_identity.get(id(_agent_wrapped_by(item)), ""),
                    tool_name=name,
                )
            )
    return tuple(found)


_CHANNEL_READERS = {
    HANDOFF_CHANNEL: _live_handoff_records,
    AS_TOOL_CHANNEL: _live_as_tool_records,
}


def live_edge_records(agents: dict[str, Any], *, channel: str) -> frozenset[LiveEdge]:
    """Every live edge on *channel*, with the label it was found under.

    The audit view: it keeps impostors (``target=""``) and the tool name, which
    is what makes the silent channel's completeness claim checkable by eye. A
    channel with no reader reports nothing, which is what makes an unwired
    channel loud instead of invisible.
    """
    reader = _CHANNEL_READERS.get(channel)
    if reader is None:
        return frozenset()
    return frozenset(reader(agents))


def live_edges(agents: dict[str, Any], *, channel: str) -> frozenset[tuple[str, str]]:
    """Live ``(source, target)`` wiring on *channel*.

    The completeness view, and deliberately narrower than
    :func:`live_edge_records`: a tool whose callee could not be resolved has no
    target, so it is **not** counted as a wired edge. Dropping it here rather
    than guessing a target is what turns a look-alike from a silent pass into a
    shortcoming in :func:`edge_report`.
    """
    return frozenset(
        record.pair()
        for record in live_edge_records(agents, channel=channel)
        if record.target
    )


def edge_report(graph: HandoffGraph, agents: dict[str, Any]) -> dict[str, dict[str, list]]:
    """Per-channel ``{channel: {"extra", "missing", "unattributed"}}`` shortfall.

    ``unattributed`` is the silent channel's own detector: tools carrying
    :data:`AS_TOOL_PREFIX` that resolved to no seat in *agents*. Each entry is a
    ``(source, tool_name)`` pair, so the report names the impostor instead of
    only failing to mention it.
    """
    report: dict[str, dict[str, list]] = {}
    for channel in EDGE_CHANNELS:
        declared = graph.declared_edges(channel=channel)
        records = live_edge_records(agents, channel=channel)
        live = {record.pair() for record in records if record.target}
        report[channel] = {
            "extra": sorted(live - declared),
            "missing": sorted(declared - live),
            "unattributed": sorted(
                (record.source, record.tool_name) for record in records if not record.target
            ),
        }
    return report


def assert_edges_match(graph: HandoffGraph, agents: dict[str, Any]) -> None:
    """Raise AssertionError when live wiring differs from the declared graph.

    Compares **every** channel in :data:`EDGE_CHANNELS`, and names each shortfall
    with its channel, so a declared edge that nothing wired is an error instead
    of an empty comparison that passes. Deliberately driven by the module's own
    channel registry rather than a caller-supplied list: the caller's intent is
    the whole document, and narrowing it here is what made the checker blind.

    A tool wearing :data:`AS_TOOL_PREFIX` with no resolvable callee is refused,
    not accepted. The prefix is this module's reserved vocabulary, so such a tool
    is either somebody else's or was wired against the wrong ``Agent``; either
    way the declared edge it appears to satisfy has not been satisfied, and a
    silent subtask that cannot be traced to a seat is precisely what must not
    pass as one.
    """
    report = edge_report(graph, agents)
    problems = [
        f"{channel}: extra={entry['extra']} missing={entry['missing']} "
        f"unattributed={entry['unattributed']}"
        for channel, entry in report.items()
        if entry["extra"] or entry["missing"] or entry["unattributed"]
    ]
    if problems:
        raise AssertionError(
            f"Peer edge wiring mismatch for {graph.id}: " + "; ".join(problems)
        )


def _render_edge_line(record: LiveEdge) -> str:
    """One edge row, with the label the validator actually compared.

    The silent channel renders as ``src -> dst  [tool: as_tool_dst]`` and the
    announced channel as plain ``src -> dst``: the tool name is what an operator
    has to eyeball when a graph looks right and is not, and printing both
    channels identically is what let a name-only check hide behind it. An
    unattributed silent-channel tool renders its target as ``(no callee)`` — the
    dump has to show the impostor, not tidy it away.
    """
    target = record.target or "(no callee)"
    if record.tool_name:
        return f"  {record.source} -> {target}  [tool: {record.tool_name}]"
    return f"  {record.source} -> {target}"


def format_graph(
    graph: HandoffGraph,
    *,
    live: Mapping[str, Iterable[LiveEdge | tuple[str, str]]] | None = None,
) -> str:
    """Human status dump used by the blueprint and the prove step.

    One labelled section per channel, always present even when empty — an omitted
    section is indistinguishable from a channel that is not there, which is
    exactly the omission this dump exists to show. Pass ``live`` (per channel) to
    report what is wired rather than what was declared: feed it
    :func:`live_edge_records` and the silent channel's rows carry the tool name
    that :func:`assert_edges_match` compares, including any impostor row.
    """
    lines = [
        f"{graph.name} ({graph.id})",
        f"variant: {graph.variant}",
        f"entry: {graph.entry}",
        f"nodes: {', '.join(graph.node_ids())}",
    ]
    for channel in EDGE_CHANNELS:
        if live is None:
            records = [
                LiveEdge(
                    source=src,
                    target=dst,
                    tool_name=tool_name_for(dst) if channel == AS_TOOL_CHANNEL else "",
                )
                for src, dst in graph.declared_edges(channel=channel)
            ]
        else:
            records = [
                item if isinstance(item, LiveEdge) else LiveEdge(*item)
                for item in live.get(channel, ())
            ]
        lines.append(f"{channel} edges (programmatic; API/blueprint only):")
        if records:
            lines.extend(_render_edge_line(record) for record in sorted(records))
        else:
            lines.append("  (none)")
    lines.append(
        "CLI and remote harnesses stay native — they are not edge sources "
        "in this graph."
    )
    if graph.description:
        lines.append(graph.description)
    return "\n".join(lines)


def merge_demo_rosters(
    existing: dict[str, Any] | None,
    rosters: Iterable[dict[str, Any]],
    *,
    overwrite: bool = False,
) -> dict[str, Any]:
    """Additive merge. Only writes demo-* ids; never deletes other rosters."""
    merged = dict(existing or {})
    for roster in rosters:
        if not isinstance(roster, dict):
            raise ValueError("Each roster must be an object.")
        rid = str(roster.get("id") or "").strip()
        if not rid.startswith("demo-"):
            raise ValueError(f"Refusing to seed non-demo roster id {rid!r}.")
        if rid in merged and not overwrite:
            continue
        merged[rid] = roster
    return merged


def load_demo_rosters() -> list[dict[str, Any]]:
    return [load_example_roster(rid) for rid in DEMO_ROSTER_IDS]


def seed_demo_rosters(
    dest: Path,
    *,
    overwrite: bool = False,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Write labeled Demo rosters into a ``team_rosters.json`` path.

    Additive. No secrets. Does not touch ``teams.json`` or ``.env``.
    """
    dest = Path(dest)
    existing: dict[str, Any] = {}
    if dest.is_file() and dest.stat().st_size:
        parsed = json.loads(dest.read_text(encoding="utf-8"))
        if not isinstance(parsed, dict):
            raise ValueError(f"{dest} root must be an object.")
        existing = parsed
    merged = merge_demo_rosters(existing, load_demo_rosters(), overwrite=overwrite)
    if not dry_run:
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(json.dumps(merged, indent=2) + "\n", encoding="utf-8")
    return merged


__all__ = [
    "AS_TOOL_CHANNEL",
    "AS_TOOL_PREFIX",
    "DEMO_ROSTER_IDS",
    "EDGE_CHANNELS",
    "HANDOFF_CHANNEL",
    "MODE_A_MEMBER_NAMES",
    "MODE_B_FUNNY_NAMES",
    "MODE_B_MEMBER_NAMES",
    "HandoffEdge",
    "HandoffGraph",
    "HandoffNode",
    "LiveEdge",
    "PIPELINE_GRAPH_ID",
    "SKEPTIC_LOOP_GRAPH_ID",
    "assert_edges_match",
    "build_agents",
    "edge_report",
    "example_pack_dir",
    "format_graph",
    "graph_to_json",
    "live_edge_records",
    "live_edges",
    "load_demo_rosters",
    "load_example_graph",
    "load_example_roster",
    "load_graph",
    "merge_demo_rosters",
    "normalize_graph",
    "repo_root",
    "seed_demo_rosters",
    "tool_name_for",
]

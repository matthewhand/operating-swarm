"""The silent channel's completeness check reads the callee, not its label.

The two channels are kept apart precisely so a silent subtask cannot be mistaken
for a speaker change. That separation is only worth anything if the validator can
tell a *wired* ``as_tool`` edge from a tool that merely wears the name of one,
and if the operator reading the status dump can see which of the two it is.

The defect this file pins down: the live ``as_tool`` read recovered the callee by
stripping the reserved prefix off ``FunctionTool.name``. Name equality is not
identity, so a caller that attaches a tool to a graph agent *after*
:func:`~swarm.core.handoff_graph.build_agents` could satisfy the
``ba -> engineer`` completeness check with a look-alike and never call
``engineer`` at all. The wiring this module builds was never affected —
``test_as_tool_tool_invokes_the_callee_agent`` proves that by executing a wired
tool — so the hole is exactly the label, and that is what is attacked here.

The attack is built, not simulated: a real ``agents`` ``FunctionTool`` with the
reserved name is attached to a built graph agent, and the check is asked about it
with the same call the blueprint's prove step makes.

Tool names are written out here independently of the module (``as_tool_<seat>``).
Importing the module's own minter would make these tests agree with any prefix it
chose, which is the "asserted a value that still existed on a neighbouring rule"
trap: they would keep passing if the prefix changed.
"""

from __future__ import annotations

import pytest
from agents import Agent, function_tool

from swarm.core.handoff_graph import (
    EDGE_CHANNELS,
    LiveEdge,
    assert_edges_match,
    build_agents,
    edge_report,
    format_graph,
    live_edge_records,
    live_edges,
    normalize_graph,
)

HANDOFF = "handoff"
AS_TOOL = "as_tool"

#: Independent of the module: the reserved tool name this suite says an
#: ``as_tool`` edge to ``<seat>`` is wired under.
AS_TOOL_PREFIX = "as_tool_"


def expected_tool_name(seat: str) -> str:
    return f"{AS_TOOL_PREFIX}{seat}"


def _graph(*edges: tuple[str, str, str], nodes: tuple[str, ...] = ("ba", "engineer")):
    return normalize_graph(
        {
            "id": "probe",
            "name": "Probe",
            "variant": "forced-sequence",
            "entry": nodes[0],
            "nodes": [{"id": n, "name": n.upper(), "kind": "api"} for n in nodes],
            "edges": [{"from": s, "to": t, "channel": c} for s, t, c in edges],
        }
    )


#: One silent edge, ``ba -> engineer``, plus one announced edge to a third seat so
#: the checks have to be channel-explicit and cannot pass by failing wholesale.
GRAPH = _graph(
    ("ba", "engineer", AS_TOOL),
    ("ba", "tester", HANDOFF),
    nodes=("ba", "engineer", "tester"),
)


def _lookalike(seat: str = "engineer"):
    """A foreign tool wearing the reserved name for *seat*, calling nobody.

    Built with the SDK's own decorator so it is a genuine ``FunctionTool`` with a
    genuine closure chain — the only difference from a wired tool is what that
    chain closes over.
    """

    @function_tool(
        name_override=expected_tool_name(seat),
        description_override=f"Consult {seat} on a subtask.",
    )
    async def consult(context, input: str) -> str:  # noqa: ARG001 - SDK-fixed signature
        return f"answered by whoever built this, not by {seat} ({input})"

    return consult


def _sections(text: str) -> dict[str, list[str]]:
    """Parse a dump into ``{section header: [entry lines]}`` on its structure."""
    sections: dict[str, list[str]] = {}
    current = ""
    for line in text.splitlines():
        if not line.strip():
            continue
        if not line.startswith(" "):
            current = line.strip()
            sections.setdefault(current, [])
        elif current:
            sections[current].append(line.strip())
    return sections


def _channel_rows(sections: dict[str, list[str]], channel: str) -> list[str]:
    """Rows of the one block that names *channel* and opens an edge list."""
    headers = [
        header
        for header in sections
        if header.startswith(f"{channel} edges") or header.startswith(f"{channel}: edges")
    ]
    assert len(headers) == 1, (channel, headers)
    return sections[headers[0]]


def _live_dump(graph, agents) -> dict[str, list[str]]:
    return _sections(
        format_graph(
            graph, live={c: live_edge_records(agents, channel=c) for c in EDGE_CHANNELS}
        )
    )


# --------------------------------------------------------------------------
# 1. What the SDK actually leaves on an ``as_tool`` tool.
# --------------------------------------------------------------------------


def test_the_sdk_leaves_no_agent_field_on_an_as_tool_tool():
    """Why this suite walks a closure: the tool has no agent of its own.

    ``Agent.as_tool`` returns a ``FunctionTool``, and that dataclass carries no
    reference to the agent it wraps. Asserted on the SDK's own field list, so if a
    future SDK version adds one this goes red and the walk below can be retired
    for the field it was avoiding.
    """
    agent = Agent(name="engineer", instructions="")
    tool = agent.as_tool(tool_name=expected_tool_name("engineer"), tool_description="d")
    fields = set(type(tool).__dataclass_fields__)
    assert fields == {
        "name",
        "description",
        "params_json_schema",
        "on_invoke_tool",
        "strict_json_schema",
        "is_enabled",
        "tool_input_guardrails",
        "tool_output_guardrails",
    }, sorted(fields)
    # Not merely "no field is called like an agent field": nothing the tool
    # exposes is the agent. Read off the SDK's own dataclass, so a version that
    # starts carrying the callee directly goes red here and the closure walk
    # below can be retired for the field it was avoiding.
    for field in fields:
        assert getattr(tool, field) is not agent, field


def test_the_closure_walk_resolves_the_exact_agent_object_it_was_built_from():
    """The structural handle, checked by identity rather than by resemblance.

    ``Agent.as_tool`` declares its inner coroutine inside the method body, so the
    agent is a free variable reachable from the returned tool's
    ``on_invoke_tool``. Two agents that share a name must not be confused: the
    walk has to return the object ``as_tool`` was called on, and it must say so
    for the impostor's agent just as readily as for the real one's.
    """
    from swarm.core.handoff_graph import _agent_wrapped_by

    engineer = Agent(name="engineer", instructions="")
    decoy = Agent(name="engineer", instructions="")  # same name, different object
    wired = engineer.as_tool(tool_name=expected_tool_name("engineer"), tool_description="d")
    impostor = decoy.as_tool(tool_name=expected_tool_name("engineer"), tool_description="d")
    plain = _lookalike()

    assert _agent_wrapped_by(wired) is engineer
    assert _agent_wrapped_by(impostor) is decoy
    assert _agent_wrapped_by(impostor) is not engineer
    assert _agent_wrapped_by(plain) is None


# --------------------------------------------------------------------------
# 2. The attack: a look-alike name with no callee behind it.
# --------------------------------------------------------------------------


def test_a_lookalike_name_does_not_satisfy_the_as_tool_edge():
    """The attack, constructed and refused.

    ``ba`` really is built with an ``as_tool_engineer`` tool; it is then replaced
    by a foreign tool of the same name. Nothing about the graph changed, and the
    declared edge is still satisfied by any name-based reading — which is the
    defect. So the check has to refuse, and name the impostor while doing it.
    """
    agents = build_agents(GRAPH)
    impostor = _lookalike("engineer")
    assert impostor.name == expected_tool_name("engineer")
    agents["ba"].tools = [impostor]

    with pytest.raises(AssertionError) as excinfo:
        assert_edges_match(GRAPH, agents)
    message = str(excinfo.value)
    # The refusal names the tool, so an operator reading it knows which name to
    # go looking for, and names the channel so it cannot be mistaken for the
    # announced channel's shortfall.
    assert expected_tool_name("engineer") in message
    assert AS_TOOL in message


def test_a_lookalike_is_a_shortcoming_not_a_wired_edge():
    """The report has to show the impostor, not merely fail to mention it.

    Both halves of the same fact: the declared edge is *missing* (nothing wired
    it) and the tool that appears to wire it is *unattributed* (it resolves to no
    seat). Reporting only the missing edge would leave the operator with a
    shortfall and no suspect.
    """
    agents = build_agents(GRAPH)
    agents["ba"].tools = [_lookalike("engineer")]

    assert live_edges(agents, channel=AS_TOOL) == frozenset()
    entry = edge_report(GRAPH, agents)[AS_TOOL]
    assert entry["missing"] == [("ba", "engineer")]
    assert entry["extra"] == []
    assert entry["unattributed"] == [("ba", expected_tool_name("engineer"))]


def test_the_announced_channel_still_validates_while_the_silent_one_is_attacked():
    """A channel-explicit check: one broken channel must not mask the other.

    The reported shortfall is the silent edge alone. If the announced edge
    disappeared into the same bucket, "the graph is broken" would stop telling an
    operator which of the two channels to distrust — which is the confusion this
    whole module is about.
    """
    agents = build_agents(GRAPH)
    agents["ba"].tools = [_lookalike("engineer")]

    report = edge_report(GRAPH, agents)
    assert report[HANDOFF] == {"extra": [], "missing": [], "unattributed": []}
    assert report[AS_TOOL]["missing"] == [("ba", "engineer")]
    assert live_edges(agents, channel=HANDOFF) == frozenset({("ba", "tester")})


def test_a_stale_callee_object_is_not_taken_for_the_seat_of_the_same_name():
    """A tool wired against the wrong ``Agent`` is refused even with the right name.

    The second shape of the same hole: the tool is a real ``as_tool`` product, its
    name is exactly right, and it *does* wrap an agent — just not one this graph
    built. Reading the name would call this correctly wired; reading identity
    cannot.
    """
    agents = build_agents(GRAPH)
    decoy = Agent(name="engineer", instructions="")
    agents["ba"].tools = [
        decoy.as_tool(
            tool_name=expected_tool_name("engineer"),
            tool_description="Consult engineer on a subtask.",
        )
    ]

    entry = edge_report(GRAPH, agents)[AS_TOOL]
    assert entry["missing"] == [("ba", "engineer")]
    assert entry["unattributed"] == [("ba", expected_tool_name("engineer"))]
    with pytest.raises(AssertionError, match=expected_tool_name("engineer")):
        assert_edges_match(GRAPH, agents)


def test_a_reserved_name_on_an_unrelated_seat_is_also_refused():
    """The prefix is this module's vocabulary on every seat, not just the entry.

    An attack aimed at a seat with no silent edges of its own must not slip
    through either; otherwise the detector only holds for the node somebody
    happened to check.
    """
    agents = build_agents(GRAPH)
    agents["engineer"].tools = [_lookalike("tester")]

    entry = edge_report(GRAPH, agents)[AS_TOOL]
    assert entry["unattributed"] == [("engineer", expected_tool_name("tester"))]
    with pytest.raises(AssertionError, match=expected_tool_name("tester")):
        assert_edges_match(GRAPH, agents)


def test_a_tool_outside_the_reserved_namespace_is_left_alone():
    """The detector has to stay narrow, or it fires on ordinary tool wiring.

    A graph agent is a normal ``Agent`` and may carry whatever tools a caller
    wants. Only names under the reserved prefix are this module's business;
    flagging every tool would turn the check into noise an operator learns to
    ignore, which is how a real impostor would get through.
    """
    agents = build_agents(GRAPH)

    @function_tool(name_override="look_the_reports_up")
    async def look_up(query: str) -> str:
        return f"here is {query}"

    agents["ba"].tools = [*agents["ba"].tools, look_up]
    assert_edges_match(GRAPH, agents)
    assert edge_report(GRAPH, agents)[AS_TOOL]["unattributed"] == []


# --------------------------------------------------------------------------
# 3. A genuinely wired edge is resolved by identity, not by the agent's name.
# --------------------------------------------------------------------------


def test_a_wired_edge_is_attributed_to_its_seat():
    agents = build_agents(GRAPH)
    records = live_edge_records(agents, channel=AS_TOOL)
    assert records == frozenset(
        {LiveEdge("ba", "engineer", expected_tool_name("engineer"))}
    )
    assert live_edges(agents, channel=AS_TOOL) == frozenset({("ba", "engineer")})
    assert edge_report(GRAPH, agents)[AS_TOOL]["unattributed"] == []
    assert_edges_match(GRAPH, agents)


def test_attribution_survives_the_callee_being_renamed_after_wiring():
    """Identity, not the agent's ``name``, decides which seat a tool calls.

    ``build_agents`` sets ``Agent(name=<seat id>)``, so a name-based read would
    agree here too — which is why the rename is the assertion: with the seat's own
    name changed out from under it, only an identity-based read still names the
    right seat. Had the read gone back to ``Agent.name`` this would report
    ``renamed`` and flag a healthy graph.
    """
    agents = build_agents(GRAPH)
    agents["engineer"].name = "renamed-after-wiring"

    assert live_edges(agents, channel=AS_TOOL) == frozenset({("ba", "engineer")})
    assert_edges_match(GRAPH, agents)


def test_the_announced_channel_reports_no_tool_name():
    """The two channels must not render the same way in the record set either.

    The announced channel hands over through ``Handoff.agent_name``, so there is no
    tool label to compare. Leaving ``tool_name`` empty is what keeps the dump's
    two sections distinguishable rather than a uniform shape with one field
    filled in.
    """
    agents = build_agents(GRAPH)
    records = live_edge_records(agents, channel=HANDOFF)
    assert records == frozenset({LiveEdge("ba", "tester")})
    assert all(record.tool_name == "" for record in records)


# --------------------------------------------------------------------------
# 4. The dump has to show what was compared.
# --------------------------------------------------------------------------


def test_the_live_dump_names_the_tool_behind_each_silent_edge():
    """The prove step's output has to carry the string the check compared.

    ``as_tool`` rows name their tool; ``handoff`` rows do not, because they have
    none. Compared section-for-section rather than by substring, so an
    ``as_tool`` row that silently lost its label cannot pass.
    """
    agents = build_agents(GRAPH)
    sections = _live_dump(GRAPH, agents)

    assert _channel_rows(sections, AS_TOOL) == [
        f"ba -> engineer  [tool: {expected_tool_name('engineer')}]"
    ]
    assert _channel_rows(sections, HANDOFF) == ["ba -> tester"]


def test_the_live_dump_shows_an_unattributed_tool_by_name():
    """An impostor has to be visible in the dump, not only in the exception.

    The blueprint's status path asserts before it dumps, so the operator meets
    the name there; but the dump is also what gets pasted into a report, and a
    silent edge that renders as a normal one is the thing this whole fix is for.
    """
    agents = build_agents(GRAPH)
    agents["ba"].tools = [_lookalike("engineer")]

    rows = _channel_rows(_live_dump(GRAPH, agents), AS_TOOL)
    assert len(rows) == 1, rows
    row = rows[0]
    assert expected_tool_name("engineer") in row
    # No seat to point at, and the row says so rather than naming the seat the
    # label was minted from.
    assert "(no callee)" in row
    assert "-> engineer" not in row


def test_the_declared_dump_names_the_tool_it_expects_to_be_wired():
    """The declared view carries the label too, so the two views are comparable.

    An operator diffing what is declared against what is live needs the expected
    name in the left column, or the right column's names have nothing to be
    checked against.
    """
    sections = _sections(format_graph(GRAPH))
    assert _channel_rows(sections, AS_TOOL) == [
        f"ba -> engineer  [tool: {expected_tool_name('engineer')}]"
    ]
    assert _channel_rows(sections, HANDOFF) == ["ba -> tester"]


# --------------------------------------------------------------------------
# 5. The rule holds across the shipped pack, on both channels.
# --------------------------------------------------------------------------


def _silent_twin(graph):
    """The shipped seats and topology, with every edge moved to the silent channel.

    No example document in the pack declares an ``as_tool`` edge, so a sweep over
    the pack alone would assert nothing about the silent channel while looking as
    though it did. Re-declaring each shipped graph's edges on the other channel
    exercises the real seat topology through the same builder and dumper.
    """
    return normalize_graph(
        {
            "id": f"{graph.id}-silent",
            "name": graph.name,
            "variant": graph.variant,
            "entry": graph.entry,
            "nodes": [
                {
                    "id": n.id,
                    "name": n.name,
                    "kind": n.kind,
                    "role": n.role,
                    "instructions": n.instructions,
                }
                for n in graph.nodes
            ],
            "edges": [
                {"from": e.source, "to": e.target, "channel": AS_TOOL} for e in graph.edges
            ],
        }
    )


def _every_shipped_graph_and_its_silent_twin():
    """Each shipped graph document, and the same seats on the silent channel."""
    import json

    from swarm.core.handoff_graph import GRAPH_VARIANTS, example_pack_dir

    found = []
    for path in sorted(example_pack_dir().glob("*.json")):
        raw = json.loads(path.read_text(encoding="utf-8"))
        if (raw or {}).get("variant") not in GRAPH_VARIANTS:
            continue  # a roster document, not a graph
        graph = normalize_graph(raw)
        found.append((f"{path.name}:handoff", graph))
        found.append((f"{path.name}:as_tool", _silent_twin(graph)))
    assert found, "example pack holds no graph documents"
    return found


def test_every_live_dump_row_names_the_label_it_was_certified_by():
    """Every certified edge, on every shipped topology, on both channels.

    Silent-channel rows must carry the reserved tool name for the seat they point
    at; announced-channel rows must carry none. The assertion is per row and
    compares the label against the seat **parsed out of the row**, so a row that
    lost its label, or kept one that does not match its own target, cannot pass —
    and the twin graphs keep the silent half from being vacuous.
    """
    silent_rows = 0
    announced_rows = 0
    for name, graph in _every_shipped_graph_and_its_silent_twin():
        agents = build_agents(graph)
        assert_edges_match(graph, agents)
        sections = _live_dump(graph, agents)

        for row in _channel_rows(sections, AS_TOOL):
            if row == "(none)":
                continue
            seat = row.partition("->")[2].partition("  [tool: ")[0].strip()
            label = row.partition("  [tool: ")[2].strip(" ]")
            assert seat, (name, row)
            assert label == expected_tool_name(seat), (name, row)
            silent_rows += 1

        for row in _channel_rows(sections, HANDOFF):
            if row == "(none)":
                continue
            # No label, and no pretending to point at a seat with no callee.
            assert "[tool:" not in row, (name, row)
            assert row.partition("->")[2].strip(), (name, row)
            announced_rows += 1

    assert silent_rows, "no silent-channel rows were certified at all"
    assert announced_rows, "no announced-channel rows were certified at all"

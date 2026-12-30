"""Two channels, one graph document: ``handoff`` and ``as_tool``.

The graph format has always declared two channels (``EDGE_CHANNELS``) and
``normalize_edge`` has always rejected a third, so the document *says* it
supports both. Only the builder and the validator were handoff-only, and the two
were handoff-only in the same way: by reading the document through a
``channel="handoff"`` default. A builder that drops every ``as_tool`` edge and a
checker that cannot see that it dropped them are one defect, because the checker's
notion of "declared intent" was the *same projection* the builder used.

So the property under test here is not "the edges match" — it is **completeness**:
every edge the document declares, on every channel the module knows, must be
visible in the live ``Agent`` objects. A test that builds the truncated graph and
asks the checker about it is the only way to tell those apart, so
:func:`test_checker_fails_when_an_as_tool_edge_is_not_wired` truncates the live
agents on purpose and demands the checker object.

Expectations for the as_tool tool name are written out here independently of the
module (``as_tool_<target>``) rather than imported from it. Importing the
module's own name would make the test agree with any prefix the builder chose,
which is the "asserted a value that still existed on a neighbouring rule" trap in
its purest form — the test would keep passing if the prefix changed.
"""

from __future__ import annotations

import pytest

from swarm.core import handoff_graph as hg
from swarm.core.handoff_graph import (
    EDGE_CHANNELS,
    assert_edges_match,
    build_agents,
    format_graph,
    live_edge_records,
    live_edges,
    normalize_graph,
)

HANDOFF = "handoff"
AS_TOOL = "as_tool"

#: Independent of the module: what this suite says an ``as_tool`` edge to
#: ``<target>`` must be wired under, derived from the edge alone.
AS_TOOL_PREFIX = "as_tool_"


def expected_tool_name(target: str) -> str:
    return f"{AS_TOOL_PREFIX}{target}"


def _graph(*edges: tuple[str, str, str], nodes: tuple[str, ...] = ("ba", "engineer", "tester")):
    """A minimal graph document, built from parsed ``(from, to, channel)`` triples."""
    return normalize_graph(
        {
            "id": "probe",
            "name": "Probe",
            "variant": "forced-sequence",
            "entry": nodes[0],
            "nodes": [
                {
                    "id": n,
                    "name": n.upper(),
                    "kind": "api",
                    "role": "skeptic" if n == "tester" else "default",
                }
                for n in nodes
            ],
            "edges": [{"from": s, "to": t, "channel": c} for s, t, c in edges],
        }
    )


AS_TOOL_ONLY = _graph(("ba", "engineer", AS_TOOL))
MIXED = _graph(
    ("ba", "engineer", HANDOFF),
    ("ba", "tester", AS_TOOL),
)


def _handoff_names(agents, source):
    return {h.agent_name for h in getattr(agents[source], "handoffs", None) or []}


def _tool_names(agents, source):
    return {t.name for t in getattr(agents[source], "tools", None) or []}


# --------------------------------------------------------------------------
# 1. The builder wires both channels, each to its own mechanism.
# --------------------------------------------------------------------------


def test_as_tool_only_graph_builds_a_tool_and_validates():
    graph = AS_TOOL_ONLY
    agents = build_agents(graph)
    assert _tool_names(agents, "ba") == {expected_tool_name("engineer")}
    # An as_tool edge must not leak into the announced channel.
    assert _handoff_names(agents, "ba") == set()
    assert_edges_match(graph, agents)


def test_mixed_graph_wires_each_channel_to_its_own_mechanism():
    agents = build_agents(MIXED)
    assert _handoff_names(agents, "ba") == {"engineer"}
    assert _tool_names(agents, "ba") == {expected_tool_name("tester")}
    # The two channels must not cross: engineer is a handoff target, tester a tool.
    assert "tester" not in _handoff_names(agents, "ba")
    assert "engineer" not in _tool_names(agents, "ba")
    assert_edges_match(MIXED, agents)


def test_as_tool_tool_description_is_derived_from_the_edge():
    agents = build_agents(AS_TOOL_ONLY)
    (tool,) = list(agents["ba"].tools)
    assert tool.name == expected_tool_name("engineer")
    # Derived from the node, not a generic placeholder: the callee's name and the
    # subtask framing both have to be visible to the model choosing to call it.
    assert "ENGINEER" in tool.description
    assert tool.description.strip() != ""


def test_as_tool_tool_invokes_the_callee_agent():
    """Behavioural proof that the wired tool runs the target, not a stand-in.

    Asserting that a tool *exists* would pass for a tool that shells out to
    nothing. Invoking it and inspecting what ``Runner.run`` was handed proves the
    mechanism, and it is the only place the callee identity is observable at all
    — ``FunctionTool`` keeps no reference to the agent it wraps.
    """
    import asyncio

    from agents import Runner
    from agents.items import MessageOutputItem
    from agents.run_context import RunContextWrapper
    from openai.types.responses import ResponseOutputMessage, ResponseOutputText

    agents = build_agents(AS_TOOL_ONLY)
    seen: dict[str, object] = {}

    class _Result:
        final_output = "stub"
        new_items = [
            MessageOutputItem(
                agent=agents["engineer"],
                raw_item=ResponseOutputMessage(
                    id="msg-1",
                    role="assistant",
                    status="completed",
                    type="message",
                    content=[
                        ResponseOutputText(
                            annotations=[], text="the callee's words", type="output_text"
                        )
                    ],
                ),
            )
        ]

    async def fake_run(*args, **kwargs):
        seen["agent"] = kwargs.get("starting_agent", args[0] if args else None)
        seen["input"] = kwargs.get("input", args[1] if len(args) > 1 else None)
        return _Result()

    original = Runner.run
    Runner.run = staticmethod(fake_run)  # type: ignore[method-assign]
    try:
        (tool,) = list(agents["ba"].tools)
        # ``Agent.as_tool`` wraps a one-argument callable, so the SDK's function
        # tool takes a JSON object naming that argument.
        out = asyncio.run(
            tool.on_invoke_tool(
                RunContextWrapper(context=None), '{"input": "please review"}'
            )
        )
    finally:
        Runner.run = original  # type: ignore[method-assign]

    assert seen["agent"] is agents["engineer"]
    assert seen["input"] == "please review"
    # The callee's own words come back to the caller — that is the whole
    # contract of the silent channel, and it is not the caller's own turn.
    assert str(out) == "the callee's words"


def test_tool_name_helper_matches_the_declared_naming_contract():
    assert hg.tool_name_for("engineer") == expected_tool_name("engineer")


# --------------------------------------------------------------------------
# 2. THE blindness proof: the checker must object to a truncated graph.
# --------------------------------------------------------------------------


def test_checker_fails_when_an_as_tool_edge_is_not_wired():
    """Simulate the truncation this checker exists to catch.

    ``build_agents`` is not used to produce the broken state: a builder that
    silently ignores ``as_tool`` produces exactly this, and if the checker derives
    "declared" from the same handoff-only view the builder uses, it reports
    agreement over a graph that was never built.
    """
    graph = AS_TOOL_ONLY
    agents = build_agents(graph)
    for agent in agents.values():
        agent.tools = []  # the drop, reproduced
    with pytest.raises(AssertionError, match=AS_TOOL):
        assert_edges_match(graph, agents)


def test_checker_fails_when_a_handoff_edge_is_not_wired():
    graph = MIXED
    agents = build_agents(graph)
    for agent in agents.values():
        agent.handoffs = []
        agent.tools = []
    with pytest.raises(AssertionError) as excinfo:
        assert_edges_match(graph, agents)
    message = str(excinfo.value)
    # Both unwired channels are named, so one loud failure reports the whole
    # shortfall rather than only the first one found.
    assert HANDOFF in message
    assert AS_TOOL in message


def test_checker_compares_against_the_whole_document_not_one_channel():
    """``declared_edges`` with no channel is the document, all channels.

    If the unfiltered view were still handoff-only, every completeness check
    built on it inherits the blind spot, and the module stays structurally unable
    to notice its own truncation.
    """
    graph = MIXED
    assert graph.declared_edges() == {("ba", "engineer"), ("ba", "tester")}
    assert graph.declared_edges(channel=AS_TOOL) == {("ba", "tester")}
    assert graph.declared_edges(channel=HANDOFF) == {("ba", "engineer")}


def test_live_edges_is_channel_explicit():
    agents = build_agents(MIXED)
    assert live_edges(agents, channel=HANDOFF) == {("ba", "engineer")}
    assert live_edges(agents, channel=AS_TOOL) == {("ba", "tester")}


# --------------------------------------------------------------------------
# 3. A new channel cannot be silently inherited by the handoff-only path.
# --------------------------------------------------------------------------


def test_outgoing_demands_an_explicit_channel():
    graph = MIXED
    with pytest.raises(TypeError):
        graph.outgoing("ba")  # type: ignore[call-arg]
    assert graph.outgoing("ba", channel=HANDOFF) == ("engineer",)
    assert graph.outgoing("ba", channel=AS_TOOL) == ("tester",)


def test_the_builder_refuses_a_channel_it_cannot_wire(monkeypatch):
    """Half a graph is the defect, so the builder declines rather than shipping one.

    This is the general form of the original bug: a channel the wiring code does
    not handle must stop the build, never be absorbed by the handoff path.
    """
    monkeypatch.setattr(hg, "EDGE_CHANNELS", (*EDGE_CHANNELS, "consult"))
    graph = _graph(("ba", "engineer", "consult"))
    with pytest.raises(ValueError, match="consult"):
        build_agents(graph)


def test_an_unwired_new_channel_is_loud_not_inherited(monkeypatch):
    """And if such agents reach the validator anyway, it names the channel.

    Agents built before the channel existed are exactly what a drifting registry
    leaves lying around, and they are what a caller can hand in directly.
    """
    agents = build_agents(_graph(("ba", "engineer", HANDOFF)))
    assert agents["ba"].handoffs != []
    assert agents["ba"].tools == []
    with monkeypatch.context() as patch:
        patch.setattr(hg, "EDGE_CHANNELS", (*EDGE_CHANNELS, "consult"))
        graph = _graph(("ba", "engineer", "consult"))
        with pytest.raises(AssertionError, match="consult"):
            assert_edges_match(graph, agents)


def test_normalize_rejects_a_channel_outside_the_registry():
    with pytest.raises(ValueError, match="channel must be one of"):
        _graph(("ba", "engineer", "shout"))


# --------------------------------------------------------------------------
# 4. The prove step has to be able to show the omission.
# --------------------------------------------------------------------------


def _sections(text: str) -> dict[str, list[str]]:
    """Parse ``format_graph`` output into ``{section header: [entry lines]}``.

    Section headers are the unindented lines; entries are the indented ones.
    Parsed structure, not substring counting, so adding a channel or an entry
    cannot silently satisfy an assertion aimed at another one.
    """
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


def _channel_sections(sections: dict[str, list[str]], channel: str) -> list[str]:
    """Headers that name *channel* and open an edge block, and nothing else."""
    return [
        header
        for header in sections
        if header.startswith(f"{channel} edges")
        or header.startswith(f"{channel}: edges")
    ]


def test_format_graph_prints_both_channels_labelled():
    sections = _sections(format_graph(MIXED))
    handoff_sections = _channel_sections(sections, HANDOFF)
    as_tool_sections = _channel_sections(sections, AS_TOOL)
    assert len(handoff_sections) == 1, list(sections)
    assert len(as_tool_sections) == 1, list(sections)
    assert sections[handoff_sections[0]] == ["ba -> engineer"]
    # The silent channel names the tool it is wired under. Printing both channels
    # as a bare "src -> dst" is what let a name-only completeness check sit in a
    # dump that could not show what it had compared; the announced channel keeps
    # its bare form precisely because it has no tool, so the two cannot be
    # mistaken for each other again.
    assert sections[as_tool_sections[0]] == [
        f"ba -> tester  [tool: {expected_tool_name('tester')}]"
    ]


def test_format_graph_reports_an_empty_channel_rather_than_omitting_it():
    sections = _sections(format_graph(AS_TOOL_ONLY))
    handoff_sections = _channel_sections(sections, HANDOFF)
    as_tool_sections = _channel_sections(sections, AS_TOOL)
    assert len(handoff_sections) == 1, list(sections)
    assert len(as_tool_sections) == 1, list(sections)
    assert sections[handoff_sections[0]] == ["(none)"]
    assert sections[as_tool_sections[0]] == [
        f"ba -> engineer  [tool: {expected_tool_name('engineer')}]"
    ]


def test_format_graph_can_report_live_wiring_per_channel():
    agents = build_agents(MIXED)
    for agent in agents.values():
        agent.tools = []
    sections = _sections(
        format_graph(MIXED, live={HANDOFF: live_edges(agents, channel=HANDOFF)})
    )
    as_tool_sections = _channel_sections(sections, AS_TOOL)
    assert sections[as_tool_sections[0]] == ["(none)"]


def _shipped_graphs():
    """``(filename, graph)`` for every graph document in the example pack.

    The pack also holds roster documents, which are not graphs; they are told
    apart by carrying a known ``variant``, not by filename convention.
    """
    import json

    pack = hg.example_pack_dir()
    found = []
    for path in sorted(pack.glob("*.json")):
        raw = json.loads(path.read_text(encoding="utf-8"))
        if (raw or {}).get("variant") in hg.GRAPH_VARIANTS:
            found.append((path.name, normalize_graph(raw)))
    assert found, "example pack holds no graph documents"
    return found


def test_shipped_example_graphs_survive_channel_explicit_validation():
    """Every graph document in the example pack builds, validates, reports both channels."""
    for name, graph in _shipped_graphs():
        agents = build_agents(graph)
        assert_edges_match(graph, agents)
        sections = _sections(format_graph(graph, live={
            channel: live_edge_records(agents, channel=channel)
            for channel in EDGE_CHANNELS
        }))
        for channel in EDGE_CHANNELS:
            assert _channel_sections(sections, channel), (name, channel)

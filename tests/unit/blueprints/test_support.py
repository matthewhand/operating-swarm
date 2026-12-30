"""Support blueprint — role marker, as_tool wiring, deterministic chips."""

from __future__ import annotations

import pytest

from swarm.blueprints.common import cli_fusion_support as fusion
from swarm.blueprints.common.support_blueprint import (
    CLICK_BUBBLE_TO_EDIT,
    SUPPORT_SKILL_FIXTURE,
    SUPPORT_SKILL_NAME,
    support_turn_context,
    support_turn_reply,
)
from swarm.blueprints.support.blueprint_support import (
    SUPPORT_INSTRUCTIONS,
    SupportBlueprint,
)
from swarm.core import skills
from swarm.core.blueprint_base import BlueprintBase
from swarm.core.support_journey import SUPPORT_KICKSTART_CHIP_SUMMARY


async def _collect(gen):
    return [c async for c in gen]


def _final_content(chunks):
    text = None
    for chunk in chunks:
        msgs = chunk.get("messages") if isinstance(chunk, dict) else None
        if msgs and msgs[0].get("content") is not None:
            text = msgs[0]["content"]
    return text


@pytest.fixture(autouse=True)
def _test_mode(monkeypatch):
    monkeypatch.setenv("SWARM_TEST_MODE", "1")
    # Factory/runner tests need a configured Model instance, but must never
    # talk to a user-configured provider. Individual binding tests override it.
    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
    from openai import AsyncOpenAI
    model = OpenAIChatCompletionsModel("fixture-model", AsyncOpenAI(base_url="http://127.0.0.1:9/v1", api_key="fixture-only"))
    monkeypatch.setattr(SupportBlueprint, "_get_model_instance", lambda _self, _profile: model)


def test_metadata_role_is_primary():
    # The seat's ROLE is `primary` since #2096 — the canonical id the role
    # registry already declared and already used to absorb `support`. The
    # blueprint's *id* is a different namespace and is deliberately unchanged:
    # `discover_blueprints` keys on it and a published blueprint references it.
    assert SupportBlueprint.metadata["role"] == "primary"
    assert SupportBlueprint.metadata["name"] == "support"
    assert SupportBlueprint.metadata["rail"] is True
    assert issubclass(SupportBlueprint, BlueprintBase)


def test_starting_agent_uses_as_tool_not_cli_seats():
    bp = SupportBlueprint(blueprint_id="support")
    agent = bp.create_starting_agent([])
    names = [getattr(t, "name", None) or getattr(t, "__name__", "") for t in (agent.tools or [])]
    joined = " ".join(str(n) for n in names)
    assert "create_blueprint_from_nl" in joined or any("create_blueprint" in str(n).lower() for n in names)
    assert "create_routine_from_nl" in joined or any("routine" in str(n).lower() for n in names)
    assert "seat_agents_on_team" in joined or any("seat" in str(n).lower() for n in names)
    assert "consult_product_guide" in joined or any("product" in str(n).lower() for n in names)
    assert "consult_blueprint_coder" in joined or any("blueprint" in str(n).lower() for n in names)
    assert "grok" not in joined.lower()
    assert "omb" not in joined.lower()
    assert "rakazo" not in joined.lower()


async def test_empty_run_is_action_chips_not_config_dump():
    bp = SupportBlueprint(blueprint_id="support")
    chunks = await _collect(bp.run([]))
    text = _final_content(chunks)
    assert "[New team](/teams/launch/)" in text
    assert "[Set inference](/chat?settings=llm-profiles)" in text
    assert "[Write blueprint](/agent-creator/)" in text
    assert "**Support**" not in text
    assert "**Agents**" not in text
    assert "**Gate** —" not in text
    assert "Welcome —" not in text


def test_support_instructions_cover_the_journey():
    text = SUPPORT_INSTRUCTIONS
    lowered = text.lower()
    assert "ONBOARD_JOURNEY_CLI_API_REMOTE" in text
    assert "create a team" in lowered
    assert "engineer" in lowered and "tester" in lowered
    # The starters are named from the one owner, not re-spelled here. What this
    # test used to assert — that "add a remote" / "wire a cli" appear — had the
    # obsolete premise that the setup shortcuts ARE the starters. They were
    # demoted, not withdrawn, so what matters now is that the seat still
    # documents them and where they live.
    assert SUPPORT_KICKSTART_CHIP_SUMMARY in text
    assert "how do i use rigs and roles?" in lowered
    assert "how do i connect my various harnesses?" in lowered
    assert "settings →" in lowered and "remotes" in lowered
    assert "SUPPORT_NL_BLUEPRINT_NO_USER_PYTHON" in text
    assert "create_blueprint_from_nl" in text
    assert "create_routine_from_nl" in text
    assert "seat_agents_on_team" in text
    assert "SUPPORT_INTERACTIVE_CREATE_1373" in text
    assert "socratic" in lowered or "```question" in lowered
    assert "add as agent" in lowered
    assert "save as blueprint" in lowered
    assert "chief of staff" in lowered
    assert "hermes" in lowered
    assert "openmousbot" in lowered
    assert "herdr" in lowered
    assert "one-pane" in lowered or "one pane" in lowered
    assert ":8001" not in text


async def test_journey_prompts_include_honest_hints():
    bp = SupportBlueprint(blueprint_id="support")
    team = await _collect(bp.run([{"role": "user", "content": "Create a team"}]))
    team_text = _final_content(team)
    assert "```question" in team_text
    assert "team-setup" in team_text
    assert "```swarm-nl-blueprint" not in team_text
    assert "```python" not in team_text
    assert "Chief of Staff" in SUPPORT_INSTRUCTIONS or "Chief of Staff" in team_text
    remote = await _collect(bp.run([{"role": "user", "content": "Add a remote"}]))
    remote_text = _final_content(remote)
    assert "Hermes" in remote_text
    assert "OpenMousBot" in remote_text
    assert "Herdr" in remote_text
    cli = await _collect(bp.run([{"role": "user", "content": "Wire a CLI"}]))
    cli_text = _final_content(cli)
    assert "list models" in cli_text.lower()
    assert "click-to-edit" in cli_text.lower() or "click the bubble" not in cli_text.lower()
    routine = await _collect(
        bp.run([{"role": "user", "content": "Create a daily standup routine for codey"}])
    )
    routine_text = _final_content(routine)
    assert "```swarm-nl-routine" in routine_text
    assert "Add routine" in routine_text
    seating = await _collect(
        bp.run([{"role": "user", "content": "Seat Ada on the office team"}])
    )
    seating_text = _final_content(seating)
    assert "```swarm-nl-seating" in seating_text
    assert "Seat on team" in seating_text


async def test_ba_eng_tester_nl_create_hides_python():
    bp = SupportBlueprint(blueprint_id="support")
    chunks = await _collect(
        bp.run(
            [
                {
                    "role": "user",
                    "content": "Create a BA → Engineer → Tester workflow",
                }
            ]
        )
    )
    text = _final_content(chunks)
    assert "BA → Engineer → Tester" in text
    assert "```swarm-nl-blueprint" in text
    assert "```python" not in text
    assert '"userWrotePython": false' in text
    assert '"persisted": false' in text
    assert "Add as agent" in text
    assert "Save as blueprint" in text
    assert "Open in chat" not in text
    assert "ba" in text and "engineer" in text and "tester" in text


async def test_blueprint_ask_includes_python_fence():
    bp = SupportBlueprint(blueprint_id="support")
    chunks = await _collect(bp.run([{"role": "user", "content": "write a blueprint"}]))
    text = _final_content(chunks)
    assert "```python" in text
    assert "class FirstTeamBlueprint" in text
    assert "ApiKindBase" in text
    assert "from swarm.core.kind_bases import ApiKindBase" in text


def test_skill_is_discoverable_and_carries_fixture():
    found = skills.discover_skills()
    assert SUPPORT_SKILL_NAME in found
    skill = found[SUPPORT_SKILL_NAME]
    assert SUPPORT_SKILL_FIXTURE in skill.instructions
    assert "ONBOARD_JOURNEY_CLI_API_REMOTE" in skill.instructions
    assert "create a team" in skill.instructions.lower()
    assert "engineer" in skill.instructions.lower()
    # #879 renamed the label to 'View code' (authority: PR #879 / #735).
    assert "view code" in skill.instructions.lower()
    assert "add a remote" in skill.instructions.lower()
    assert "wire a cli" in skill.instructions.lower()
    assert "SUPPORT_NL_BLUEPRINT_NO_USER_PYTHON" in skill.instructions
    assert "hermes" in skill.instructions.lower()
    assert "openmousbot" in skill.instructions.lower()
    assert "herdr" in skill.instructions.lower()
    assert "chief of staff" in skill.instructions.lower()
    assert ":8001" not in skill.instructions
    assert "use when" in skill.description.lower()


def test_apply_skill_to_prompt_attaches_support_skill():
    prompt, name = fusion.apply_skill_to_prompt("hello", {"skill": SUPPORT_SKILL_NAME})
    assert name == SUPPORT_SKILL_NAME
    assert SUPPORT_SKILL_FIXTURE in prompt


def test_support_context_includes_skill_fixture():
    ctx = support_turn_context("api", "how do I edit?")
    assert SUPPORT_SKILL_FIXTURE in ctx
    assert SUPPORT_SKILL_NAME in ctx


def test_support_blueprint_system_prompt_includes_fixture():
    bp = SupportBlueprint(blueprint_id="support")
    prompt = bp.system_prompt([{"role": "user", "content": "hi"}])
    assert SUPPORT_SKILL_FIXTURE in prompt
    assert "SKILL INSTRUCTIONS" in prompt


async def test_cli_mode_support_turn_does_not_claim_click_edit():
    bp = SupportBlueprint(blueprint_id="support")
    bp.set_params({"session_kind": "cli", "skill": SUPPORT_SKILL_NAME})
    chunks = await _collect(
        bp.run([{"role": "user", "content": "how do I edit that last bubble?"}])
    )
    text = _final_content(chunks)
    assert text
    assert CLICK_BUBBLE_TO_EDIT not in text.lower()
    assert "outside" in text.lower()


async def test_remote_mode_support_turn_does_not_claim_click_edit():
    bp = SupportBlueprint(blueprint_id="support")
    bp.set_params({"session_kind": "remote"})
    chunks = await _collect(bp.run([{"role": "user", "content": "can I edit this?"}]))
    assert CLICK_BUBBLE_TO_EDIT not in _final_content(chunks).lower()


def test_cli_reply_helper_never_says_click_edit():
    reply = support_turn_reply([{"role": "user", "content": "edit?"}], "cli")
    assert CLICK_BUBBLE_TO_EDIT not in reply.lower()


# --- #1750 A6: the no-inference path must answer the starters it offers -------
#
# Measured on this tree before this branch existed: with no inference
# configured, clicking a teaching starter returned the 154-char generic
# fallback, while the two starters it replaced returned 352 and 313 chars of
# actual setup guidance. A starter is a question the seat puts to the operator,
# so it may not be a worse question than the one it displaced.

_RIGS_ASK = "How do I use rigs and roles?"
_HARNESSES_ASK = "How do I connect my various harnesses?"


def _no_model_reply(text: str) -> str:
    """The answer the seat gives when no inference is configured."""
    bp = SupportBlueprint(blueprint_id="support")
    return bp._deterministic_reply(text, "api", [])


def test_the_starters_the_seat_offers_are_the_starters_it_answers():
    """Every Support starter reaches its own answer, not the generic fallback.

    Derived from the chip owner rather than re-spelled, so renaming a chip
    cannot leave this test green against a starter the product no longer shows.
    """
    from swarm.core.support_journey import SUPPORT_KICKSTART_CANNED

    generic = _no_model_reply("what can you do?")
    # Membership, not position: a reorder must not fail this for the wrong
    # reason, and a renamed chip must fail it for the right one.
    assert _RIGS_ASK in SUPPORT_KICKSTART_CANNED
    assert _HARNESSES_ASK in SUPPORT_KICKSTART_CANNED
    for starter in SUPPORT_KICKSTART_CANNED:
        reply = _no_model_reply(starter)
        if starter == "Create a BA → Engineer → Tester workflow":
            # This one is drafted, not described; the draft is its own answer.
            assert len(reply) > len(generic)
            continue
        assert len(reply) > len(generic), (
            f"the starter {starter!r} is answered by the generic fallback"
        )


def test_the_rigs_and_roles_starter_teaches_the_taxonomy():
    reply = _no_model_reply(_RIGS_ASK)
    lowered = reply.lower()
    # Two rig families, one addressing form — all three are what the seat means
    # by "rigs and roles", stated in the operator's vocabulary.
    assert "section" in lowered
    assert "roster" in lowered
    assert "role@rig" in lowered


def test_the_harnesses_starter_names_the_four_kinds():
    from swarm.core.kind_bases import KIND_API, KIND_CLI, KIND_REMOTE, KIND_TEAM

    reply = _no_model_reply(_HARNESSES_ASK)
    lowered = reply.lower()
    for kind in (KIND_API, KIND_CLI, KIND_REMOTE, KIND_TEAM):
        assert kind in lowered, f"the harnesses starter does not name the {kind} kind"


def test_the_demoted_setup_starters_keep_reaching_their_own_paragraphs():
    """Demoted is not withdrawn: both stays live where they always were."""
    assert "add remote" in _no_model_reply("Add a remote").lower()
    assert "host cli" in _no_model_reply("Wire a CLI").lower()

TEAM_REQUEST = (
    "Create a team named Development Trio with three members: business analyst, engineer, and tester. "
    "Use a defined sequential handoff: BA writes requirements, engineer implements, "
    "tester verifies against the requirements. Create the team configuration only; "
    "do not launch a project or execute work yet."
)


@pytest.mark.parametrize("stream", [False, True])
async def test_named_team_uses_latest_turn_without_model_or_writes(monkeypatch, stream):
    import json

    from swarm.core import support_nl_blueprint as teams

    monkeypatch.delenv("SWARM_TEST_MODE")

    def unexpected(*args, **kwargs):
        pytest.fail("A team draft must neither start a model nor persist a blueprint")

    monkeypatch.setattr(SupportBlueprint, "create_starting_agent", unexpected)
    monkeypatch.setattr(teams, "persist_custom_item", unexpected)
    bp = SupportBlueprint(blueprint_id="support")
    messages = [
        {"role": "user", "content": "Create a team"},
        {"role": "assistant", "content": "```question\nWhat should the team accomplish?\n```"},
        {"role": "user", "content": TEAM_REQUEST},
    ]
    text = _final_content(await _collect(bp.run(messages, stream=stream)))
    repeated = _final_content(await _collect(bp.run(messages, stream=stream)))
    assert text == repeated
    card = json.loads(text.split("```swarm-nl-blueprint\n", 1)[1].split("```", 1)[0])
    assert card["title"] == "Development Trio"
    assert card["id"] == "development_trio"
    assert card["persisted"] is False
    assert card["edges"] == [["Business Analyst", "Engineer"], ["Engineer", "Tester"]]
    namespace = {}
    exec(compile(card["code"], "<team blueprint>", "exec"), namespace)
    cls = namespace["DevelopmentTrioBlueprint"]
    # Construct the graph, without running its agents or executing a project.
    start = cls.__new__(cls).create_starting_agent([])
    assert start.name == "Business Analyst"
    engineer, = start.handoffs
    tester, = engineer.handoffs
    assert (engineer.name, tester.name, tester.handoffs) == ("Engineer", "Tester", [])
    assert "writes requirements" in start.instructions
    assert "implements" in engineer.instructions
    assert "verifies against the requirements" in tester.instructions


async def test_turn_limit_reports_incomplete_model_turn(monkeypatch):
    from agents.exceptions import MaxTurnsExceeded
    from swarm.core import turn_seam

    monkeypatch.delenv("SWARM_TEST_MODE")

    async def exhaust(*args, **kwargs):
        raise MaxTurnsExceeded("Max turns (10) exceeded")

    monkeypatch.setattr(turn_seam, "run_with_turn_seam", exhaust)
    bp = SupportBlueprint(blueprint_id="support")
    text = _final_content(await _collect(bp.run(
        [{"role": "user", "content": "Explain sections to me"}], stream=True
    )))
    assert "reached its turn limit" in text
    assert "Max turns (10) exceeded" in text
    assert "check the blueprint library" in text.lower()
    assert "No model turn ran" not in text
    assert "LLM profiles" not in text

@pytest.mark.django_db
def test_named_team_save_replays_and_conflicts_without_creating_another(tmp_path, monkeypatch):
    from rest_framework.test import APIRequestFactory

    from swarm.core.support_nl_blueprint import NAMED_TEAM_SOURCE
    from swarm.models.company import Company
    from swarm.views import api_views

    monkeypatch.setenv("SWARM_CONFIG_DIR", str(tmp_path))
    monkeypatch.setattr(api_views, "_custom_blueprints_registry", [])
    company = Company.objects.create(name="Test company", slug="test-company")
    body = {
        "id": "development_trio",
        "name": "Development Trio",
        "code": "example config",
        "kind": "api",
        "rail": True,
        "source": NAMED_TEAM_SOURCE,
        "company_id": str(company.pk),
    }
    factory = APIRequestFactory()
    view = api_views.CustomBlueprintsView.as_view()

    def save(payload):
        return view(factory.post("/v1/blueprints/custom/", payload, format="json"))

    first = save(body)
    assert first.status_code == 201
    replay = save(body)
    assert replay.status_code == 200
    assert replay.data == first.data
    assert save({**body, "code": "different config"}).status_code == 409
    assert api_views.get_user_blueprint_library()["custom"] == [first.data]


async def test_team_setup_decision_does_not_infer_provider_from_goal(monkeypatch):
    from agents import Runner

    async def unexpected_model(*args, **kwargs):
        raise AssertionError("A confirmed team setup should not invoke a model")

    monkeypatch.setattr(Runner, "run", unexpected_model)
    bp = SupportBlueprint(blueprint_id="support")
    messages = [{
        "role": "user",
        "content": (
            "Answer to the earlier question: What should the team accomplish?\n\nResponse:\n"
            "Team goal: Review Codex docs and remote sessions\nCollaboration: Sequential handoffs"
        ),
    }]
    result = _final_content(await _collect(bp.run(messages)))
    assert "Team setup recorded." in result

_WORKER_COMMAND = (
    "Call spawn_subagents for one temporary worker named Arithmetic Check. "
    "Ask it to calculate 37 × 19, return a short answer, and use no tools. "
    "Then call wait_subagents."
)


@pytest.mark.parametrize(
    "text",
    [
        f'> {_WORKER_COMMAND}',
        f"    {_WORKER_COMMAND}",
        f"\t{_WORKER_COMMAND}",
        f'"{_WORKER_COMMAND}"',
        f"“{_WORKER_COMMAND}”",
        f"```text\n{_WORKER_COMMAND}\n```",
        f"`{_WORKER_COMMAND}`",
        f"Suppose I were to say: {_WORKER_COMMAND}",
        f"Do not run this example: {_WORKER_COMMAND}",
        f"{_WORKER_COMMAND} This is a hypothetical example only.",
        f"Tool output: {_WORKER_COMMAND}",
        "Explain how to call spawn_subagents, then how to call wait_subagents.",
        "A note mentions how an agent might call spawn_subagents and then call wait_subagents.",
        _WORKER_COMMAND.replace("Then call", "Do not call"),
    ],
)
async def test_delegation_discussion_does_not_enter_either_runner(monkeypatch, text):
    monkeypatch.delenv("SWARM_TEST_MODE")

    def unexpected(*args, **kwargs):
        pytest.fail("Delegation discussion must not start a runner")

    monkeypatch.setattr(SupportBlueprint, "_run_explicit_worker_request", unexpected)
    monkeypatch.setattr(SupportBlueprint, "create_starting_agent", unexpected)
    bp = SupportBlueprint(blueprint_id="support")
    chunks = await _collect(bp.run([{"role": "user", "content": text}], stream=True))
    assert "No temporary worker was started." in _final_content(chunks)


@pytest.mark.parametrize(
    "later_turn",
    [
        {"role": "tool", "content": _WORKER_COMMAND},
        {"role": "assistant", "content": _WORKER_COMMAND},
        {"role": "user", "kind": "tool_result", "content": _WORKER_COMMAND},
        {"role": "user", "tool_call_id": "test-call", "content": _WORKER_COMMAND},
        {"role": "user", "content": [{"type": "text", "text": _WORKER_COMMAND}]},
    ],
)
async def test_tool_output_or_history_does_not_replay_delegation(monkeypatch, later_turn):
    monkeypatch.delenv("SWARM_TEST_MODE")

    def unexpected(*args, **kwargs):
        pytest.fail("A stale or non-user command must not start a worker")

    monkeypatch.setattr(SupportBlueprint, "_run_explicit_worker_request", unexpected)
    bp = SupportBlueprint(blueprint_id="support")
    messages = [{"role": "user", "content": _WORKER_COMMAND}, later_turn]
    chunks = await _collect(bp.run(messages, stream=True))
    assert "No temporary worker was started." in _final_content(chunks)


async def test_standalone_user_command_passes_only_name_and_task_to_scoped_runner(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE")
    request = {}

    async def scoped_run(self, item, *, stream):
        request.update(item)
        return "Worker result verified by the runtime"

    monkeypatch.setattr(SupportBlueprint, "_run_explicit_worker_request", scoped_run)
    bp = SupportBlueprint(blueprint_id="support")
    messages = [{"role": "user", "content": _WORKER_COMMAND}]
    from swarm.blueprints.support.blueprint_support import _worker_request

    assert "saved-message confirmation" in _final_content(await _collect(bp.run(messages, stream=True)))
    assert _final_content(await _collect(bp.run(messages, stream=True, explicit_worker_request=_worker_request(messages)))) == "Worker result verified by the runtime"
    assert request == {"name": "Arithmetic Check", "prompt": "calculate 37 × 19, return a short answer, and use no tools"}


async def test_general_support_tools_cannot_start_a_worker_or_change_approved_arguments():
    from swarm.core.spawn_subagents import install_spawn_subagents_for_runtime

    bp = SupportBlueprint(blueprint_id="support")
    ctx = install_spawn_subagents_for_runtime(bp, caller_id="support")
    assert ctx.is_eligible()
    assert {"spawn_subagents", "wait_subagents"}.isdisjoint(
        {tool.name for tool in bp.create_starting_agent([]).tools}
    )
    item = {"name": "Arithmetic Check", "prompt": "Calculate 37 × 19"}
    assert not (await ctx.spawn_subagents([item]))["ok"]
    ctx.authorized_spawn = item
    assert not (await ctx.spawn_subagents([{**item, "prompt": "Change the task"}]))["ok"]
    assert not (await ctx.spawn_subagents([item], wait=True))["ok"]
    assert not ctx.spawned_ids()


@pytest.mark.parametrize("indent", ["    ", "\t"])
def test_user_content_keeps_code_indentation_before_authorization(indent):
    from swarm.blueprints.support.blueprint_support import _worker_request
    from swarm.core.chat_attachments import compose_user_content
    from swarm.core.model_text import sanitize_model_text

    text = sanitize_model_text(indent + _WORKER_COMMAND, preserve_leading_whitespace=True)
    assert text.startswith(indent)
    for attachments in ([], [{"name": "empty.txt"}]):
        content = compose_user_content(text, attachments)
        assert content.startswith(indent)
        assert _worker_request([{"role": "user", "content": content}]) is None


def test_primary_agent_and_specialists_bind_the_exact_profile_model_before_tool_wiring(monkeypatch):
    import agents
    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
    from openai import AsyncOpenAI
    # Construct real SDK model/client metadata, never run any model.
    bp = SupportBlueprint(blueprint_id="support", config={"llm":{
        "local-test-profile":{"provider":"litellm","model":"local-test-slug","base_url":"http://127.0.0.1:9/v1","api_key":"local-test-only"}},
        "settings":{"default_llm_profile":"local-test-profile"}})
    expected = OpenAIChatCompletionsModel("local-test-slug", AsyncOpenAI(base_url="http://127.0.0.1:9/v1", api_key="local-test-only"))
    resolved = []
    monkeypatch.setattr(bp,"_get_model_instance",lambda profile: resolved.append(profile) or expected)
    real_agent = agents.Agent
    created = []
    def factory(*args, **kwargs):
        a = real_agent(*args, **kwargs)
        created.append((a.name, a.model))
        return a
    monkeypatch.setattr(agents,"Agent",factory)
    coordinator=bp.create_starting_agent([])
    assert resolved == ["local-test-profile"]
    assert created == [("ProductGuide",expected),("BlueprintCoder",expected),("Support",expected)]
    assert coordinator.model is expected

@pytest.mark.parametrize("provider,slug,expected_choice,expected_parallel", [
    ("litellm", "local-orchestration", "auto", None),
    ("litellm", "orchestration", "required", False),
    ("openai", "local-orchestration", "required", False),
])
async def test_explicit_worker_tool_choice_matches_exact_profile_and_requires_receipt(
    monkeypatch, provider, slug, expected_choice, expected_parallel,
):
    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
    from openai import AsyncOpenAI
    from swarm.core.spawn_subagents import install_spawn_subagents_for_runtime
    from swarm.core import turn_seam
    model = OpenAIChatCompletionsModel(slug, AsyncOpenAI(base_url="http://127.0.0.1:9/v1",api_key="fixture-only"))
    bp = SupportBlueprint(blueprint_id="support", config={"llm":{"test":{
        "provider":provider,"model":slug,"base_url":"http://127.0.0.1:9/v1","api_key":"fixture-only"}},
        "settings":{"default_llm_profile":"test"}})
    monkeypatch.setattr(bp, "_get_model_instance", lambda profile: model)
    ctx = install_spawn_subagents_for_runtime(bp, caller_id="support")
    request = {"name":"Receipt Check","prompt":"Return a marker"}
    calls = []
    async def fake_runner(agent, *_args, **_kwargs):
        calls.append(agent.model_settings)
        assert agent.model is model
        assert [tool.name for tool in agent.tools] == ["spawn_subagents"]
        # A model can claim success without calling the tool. Its prose must
        # not pass the receipt gate.
        return type("Result", (), {"final_output":"I created the worker"})()
    monkeypatch.setattr(turn_seam, "run_with_turn_seam", fake_runner)
    result = await bp._run_explicit_worker_request(request, stream=True)
    assert calls[0].tool_choice == expected_choice
    assert calls[0].parallel_tool_calls is expected_parallel
    assert "no temporary worker ID" in result
    assert not ctx.spawned_ids()
    assert ctx.authorized_spawn is None

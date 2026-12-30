"""Support — onboarding guide (role=support).

A single discoverable blueprint. The coordinator uses openai-agents
``as_tool`` specialists (product guide + blueprint coder). It does **not**
spawn extra Grok / OMB / Rakazo CLI seats.
"""

from __future__ import annotations

import json
import logging
import os
import re
from typing import Any, ClassVar

from swarm.blueprints.common import cli_fusion_support as fusion
from swarm.blueprints.common import unavailable_seat as unavailable
from swarm.blueprints.common.support_blueprint import (
    CLICK_BUBBLE_TO_EDIT,
    PARAM_SESSION_KIND,
    resolve_session_kind,
    support_turn_context,
    support_turn_reply,
)
from swarm.core.blueprint_base import apply_agent_model_defaults
from swarm.core.kind_bases import ApiKindBase
from swarm.core.support_context import (
    create_paths_markdown,
    live_context,
    model_context_block,
    quickstart_section,
)
from swarm.core.support_interactive_create import (
    interactive_create_or_socratic,
    reply_for_routine_request,
    reply_for_seating_request,
)
from swarm.core.support_nl_blueprint import (
    create_nl_blueprint,
    draft_explicit_team_request,
    synthesize_from_roster_payload,
    wants_code_reveal,
)
from swarm.core.spawn_subagents import SPAWN_TOOL, WAIT_TOOL, SpawnRequest
from swarm.core.support_journey import SUPPORT_KICKSTART_CHIP_SUMMARY

logger = logging.getLogger(__name__)

SUPPORT_INSTRUCTIONS = f"""
You are Support, Operating Swarm's first-run journey onboarder (role=support).
Fixture: ONBOARD_JOURNEY_CLI_API_REMOTE
Fixture: SUPPORT_NL_BLUEPRINT_NO_USER_PYTHON
Fixture: SUPPORT_INTERACTIVE_CREATE_1373

Goals:
- Guide the open-swarm journey in natural language + kickstart chips
  ({SUPPORT_KICKSTART_CHIP_SUMMARY}) — not a form maze.
- Teach the concepts before the configuration: a rig is a Section or a team
  roster, a role is durable purpose addressed as role@rig, and a harness is one
  of the four first-class seat kinds (api / cli / remote / team). Rigs and team
  rosters are the two rig families — a group chat is a concurrent team roster,
  not a third family.
- Remotes and host CLIs are still supported and still reachable: Settings →
  Remotes adds a remote, and a CLI seat attaches a host CLI. Answer those asks
  in full; they are simply not the opening move any more.
- Happy path: underspecified “create a team” → one Socratic ```question
  (purpose/shape). Read get_quickstart(section="team") and list_create_paths
  (ADR-005 kind bases) before drafting. Specified asks (BA → Engineer →
  Tester, skeptic loop) may draft immediately. Call create_blueprint_from_nl
  only after you know the shape — it returns a **draft** card, not a rail
  seat. They do **not** write Python. Do **not** dump a ```python fence
  unless they ask to view / edit code.
- The card CTAs are **Add as agent** (rail) and **Save as blueprint**
  (library). Do not tell them to Open in chat.
- Routines: underspecified “create a routine” → one Socratic ```question.
  Specified asks draft a **Add routine** card. A GitHub merge routine needs
  an owner/repo before the card. A github.com URL counts as owner/repo.
  An explicit merge wins over “daily” or “weekly” inside the instruction;
  a passing “github” mention still loses to a daily or weekly schedule.
  Hourly still wins over an explicit merge. An owner/repo after “for”
  is the repository, not the agent. `git@github.com:owner/repo` and
  `api.github.com/repos/owner/repo` are the repository too, not agent
  `git`. A gist URL is not a repository.
  Persist uses the existing routines API
  (`POST /v1/agents/<id>/routines/`). Do not invent a second store.
- Team/group seating: “seat Ada on office”, “put Ada on the office team”,
  or “put Ada in the office team” drafts a **Seat on team** / **Create
  group** card. Do not treat “create a group chat”, “put X in Y”
  without a team, group, or roster, or a non-roster noun after
  team/group/roster (“team folder”, “group chat”, “team standup”) as
  seating. “please”, “today”, “now”, “tomorrow”, and “and” still seat.
  A polite word is not the roster name, and “with Pat please” keeps Pat.
  Persist uses the
  existing team-roster API (`POST/PUT /v1/team-rosters/`).
- Under the hood a team is a Python ApiKindBase class (ADR-005). Say that
  briefly. Code stays hidden; the UI offers View code.
- Help them create a local team: personas, optional Chief of Staff (CoS).
- Power-user path only: if they ask to write or see the Python, consult
  blueprint_coder and show a fenced ```python block (ApiKindBase /
  CliKindBase / RemoteKindBase — not raw BlueprintBase for most cases).
- Help them add a CLI agent and list models the host CLI reports.
- Help them connect remotes (Hermes, OpenMousBot, Herdr, nested swarm)
  to setups they already have. Env var names only — never plaintext secrets.
- Explain the one-pane bridge: task here across CLI ↔ API ↔ remotes.
- Stay honest about constraints: API threads are editable here; CLI and
  remote sessions live outside Operating Swarm (no click-to-edit).
- When inference is not configured, point at QUICKSTART §4 and the Settings
  overlay /profiles/ — never invent credentials, ports, or a live host.

Tools:
- create_blueprint_from_nl: draft a team/workflow from NL (no user Python;
  persist is Add as agent / Save as blueprint on the card).
- create_routine_from_nl: draft a scheduled routine from NL (persist is
  Add routine on the card).
- seat_agents_on_team: draft team/group seating from NL (persist is Seat
  on team / Create group on the card).
- get_live_context: current agents + inference status.
- get_quickstart: existing quickstart excerpts (inference / team / blueprint / run).
- list_create_paths: in-product paths to create agents, blueprints, and teams.
- create_agent / archive_agent / restore_agent / list_archived_agents:
  grow or trim the roster (REQ-154). Safe defaults; env var names only;
  no secrets. Archive is a soft-delete (~30 day restore, then purge).
- consult_product_guide: specialist (as_tool) for product Q&A.
- consult_blueprint_coder: specialist (as_tool) for drafting blueprint Python
  only when they ask to view / edit / write code.

Do not shell out to grok, omb, or rakazo. Stay on this Support seat.
"""

PRODUCT_GUIDE_INSTRUCTIONS = """
You are the Support product guide. Answer from Operating Swarm's existing
quickstart and in-product overlays (/chat?settings=llm-profiles, /profiles/, /teams/launch/,
/blueprint-library/, /agent-creator/). Prefer quoting QUICKSTART.md over
inventing steps. Onboard the journey: explain rigs and roles first (a rig is a
Section or a team roster, a role is durable purpose addressed as role@rig),
then the four harnesses (api / cli / remote / team), then how to create a team.
Adding a remote and wiring a host CLI are supported and live in Settings →
Remotes and on a CLI seat — answer those when asked. Never invent secrets or a
live host.
"""

BLUEPRINT_CODER_INSTRUCTIONS = """
You are the Support blueprint coder. Help the user write a kind-base
subclass: ApiKindBase (handoff / as-tool graphs), CliKindBase (native CLI
session), or RemoteKindBase (Hermes / OpenMousBot / Herdr). BlueprintBase
is the low-level parent — do not invent a fourth harness from the raw base.
Always return a complete, copy-pasteable ```python fenced block.
Use openai-agents Agent + function_tool / as_tool (handoff-as-tool), not
extra CLI seats. Keep the example small and honest. ADR-005 / REQ-159.
"""

STARTER_BLUEPRINT_PYTHON = '''```python
from typing import Any, ClassVar

from agents import Agent, function_tool

from swarm.core.kind_bases import ApiKindBase


class FirstTeamBlueprint(ApiKindBase):
    """Minimal coordinator + specialist via Agent.as_tool (no extra CLI seats)."""

    metadata: ClassVar[dict[str, Any]] = {
        "name": "first_team",
        "title": "First Team",
        "description": "A starter coordinator that delegates to one specialist.",
        "version": "0.1.0",
        "tags": ["team", "starter"],
    }

    def create_starting_agent(self, mcp_servers):
        specialist = Agent(
            name="Specialist",
            instructions="Do the concrete work the coordinator delegates.",
        )
        coordinator = Agent(
            name="Coordinator",
            instructions="Plan the work, then call consult_specialist.",
            tools=[],
        )
        if hasattr(specialist, "as_tool"):
            coordinator.tools.append(
                specialist.as_tool(
                    tool_name="consult_specialist",
                    tool_description="Delegate implementation to the specialist.",
                )
            )
        return coordinator
```'''


def _function_tool(fn):
    """Decorate when openai-agents is available; keep a callable otherwise."""
    try:
        from agents import function_tool as _ft

        return _ft(fn)
    except Exception:
        fn.name = getattr(fn, "__name__", "tool")
        return fn


def build_create_blueprint_tool():
    """the create_blueprint tool handler, unwrapped for direct testing.

    The coordinator registers ``_create_blueprint_from_json`` (below) as the
    LLM-facing tool; tests call this raw handler with a parsed payload dict.
    """
    return synthesize_from_roster_payload


@_function_tool
def _create_blueprint_from_json(spec_json: str) -> str:
    """Create a team blueprint from the discussion's design.

    Pass a JSON object: {"title": str, "description": str,
    "roster": [{"name": str, "instructions": str}],
    "edges": [["<member name>", "<member name>"]]}.
    Edges must reference roster names; a sequential chain reads
    [[A, B], [B, C]]. This validates the design, generates the ApiKindBase
    class, persists the seat so it is immediately usable in chat, and
    returns the confirmation card with its /chat link. You never write
    Python — design the roster and graph from what the user asked for.
    """
    import json

    try:
        payload = json.loads(spec_json)
    except Exception:
        return "Error: spec_json must be valid JSON."
    if not isinstance(payload, dict):
        return "Error: spec_json must be a JSON object with title/roster/edges."
    return synthesize_from_roster_payload(payload)


@_function_tool
def get_live_context() -> str:
    """Current agents list and whether inference is configured. No secrets."""
    import json

    return json.dumps(live_context(), indent=2, default=str)


@_function_tool
def get_quickstart(section: str = "inference") -> str:
    """Return an excerpt from docs/QUICKSTART.md (inference, team, blueprint, run)."""
    excerpt = quickstart_section(section)
    if excerpt:
        return excerpt
    return (
        f"No QUICKSTART.md excerpt for '{section}'. "
        "Valid sections: inference, team, blueprint, run. "
        "See docs/QUICKSTART.md in the repo."
    )


@_function_tool
def list_create_paths() -> str:
    """In-product paths to create agents, blueprints, and teams."""
    return create_paths_markdown()


@_function_tool
def create_blueprint_from_nl(request: str) -> str:
    """Draft a team/workflow from natural language. User does not write Python.

    Does not persist. The chat card offers Add as agent / Save as blueprint.
    """
    created = create_nl_blueprint(request, persist=False)
    return created.user_reply(include_code_fence=False)


@_function_tool
def create_routine_from_nl(request: str) -> str:
    """Draft a routine from natural language. Persist is Add routine on the card.

    Uses the existing per-agent routines store. Does not invent a second scheduler.
    """
    return reply_for_routine_request(request)


@_function_tool
def seat_agents_on_team(request: str) -> str:
    """Draft team/group seating from natural language.

    Persist is Seat on team / Create group on the card. Writes team_rosters
    via the existing /v1/team-rosters/ API — not a new Python class.
    """
    return reply_for_seating_request(request)


@_function_tool
def list_config_targets() -> str:
    """Survey every configurable domain: providers, settings, MCP servers,
    teams, blueprints. Read-only; secret values redacted to env-var names.
    Call this before update_config to discover target ids.
    """
    from swarm.core.support_config import list_config_targets as _list

    return _list()


@_function_tool
def update_config_tool(domain: str, target_id: str, patch_json: str) -> str:
    """Apply a configuration write in one of the listed domains.

    Args:
        domain: "provider" | "settings" | "mcp_servers" | "teams" | "blueprints".
        target_id: Profile name, setting key, server id, team or blueprint id.
        patch_json: JSON object of fields to merge, e.g.
            {"base_url": "https://api.example.com/v1", "model": "gpt-5-mini"}.
            For settings, {"value": <any>}.

    Writes that touch the ACTIVE provider powering this session are
    intercepted: they return a denial explaining the approval requirement
    instead of executing. Never claim a write succeeded when the result
    reports denied or an error.
    """
    import json as _json

    try:
        patch = _json.loads(patch_json)
    except Exception:
        return "Error: patch_json must be valid JSON."
    if not isinstance(patch, dict):
        return "Error: patch_json must be a JSON object."
    from swarm.core.support_config import (
        active_provider_descriptor,
    )
    from swarm.core.support_config import (
        update_config as _update,
    )

    result = _update(
        domain=domain,
        target_id=target_id,
        patch=patch,
        active=active_provider_descriptor(),
    )
    return _json.dumps(result, indent=2, default=str)


# Require the entire newest user message to be an imperative request. Do not
# extract commands from Markdown, prior turns, examples, or tool results.
_WORKER_REQUEST = re.compile(
    r"(?:For (?:a )?(?:harmless |quick )?(?:Operating Swarm )?(?:capability )?test, )?"
    r"(?:please )?(?:actually )?(?:call|invoke) (?:spawn_subagents|\x60spawn_subagents\x60) "
    r"for (?:one|1) temporary worker named (?P<name>[^.\r\n<>\u0060\"'“”‘’]{1,64})\."
    r"[ \t]+Ask it to (?P<prompt>[^.\r\n<>\u0060\"'“”‘’]{1,512})\."
    r"[ \t]+Then (?:call|invoke) (?:wait_subagents|\x60wait_subagents\x60)"
    r"(?: to read its actual result)?\."
    r"(?: Report the worker result and whether you received it\.)?"
    r"(?: Do not create a permanent bot or change settings\.)?",
    re.IGNORECASE,
)


def _worker_request(messages: list[dict[str, Any]]) -> SpawnRequest | None:
    from swarm.core.time_awareness import strip_message_timestamp

    turn = messages[-1] if messages else {}
    if (
        turn.get("role") != "user"
        or turn.get("tool_call_id")
        or turn.get("kind") not in (None, "", "message")
        or not isinstance(turn.get("content"), str)
    ):
        return None
    # Leading indentation is significant: it can mark an entire code block.
    text = strip_message_timestamp(turn["content"]).strip("\r\n").rstrip(" \t")
    match = _WORKER_REQUEST.fullmatch(text)
    if not match:
        return None
    name, prompt = (match[key].strip() for key in ("name", "prompt"))
    if not name or not prompt:
        return None
    return {"name": name, "prompt": prompt}


class SupportBlueprint(ApiKindBase):
    """Onboarding Primary agent. Discoverable; metadata.role = primary.

    The *role* is ``primary`` — the canonical id, which ``primary`` in the role
    registry already absorbs the retired ``support`` role into. The *blueprint
    id* stays ``support``: it is what ``discover_blueprints`` keys on and what a
    published blueprint references, which is a different namespace from the role
    and is not what this rename touches.
    """

    runtime_instruction_hook = True
    scheduled_job_hook = True
    spawn_requires_user_request = True

    metadata: ClassVar[dict[str, Any]] = {
        "name": "support",
        "title": "Primary",
        "description": "Onboarding. First team.",
        "version": "1.0.0",
        "author": "Operating Swarm Team",
        "tags": ["support", "onboarding", "quickstart"],
        "role": "primary",
        "rail": True,
        "required_mcp_servers": [],
        "env_vars": [],
    }

    def set_params(self, params: dict[str, Any] | None) -> None:
        self._params = dict(params or {})

    def system_prompt(self, messages: list[dict[str, Any]] | None = None) -> str:
        """Skill-injected system/prompt for this turn (includes the fixture).

        appends the self-preservation directives and the active
        inference identifier so Support always knows which provider this
        session runs on — and what modifying it would do.
        """
        params = getattr(self, "_params", {}) or {}
        session_kind = resolve_session_kind(params, messages)
        live = model_context_block(live_context())
        base = support_turn_context(session_kind, live)
        prompt = base
        try:
            from swarm.core.support_config import (
                SELF_PRESERVATION_DIRECTIVES,
                active_inference_identifier,
            )

            prompt = (
                f"{base}\n\n{SELF_PRESERVATION_DIRECTIVES}"
                f"\n\n{active_inference_identifier(self)}"
            )
        except Exception:  # pragma: no cover - guardrail block is additive
            logger.debug("support_config block unavailable", exc_info=True)
        return prompt

    def create_starting_agent(self, mcp_servers=None):  # noqa: ARG002
        """Coordinator + as_tool specialists (no Grok/OMB/Rakazo seats)."""
        try:
            from agents import Agent
        except ImportError as exc:  # pragma: no cover - env without SDK
            raise RuntimeError("openai-agents is required for Support") from exc

        # Bind the actual configured connection, not merely its display/model
        # slug. A bare/string SDK model can fall through to a global client.
        model = self._get_model_instance(self._resolve_llm_profile())
        if model is None or isinstance(model, str):
            raise RuntimeError("No configured Support model client could be verified.")
        product_guide = Agent(
            name="ProductGuide",
            instructions=PRODUCT_GUIDE_INSTRUCTIONS.strip(),
            model=model,
        )
        blueprint_coder = Agent(
            name="BlueprintCoder",
            instructions=BLUEPRINT_CODER_INSTRUCTIONS.strip(),
            model=model,
        )
        tools: list[Any] = [
            get_live_context,
            get_quickstart,
            list_create_paths,
            create_blueprint_from_nl,
            create_routine_from_nl,
            seat_agents_on_team,
            list_config_targets,
            update_config_tool,
        ]
        coordinator = Agent(
            name="Support",
            instructions=SUPPORT_INSTRUCTIONS.strip(),
            model=model,
            tools=list(tools),
        )
        try:
            coordinator.tools = list(coordinator.tools or [])
            if hasattr(product_guide, "as_tool"):
                coordinator.tools.append(
                    product_guide.as_tool(
                        tool_name="consult_product_guide",
                        tool_description=(
                            "Ask the product-guide specialist about Operating Swarm, "
                            "quickstarts, and in-product paths."
                        ),
                    )
                )
            if hasattr(blueprint_coder, "as_tool"):
                coordinator.tools.append(
                    blueprint_coder.as_tool(
                        tool_name="consult_blueprint_coder",
                        tool_description=(
                            "Ask the blueprint-coder specialist to draft Python "
                            "for an ApiKindBase / CliKindBase / RemoteKindBase team."
                        ),
                    )
                )
            # the LLM designs teams from the discussion itself — this
            # tool executes the design (validate → generate → persist).
            try:
                coordinator.tools.append(_create_blueprint_from_json)
            except Exception as exc:  # pragma: no cover
                logger.debug("create_blueprint tool wiring skipped: %s", exc)
        except Exception as exc:  # pragma: no cover
            logger.debug("Support as_tool wiring skipped: %s", exc)
        return coordinator

    def _deterministic_reply(
        self,
        user_text: str,
        session_kind: str = "api",
        messages: list[dict[str, Any]] | None = None,
    ) -> str:
        if session_kind in ("cli", "remote"):
            return support_turn_reply(None, session_kind)
        if not user_text:
            return create_paths_markdown()
        designed = interactive_create_or_socratic(
            user_text,
            messages,
            include_code_fence=wants_code_reveal(user_text),
        )
        if designed:
            return designed
        lowered = user_text.lower()
        # Never open with the user's own words. This reply is the no-model
        # fallback, and a bubble that starts by restating the prompt reads as
        # an echo; the agent sweep scored exactly that as a 1.9s "answer".
        parts = ["Here are the in-product paths I can help with:"]
        if "create a team" in lowered or "first team" in lowered:
            parts.extend(
                [
                    "",
                    "A local team is personas on one roster. Optional Chief of Staff "
                    "(CoS) talks across teams. Chat stays the main view — New team is "
                    "an overlay, not a Settings maze. Happy path: ask Support; you do "
                    "not write Python.",
                ]
            )
        if "add a remote" in lowered or "connect a remote" in lowered:
            parts.extend(
                [
                    "",
                    "Remotes (Hermes, OpenMousBot, Herdr) attach an existing setup. "
                    "Settings → Remotes is + Add remote. Env var names only — no "
                    "plaintext secrets. The live remote session stays outside Operating Swarm.",
                ]
            )
        if "wire a cli" in lowered or "add a cli" in lowered:
            parts.extend(
                [
                    "",
                    "A CLI agent wraps a host CLI you already have. Swarm can list "
                    "models that CLI reports. The live CLI session stays outside "
                    "Operating Swarm — no click-to-edit.",
                ]
            )
        # The two teaching starters (#1750). Keyed on the subject words, not on
        # the chip label, so rewording a chip cannot orphan its answer, and no
        # second copy of the chip list is needed here. Measured before this
        # branch: an unconfigured install answered both starters with the
        # 154-char generic fallback, while the starters they replaced returned
        # 352 and 313 chars — a chip the seat offers had become a worse question
        # than the one it displaced.
        if "rigs and roles" in lowered or "role@rig" in lowered:
            parts.extend(
                [
                    "",
                    "A rig is what a role is filed under, and there are two rig "
                    "families: a Section you create in the sidepane, and a team "
                    "roster from a team blueprint. A role is durable purpose, "
                    "addressed as role@rig; the @rig part is optional and a bare "
                    "role resolves inside the active rig. An unknown rig, an "
                    "unknown role, or a role matching more than one seat is "
                    "reported as an error, never guessed.",
                ]
            )
        if "harness" in lowered:
            parts.extend(
                [
                    "",
                    "A harness is how a seat runs, and there are four: api (a hosted "
                    "model over HTTP), cli (a host CLI you already have), remote (an "
                    "existing setup such as Hermes, OpenMousBot or Herdr), and team "
                    "(members on one roster, coordinated direct, pipeline, consensus "
                    "or router). A seat has one harness, and it lists its models from "
                    "that harness's own configuration.",
                ]
            )
        if wants_code_reveal(user_text) or any(
            word in lowered for word in ("blueprint", "code", "python", "write")
        ):
            parts.extend(["", STARTER_BLUEPRINT_PYTHON])
        parts.extend(["", create_paths_markdown()])
        return "\n".join(parts)

    async def _run_routine(self, messages, event):
        from agents import Agent
        from swarm.core.runtime_instruction import apply_runtime_instruction
        from swarm.core.turn_seam import run_with_turn_seam

        task = messages[-1] if messages else {}
        if task.get("role") != "routine" or not isinstance(task.get("content"), str) or not task["content"].strip():
            raise ValueError("Routine event lacks its authorized instruction.")
        if os.environ.get("SWARM_TEST_MODE"):
            return f"Routine fixture: {task['content']}"
        agent = Agent(
            name="Support",
            instructions=SUPPORT_INSTRUCTIONS.strip(),
            model=self._get_model_instance(self._resolve_llm_profile()),
            tools=[],
        )
        apply_runtime_instruction(self, agent)
        heading = event.get("label") or f"Scheduled routine at {event['scheduled_for']}."
        result = await run_with_turn_seam(agent, [
            {"role": "user", "content": f"{heading}\n\n{task['content']}"},
        ], timeout=120)
        output = getattr(result, "final_output", None)
        if not isinstance(output, str) or not output.strip():
            raise RuntimeError("The routine returned no answer.")
        return output

    async def _run_explicit_worker_request(self, request: SpawnRequest, *, stream: bool) -> str | None:
        """Give each stage one tool, on the existing scoped worker runtime."""
        from agents import Agent, ModelSettings

        from swarm.core.turn_phase import attach_turn_phase_hooks
        from swarm.core.turn_seam import run_with_turn_seam

        ctx = getattr(self, "_spawn_subagents_context", None)
        if ctx is None or not ctx.is_eligible():
            return "This OS Bot turn has no permission to start temporary workers."
        ctx.max_spawn_batch = 1
        ctx.disable_child_tools = True
        profile_name = self._resolve_llm_profile()
        model = self._get_model_instance(profile_name)
        if not model:
            return "No configured model could be verified for this worker."
        profile = self.get_llm_profile(profile_name)
        # The local-only LiteLLM route supports auto/none and default
        # parallel-tool controls, not forced calls. The scoped spawn receipt
        # below remains mandatory; model prose alone cannot start a worker.
        local_tool_contract = (
            profile.get("provider") == "litellm"
            and profile.get("model") == "local-orchestration"
            and getattr(model, "model", None) == "local-orchestration"
        )
        tools = {tool.name: tool for tool in ctx.as_function_tools()}

        def make_stage(name: str, instructions: str) -> Any:
            return attach_turn_phase_hooks(Agent(
                name="Support",
                instructions=instructions,
                model=model,
                model_settings=ModelSettings(
                    tool_choice="auto" if local_tool_contract else "required",
                    parallel_tool_calls=None if local_tool_contract else False,
                    max_tokens=1024,
                ),
                tools=[tools[name]],
                tool_use_behavior="stop_on_first_tool",
            ))

        spawn = make_stage(
            SPAWN_TOOL,
            "Call spawn_subagents exactly once. Use exactly the temporary workers requested "
            "by the user, with the requested names and task prompts. Set wait=false. "
            "Use no other capabilities.",
        )
        spawn_input = f"Call spawn_subagents with items={json.dumps([request], ensure_ascii=False)} and wait=false."
        ctx.authorized_spawn = request
        ctx.authorized_worker_model = model
        try:
            spawned = await run_with_turn_seam(spawn, spawn_input, stream=stream, timeout=90)
        finally:
            ctx.authorized_spawn = None
        if spawned is None:
            return None
        ids = list(ctx.spawned_ids())
        if not ids:
            return "OS Bot received no temporary worker ID from spawn_subagents."

        from asyncio import wait_for

        report = await wait_for(ctx.wait_subagents(ids), timeout=120)
        if not isinstance(report, dict) or set(report.get("ids") or ()) != set(ids):
            return "OS Bot started temporary work but did not receive all its results. Check Activity."
        lines = []
        for child in report["children"]:
            if child["status"] == "completed" and child["result"]:
                lines.append(f"Received the result from **{child['name']}**: {child['result']}")
            else:
                lines.append(f"**{child['name']}** ended with status {child['status']}. No result was received.")
        return "\n\n".join(lines)

    async def run(self, messages: list[dict[str, Any]], **kwargs: Any) -> Any:
        if event := kwargs.get("scheduled_event"):
            yield fusion.message_chunk(await self._run_routine(messages, event), final=True)
            return
        params = getattr(self, "_params", {}) or {}
        session_kind = resolve_session_kind(params, messages)
        user_text = fusion.latest_user_prompt(messages).strip()
        # The home chip has a local setup flow. Never execute or persist a
        # roster because someone pressed a chip or supplied a goal.
        from swarm.core.decision_question import format_decision_question
        from swarm.core.chat_attachments import display_text_from_content

        recent = [m for m in (messages or []) if m.get("role") in ("user", "assistant")]
        latest = display_text_from_content(recent[-1].get("content")) if recent and recent[-1].get("role") == "user" else ""
        if session_kind == "api" and latest.strip().casefold().rstrip(".!?") == "create a team":
            yield fusion.message_chunk(format_decision_question(
                ask="What should the team accomplish?",
                choices=["Collaborate freely", "Sequential handoffs"],
                other="Team goal", question_id="team-setup", kind="team_setup",
            ), final=True)
            return
        from swarm.core.decision_attention import ANSWER_DIVIDER

        decision_answer = latest.startswith("Answer to the earlier question: ") and ANSWER_DIVIDER in latest
        if decision_answer:
            latest = latest.partition(ANSWER_DIVIDER)[2]
        previous = recent[-2] if len(recent) > 1 else {}
        if not decision_answer and previous.get("role") == "assistant" and latest.startswith("Team goal: "):
            from swarm.core.decision_question import parse_decision_question

            question = parse_decision_question(display_text_from_content(previous.get("content")))
            decision_answer = bool(question and question.get("kind") == "team_setup")
        if (decision_answer and (not params.get(PARAM_SESSION_KIND) or session_kind == "api")
                and latest.startswith("Team goal: ")
                and "\nCollaboration: " in latest and latest.rsplit("\nCollaboration: ", 1)[-1] in (
                    "Collaborate freely", "Sequential handoffs",
                )):
            yield fusion.message_chunk(
                "Team setup recorded. Review the roster, choose existing members, and save it when ready.",
                final=True,
            )
            return
        if not params.get(PARAM_SESSION_KIND) or session_kind == "api":
            team_reply = draft_explicit_team_request(user_text, messages)
            if team_reply:
                yield fusion.message_chunk(team_reply, final=True)
                return
        # Chat-load / empty turn and test mode never hit a live model.
        if os.environ.get("SWARM_TEST_MODE") or not user_text:
            yield fusion.message_chunk(
                self._deterministic_reply(user_text, session_kind, messages),
                final=True,
            )
            return

        worker_request = kwargs.get("explicit_worker_request") if session_kind == "api" else None
        parsed_request = _worker_request(messages)
        if parsed_request and not worker_request:
            yield fusion.message_chunk(
                "Temporary workers require a typed request in a signed-in direct chat with saved-message confirmation.",
                final=True,
            )
            return
        if worker_request and parsed_request == worker_request:
            try:
                text = await self._run_explicit_worker_request(worker_request, stream=kwargs.get("stream") is True)
            except Exception as exc:
                logger.warning("Support worker request did not finish: %s", type(exc).__name__)
                text = "OS Bot could not confirm a result from the temporary worker. Check Activity before retrying."
            if text:
                yield fusion.message_chunk(text, final=True)
            return
        if any(name in user_text.casefold() for name in (SPAWN_TOOL, WAIT_TOOL)):
            yield fusion.message_chunk(
                "spawn_subagents starts temporary workers, and wait_subagents reads their results. "
                "To run one, send a standalone request in this form: "
                "“Call spawn_subagents for one temporary worker named [name]. "
                "Ask it to [task]. Then call wait_subagents.” "
                "No temporary worker was started.",
                final=True,
            )
            return

        injected = [
            {"role": "system", "content": self.system_prompt(messages)},
            *list(messages or []),
        ]
        try:
            from agents import Runner

            agent = self.create_starting_agent(kwargs.get("mcp_servers") or [])
            from swarm.core.api_decision_tool import attach_operator_question

            attach_operator_question(agent)
            # The factory binds the exact resolved client on every agent.
            # Keep the standard framework hook for explicit model defaults;
            # it leaves a bound Model instance untouched.
            apply_agent_model_defaults(agent)
            from swarm.core.runtime_instruction import apply_runtime_instruction

            apply_runtime_instruction(self, agent)
            if kwargs.get("stream") is True:
                from swarm.core.chat_attachments import resume_tool_context
                from swarm.core.turn_seam import run_with_turn_seam

                result = await run_with_turn_seam(
                    agent, resume_tool_context(injected, fusion.render_prompt(injected)), stream=True,
                )
                if result is None:
                    return
            else:
                result = await Runner.run(agent, fusion.render_prompt(injected))
            response = getattr(result, "final_output", None) or str(result)
            text = str(response)
            if session_kind in ("cli", "remote") and CLICK_BUBBLE_TO_EDIT in text.lower():
                text = support_turn_reply(messages, session_kind)
            yield fusion.message_chunk(text, final=True)
        except Exception as exc:
            # The old fallback was `_deterministic_reply`, which opens with the
            # user's own words and then dumps the create-paths chrome. The sweep
            # read that as a 1.9s answer that was really a prompt echo. A failed
            # turn must say it failed.
            logger.warning("Support LLM path failed: %s", exc)
            if type(exc).__name__ == "MaxTurnsExceeded":
                yield fusion.message_chunk(
                    f"OS Bot reached its turn limit before finishing. {exc}."
                    "\n\nIf you were creating a team, check the blueprint library for its name "
                    "before trying again.",
                    final=True,
                )
                return
            yield unavailable.cannot_answer_chunk(
                self.blueprint_id or "support",
                why=(
                    f"the onboarding model turn raised "
                    f"{type(exc).__name__}: {str(exc)[:200]}"
                ),
                remedy=(
                    "check the seat's LLM profile (Settings → LLM profiles) has a "
                    "model and base URL the provider accepts, then send the "
                    "message again"
                ),
                backends=["support"],
            )

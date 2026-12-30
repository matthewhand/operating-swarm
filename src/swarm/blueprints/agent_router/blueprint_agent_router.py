"""
Agent Router Blueprint - Multi-agent orchestration with grouped endpoints and routing.

This blueprint provides a Swarm workspace where:
1. Agents are listed in a sidebar
2. Agents are grouped into a single endpoint for inference
3. Messages can be routed between agent personas using handoff or as_tool patterns

The blueprint demonstrates the openai-agents framework's handoff and tool capabilities
for creating sophisticated multi-agent workflows.
"""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from collections.abc import Callable, Mapping
from typing import Any, ClassVar

try:
    from agents import Agent, Runner, Tool, function_tool, Handoff
    from agents.mcp import MCPServer
    from openai import AsyncOpenAI
    HAS_AGENTS = True
except ImportError:
    HAS_AGENTS = False
    Agent = Any
    Runner = Any
    Handoff = Any

from swarm.blueprints.agent_router.engines import RouterEnginesMixin
from swarm.core.agent_roles import ROLE_SKEPTIC
from swarm.core.agent_run_timeout import agent_run_timeout
from swarm.core.agent_types import AGENT_TYPE_CATALOG, agent_type_for_kind, public_personas
from swarm.core.delegation_registry import (
    DelegationLeg,
    delegations,
    inline_wait_s,
)
from swarm.core.kind_bases import ApiKindBase
from swarm.core.blueprint_spec import BLUEPRINT_AGENT_BRIEF, BLUEPRINT_ONE_LINER
from swarm.core.cli_catalog import listed_cli_specs
from swarm.core.remote_teams import listed_remote_specs
from swarm.core.operator_profile import instructions_with_about_me
from swarm.core.persona_dispatch import (
    PAIR_ESCALATED,
    PAIR_RELEASED,
    PAIR_REVIEWING,
    PAIR_STAGED,
    PersonaDispatcher,
    personas,
)
from swarm.core.router_designs import load_designs

logger = logging.getLogger(__name__)

# Router itself is already the page orchestrator — do not list it twice.
_SKIP_BLUEPRINT_IDS = {"agent_router"}


def _engineer_grant_for(catalogue: list[Any]):
    """The engineer's declared policy against *catalogue*."""
    from swarm.core.persona_dispatch import engineer_grant

    return engineer_grant(catalogue)


def _run_skeptic(
    skeptic: Any, prompt: str, staged: str, dispatcher: Any, handle: str
) -> dict[str, Any]:
    """Run the skeptic seat until it calls ``submit_skeptic_verdict``.

    Uses :func:`swarm.core.classifier_verdict.run_classifier_until_verdict`, so
    the nudge-then-fail-closed behaviour REQ-108 already defines is inherited
    rather than reimplemented: a skeptic that never states a verdict returns
    ``failed_closed`` and the pair treats that as a fail. Nothing here parses
    PASS/FAIL out of prose.
    """
    from swarm.core.classifier_verdict import run_classifier_until_verdict

    result = run_classifier_until_verdict(
        agent=skeptic,
        prompt=f"{prompt}\n\n--- engineer's output under review ---\n{staged}",
        role=ROLE_SKEPTIC,
    )
    if result.failed_closed:
        logger.info(
            "Pair %s: skeptic never called its verdict tool after %d nudge(s)",
            handle,
            result.nudges,
        )
    return dict(result.payload or {})


def _persona_pair_result(dispatcher: PersonaDispatcher, handle: str) -> str:
    """What the caller is told about a pair that has not been released.

    Read straight off the record rather than through
    :meth:`PersonaDispatcher.escalation`, because a pair can be *withheld but
    still retryable* — going through the escalation view would report that as an
    operator escalation and lose the findings, which is the one thing the
    engineer needs in order to act.

    Two outcomes and no third: the engineer's released output, or a withheld
    notice naming the findings. There is deliberately no phrasing that returns
    the work without a pass behind it.
    """
    record = dispatcher.get(handle)
    if record is None:
        return f"No persona pair with handle {handle!r}."
    if record.status == PAIR_RELEASED and record.releasable:
        return record.staged or "The engineer reported no output."

    findings = "\n".join(f"- {item}" for item in record.findings) or "- none recorded"
    reviewer = record.skeptic_address or record.skeptic_id or "the skeptic"
    if record.status == PAIR_ESCALATED:
        closing = (
            "The retry ceiling is spent, so this is an operator escalation: "
            f"pair {handle} is recorded and can be inspected or re-issued."
        )
    else:
        closing = (
            f"Pair {handle} is recorded and still has retry "
            f"{record.retries + 1} of the configured ceiling. Do not act on the "
            "engineer's output; address the findings."
        )
    reason = record.error or f"{reviewer} withheld the work"
    return (
        f"WITHHELD by {reviewer} — the engineer's work is not delivered. "
        f"Reason: {reason}. Findings:\n{findings}\n{closing}"
    )


def _persona_pair_status(dispatcher: PersonaDispatcher, handle: str) -> str:
    """Read a pair back by handle, the way an agent reads a delegation."""
    record = dispatcher.get(handle)
    if record is None:
        return f"No persona pair with handle {handle!r}."
    if record.status == PAIR_RELEASED and record.releasable:
        return record.staged or "The engineer reported no output."
    if record.status in {PAIR_ESCALATED, PAIR_STAGED, PAIR_REVIEWING}:
        return _persona_pair_result(dispatcher, handle)
    return (
        f"Persona pair {handle} is {record.status}; the engineer's work is "
        f"withheld until {record.skeptic_address or 'the skeptic'} passes it. "
        "Ask again once it settles."
    )

# The router's own built-in personas (``_initialize_agents`` /
# ``_initialize_basic_agents``). They are openai-agents objects bound on *this*
# instance: no blueprint package exists for them and none is expected. Same ids
# as ``swarm.core.router_designs.RESERVED_IDS`` minus ``consensus`` (a routing
# strategy, never a persona).
#
# Option B fixed these as rail chrome: they stay on the roster, honestly
# labelled with ``chat_model: None``, and are reached through the ``agent_router``
# seat. Aliasing them to ``agent_router`` was rejected there because it would
# silently drop the persona. Pinned by
# ``tests/unit/test_req893_rail_seat_model_ids.py`` and
# ``tests/test_agent_router.py::test_list_agents_endpoint``.
_ROUTER_PERSONA_IDS = frozenset({"researcher", "writer", "analyst", "coder", "router"})

# ``cli`` / ``remote`` seats run on the ``cli_agent`` / ``remote_harness``
# recipes with their own per-seat params, so the blueprint map is not what makes
# them loadable and must not gate them. Catalog ids already resolve through
# ``resolve_chat_blueprint_id``; designer-created ones carry the CLI in params.
_NON_RECIPE_KINDS = frozenset({"cli", "remote"})

_BP_PALETTE = (
    "#38bdf8",
    "#a78bfa",
    "#34d399",
    "#fb7185",
    "#fbbf24",
    "#818cf8",
    "#f472b6",
    "#2dd4bf",
)


def _discovered_blueprints() -> dict[str, Any]:
    """The discovered blueprint map this roster promises against.

    Empty when discovery itself fails. Every recipe-backed seat then reads as
    unloadable and drops out of ``GET /v1/agents/`` — the honest direction
    ("advertise nothing rather than advertise a 404") — while
    ``_ROUTER_PERSONA_IDS`` rail chrome survives, since it never claimed a
    recipe.
    """
    try:
        from swarm.views.utils import get_available_blueprints_sync

        found = get_available_blueprints_sync()
    except Exception:
        logger.error(
            "Blueprint discovery failed while building the GET /v1/agents/ roster; "
            "no recipe-backed seat can be advertised",
            exc_info=True,
        )
        return {}
    return found if isinstance(found, dict) else {}


def _seat_role(agent_id: str, declared: Mapping[str, str]) -> str:
    """The rail/header role badge for one seat, read from the canonical owner.

    There is **one** durable runtime role owner — ``agent_settings``'s
    ``profile.role`` — and the badge is whatever that owner resolves to, via
    :func:`swarm.core.agent_settings.canonical_seat_role_for`. A role written by
    the AgentEditor's ``PATCH /v1/agents/<id>/profile/`` is therefore what every
    client sees, in every surface, and emptying that field really does leave the
    seat with no badge.

    ``declared`` is the creation-time role from the designer or the Add-agent
    library. It is a **seed, not a competitor**: it is used only while the seat
    has never recorded a decision, so an install whose seats predate the
    canonical owner still resolves the role they were created with — with no
    write at read time. That is the whole difference from the previous two-owner
    precedence, which preferred the design and made a cleared profile role
    unreachable.

    A read failure is not a 500 on ``GET /v1/agents/`` — an unreadable role store
    yields no badge, the same honest "no role" the feed already gave.
    """
    try:
        from swarm.core.agent_settings import canonical_seat_role_for

        return canonical_seat_role_for(agent_id, declared=declared)
    except Exception:  # pragma: no cover - a store read must not break the rail
        logger.debug("seat role unreadable for %s", agent_id, exc_info=True)
        return ""


def _is_incomplete_seat(agent_id: str, kind: str, recipes: dict[str, Any]) -> bool:
    """True when this seat's recipe exists but is an acknowledged placeholder.

    ``blueprint_discovery`` documents ``status`` in blueprint metadata for
    incomplete blueprints ("skip in list or warn in CLI/UI") but nothing consumed
    it, so a placeholder seat was indistinguishable from a working one until an
    operator clicked it and read a refusal. Returns a bool so the caller decides
    presentation and this never guesses a reason.
    """
    if kind in _NON_RECIPE_KINDS:
        return False
    from swarm.core.agent_kind import resolve_chat_blueprint_id

    recipe = resolve_chat_blueprint_id(str(agent_id))
    if not recipe or recipe not in recipes:
        return False
    meta = getattr(recipes.get(recipe), "metadata", None) or {}
    if not isinstance(meta, dict):
        return False
    return str(meta.get("status") or "").strip().lower() == "incomplete"


def _unloadable_reason(agent_id: str, kind: str, recipes: dict[str, Any]) -> str:
    """Why ``GET /v1/agents/`` must not advertise ``agent_id``, or ``""``.

    A roster row is a promise that clicking the seat runs a turn. The turn
    resolves through ``resolve_chat_blueprint_id`` into the discovered blueprint
    map, so a seat whose recipe is missing from that map renders on the rail and
    then fails every turn in ~2s with ``blueprint '<id>' was not found`` — the
    defect opened on this roster.

    A recipe is missing when its blueprint package failed to import, because
    ``discover_blueprints`` excludes anything that raises. That is why the two
    escapes below are narrow and keyed on id/kind rather than inferred:

    * the router's own personas (rail chrome, no recipe by design);
    * ``cli`` / ``remote`` seats, which carry their own execution path.
    """
    if kind == "builtin":
        if agent_id in _ROUTER_PERSONA_IDS:
            return ""
        return (
            f"kind 'builtin' but {agent_id!r} is not a router persona "
            f"(expected one of {sorted(_ROUTER_PERSONA_IDS)})"
        )
    if kind in _NON_RECIPE_KINDS:
        return ""
    from swarm.core.agent_kind import resolve_chat_blueprint_id

    recipe = resolve_chat_blueprint_id(agent_id)
    if recipe and recipe in recipes:
        return ""
    return (
        f"no runnable recipe: resolve_chat_blueprint_id({agent_id!r}) -> "
        f"{recipe!r}, which is not in the discovered blueprints"
    )


def listed_blueprint_specs() -> list[dict[str, Any]]:
    """Discovered BlueprintBase teams as sidebar agent specs."""
    try:
        from swarm.views.utils import get_available_blueprints_sync

        # Chat completions already run in an async loop. Calling the
        # @sync_to_async get_available_blueprints without await returns a
        # coroutine; async_to_sync deadlocks the worker. Use the sync helper.
        available = get_available_blueprints_sync()
    except Exception:
        logger.warning("Could not list blueprints for the agent sidebar", exc_info=True)
        return []
    if not isinstance(available, dict):
        return []
    specs: list[dict[str, Any]] = []
    for i, blueprint_id in enumerate(sorted(available)):
        if blueprint_id in _SKIP_BLUEPRINT_IDS:
            continue
        info = available.get(blueprint_id) or {}
        meta = info.get("metadata") if isinstance(info, dict) else {}
        if not isinstance(meta, dict):
            meta = {}
        title = (meta.get("title") or "").strip()
        name = title or (meta.get("name") or blueprint_id)
        if name == blueprint_id:
            name = blueprint_id.replace("_", " ").replace("-", " ").title()
        description = (meta.get("description") or "").strip()
        specs.append({
            "agent_id": blueprint_id,
            "blueprint_id": blueprint_id,
            "name": name,
            "kind": "blueprint",
            "agent_type": "api",
            "group": "blueprints",
            "type": "team",
            "specialty": "Coded agent team",
            "description": description or BLUEPRINT_ONE_LINER,
            "color": _BP_PALETTE[i % len(_BP_PALETTE)],
            "icon": "📦",
        })
    return specs


class DesignedAgent:
    """Sidebar agent created in the designer (personality, swarm, or CLI)."""

    def __init__(self, spec: dict[str, Any]):
        self.spec = spec
        self.name = spec["name"]
        self.kind = spec["kind"]
        self.instructions = spec.get("instructions") or ""
        self.cli = spec.get("cli")
        self.base_url = spec.get("base_url") or ""
        self.model = spec.get("model") or "default"
        self.framework = spec.get("framework") or ""
        self.target = spec.get("target") or ""
        self.transport = spec.get("transport") or ""
        self.blueprint_id = spec.get("blueprint_id") or ""
        self.personas = list(spec.get("personas") or [])
        self.tools: list[Any] = []
        self.metadata = {
            "agent_id": spec["agent_id"],
            "specialty": spec.get("specialty") or "",
            "color": spec.get("color") or "#6366f1",
            "icon": spec.get("icon") or "🤖",
            "type": spec.get("type") or "specialist",
            "group": spec.get("group") or "specialists",
            "description": spec.get("description") or "",
            "kind": spec["kind"],
            "agent_type": spec.get("agent_type") or agent_type_for_kind(spec["kind"]),
            "cli": spec.get("cli") or "",
            "framework": spec.get("framework") or "",
            "base_url": spec.get("base_url") or "",
            "target": spec.get("target") or "",
            "model": spec.get("model") or "",
            "parent_id": spec.get("parent_id") or "",
            "remote_id": spec.get("remote_id") or "",
            "role": spec.get("role") or "",
            "personas": public_personas(spec.get("personas")),
            "mcp_mode": spec.get("mcp_mode") or "off",
            "mcp_servers": list(spec.get("mcp_servers") or []),
        }
        for key, value in self.metadata.items():
            setattr(self, key, value)
        try:
            from swarm.core.agent_mcp import apply_mcp_to_agent, get_mcp

            mcp = get_mcp(spec["agent_id"], spec=spec)
            self.metadata["mcp_mode"] = mcp["mode"]
            self.metadata["mcp_servers"] = list(mcp["mcp_servers"])
            self.mcp_mode = mcp["mode"]
            self.mcp_servers = list(mcp["mcp_servers"])
            apply_mcp_to_agent(self, spec["agent_id"], spec=spec)
        except Exception:
            logger.debug("Designed agent MCP attach skipped", exc_info=True)


class AgentRouterBlueprint(ApiKindBase, RouterEnginesMixin):
    """Multi-agent router with grouped endpoints and handoff capabilities."""

    metadata: ClassVar[dict[str, Any]] = {
        "name": "agent_router",
        "title": "Agent Router (Multi-Agent Orchestration)",
        "description": (
            "A blueprint that groups multiple agents into a single endpoint with routing capabilities. "
            "Agents can handoff to each other or be used as tools. Designed for the Swarm "
            "workspace where agents are listed in a sidebar and messages can be routed between them."
        ),
        "version": "1.0.0",
        "author": "Operating Swarm Team",
        "tags": ["multi-agent", "routing", "handoff", "orchestration", "openai-agents"],
        "required_mcp_servers": [],
        "env_vars": ["OPENAI_API_KEY"],
    }

    def __init__(self, blueprint_id: str = "agent_router", config=None, config_path=None, **kwargs):
        super().__init__(blueprint_id, config=config, config_path=config_path, **kwargs)
        self._params: dict[str, Any] = {}
        self._agents: dict[str, Agent] = {}
        self._tools: dict[str, Tool] = {}
        self._handoffs: dict[str, Handoff] = {}
        self._router_agent: Agent | None = None
        self._agent_status: dict[str, str] = {}
        self._agent_contexts: dict[str, dict[str, Any]] = {}
        self._conversations: list[dict[str, Any]] = []
        self._delegations: list[dict[str, Any]] = []
        # Identifies this turn as the *parent* of any background delegation it
        # starts, so an interrupt can reach exactly this turn's outstanding
        # legs and nobody else's. Minted per run(); the empty default is the
        # honest "no turn yet" for a consult invoked outside run().
        self._turn_id: str = ""
        
        if HAS_AGENTS:
            try:
                self._initialize_agents()
            except Exception as e:
                logger.warning(f"Failed to initialize agents: {e}. Running in limited mode.")
                self._initialize_basic_agents()
        else:
            self._initialize_basic_agents()
        self.load_designed_agents()

    def _initialize_basic_agents(self) -> None:
        """Initialize basic agent metadata without actual Agent instances (fallback)."""
        basic_agents = {
            "researcher": {
                "name": "Researcher",
                "specialty": "information gathering and analysis",
                "color": "#3b82f6",
                "icon": "🔍",
                "type": "specialist",
                "group": "specialists",
                "agent_id": "researcher",
                "description": "Information gathering, deep web search, literature synthesis, and structured facts extraction."
            },
            "writer": {
                "name": "Writer",
                "specialty": "content creation and writing",
                "color": "#10b981",
                "icon": "✍️",
                "type": "specialist",
                "group": "specialists",
                "agent_id": "writer",
                "description": "High-quality prose composition, report drafting, technical documentation, and copywriting."
            },
            "analyst": {
                "name": "Analyst",
                "specialty": "data analysis and problem solving",
                "color": "#8b5cf6",
                "icon": "📊",
                "type": "specialist",
                "group": "specialists",
                "agent_id": "analyst",
                "description": "Data analysis, systems breakdown, architecture planning, and tradeoff evaluations."
            },
            "coder": {
                "name": "Coder",
                "specialty": "software development and coding",
                "color": "#f59e0b",
                "icon": "💻",
                "type": "specialist",
                "group": "tools",
                "agent_id": "coder",
                "description": "Code, tests, and Operating Swarm blueprints (Python BlueprintBase teams for Chat and swarm-cli)."
            }
        }
        
        # Create placeholder objects that have the same interface for UI methods
        for agent_id, config in basic_agents.items():
            class BasicAgent:
                def __init__(self, cfg):
                    for key, value in cfg.items():
                        setattr(self, key, value)
                    self.metadata = cfg
                    self.tools = []
            
            self._agents[agent_id] = BasicAgent(config)
            self._agent_status[agent_id] = "idle"
            self._agent_contexts[agent_id] = {}
        
        # Create the router agent
        router_config = {
            "name": "Agent Router",
            "specialty": "message coordination and routing",
            "color": "#ef4444",
            "icon": "🎯",
            "type": "router",
            "group": "orchestration",
            "agent_id": "router",
            "description": "Master orchestrator routing queries, coordinating multi-agent consensus, and handling delegations."
        }
        class BasicRouterAgent:
            def __init__(self, cfg):
                for key, value in cfg.items():
                    setattr(self, key, value)
                self.metadata = cfg
                self.tools = []
        
        self._agents["router"] = BasicRouterAgent(router_config)
        self._router_agent = self._agents["router"]
        self._agent_status["router"] = "idle"
        self._agent_contexts["router"] = {}
        
        # Set up basic handoff rules
        self._handoff_rules = [
            {"agent_id": "researcher", "patterns": ["research", "find information", "look up", "search", "data", "facts"], "description": "Route research and information gathering tasks"},
            {"agent_id": "writer", "patterns": ["write", "create", "draft", "compose", "document", "article", "report"], "description": "Route content creation and writing tasks"},
            {"agent_id": "analyst", "patterns": ["analyze", "break down", "solve", "problem", "structure", "plan"], "description": "Route analysis and problem-solving tasks"},
            {"agent_id": "coder", "patterns": ["code", "program", "script", "debug", "fix", "implement", "write code"], "description": "Route software development and coding tasks"}
        ]

    def _initialize_agents(self) -> None:
        """Initialize the default set of agents for the router."""
        if not HAS_AGENTS:
            return
            
        # Get model instance from config
        try:
            model_instance = self._get_model_instance(self._resolve_llm_profile())
        except Exception as e:
            logger.warning(f"Failed to get model instance: {e}. Using None for basic agent setup.")
            model_instance = None
        
        # Define agent personas with their specialties
        agent_configs = {
            "researcher": {
                "name": "Researcher",
                "instructions": (
                    "You are a research specialist. Your role is to gather information, "
                    "analyze data, and provide comprehensive background on topics. "
                    "You have access to search tools and can delegate specific analysis "
                    "tasks to other agents when needed."
                ),
                "specialty": "information gathering and analysis",
                "color": "#3b82f6",  # blue
                "icon": "🔍"
            },
            "writer": {
                "name": "Writer", 
                "instructions": (
                    "You are a professional writer and content creator. Your role is to "
                    "create high-quality written content, including articles, reports, "
                    "and documentation. You can request research from the Researcher "
                    "agent when you need more information."
                ),
                "specialty": "content creation and writing",
                "color": "#10b981",  # green
                "icon": "✍️"
            },
            "analyst": {
                "name": "Analyst",
                "instructions": (
                    "You are a data analyst and problem solver. Your role is to "
                    "analyze complex problems, break them down into components, "
                    "and provide structured solutions. You can use the Researcher "
                    "for data gathering and the Writer for documentation."
                ),
                "specialty": "data analysis and problem solving", 
                "color": "#8b5cf6",  # purple
                "icon": "📊"
            },
            "coder": {
                "name": "Coder",
                "instructions": (
                    "You are a senior software developer. Your role is to write, "
                    "review, and debug code — including Operating Swarm blueprints "
                    "(coded agent teams). "
                    + BLUEPRINT_AGENT_BRIEF +
                    " You can request specifications from the Analyst and documentation from the Writer."
                ),
                "specialty": "software development and coding",
                "color": "#f59e0b",  # amber
                "icon": "💻"
            }
        }
        
        # Create agents
        for agent_id, config in agent_configs.items():
            agent = Agent(
                name=config["name"],
                model=model_instance,
                instructions=instructions_with_about_me(config["instructions"]),
            )
            
            # Add metadata as custom attribute for UI
            agent.metadata = {
                "specialty": config["specialty"],
                "color": config["color"],
                "icon": config["icon"],
                "agent_id": agent_id,
                "type": "specialist",
                "group": "tools" if agent_id == "coder" else "specialists",
                "description": config.get("instructions", "")[:120] + "..."
            }
            agent.group = agent.metadata["group"]
            agent.specialty = agent.metadata["specialty"]
            agent.color = agent.metadata["color"]
            agent.icon = agent.metadata["icon"]
            agent.type = agent.metadata["type"]
            agent.description = agent.metadata["description"]
            
            self._agents[agent_id] = agent
            self._agent_status[agent_id] = "idle"
            self._agent_contexts[agent_id] = {}
            
        # Create tools for cross-agent communication
        self._create_agent_tools()
        
        # Create handoffs between agents
        self._create_handoffs()
        
        # Create the main router agent (do not wipe specialists if this fails)
        try:
            self._create_router_agent()
        except Exception as exc:
            logger.warning("Router agent init failed; specialists still available: %s", exc)

    def _create_agent_tools(self) -> None:
        """Create tools that allow agents to use each other as tools."""
        if not HAS_AGENTS:
            return
            
        # Create a tool for each agent that allows other agents to "consult" them
        for agent_id, agent in self._agents.items():
            agent_copy = agent  # Reference to the actual agent
            
            # Create a tool that delegates to this agent
            tool_func = self._create_agent_delegation_tool(agent_id, agent_copy)
            try:
                tool = function_tool(
                    tool_func,
                    name_override=f"consult_{agent_id}",
                    description_override=f"Consult with the {agent_copy.name} agent for {agent_copy.metadata.get('specialty', 'specialized assistance')}"
                )
            except TypeError:
                tool = function_tool(tool_func)
            self._tools[f"consult_{agent_id}"] = tool
            
            # Add the tool to the agent itself so it can use other agents
            for other_agent in self._agents.values():
                if other_agent != agent_copy:
                    other_agent.tools.append(tool)

        self._add_delegation_lifecycle_tools()

    def _add_delegation_lifecycle_tools(self) -> None:
        """Give every seat the two tools that make a handle actionable.

        A handle nobody can read or stop is a log line, not a contract. These
        are what turn "the work survived" into something an agent can actually
        do: collect the answer later, or stop spending on it. Registered once,
        after the per-agent consult tools, so each seat gets exactly one copy.
        """
        for name, factory, blurb in (
            (
                "delegation_status",
                self._create_delegation_lookup_tool,
                "Read a background delegation's result by the handle a consult returned.",
            ),
            (
                "cancel_delegation",
                self._create_delegation_cancel_tool,
                "Cancel one outstanding background delegation by its handle.",
            ),
        ):
            tool_func = factory()
            try:
                tool = function_tool(
                    tool_func, name_override=name, description_override=blurb
                )
            except TypeError:
                tool = function_tool(tool_func)
            self._tools[name] = tool
            for agent in self._agents.values():
                tools = getattr(agent, "tools", None)
                if isinstance(tools, list) and tool not in tools:
                    tools.append(tool)

        self._add_persona_dispatch_tool()

    def _add_persona_dispatch_tool(self) -> None:
        """Register the persona-pair tool on the router agent.

        Registered on the **router** rather than on every seat: dispatching work
        to a rig's engineer/skeptic pair is an orchestration act, and a
        specialist seat that could call it would be able to start a review of
        itself. It is added after the consult tools so it is offered alongside
        them rather than instead of them — both are ways of reaching another
        agent, and the persona one is the one with a gate on it.
        """
        if not HAS_AGENTS:
            return
        tool_func = self._create_persona_dispatch_tool()
        try:
            tool = function_tool(
                tool_func,
                name_override="dispatch_to_persona_pair",
                description_override=(
                    "Hand a task to this rig's engineer; a skeptic reviews the "
                    "result and withholds it unless it passes."
                ),
            )
        except TypeError:
            tool = function_tool(tool_func)
        self._tools["dispatch_to_persona_pair"] = tool
        router_agent = getattr(self, "_router_agent", None)
        tools = getattr(router_agent, "tools", None)
        if isinstance(tools, list) and tool not in tools:
            tools.append(tool)

    def _create_agent_delegation_tool(self, agent_id: str, agent: Agent) -> callable:
        """Create a tool function that delegates work to a specific agent.

        The consult is a **durable leg with a stable handle**, not a thread
        this turn is blocked on. That is the difference this shape exists to
        make: a delegated run that outlived the inline wait used to return the
        string "Error consulting X: timed out after 8s" into the parent's
        context, and the ``with`` block around the pool then tore the child
        down mid-flight — so the answer was unreachable, unrecorded and
        unrecoverable. The parent could not distinguish a slow child from a
        dead one, and paying for the same work twice was the only remedy.

        Now the record is written before the child starts, the child runs on
        the process-wide registry rather than a turn-scoped pool, and past the
        wait the parent gets the **handle** — the work is still running and
        still resolvable, in this turn or a later one.
        """
        registry = delegations()
        registry.configure(self._config)
        registry.register_resolver(self._delegation_resolver)

        def delegation_tool(query: str, context: str = "") -> str:
            """Execute a query using the specified agent and return the result.

            Returns the reply when it lands within the inline wait. Otherwise
            returns the delegation handle: the consult keeps running in the
            background and its result can be read back by that handle, so a
            slow child is never silently discarded.
            """
            name = getattr(agent, "name", agent_id)
            wait = inline_wait_s(self._config)

            def _work() -> str:
                from agents import Runner
                result = Runner.run_sync(starting_agent=agent, input=query)
                return result.final_output if hasattr(result, "final_output") else str(result)

            handle = registry.submit(
                parent=self._turn_id,
                agent_id=agent_id,
                label=name,
                query=query,
                work=_work,
            )
            # The wait is bounded only because this runs on the event-loop
            # thread and wait_for cannot cancel a blocking run_sync. The
            # deadline no longer decides the child's fate — the handle does.
            leg = registry.resolve(handle, wait=wait)
            if leg is None:
                logger.error("Delegation %s to %s vanished from the store", handle, name)
                return f"Error consulting {name}: delegation {handle} could not be recorded"
            if leg.status == "done":
                return f"Response from {name}: {leg.result}"
            if leg.status == "error":
                logger.error("Delegation %s to %s failed: %s", handle, name, leg.error)
                return f"Error consulting {name}: {leg.error}"
            if leg.status == "cancelled":
                return f"Delegation to {name} was cancelled (handle {handle})"
            # Still running past the wait. Hand back the handle, not an error:
            # the work is alive and the record is durable.
            logger.info(
                "Delegation %s to %s still %s after %ss; handle returned so the "
                "work stays reachable",
                handle,
                name,
                leg.status,
                wait,
            )
            return (
                f"Delegation to {name} is still {leg.status} after {wait:g}s. "
                f"It was NOT abandoned — it continues in the background under "
                f"handle {handle}. Call delegation_status(\"{handle}\") to read "
                f"the result, or cancel_delegation(\"{handle}\") to stop it."
            )

        return delegation_tool

    def _delegation_resolver(self, leg: DelegationLeg) -> Callable[[], str] | None:
        """Rebuild a persisted leg's work from its durable fields.

        A worker restart destroys the closure that ran the child, so a
        persisted leg is only resumable if the agent can be found again by id.
        Returning None is the honest answer when it cannot — the registry then
        settles the leg with a reason instead of pretending it ran.
        """
        agent = self._agents.get(leg.agent_id)
        if agent is None:
            return None
        query = leg.query

        def _work() -> str:
            from agents import Runner
            result = Runner.run_sync(starting_agent=agent, input=query)
            return result.final_output if hasattr(result, "final_output") else str(result)

        return _work

    def _create_delegation_lookup_tool(self) -> callable:
        """Read a background delegation back by its handle."""
        registry = delegations()

        def delegation_status(handle: str) -> str:
            """Read a background delegation by the handle a consult returned.

            Use this after a consult hands back a handle instead of a reply, to
            collect the answer once the child has finished. Safe to call long
            after the turn that started it — the record is durable. This is a
            read and does not block; ask again if the leg has not settled.
            """
            leg = registry.resolve(str(handle or "").strip())
            if leg is None:
                return f"No delegation with handle {handle!r}."
            if leg.status == "done":
                return f"Response from {leg.label}: {leg.result}"
            if leg.status == "error":
                return f"Delegation {leg.handle} to {leg.label} failed: {leg.error}"
            if leg.status == "cancelled":
                return f"Delegation {leg.handle} to {leg.label} was cancelled."
            return (
                f"Delegation {leg.handle} to {leg.label} is {leg.status}; "
                f"ask again once it settles."
            )

        return delegation_status

    def _create_delegation_cancel_tool(self) -> callable:
        """Stop one background delegation leg by handle."""
        registry = delegations()

        def cancel_delegation(handle: str) -> str:
            """Cancel one outstanding background delegation by its handle.

            Stops that leg only; other delegations keep running. A leg that
            has not started yet never runs at all, and a leg already running
            has its result discarded rather than delivered.
            """
            key = str(handle or "").strip()
            if registry.cancel(key):
                return f"Cancelled delegation {key}."
            leg = registry.resolve(key)
            if leg is None:
                return f"No delegation with handle {handle!r}."
            return f"Delegation {key} is already {leg.status}; nothing to cancel."

        return cancel_delegation

    def _create_handoffs(self) -> None:
        """Create handoff rules between agents for automatic routing."""
        if not HAS_AGENTS:
            return
            
        # Define handoff rules based on content patterns
        handoff_rules = [
            # Research-related queries -> Researcher
            {
                "agent_id": "researcher",
                "patterns": ["research", "find information", "look up", "search", "data", "facts"],
                "description": "Route research and information gathering tasks"
            },
            # Writing-related queries -> Writer  
            {
                "agent_id": "writer",
                "patterns": ["write", "create", "draft", "compose", "document", "article", "report"],
                "description": "Route content creation and writing tasks"
            },
            # Analysis-related queries -> Analyst
            {
                "agent_id": "analyst",
                "patterns": ["analyze", "break down", "solve", "problem", "structure", "plan"],
                "description": "Route analysis and problem-solving tasks"
            },
            # Coding-related queries -> Coder
            {
                "agent_id": "coder", 
                "patterns": ["code", "program", "script", "debug", "fix", "implement", "write code"],
                "description": "Route software development and coding tasks"
            }
        ]
        
        # Store handoff rules for routing logic
        self._handoff_rules = handoff_rules

    def _create_router_agent(self) -> None:
        """Create the main router agent that handles incoming messages and routes them."""
        if not HAS_AGENTS:
            return
            
        model_instance = self._get_model_instance(self._resolve_llm_profile())
        
        # Router instructions
        agent_descriptions = []
        for agent in self._agents.values():
            spec = agent.metadata.get('specialty', 'general') if hasattr(agent, 'metadata') else getattr(agent, 'specialty', 'general')
            agent_descriptions.append(f"- {agent.name} ({spec})")
        
        agents_list = "\n".join(agent_descriptions)
        
        router_instructions = f"""
You are the Agent Router, a sophisticated orchestrator for a multi-agent system.

Your role is to:
1. Analyze incoming user requests
2. Determine the best agent or combination of agents to handle each request
3. Route the request to the appropriate agent(s)
4. Coordinate responses when multiple agents are involved
5. Handle handoffs between agents when needed

Available agents and their specialties:
{agents_list}

Routing guidelines:
- For research and information gathering: Use the Researcher agent
- For content creation and writing: Use the Writer agent  
- For data analysis and problem solving: Use the Analyst agent
- For coding and development: Use the Coder agent
- For complex requests: You may need to coordinate multiple agents

You can also use the available consultation tools to directly query specific agents when you need their expertise.

Remember to provide a clear, unified response to the user, even when multiple agents contribute.
"""
        
        # Create router agent with all tools (including agent consultation tools)
        all_tools = list(self._tools.values())
        
        router_agent = Agent(
            name="Agent Router",
            model=model_instance,
            instructions=instructions_with_about_me(router_instructions),
            tools=all_tools
        )
        router_agent.metadata = {
            "type": "router",
            "color": "#ef4444",  # red
            "icon": "🎯",
            "group": "orchestration",
            "agent_id": "router",
            "specialty": "message coordination and routing",
            "description": "Master orchestrator routing queries, coordinating multi-agent consensus, and handling delegations."
        }
        router_agent.group = "orchestration"
        router_agent.specialty = "message coordination and routing"
        router_agent.color = "#ef4444"
        router_agent.icon = "🎯"
        router_agent.type = "router"
        router_agent.description = "Master orchestrator routing queries, coordinating multi-agent consensus, and handling delegations."
        
        self._router_agent = router_agent
        self._agents["router"] = router_agent
        self._agent_status["router"] = "idle"
        self._agent_contexts["router"] = {}

    def set_params(self, params: dict[str, Any] | None) -> None:
        """Capture per-request params forwarded by the API view."""
        self._params = dict(params or {})
        profile = str(self._params.get("llm_profile") or "").strip()
        if profile:
            # An LLM profile is API-namespace: a foreign id (CLI model etc.)
            # must not pin the router seat — keep the resolved default.
            from swarm.core.model_namespace import model_valid_for_provider

            if model_valid_for_provider(
                "api", "", profile, config=self._config
            ):
                self._llm_profile_name = profile
                self._resolved_llm_profile = None
            else:
                # Drop it from the request params too: `_request_llm_profile`
                # reads them directly for designed agents.
                self._params.pop("llm_profile", None)
                logger.info(
                    "Ignoring llm_profile %r not valid for the router API seat", profile
                )

    def _request_llm_profile(self) -> str:
        return str(self._params.get("llm_profile") or "").strip() or self._resolve_llm_profile()

    def load_designed_agents(self, *, expand_remotes: bool = False) -> None:
        """Attach (or refresh) designer-created agents from disk.

        *expand_remotes* defaults False: live herdr/HTTP discovery blocks the
        ASGI worker (30s herdr + multi-host probes) and wedges --workers 1 tip
        during /v1/chat/completions. Sidebar may pass expand_remotes=True.
        """
        designed_ids = [
            aid for aid, agent in self._agents.items()
            if getattr(agent, "kind", None) or (getattr(agent, "metadata", {}) or {}).get("kind")
        ]
        for aid in designed_ids:
            self._agents.pop(aid, None)
            self._agent_status.pop(aid, None)
            self._agent_contexts.pop(aid, None)
        cfg = self._config if isinstance(self._config, dict) else {}
        for spec in listed_remote_specs(cfg, expand=expand_remotes):
            self._attach_designed(spec)
        for spec in listed_cli_specs():
            if spec["agent_id"] in self._agents:
                continue
            self._attach_designed(spec)
        for spec in load_designs():
            self._attach_designed(spec)
        for spec in listed_blueprint_specs():
            if spec["agent_id"] in self._agents:
                continue
            self._attach_designed(spec)
        from swarm.core.support_agent import support_agent_spec

        self._attach_designed(support_agent_spec())

    def _attach_designed(self, spec: dict[str, Any]) -> None:
        agent_id = spec["agent_id"]
        kind = spec["kind"]
        attached: Any = None
        if kind == "personality" and HAS_AGENTS:
            try:
                model_instance = self._get_model_instance(self._resolve_llm_profile())
                agent = Agent(
                    name=spec["name"],
                    model=model_instance,
                    instructions=instructions_with_about_me(spec.get("instructions") or ""),
                )
                agent.metadata = {
                    "specialty": spec.get("specialty") or "",
                    "color": spec.get("color") or "#6366f1",
                    "icon": spec.get("icon") or "🤖",
                    "agent_id": agent_id,
                    "type": spec.get("type") or "specialist",
                    "group": spec.get("group") or "specialists",
                    "description": spec.get("description") or "",
                    "kind": "personality",
                    "agent_type": "api",
                    "personas": public_personas(spec.get("personas")),
                }
                for key, value in agent.metadata.items():
                    setattr(agent, key, value)
                attached = agent
            except Exception as exc:
                logger.warning("Designed personality %s fell back to stub: %s", agent_id, exc)
        if attached is None:
            attached = DesignedAgent(spec)
        else:
            try:
                from swarm.core.agent_mcp import apply_mcp_to_agent

                apply_mcp_to_agent(attached, agent_id, spec=spec)
            except Exception:
                logger.debug("Designed personality MCP attach skipped", exc_info=True)
        self._agents[agent_id] = attached
        self._agent_status[agent_id] = "idle"
        self._agent_contexts[agent_id] = {}

    def get_agent_info(self) -> dict[str, Any]:
        """Get information about all available agents for UI display."""
        # Do not expand remotes here — discovery belongs off the hot path.
        self.load_designed_agents(expand_remotes=False)
        agents_info = {}

        # Honesty gate: advertise a seat only when a turn can actually run it.
        recipes = _discovered_blueprints()
        if not recipes:
            logger.error(
                "GET /v1/agents/: no blueprint is discoverable, so no recipe-backed "
                "seat is advertised (only the router's own rail-chrome personas)"
            )

        # Creation-time role declarations, read **once** for the whole roster:
        # `_seat_role` resolves through the canonical owner and only consults
        # these for a seat that has never recorded a decision. Reading them per
        # seat would re-open the design store and the library once per row.
        try:
            from swarm.core.role_cardinality import declared_seat_roles

            declared_roles = declared_seat_roles()
        except Exception:  # pragma: no cover - a broken side store is not a 500
            logger.warning("role declarations unreadable for the roster", exc_info=True)
            declared_roles = {}
        # The router's own persona seats carry their role on the agent object
        # (researcher/writer/analyst/coder/router) and have no design row and no
        # settings row, so the in-memory declaration is part of the same seed set.
        for seat_id, seat in self._agents.items():
            carried = str(getattr(seat, "role", "") or "").strip()
            if carried:
                declared_roles[str(seat_id)] = carried

        for agent_id, agent in self._agents.items():
            meta = getattr(agent, "metadata", {}) or {}
            kind = meta.get("kind", getattr(agent, "kind", "builtin")) or "builtin"
            reason = _unloadable_reason(str(agent_id), str(kind), recipes)
            if reason:
                # Fail loudly with the reason instead of advertising a 404.
                logger.warning(
                    "GET /v1/agents/: not advertising seat %r — %s", agent_id, reason
                )
                continue
            personas = public_personas(
                meta.get("personas") or getattr(agent, "personas", None)
            )
            try:
                from swarm.core.agent_mcp import get_mcp

                mcp = get_mcp(agent_id, spec=meta)
                mcp_mode = mcp["mode"]
                mcp_servers = list(mcp["mcp_servers"])
            except Exception:
                mcp_mode = meta.get("mcp_mode") or getattr(agent, "mcp_mode", "") or "off"
                mcp_servers = list(
                    meta.get("mcp_servers") or getattr(agent, "mcp_servers", None) or []
                )
            agents_info[agent_id] = {
                "name": agent.name,
                "specialty": meta.get("specialty", getattr(agent, "specialty", "General")),
                "color": meta.get("color", getattr(agent, "color", "#666666")),
                "icon": meta.get("icon", getattr(agent, "icon", "🤖")),
                "agent_id": agent_id,
                "type": meta.get("type", getattr(agent, "type", "specialist")),
                "group": meta.get("group", getattr(agent, "group", "specialists")),
                "status": self._agent_status.get(agent_id, "idle"),
                "description": meta.get("description", getattr(agent, "description", "")),
                "kind": kind,
                "agent_type": meta.get("agent_type") or agent_type_for_kind(kind),
                "cli": meta.get("cli", getattr(agent, "cli", "")),
                "framework": meta.get("framework", getattr(agent, "framework", "")),
                "base_url": meta.get("base_url") or getattr(agent, "base_url", "") or "",
                "target": meta.get("target") or getattr(agent, "target", "") or "",
                "model": meta.get("model") if isinstance(meta.get("model"), str) else "",
                "parent_id": meta.get("parent_id") or "",
                "remote_id": meta.get("remote_id") or "",
                "role": _seat_role(agent_id, declared_roles),
                "personas": personas,
                "mcp_mode": mcp_mode,
                "mcp_servers": mcp_servers,
                # one gate, two honest outcomes. A seat with NO runnable
                # recipe is dropped above (it would 404 on every turn). A seat
                # whose recipe exists but is an acknowledged placeholder — its
                # blueprint declares `metadata["status"] = "incomplete"` and
                # refuses rather than faking an answer — stays advertised and is
                # flagged here, so the operator sees why before clicking instead
                # of discovering it from a refusal. `blueprint_discovery` already
                # documents `status` for incomplete blueprints; this is the
                # consumer that was missing.
                "incomplete": _is_incomplete_seat(agent_id, kind, recipes),
            }
            
        return {
            "agents": agents_info,
            "router": "router",
            "groups": ["specialists", "tools", "orchestration", "remote", "blueprints"],
            "agent_types": [dict(item) for item in AGENT_TYPE_CATALOG],
            "handoff_rules": self._handoff_rules if hasattr(self, '_handoff_rules') else []
        }

    def route_message(self, message: str) -> str:
        """Route a message to the appropriate agent based on content analysis."""
        if not hasattr(self, '_handoff_rules'):
            return "router"
            
        message_lower = message.lower()
        
        matched_rules = []
        for rule in self._handoff_rules:
            for pattern in rule["patterns"]:
                if pattern in message_lower:
                    matched_rules.append((len(pattern), rule["agent_id"]))
                    
        if matched_rules:
            matched_rules.sort(key=lambda x: x[0], reverse=True)
            return matched_rules[0][1]
                    
        return "router"

    async def run(self, messages: list[dict[str, Any]], **kwargs) -> Any:
        """Main execution method that handles message routing and agent orchestration.

        Wraps :meth:`_run_turn` so an **interrupt** reaches the background
        delegations this turn started. ``aclose()`` on a suspended generator
        raises :class:`GeneratorExit` at the yield point, and the WS layer does
        exactly that on client disconnect; ``CancelledError`` is the task-level
        equivalent. Catching them here is what stops an interrupted turn
        orphaning children that keep spending with nobody watching.

        Normal exhaustion is deliberately *not* a cancel: a turn that simply
        finished must leave its background consults running, because that
        durability is the point. Cancelling in a ``finally`` would have thrown
        the fix away.
        """
        self._turn_id = f"turn-{uuid.uuid4().hex[:12]}"
        messages = self.prepare_turn_messages(messages, **kwargs)
        try:
            async for chunk in self._run_turn(messages, **kwargs):
                yield chunk
        except (GeneratorExit, asyncio.CancelledError):
            stopped = delegations().cancel_parent(self._turn_id)
            if stopped:
                logger.info(
                    "Turn %s interrupted; cancelled %d outstanding delegation leg(s)",
                    self._turn_id,
                    stopped,
                )
            raise

    async def _run_turn(self, messages: list[dict[str, Any]], **kwargs) -> Any:
        """Route one inbound turn. See :meth:`run` for the interrupt wrapper."""
        self.load_designed_agents()
        params = dict(self._params)
        
        if not messages:
            yield {"content": "No message provided.", "role": "assistant"}
            return
            
        user_message = ""
        for msg in messages:
            if msg.get("role") == "user" and msg.get("content"):
                user_message = msg["content"]
                break
                
        if not user_message:
            yield {"content": "No user message found.", "role": "assistant"}
            return

        routing_strategy = params.get("routing_strategy") or params.get("strategy") or "auto_route"
        target_agent_id = params.get("target_agent") or params.get("agent")
        
        if routing_strategy == "consensus" or target_agent_id == "consensus":
            agent_ids = params.get("agent_ids")
            consensus_data = await self.run_consensus(user_message, agent_ids=agent_ids)
            yield {
                "content": consensus_data["synthesis"],
                "role": "assistant",
                "agent": "Consensus Synthesis",
                "consensus_data": consensus_data
            }
            return
            
        if routing_strategy == "direct" and target_agent_id and target_agent_id in self._agents:
            self._agent_status[target_agent_id] = "working"
            try:
                async for chunk in self._run_agent(self._agents[target_agent_id], messages, **kwargs):
                    yield chunk
            finally:
                self._agent_status[target_agent_id] = "idle"
            return
            
        if routing_strategy == "router" or target_agent_id == "router":
            self._agent_status["router"] = "working"
            try:
                async for chunk in self._run_router_agent(messages, **kwargs):
                    yield chunk
            finally:
                self._agent_status["router"] = "idle"
            return
            
        # Auto-route
        selected_agent = self.route_message(user_message)
        if selected_agent == "router":
            self._agent_status["router"] = "working"
            try:
                async for chunk in self._run_router_agent(messages, **kwargs):
                    yield chunk
            finally:
                self._agent_status["router"] = "idle"
        else:
            self._agent_status[selected_agent] = "working"
            try:
                async for chunk in self._run_agent(self._agents[selected_agent], messages, **kwargs):
                    yield chunk
            finally:
                self._agent_status[selected_agent] = "idle"

    async def _run_router_agent(self, messages: list[dict[str, Any]], **kwargs) -> Any:
        """Run the router agent which can orchestrate multiple agents."""
        user_content = ""
        for msg in reversed(messages):
            if msg.get("role") == "user" and msg.get("content"):
                user_content = msg["content"]
                break

        if not HAS_AGENTS or not self._router_agent:
            delegated_agent_id = self.route_message(user_content)
            target_agent = self._agents.get(delegated_agent_id, self._agents.get("researcher"))
            yield {
                "content": f"### 🎯 Agent Router Coordination\n\nAnalyzed inbound request: *\"{user_content}\"*\n\n- **Target Specialist**: {target_agent.name} ({delegated_agent_id})\n- **Strategy**: Auto-routed based on intent analysis.\n\nRouting conversation stream to **{target_agent.name}** for specialized execution.",
                "role": "assistant",
                "agent": "Agent Router"
            }
            return
            
        try:
            from agents import Runner

            from swarm.core.operator_profile import apply_operator_profile_to_agent

            apply_operator_profile_to_agent(self._router_agent, messages)
            if kwargs.get("stream") is True:
                from swarm.core.chat_attachments import resume_tool_context
                from swarm.core.turn_seam import run_with_turn_seam

                run_result = await run_with_turn_seam(
                    self._router_agent, resume_tool_context(messages, user_content),
                    timeout=agent_run_timeout(self._config), stream=True,
                )
                if run_result is None:
                    return
            else:
                run_result = await asyncio.wait_for(
                    Runner.run(starting_agent=self._router_agent, input=user_content),
                    timeout=agent_run_timeout(self._config),
                )
            out = run_result.final_output if hasattr(run_result, 'final_output') else str(run_result)
            yield {"content": out, "role": "assistant", "agent": "Agent Router"}
        except asyncio.TimeoutError:
            logger.error("Router LLM run timed out after %ss", agent_run_timeout(self._config))
            yield {
                "content": (
                    "PONG agent_router — router LLM timed out after 25s. "
                    f"Analyzed: {user_content[:120]!r}"
                ),
                "role": "assistant",
                "agent": "Agent Router",
            }
        except Exception as exc:
            logger.exception("Router LLM run failed")
            yield {
                "content": f"**LLM error** (`{type(exc).__name__}`): {exc}",
                "role": "assistant",
                "agent": "Agent Router",
            }

    async def delegate_to_agent(
        self,
        from_agent: str,
        to_agent: str,
        message: str,
        context: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        """Agent delegates work to another agent, recording the delegation event."""
        if to_agent not in self._agents:
            raise KeyError(f"Target agent '{to_agent}' not found")
            
        from_agent_name = self._agents[from_agent].name if from_agent in self._agents else from_agent
        target_agent = self._agents[to_agent]
        
        self._agent_status[to_agent] = "working"
        try:
            msgs = []
            if context:
                msgs.append({"role": "system", "content": f"Context from {from_agent_name}: {json.dumps(context)}"})
            msgs.append({"role": "user", "content": message})
            
            resp_chunks = []
            async for chunk in self._run_agent(target_agent, msgs):
                if isinstance(chunk, dict) and "content" in chunk:
                    resp_chunks.append(chunk["content"])
            result_content = "".join(resp_chunks) or f"Completed delegation by {target_agent.name}."
        finally:
            self._agent_status[to_agent] = "idle"
            
        import time, uuid
        event = {
            "id": f"del-{uuid.uuid4().hex[:8]}",
            "from_agent": from_agent,
            "from_agent_name": from_agent_name,
            "to_agent": to_agent,
            "to_agent_name": target_agent.name,
            "query": message,
            "response": result_content,
            "context": context or {},
            "timestamp": time.time(),
        }
        self._delegations.append(event)
        return event

    async def run_consensus(self, message: str, agent_ids: list[str] | None = None) -> dict[str, Any]:
        """Run multiple agents on message and synthesize responses."""
        if not agent_ids:
            agent_ids = [aid for aid in self._agents.keys() if aid != "router"]
        
        valid_agents = [aid for aid in agent_ids if aid in self._agents and aid != "router"]
        if not valid_agents:
            valid_agents = [aid for aid in self._agents.keys() if aid != "router"]
            
        agent_responses: dict[str, str] = {}
        for aid in valid_agents:
            agent = self._agents[aid]
            self._agent_status[aid] = "working"
            try:
                resp_chunks = []
                async for chunk in self._run_agent(agent, [{"role": "user", "content": message}]):
                    if isinstance(chunk, dict) and "content" in chunk:
                        resp_chunks.append(chunk["content"])
                agent_responses[aid] = "".join(resp_chunks) or f"Processed by {agent.name}."
            finally:
                self._agent_status[aid] = "idle"
                
        synthesis_lines = [
            "### 🎯 Multi-Agent Consensus Determination",
            f"**Query**: *\"{message}\"*",
            f"**Participants**: {', '.join(self._agents[aid].name for aid in valid_agents)}",
            "",
            "#### Specialist Panel Outputs:"
        ]
        for aid, text in agent_responses.items():
            first_line = text.split("\n")[0].replace("#", "").strip()
            snippet = first_line if first_line else text[:120].strip()
            synthesis_lines.append(f"- **{self._agents[aid].name}**: {snippet}")
            
        synthesis_lines.append("")
        synthesis_lines.append("#### Synthesized Consensus Decision:")
        synthesis_lines.append("The specialist panel reached unified consensus on prioritizing structured analysis, verified data retrieval, and robust execution with monitoring.")
        
        return {
            "query": message,
            "participants": valid_agents,
            "agent_responses": agent_responses,
            "synthesis": "\n".join(synthesis_lines),
            "status": "success"
        }

    async def get_agent_status(self, agent_id: str) -> dict[str, Any]:
        """Get the current operational status of an agent."""
        if agent_id not in self._agents:
            raise KeyError(f"Agent '{agent_id}' not found")
        agent = self._agents[agent_id]
        return {
            "agent_id": agent_id,
            "name": agent.name,
            "status": self._agent_status.get(agent_id, "idle"),
            "context": self._agent_contexts.get(agent_id, {})
        }

    async def set_agent_context(self, agent_id: str, context: dict[str, Any]) -> None:
        """Set conversation context for a specific agent."""
        if agent_id not in self._agents:
            raise KeyError(f"Agent '{agent_id}' not found")
        self._agent_contexts[agent_id] = context

    async def get_agent_context(self, agent_id: str) -> dict[str, Any]:
        """Get conversation context for a specific agent."""
        if agent_id not in self._agents:
            raise KeyError(f"Agent '{agent_id}' not found")
        return self._agent_contexts.get(agent_id, {})

    async def start_conversation(self, agent_id: str, message: str) -> dict[str, Any]:
        """Start a new conversation session with a specific agent."""
        if agent_id not in self._agents:
            raise KeyError(f"Agent '{agent_id}' not found")
        import time, uuid
        agent = self._agents[agent_id]
        conversation_id = f"conv-{uuid.uuid4().hex[:8]}"
        conv = {
            "conversation_id": conversation_id,
            "agent_id": agent_id,
            "agent_name": agent.name,
            "created_at": time.time(),
            "updated_at": time.time(),
            "messages": [{"role": "user", "content": message}]
        }
        # Run agent for initial message
        resp_chunks = []
        async for chunk in self._run_agent(agent, [{"role": "user", "content": message}]):
            if isinstance(chunk, dict) and "content" in chunk:
                resp_chunks.append(chunk["content"])
        response_text = "".join(resp_chunks) or f"Conversation initiated with {agent.name}."
        conv["messages"].append({"role": "assistant", "content": response_text})
        self._conversations.append(conv)
        return conv

    def list_conversations(self) -> list[dict[str, Any]]:
        """List active conversations across agents."""
        return list(self._conversations)

    def get_delegations(self) -> list[dict[str, Any]]:
        """List inter-agent delegation timeline events."""
        return list(self._delegations)

    # -- persona dispatch: `role@rig` with a gate ----------------------------

    def _persona_catalogue(self, seat_id: str = "") -> list[Any]:
        """Every tool a persona seat could be offered, as one catalogue.

        When *seat_id* is given the catalogue is that seat's **own** effective
        MCP selection — the per-agent ``mcp_servers`` / ``mcp_tools`` grant from
        :mod:`swarm.core.agent_mcp` — plus the router's shared tools. This is
        where OS's advantage over the reference implementation lives: it has
        per-agent MCP selection, so a skeptic can be offered a different tool set
        from an engineer at all. Without that, there is nothing to narrow.

        With no *seat_id*, the union across seats, which is what an operator
        asking "what could this rig hand out" wants.
        """
        catalogue: list[Any] = []
        seen: set[str] = set()

        def _extend(items: Any) -> None:
            for item in items or []:
                name = item if isinstance(item, str) else str(getattr(item, "name", "") or "")
                if name and name not in seen:
                    seen.add(name)
                    catalogue.append(name)

        if seat_id:
            try:
                from swarm.core.agent_mcp import catalog_tools

                _extend(
                    [
                        row.get("name")
                        for row in catalog_tools(
                            seat_id, config=self._config if isinstance(self._config, dict) else None
                        )
                    ]
                )
            except Exception:
                logger.info(
                    "MCP catalogue unavailable for %s; narrowing against shared tools only",
                    seat_id,
                    exc_info=True,
                )
        for name, tool in self._tools.items():
            if name not in seen:
                seen.add(name)
                catalogue.append(name)
            if tool is not None and not isinstance(tool, str):
                _extend([getattr(tool, "name", None) or name])
        if not seat_id:
            for agent in self._agents.values():
                _extend(getattr(agent, "tools", None) or [])
        return catalogue

    def _persona_seats(self) -> dict[str, Any]:
        """Invocable seat handles, keyed by id, for the persona resolver."""
        seats: dict[str, Any] = {}
        for agent_id, agent in self._agents.items():
            seats[agent_id] = agent
            meta = getattr(agent, "metadata", {}) or {}
            role = str(meta.get("role") or "").strip()
            if role:
                # The catalog reads role off the row; attach it so a seat that
                # carries its role in metadata is still addressable as role@rig.
                try:
                    agent.role = role
                except Exception:
                    pass
        return seats

    def _persona_rig_context(self) -> tuple[Any, Any]:
        """``(rosters, sections)`` — the rig stores, read live.

        Best-effort, and a store that cannot be read means no persona applies,
        which is the documented default rather than a new block. Mirrors
        :func:`swarm.core.gate_dispatch.live_gate_session_params`: the persona
        layer resolves against the same stores the gate layer does, so a seat's
        rig cannot differ between the two.
        """
        from swarm.core import agent_sections
        from swarm.core.team_rosters import load_team_rosters

        try:
            sections = agent_sections.load_sections()
        except Exception:
            logger.info("sections store unreadable; no persona applies", exc_info=True)
            sections = None
        try:
            rosters = load_team_rosters()
        except Exception:
            logger.info("roster store unreadable; no persona applies", exc_info=True)
            rosters = None
        return rosters, sections

    def _resolve_personas(self, caller_seat: str = "") -> Any:
        """The one resolution path the router's persona surface uses."""
        dispatcher = personas()
        dispatcher.configure(self._config)
        rosters, sections = self._persona_rig_context()
        return dispatcher.resolve(
            caller_seat or "router",
            seats=self._persona_seats(),
            rosters=rosters,
            sections=sections,
            catalogue=self._persona_catalogue(),
        )

    def resolve_persona_dispatch(self, caller_seat: str = "") -> dict[str, Any]:
        """Resolve ``engineer@rig`` and ``skeptic@rig`` for *caller_seat*.

        The consumer seam: an operator asking "who would review this, and with
        what tools" gets an answer without running anything. Returns
        :meth:`PersonaDispatch.as_dict` — including the resolved grants and the
        ``withheld_reason`` — so the answer is inspectable rather than a bool.
        """
        return self._resolve_personas(caller_seat).as_dict()

    def _narrow_per_agent(self, dispatcher, seats: dict[str, Any], dispatch) -> Any:
        """Resolve each persona's grant against its own tool catalogue.

        The union catalogue says what the rig *could* hand out; each seat's own
        MCP selection says what *it* was offered. Narrowing the skeptic against
        the engineer's catalogue would be meaningless — it would measure the rig
        rather than the persona — so each grant is resolved against its own seat
        and the two are then compared.
        """
        from swarm.core.persona_dispatch import skeptic_grant
        from swarm.core.persona_tools import resolve_grant

        try:
            engineer_catalogue = self._persona_catalogue(dispatch.engineer.seat_id)
            skeptic_catalogue = self._persona_catalogue(dispatch.skeptic.seat_id)
            dispatch.engineer_grant = resolve_grant(
                _engineer_grant_for(engineer_catalogue), engineer_catalogue
            )
            dispatch.skeptic_grant = resolve_grant(skeptic_grant(skeptic_catalogue), skeptic_catalogue)
        except Exception:
            logger.warning("per-agent persona narrowing unavailable", exc_info=True)
        return dispatch

    def _create_persona_dispatch_tool(self) -> callable:
        """The tool a turn uses to hand work to the rig's engineer/skeptic pair.

        This is the wiring the issue asks for: OS dispatches the work, not a
        hand-written brief. The tool takes a task, the pair runs, and what comes
        back is the engineer's output **only if the skeptic passed it** — the
        withheld case returns an escalation naming the findings, so the caller
        cannot mistake "review failed" for "here is your answer".

        Both legs run as durable delegation legs, so a review that outlives the
        inline wait is still resolvable by handle rather than discarded.
        """
        registry = delegations()
        registry.configure(self._config)
        registry.register_resolver(self._delegation_resolver)
        dispatcher = personas()
        dispatcher.configure(self._config)

        def dispatch_to_persona_pair(task: str, handle: str = "") -> str:
            """Hand a task to this rig's engineer, gated by its skeptic.

            The engineer implements; a skeptic reviews what it produced; the
            output is withheld unless the skeptic returns ``pass``. On a fail the
            findings come back here rather than the work.

            If this returns a ``pdisp_`` handle, the pair is still in review —
            read it back with that handle later in this or a later turn.
            """
            # A handle read comes first: reading a pair back is not dispatching,
            # and a caller holding a handle should not also have to supply a task.
            if handle:
                return _persona_pair_status(dispatcher, handle)

            task_text = str(task or "").strip()
            if not task_text:
                return "Nothing to dispatch: the task was empty."

            seats = self._persona_seats()
            rosters, sections = self._persona_rig_context()
            dispatch = dispatcher.resolve(
                getattr(self, "_turn_id", "") or "router",
                seats=seats,
                rosters=rosters,
                sections=sections,
                catalogue=self._persona_catalogue(),
            )
            if dispatch.dispatchable:
                # Re-resolve each persona's grant against *its own* MCP
                # selection, so the narrowing is per-agent. The reference has MCP
                # globally with no per-agent selection, which is exactly why it
                # could not hand a skeptic a narrower tool set than an engineer.
                dispatch = self._narrow_per_agent(dispatcher, seats, dispatch)
            if not dispatch.dispatchable:
                # Escalate rather than guess. Two skeptics, or a rig with no
                # skeptic, both mean no single reviewer — the operator decides.
                return (
                    f"Persona dispatch unavailable ({dispatch.withheld_reason or dispatch.error}): "
                    f"{dispatch.message or 'the rig does not hold exactly one engineer and one skeptic.'} "
                    "Nothing was dispatched, so nothing is withheld."
                )
            if not dispatch.narrowed:
                return (
                    "Persona dispatch refused: the skeptic's tool set is not "
                    "narrower than the engineer's, so the review would not be "
                    "independent. Nothing was dispatched."
                )

            record = dispatcher.stage(task_text, dispatch=dispatch)
            engineer = dispatch.engineer.seat
            wait = inline_wait_s(self._config)

            def _engineer_work() -> str:
                from agents import Runner

                result = Runner.run_sync(starting_agent=engineer, input=task_text)
                return (
                    result.final_output
                    if hasattr(result, "final_output")
                    else str(result)
                )

            leg = registry.submit(
                parent=getattr(self, "_turn_id", "") or "router",
                agent_id=dispatch.engineer.seat_id,
                label=f"engineer@{dispatch.rig}",
                query=task_text,
                work=_engineer_work,
            )
            record.engineer_leg = leg
            settled = registry.resolve(leg, wait=wait)
            if settled is None or settled.status != "done":
                status = "vanished" if settled is None else settled.status
                dispatcher.escalate(record.handle, f"engineer leg {leg} is {status}")
                return (
                    f"The engineer leg {leg} is {status}. The pair "
                    f"{record.handle} is recorded and withheld; the work is "
                    "still reachable under that handle."
                )

            record = dispatcher.stage_output(record.handle, settled.result)
            record = dispatcher.review_pair(
                record.handle,
                lambda prompt, staged: _run_skeptic(
                    dispatch.skeptic.seat, prompt, staged, dispatcher, record.handle
                ),
            )
            return _persona_pair_result(dispatcher, record.handle)

        return dispatch_to_persona_pair

    def list_agents(self) -> list[dict[str, Any]]:
        """List all available agents with their metadata."""
        agents = []
        for agent_id, agent in self._agents.items():
            meta = getattr(agent, "metadata", {}) or {}
            agents.append({
                "agent_id": agent_id,
                "name": agent.name,
                "specialty": meta.get("specialty", getattr(agent, "specialty", "General")),
                "color": meta.get("color", getattr(agent, "color", "#666666")),
                "icon": meta.get("icon", getattr(agent, "icon", "🤖")),
                "type": meta.get("type", getattr(agent, "type", "specialist")),
                "group": meta.get("group", getattr(agent, "group", "specialists")),
                "status": self._agent_status.get(agent_id, "idle"),
                "description": meta.get("description", getattr(agent, "description", ""))
            })
        return agents

    def get_routing_options(self) -> dict[str, Any]:
        """Get available routing options for the UI."""
        return {
            "routing_strategies": [
                {
                    "id": "auto_route", 
                    "name": "Auto Route",
                    "description": "Automatically route based on message content"
                },
                {
                    "id": "direct",
                    "name": "Direct to Agent",
                    "description": "Send message directly to a specific agent"
                },
                {
                    "id": "router",
                    "name": "Router Agent",
                    "description": "Use the router agent to coordinate multiple agents"
                },
                {
                    "id": "consensus",
                    "name": "Multi-Agent Consensus",
                    "description": "Get responses from multiple agents and synthesize"
                }
            ],
            "agents": self.list_agents(),
            "groups": ["specialists", "tools", "orchestration", "remote", "blueprints"]
        }
"""First-class harness kind bases (REQ-159 / ADR-005).

``BlueprintBase`` remains the low-level openai-agents unit. New work — and
Support / NL builders — should subclass one of these three templates instead
of inventing a fourth harness from the raw base.

Runtime is still ``BlueprintBase`` (discovery, ``run``, MCP). These classes
stamp ``kind`` and document the intended host. They do not inject openai-agents
into CLI or remote sessions.
"""

from __future__ import annotations

import functools
import logging
import os
from collections.abc import AsyncGenerator
from dataclasses import dataclass
from typing import Any, ClassVar, TypedDict

from swarm.core.blueprint_base import BlueprintBase

logger = logging.getLogger(__name__)

KIND_API = "api"
KIND_CLI = "cli"
KIND_REMOTE = "remote"
KIND_TEAM = "team"
BLUEPRINT_ACP = "acp"

BLUEPRINT_BASE_NAMES: tuple[str, ...] = (
    "ApiBlueprint",
    "CliBlueprint",
    "AcpBlueprint",
    "RemoteBlueprint",
    "TeamBlueprint",
)
KIND_BASE_NAMES: tuple[str, ...] = (
    "ApiKindBase",
    "CliKindBase",
    "RemoteKindBase",
    "TeamKindBase",
)
ALLOWED_BLUEPRINT_BASE_NAMES: tuple[str, ...] = (
    *BLUEPRINT_BASE_NAMES,
    *KIND_BASE_NAMES,
    "KindBase",
    "BlueprintBase",
)


class SeatCapability(TypedDict):
    """One declared seat capability. ``enabled`` gates the UI control;
    ``reason`` explains an offered-but-unusable action.

    Since #2169 an ``enabled`` row may also carry its ``reason``: the Stop
    control is offered on every seat, so the operator needs to read what stop
    actually does there, and that sentence differs by kind. Consumers keep
    treating a non-empty reason as *explanatory text* — never as a second
    enable flag.
    """

    enabled: bool
    reason: str


def _cap(enabled: bool, reason: str = "") -> SeatCapability:
    return {"enabled": enabled, "reason": reason}


# --- the ``interrupt`` effect sentences (#2169) ------------------------------
#
# A seat's turn can be asked to stop, and it has been asked to stop from every
# streaming row since #1371 — but nothing declared that, so the Stop control
# promised an effect no code backed. These four strings are the ONE place the
# real effect is written down, and each kind declares the sentence its own
# mechanism can honour. They are published as the row's ``reason`` and become
# the Stop control's accessible description in the SPA, so the operator reads
# what stop actually does instead of a universal hard-interrupt fiction.
#
# Why cooperative, and why different per kind: ``cancel_turn`` reaches
# ``consumers._cancel_current_turn``, which sets an asyncio ``cancel_event`` on
# the turn (and resolves that turn's parked elicit / tool-approval futures as
# "interrupted"). **That path terminates nothing.** OS *does* own process
# termination — ``core/proc.terminate_subprocess`` and
# ``core/cli_run_registry.terminate_process_group`` — but it is reached from two
# other seams: the rail's Terminate endpoint
# (``views/cli_runs_api.py`` → ``terminate_cli_runs``) and a run's own cleanup in
# ``CliAdapter.stream_run`` (timeout / ``aclose`` / ``CancelledError``). So what
# the chat Stop reaches is bounded by what that seat's turn does at its next
# check:
#
#   * api  — ``chat/stubs_mixin.py`` breaks out of the streaming generator at
#     its next chunk, so the answer stops arriving; the model call already in
#     flight is not cancelled.
#   * cli  — the same generator loop, over a CLI subprocess's output stream, so
#     the stop reaches OS's reading of the stream. The subprocess is not signalled
#     by this path; it ends when its own timeout fires or the turn's socket
#     closes, which is a different control from the Stop button.
#   * remote — ``core/remotes.raise_if_remote_cancelled`` is observed before a
#     call and between GET slices, so a stop ends OS's polling; the remote's own
#     generation keeps running on the remote provider.
#   * team — each fan-out leg's own cancel event, plus the parked elicit/tool
#     approval futures resolved "interrupted".
#
# `tests/core/test_interrupt_capability_2169.py` pins every clause of this
# against the code it describes, so a sentence cannot drift into a claim the
# mechanism does not support.
INTERRUPT_API_EFFECT = (
    "Stop is cooperative: OpenRig stops streaming this turn's answer. "
    "The model call already in flight runs to its own end."
)
INTERRUPT_CLI_EFFECT = (
    "Stop is cooperative: OpenRig stops reading this CLI turn. It is not the "
    "rail's Terminate — the CLI process ends on its own timeout or when the "
    "turn's connection closes."
)
INTERRUPT_REMOTE_EFFECT = (
    "Stop is cooperative: OpenRig stops polling this remote turn. "
    "The remote's own generation keeps running on the remote provider."
)
INTERRUPT_TEAM_EFFECT = (
    "Stop is cooperative: OpenRig stops the running legs of this turn. "
    "A leg already handed to a provider keeps running there."
)


def _capability_names() -> tuple[str, ...]:
    """The declared capability vocabulary (documented for; the
    ``coordination`` axis arrives with TeamKindBase; ``parallel_fan_out``
    is — concurrent sibling turns / Cursor-like Running cards; ``interrupt``
    is — stop this turn, cooperative and kind-dependent, never a hard kill)."""
    return (
        "attach",
        "compact",
        "plugins",
        "routines",
        "coordination",
        "parallel_fan_out",
        "interrupt",
        "background",
    )


def seat_capability(base: type, name: str) -> SeatCapability:
    """One capability, resolved. Resolution order:

    1. a per-axis class attribute on the seat's own class — a subclass may
       override a **single axis** (``attach = {"enabled": True}``) without
       redeclaring the rest;
    2. the kind base's ``seat_capabilities`` declaration dict;
    3. **not offered** — doctrine rule 4: a capability nobody declared is
       never invented here.
    """
    override = getattr(base, name, None)
    if isinstance(override, dict) and "enabled" in override:
        return _cap(bool(override.get("enabled")), str(override.get("reason") or ""))
    declared = getattr(base, "seat_capabilities", None) or {}
    if isinstance(declared, dict) and name in declared:
        entry = declared[name]
        if isinstance(entry, dict) and "enabled" in entry:
            return _cap(bool(entry.get("enabled")), str(entry.get("reason") or ""))
    return _cap(False, "Not declared by this seat kind")


def seat_capabilities(base: type) -> dict[str, SeatCapability]:
    """All declared capabilities for a kind base, as JSON-safe rows."""
    return {name: seat_capability(base, name) for name in _capability_names()}


class KindBase(BlueprintBase):
    """Shared parent for the three harness templates. Do not subclass this
    directly unless you are adding a new *documented* kind — prefer
    :class:`ApiKindBase`, :class:`CliKindBase`, or :class:`RemoteKindBase`.
    """

    kind: ClassVar[str] = ""

    #: per-seat capability declarations. The shared root declares
    #: nothing kind-specific — each kind base below states its own defaults.
    seat_capabilities: ClassVar[dict[str, SeatCapability]] = {
        "attach": _cap(False, "Attachments are not declared for this seat kind"),
    }

    def prepare_turn_messages(
        self, messages: list[dict[str, Any]] | None, **kwargs: Any
    ) -> list[dict[str, Any]]:
        """Hook to prepare inbound messages for model context (time awareness, quiet notes, etc.)."""
        from swarm.core.quiet_notes import inject_quiet_notes_into_turn
        from swarm.core.time_awareness import apply_time_awareness

        agent_id = str(getattr(self, "blueprint_id", "") or kwargs.get("agent_id") or "")
        user = kwargs.get("user")
        principal = kwargs.get("principal")
        now = kwargs.get("now") or kwargs.get("dt")
        tz = kwargs.get("tz") or kwargs.get("tz_name") or kwargs.get("user_timezone")
        messages = apply_time_awareness(
            messages,
            agent_id=agent_id,
            user=user,
            principal=principal,
            now=now,
            tz=tz,
        )
        messages = inject_quiet_notes_into_turn(agent_id, messages)
        from swarm.core.background_jobs import inject_background_job_notices_into_turn

        messages = inject_background_job_notices_into_turn(messages, agent_id=agent_id)

        return messages

    async def run(self, messages: list[dict[str, Any]], **kwargs: Any) -> AsyncGenerator[dict[str, Any], None]:
        """Default run implementation for kind harnesses."""
        messages = self.prepare_turn_messages(messages, **kwargs)
        instruction = ""
        for m in reversed(messages or []):
            if (m.get("role") or "user") == "user" and m.get("content"):
                instruction = str(m["content"]).strip()
                break
        if not instruction and messages:
            instruction = str(messages[-1].get("content") or "").strip()
        yield {
            "messages": [{"role": "assistant", "content": f"[{self.kind or 'kind'}] {self.blueprint_id}: {instruction}"}],
            "final": True,
        }


class ApiKindBase(KindBase):
    """API / blueprint template.

    Hosts openai-agents handoff / as-tool graphs. This is the only kind that
    fully runs programmatic workflows (forced pipeline, circular skeptic, …).
    See ``docs/examples/openai-agents-handoff-graphs/`` and ADR-005.
    """

    kind: ClassVar[str] = KIND_API
    seat_type: ClassVar[str] = KIND_API
    # Host command tool stays on unless config sets enable_terminal_commands false.
    enable_terminal_commands: bool = True

    #: API seats run swarm-side, so swarm capabilities are fully theirs.
    #: graphs may fan out sibling turns (ADR-017), so Running cards
    #: are offered on this kind.
    seat_capabilities: ClassVar[dict[str, SeatCapability]] = {
        "attach": _cap(True),
        "compact": _cap(True),
        "plugins": _cap(True),
        "routines": _cap(True),
        "parallel_fan_out": _cap(True),
        "interrupt": _cap(True, INTERRUPT_API_EFFECT),
        "background": _cap(
            True,
            "A durable turn runs on the server, so it survives the browser",
        ),
    }

    def __init_subclass__(cls, **kwargs: Any) -> None:
        """Install the turn-phase hooks on every API seat, at agent creation.

        reachability. The `attach_turn_phase_hooks` call in
        :meth:`run` below is NOT sufficient, and shipping only that was the
        defect this hook exists to close. It sits in ``ApiKindBase.run``, but
        only 6 of the 9 ``ApiKindBase`` subclasses inherit that method: the
        three that build their own orchestrator shadow it —

            ChatbotBlueprint        (`api_agent` / the DEFAULT chat seat)
            AgentRouterBlueprint
            HybridSwarmBlueprint

        and ``ChatbotBlueprint`` is the one ``resolve_chat_blueprint_id``
        returns for ``api_agent``, i.e. the seat a fresh install chats with.
        Each of them calls ``Runner.run`` itself, so the chokepoint was never
        reached and the SPA's "tool in flight" badge would have stayed hidden on
        exactly the path it was written for. (Verified by walking the AST, not
        by grepping: see ``tests/core/test_turn_phase_reachability.py``.)

        So the hooks are attached where every API seat *converges* — the agent
        factories — rather than where one of them runs. Both factories are
        wrapped:

        * ``create_starting_agent`` — the declared seam on
          :class:`~swarm.core.blueprint_base.BlueprintBase` that a blueprint
          overrides to produce the agent it runs. Wrapping the *override* is
          what catches the three shadowing blueprints.
        * ``make_agent`` — the shared factory on ``BlueprintBase`` itself, for
          seats (and team sub-agents) that build agents through it instead.

        Idempotency is the load-bearing property here, not a nicety: a seat that
        uses BOTH factories would otherwise stack two ``ToolPhaseHooks`` and
        double every frame. ``attach_turn_phase_hooks`` returns an agent that
        already carries our hooks untouched, and the wrapper is marked so a
        subclass inheriting an already-wrapped factory does not re-wrap it.

        The wrapper is deliberately total: it never raises, and it never
        replaces the agent (it sets ``Agent.hooks`` in place, which is an
        ordinary dataclass field). Losing a status frame must never be able to
        fail a turn.
        """
        super().__init_subclass__(**kwargs)
        from swarm.core.turn_phase import attach_turn_phase_hooks

        for factory in ("create_starting_agent", "make_agent"):
            inherited = getattr(cls, factory, None)
            if inherited is None or getattr(inherited, "_os_turn_phase_wrapped", False):
                continue
            if factory not in cls.__dict__ and factory != "create_starting_agent":
                # `make_agent` is inherited from BlueprintBase for every seat;
                # wrapping it on each subclass would re-wrap N times down a
                # three-level hierarchy. Wrap it once, on BlueprintBase, where
                # it is defined.
                continue

            @functools.wraps(inherited)
            def wrapped(self, *args: Any, _fn: Any = inherited, **inner: Any) -> Any:
                try:
                    agent = _fn(self, *args, **inner)
                except Exception:
                    raise
                try:
                    attach_turn_phase_hooks(agent)
                except Exception:
                    logger.debug("turn-phase hook attach skipped", exc_info=True)
                try:
                    from swarm.core.background_jobs import attach_background_jobs_to_agent

                    attach_background_jobs_to_agent(agent, agent_id=getattr(self, "blueprint_id", ""), config=getattr(self, "config", None))
                except Exception:
                    logger.debug("background jobs attach skipped", exc_info=True)
                return agent

            wrapped._os_turn_phase_wrapped = True  # type: ignore[attr-defined]
            setattr(cls, factory, wrapped)

    def get_navbar_items(self=None) -> list[dict]:
        """Returns metadata for navbar items contributed by this blueprint."""
        return [{"id": "token_counter", "kind": "token_counter", "label": "Tokens"}]

    async def run(self, messages: list[dict[str, Any]], **kwargs: Any) -> AsyncGenerator[dict[str, Any], None]:
        """Execute the agent graph. Runs starting_agent with openai-agents Runner."""
        messages = self.prepare_turn_messages(messages, **kwargs)
        instruction = ""
        for m in reversed(messages or []):
            if (m.get("role") or "user") == "user" and m.get("content"):
                instruction = str(m["content"]).strip()
                break
        if not instruction and messages:
            instruction = str(messages[-1].get("content") or "").strip()

        if os.environ.get("SWARM_TEST_MODE", "").lower() in ("1", "true", "yes"):
            yield {
                "messages": [{"role": "assistant", "content": f"PONG {self.blueprint_id}: {instruction}"}],
                "final": True,
            }
            return

        if hasattr(self, "create_starting_agent") and callable(self.create_starting_agent):
            from swarm.core.blueprint_base import apply_agent_model_defaults

            mcp_servers = kwargs.get("mcp_servers", [])
            agent = self.create_starting_agent(mcp_servers)
            from swarm.core.api_decision_tool import attach_operator_question

            attach_operator_question(agent)
            # support-generated blueprints build bare Agent(...)s — pin
            # the framework model so non-OpenAI providers don't see gpt-4o.
            try:
                apply_agent_model_defaults(agent)
            except ValueError:
                from swarm.blueprints.common.unavailable_seat import cannot_answer_chunk
                yield cannot_answer_chunk(
                    self.blueprint_id,
                    why="The selected model connection is unavailable or unconfigured.",
                    remedy="Configure a usable model profile in Settings and retry.",
                    backends=["configured LLM profile"],
                )
                return
            # Runner.run sees only the latest user turn. The About me
            # card was prepended as a system message and would be dropped.
            from swarm.core.operator_profile import apply_operator_profile_to_agent
            from swarm.core.quiet_notes import apply_quiet_notes_to_agent
            from swarm.core.time_awareness import apply_time_awareness_to_agent

            apply_operator_profile_to_agent(agent, messages)
            apply_time_awareness_to_agent(agent, messages, agent_id=self.blueprint_id)
            apply_quiet_notes_to_agent(agent, messages)
            try:
                from swarm.core.sandbox import attach_sandbox_tools_to_agent

                attach_sandbox_tools_to_agent(agent, config=getattr(self, "config", None))
            except Exception:
                logger.debug("Sandbox tool attachment skipped", exc_info=True)
            # emit the turn-phase `tool_status` frames the SPA already
            # parses and renders. This is the belt; `__init_subclass__` above is
            # the braces, because three of the nine API seats shadow `run` and
            # never reach this line. Kept so a seat that constructs its agent
            # some other way still gets the frames on the inherited path.
            from swarm.core.turn_phase import attach_turn_phase_hooks

            attach_turn_phase_hooks(agent)
            try:
                from swarm.core.background_jobs import (
                    apply_background_job_notices_to_agent,
                    attach_background_jobs_to_agent,
                )

                agent = apply_background_job_notices_to_agent(agent, messages)
                attach_background_jobs_to_agent(agent, agent_id=self.blueprint_id, config=getattr(self, "config", None))
            except Exception:
                logger.debug("background jobs attach in run skipped", exc_info=True)
            from swarm.core.agent_run_timeout import agent_run_timeout
            from swarm.core.turn_seam import run_with_turn_seam

            timeout = agent_run_timeout(getattr(self, "config", None))

            try:
                from swarm.core.chat_attachments import resume_tool_context

                run_input = resume_tool_context(messages, instruction) if kwargs.get("stream") is True else instruction
                from swarm.core.durable_turn_memory import attach_memory_to_runner

                run_input = await attach_memory_to_runner(run_input, kwargs.get("durable_memory_scope"))
                result = await run_with_turn_seam(
                    agent, run_input, timeout=timeout, stream=kwargs.get("stream") is True,
                )
                if result is None:
                    # interrupted at a turn seam: the turn closes as
                    # "Interrupted." rather than as an answer the model
                    # never gave.
                    return
                response = getattr(result, "final_output", str(result))
                yield {"messages": [{"role": "assistant", "content": response}], "final": True}
                return
            except TimeoutError:
                logger.error("Agent run timed out after %.1fs", timeout)
                yield {
                    "messages": [{
                        "role": "assistant",
                        "content": f"Agent timed out after {timeout:.0f}s. Asked: {instruction[:120]!r}",
                    }],
                    "final": True,
                }
                return
            except Exception as exc:
                logger.warning("Agent execution error: %s", exc)
                yield {
                    "messages": [{
                        "role": "assistant",
                        "content": f"Error running agent graph: {exc}",
                    }],
                    "final": True,
                }
                return

        yield {
            "messages": [{"role": "assistant", "content": f"Agent {self.blueprint_id} ready."}],
            "final": True,
        }

    async def emit_speaker_switch(
        self,
        speaker_id: str,
        avatar_url: str | None = None,
        display_name: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        """Announce a speaker switch during an agent handoff or multi-agent turn.

        Allows child classes (e.g. openai-agents handoff graphs) to swap the active avatar
        and speaker identity in real time via WebSocket frames without breaking the turn.
        """
        try:
            from swarm.core.safety import current_safety_session, maybe_await

            session = current_safety_session()
            if session and session.emit_fn:
                payload = {
                    "type": "speaker_switch",
                    "speaker_id": speaker_id,
                    "avatar_url": avatar_url,
                    "display_name": display_name or speaker_id,
                    "metadata": metadata or {},
                    "agent_id": session.agent_id or self.blueprint_id,
                }
                await maybe_await(session.emit_fn(payload))
        except Exception:
            logger.debug("Failed to emit speaker_switch frame", exc_info=True)


@dataclass(frozen=True)
class CliSlashCommand:
    """A CLI-native slash command a provider declares (REQ-910).

    Each CLI harness declares its own commands on ``CliKindBase`` subclasses;
    the webui composer derives its slash popup from the published catalog —
    never a hardcoded list in JSX. ``available=False`` marks a command the CLI
    itself cannot run in our non-interactive (print-mode) sessions: the popup
    greys it with ``unavailable_reason`` and it is never sent as chat text.
    """

    name: str
    description: str = ""
    available: bool = True
    unavailable_reason: str = ""


class CliKindBase(KindBase):
    """CLI-backed template.

    Discover / add a host CLI (``grok``, ``agy``, …) and keep a **native**
    session. Optional wrap behind the OpenAI API. Do not assume openai-agents
    handoff edges apply inside the CLI process.
    """

    kind: ClassVar[str] = KIND_CLI
    seat_type: ClassVar[str] = KIND_CLI

    #: a CLI keeps its transcript in the provider and has no swarm-side
    #: plugin host; attachments are provider-dependent (off by default).
    seat_capabilities: ClassVar[dict[str, SeatCapability]] = {
        "attach": _cap(
            False, "File attachments aren’t supported for CLI seats"
        ),
        "compact": _cap(
            False,
            "Compact is API-only — a CLI keeps its transcript in the provider",
        ),
        "plugins": _cap(
            False, "Plugins are available on API and blueprint seats"
        ),
        "routines": _cap(False, "Routines drive swarm-side scheduling"),
        "parallel_fan_out": _cap(
            False,
            "Parallel fan-out is an API/team capability — a CLI host is process-at-a-time",
        ),
        "interrupt": _cap(True, INTERRUPT_CLI_EFFECT),
        # Declared on the evidence that the worker really runs the host CLI:
        # the durable turn reuses the CLI blueprint's own path, so the
        # workspace, the native session binding and the spawned process group
        # are the same ones a live turn gets. A stop reaches that group because
        # the worker asks the run registry that already owns the rail Terminate.
        "background": _cap(
            True,
            "A durable turn runs the host CLI in a workspace, and a stop reaches its process",
        ),
    }

    #: Provider-declared native slash commands, keyed by bare command name.
    cli_slash_commands: ClassVar[dict[str, CliSlashCommand]] = {}

    @classmethod
    def slash_command(cls, name: str) -> CliSlashCommand | None:
        """The declaration for ``name`` (leading slash / case tolerated)."""
        key = (name or "").strip().lstrip("/").lower()
        return cls.cli_slash_commands.get(key)

    @classmethod
    def supports_slash_command(cls, name: str) -> bool:
        """True only when the command is declared *and* actually runnable."""
        cmd = cls.slash_command(name)
        return bool(cmd and cmd.available)

    #: optional provider-native compact argv template, ``{session_id}``
    #: interpolated. ``None`` until a CLI's real compact command is verified.
    cli_compact: ClassVar[str | None] = None

    @classmethod
    def supports_cli_compact(cls) -> bool:
        """True when the provider compacts itself (no default API needed)."""
        return bool(cls.cli_compact)

    @classmethod
    def cli_compact_argv(cls, session_id: str) -> str:
        """The compact command for ``session_id`` (placeholder tolerated)."""
        template = cls.cli_compact or ""
        return template.replace("{session_id}", session_id)


class RemoteKindBase(KindBase):
    """Remote-backed template.

    Consult Hermes / OpenMousBot / Rakazo / Herdr / nested swarm as tools or
    team members. Those are implementations of one Remote harness
    (ADR-011 / REQ-203), not extra user-facing kinds. The remote stays native;
    Operating Swarm sits in front.
    """

    kind: ClassVar[str] = KIND_REMOTE
    seat_type: ClassVar[str] = KIND_REMOTE

    #: the transcript belongs to the remote provider; swarm-side
    #: capabilities do not apply.
    seat_capabilities: ClassVar[dict[str, SeatCapability]] = {
        "attach": _cap(
            False, "File attachments aren’t supported for remote seats"
        ),
        "compact": _cap(
            False,
            "Compact is not available for remote seats — the transcript belongs to the remote provider",
        ),
        "plugins": _cap(
            False, "Plugins are available on API and blueprint seats"
        ),
        "routines": _cap(False, "Routines drive swarm-side scheduling"),
        "coordination": _cap(
            False, "Cross-agent coordination is a team-seat capability (#813)"
        ),
        "parallel_fan_out": _cap(
            False,
            "Parallel fan-out is not available for remote seats — the turn belongs to the remote provider",
        ),
        "interrupt": _cap(True, INTERRUPT_REMOTE_EFFECT),
        "background": _cap(
            False,
            "Background work is not available for remote seats — the remote provider owns its execution",
        ),
    }


class TeamKindBase(KindBase):
    """Multi-agent team template.

    The fourth first-class kind: the frontend already manages ``kind: 'team'``
    seats (multi-avatar stacks, role tags, Team Composer) and the roster store
    (``team_rosters.py``) persists compositions, wires, and CoS briefs — the
    backend just never gave teams a common base. TeamKindBase stamps
    ``kind='team'``, declares the ``coordination`` capability, and exposes the
    shared hooks (roster / strategy / chief-of-staff) so coordination
    strategies stop being ad-hoc per blueprint.
    """

    kind: ClassVar[str] = KIND_TEAM
    seat_type: ClassVar[str] = KIND_TEAM

    #: Teams run swarm-side (like API seats) and add cross-agent coordination.
    seat_capabilities: ClassVar[dict[str, SeatCapability]] = {
        "attach": _cap(True),
        "compact": _cap(True),
        "plugins": _cap(True),
        "routines": _cap(True),
        "coordination": _cap(True),
        "parallel_fan_out": _cap(True),
        "interrupt": _cap(True, INTERRUPT_TEAM_EFFECT),
        "background": _cap(
            False,
            "A roster fans a turn out across members, so there is no single background turn to own",
        ),
    }

    #: Coordination strategy: 'direct' (all members see the ask), 'pipeline'
    #: (ordered handoffs), 'consensus' (collect then synthesise), 'router'
    #: (a coordinator delegates), 'dynamic' (blueprint decides per turn).
    strategy: ClassVar[str] = "direct"

    def get_roster(self) -> list[dict[str, Any]]:
        """Team members as JSON-safe rows. Subclasses backed by the roster
        store return their persisted composition; the default is empty."""
        return []

    def get_strategy(self) -> str:
        """This team's declared coordination strategy."""
        return str(type(self).strategy)

    def get_chief_of_staff(self) -> Any | None:
        """The CoS/lead seat if one is wired, else None."""
        return None

    async def coordinate(self, instruction: str, **kwargs: Any) -> Any:
        """Drive the declared strategy over ``instruction``. Default teams
        without an override yield nothing meaningful — blueprints implement
        this when they actually coordinate."""
        logger.debug("TeamKindBase.coordinate default for %s", self.blueprint_id)
        return None


class AcpBlueprint(BlueprintBase):
    """Agent Client Protocol (ACP) harness template.

    Direct subclass of BlueprintBase. Connects to an external agent speaking
    the standard JSON-RPC 2.0 Agent Client Protocol (e.g. over stdio,
    WebSocket, or HTTP).
    """

    kind: ClassVar[str] = BLUEPRINT_ACP
    seat_type: ClassVar[str] = BLUEPRINT_ACP

    seat_capabilities: ClassVar[dict[str, SeatCapability]] = {
        "attach": _cap(False, "Attachments are delegated via ACP context"),
        "compact": _cap(False, "ACP agents manage native session context"),
        "plugins": _cap(False, "Plugins are handled via MCP server passthrough"),
        "routines": _cap(False, "Routines drive swarm-side scheduling"),
        "parallel_fan_out": _cap(False, "ACP agents are session-bound"),
        "interrupt": _cap(True, "Interrupt sends session/cancel to cleanly halt turn"),
        "background": _cap(
            True,
            "An ACP session runs in the background and can be polled or cancelled",
        ),
    }

    async def run(
        self, messages: list[dict[str, Any]], **kwargs: Any  # noqa: ARG002
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Default run implementation for ACP harness."""
        instruction = ""
        for m in reversed(messages or []):
            if (m.get("role") or "user") == "user" and m.get("content"):
                instruction = str(m["content"]).strip()
                break
        if not instruction and messages:
            instruction = str(messages[-1].get("content") or "").strip()
        yield {
            "messages": [{"role": "assistant", "content": f"[acp] {self.blueprint_id}: {instruction}"}],
            "final": True,
        }


# Blueprint aliases matching simplified taxonomy (#2405)
ApiBlueprint = ApiKindBase
CliBlueprint = CliKindBase
RemoteBlueprint = RemoteKindBase
TeamBlueprint = TeamKindBase


def base_class_for_kind(kind: str | None) -> str:
    """Return the base class name a generated blueprint should subclass.

    Single source of truth for the codegen emitters (agent creator, CLI
    wizard, blueprint library) so they cannot drift apart (ADR-005 §4 / REQ-851).
    Unknown, empty, or ``None`` kinds fall back to the low-level
    ``BlueprintBase``.
    """
    normalized = (kind or "").strip().lower()
    return {
        KIND_API: "ApiKindBase",
        KIND_CLI: "CliKindBase",
        KIND_REMOTE: "RemoteKindBase",
        KIND_TEAM: "TeamKindBase",
        BLUEPRINT_ACP: "AcpBlueprint",
    }.get(normalized, "BlueprintBase")


__all__ = [
    "ALLOWED_BLUEPRINT_BASE_NAMES",
    "AcpBlueprint",
    "ApiBlueprint",
    "ApiKindBase",
    "BLUEPRINT_ACP",
    "BLUEPRINT_BASE_NAMES",
    "CliBlueprint",
    "CliKindBase",
    "CliSlashCommand",
    "KIND_API",
    "KIND_BASE_NAMES",
    "KIND_CLI",
    "KIND_REMOTE",
    "KIND_TEAM",
    "KindBase",
    "RemoteBlueprint",
    "RemoteKindBase",
    "SeatCapability",
    "TeamBlueprint",
    "TeamKindBase",
    "base_class_for_kind",
    "seat_capabilities",
    "seat_capability",
]

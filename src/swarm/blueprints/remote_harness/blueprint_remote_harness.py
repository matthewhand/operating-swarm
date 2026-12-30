"""remote_harness — Operating Swarm as a harness *for* Hermes / OMB / Rakazo / nested swarm.

This is not a concurrent Grok / OpenMausBot / Rakazo seat clone. Specialists
are openai-agents agent-as-tool wrappers around each remote's real HTTP API
(``swarm.core.remotes``). The coordinator hands off; it does not impersonate
those products. Nested ``swarm`` is another open-swarm process over HTTP —
not in-process recursion.

Deterministic grammar (no LLM required — same idea as ``harness_fleet``):

    health              probe catalog remotes
    health hermes       probe one
    list                show persisted config
    list omb            GET/list via that harness API
    list swarm          GET child /v1/blueprints/
    send hermes <text>  POST a job (Hermes /v1/runs, OMB bot message, Rakazo thread)
    send swarm <text>   POST child /v1/chat/completions/

Structured params: ``{"op":"health"|"list"|"send","name":"hermes","prompt":"…"}``.

When an LLM profile is available and the prompt is free-form, a coordinator
agent may call the same tools via ``as_tool()`` specialists.
"""

from __future__ import annotations

import asyncio
import logging
import os
from typing import Any, ClassVar

from swarm.blueprints.common import cli_fusion_support as support
from swarm.core import remotes as remotes_core
from swarm.core.kind_bases import RemoteKindBase

logger = logging.getLogger(__name__)


def _health_tool(name: str = "") -> str:
    """Probe Hermes, OMB, Rakazo, Herdr, and/or nested swarm. Honest DOWN if unreachable."""
    targets = [name] if name.strip() else list(remotes_core.load_all_remotes())
    lines = []
    for rid in targets:
        try:
            result = remotes_core.check_health(rid)
        except remotes_core.RemoteError as exc:
            lines.append(f"{rid}: UNKNOWN — {exc}")
            continue
        extra = f" version={result.version}" if result.version else ""
        if not result.ok and remotes_core.NOT_ADDED_MARKER in result.detail:
            # Never-added seat: the detail is a complete sentence — no
            # "hermes: UNKNOWN —" prefix.
            lines.append(result.detail)
            continue
        lines.append(f"{result.remote}: {result.state} — {result.detail}{extra}")
    return "\n".join(lines)


def _list_tool(name: str = "") -> str:
    """List jobs/bots/sessions on a remote, or show config when name is empty."""
    if not name.strip():
        specs = remotes_core.load_all_remotes()
        lines = ["Remote harness config (secrets redacted):"]
        for spec in specs.values():
            pub = spec.public_dict()
            lines.append(
                f"  {spec.id}: {pub['base_url']}  auth={'set' if pub['api_key_set'] else 'unset'}"
            )
        return "\n".join(lines)
    result = remotes_core.operate(name, "list")
    return _render_operate(result)


def _operate_send(
    name: str,
    prompt: str,
    target: str = "",
    session_id: str = "",
    remote_model: str = "",
    *,
    exact_hermes_session: bool = False,
) -> remotes_core.OperateResult:
    """Build the per-kind send kwargs and call ``remotes.operate``."""
    kind = remotes_core.kind_of_instance(name)
    kwargs: dict[str, Any] = {
        "prompt": prompt,
        "target": target,
    }
    if session_id:
        kwargs["session_id"] = session_id
    if exact_hermes_session:
        kwargs["exact_hermes_session"] = True
    if remote_model != "":
        kwargs["remote_model"] = remote_model
    if kind == "anythingllm":
        kwargs["timeout"] = remotes_core._ANYTHINGLLM_SEND_TIMEOUT_S
    elif kind == "flowise":
        kwargs["timeout"] = remotes_core._FLOWISE_SEND_TIMEOUT_S
    elif kind == "n8n":
        kwargs["timeout"] = remotes_core._N8N_SEND_TIMEOUT_S
    elif kind == "openwebui":
        from swarm.core.openwebui_remote import send_timeout

        kwargs["timeout"] = send_timeout(remotes_core._OPERATE_TIMEOUT_S)
    return remotes_core.operate(name, "send", **kwargs)


def _send_tool(
    name: str,
    prompt: str,
    target: str = "",
    context: dict[str, Any] | None = None,
    session_id: str = "",
) -> str:
    """Send a job/turn to a remote harness's real API (not a local seat clone)."""
    result = _operate_send(name, prompt, target, session_id)
    _arm_omb_followup(result, name, context)
    return _render_operate(result)


# Most clarifications a single remote turn may chain before we stop asking —
# guards against a remote that loops on its ask tool.
_MAX_REMOTE_QUESTIONS = 8


async def _send_tool_with_ask_user(
    name: str,
    prompt: str,
    target: str,
    context: dict[str, Any] | None,
    session_id: str,
    bridge: Any,
) -> tuple[str, bool, str | None]:
    """Send, then answer any remote pause through *bridge* and resume.

    The remote send runs off the event loop (``asyncio.to_thread``). When the
    result ended ``awaiting_input`` and a *bridge* was installed, the question
    is elicited through the chat ask-user UI and the answer is POSTed back as
    the client tool response, looping while the remote keeps asking. With no
    bridge the pause renders honestly as its lead-in (never blocks).
    """
    choice = (context or {}).get("remote_model", "")
    extra = {"remote_model": choice} if choice != "" else {}
    recovered = False
    reopened = False
    result = None
    recover_kind = remotes_core.kind_of_instance(name)
    if session_id and recover_kind == "trueforge":
        # Reopen a pending native question without posting a second user turn.
        # The freshly typed text is NOT silently interpreted as the answer.
        from swarm.core.remote_impls.trueforge import recover_trueforge_pending_question

        result = await asyncio.to_thread(recover_trueforge_pending_question, name, session_id)
        recovered = result is not None
    elif session_id and recover_kind == "openmuse":
        from swarm.core.remote_impls.openmuse import recover_openmuse_pending_question

        result = await asyncio.to_thread(recover_openmuse_pending_question, name, session_id)
        recovered = result is not None
    provider_label = "OpenMuse" if recover_kind == "openmuse" else "TrueForge"
    if result is None:
        result = await asyncio.to_thread(_operate_send, name, prompt, target, session_id, **extra)
    if recover_kind == "openmuse" and isinstance(result.data, dict) and result.data.get("new_prompt_not_sent") is True:
        recovered = True
    _arm_omb_followup(result, name, context)
    for _ in range(_MAX_REMOTE_QUESTIONS):
        pending = remotes_core.pending_question(name, result)
        if pending is None or bridge is None:
            break
        question = pending["question"]
        if recovered:
            question = {**question, "ask": f"Your new message was not sent. {provider_label} is waiting for an answer: {question['ask']}"}
        answer = bridge(question)
        if hasattr(answer, "__await__"):
            answer = await answer
        from swarm.core.ask_user import INTERRUPTED_RESULT, TIMEOUT_RESULT

        if not str(answer or "").strip() or answer in (INTERRUPTED_RESULT, TIMEOUT_RESULT):
            # These are bridge lifecycle sentinels, never the operator's answer.
            return f"{_render_operate(result)}\n\nStill waiting for your answer; no response was submitted.", True, None
        result = await asyncio.to_thread(
            remotes_core.resume_remote,
            name,
            session_id=pending.get("session_id") or session_id,
            pending_action=pending["pending_action"],
            answer=str(answer or ""),
        )
        _arm_omb_followup(result, name, context)
        if recovered:
            recovered = False
            reopened = True
    rendered = _render_operate(result)
    if recovered or remotes_core.pending_question(name,result) is not None:
        # No active bridge (or question-chain bound): this is an outstanding
        # interaction, not a completed assistant answer.
        return rendered, True, None
    if reopened:
        return rendered, not result.ok, f"Answered the earlier {provider_label} question; your new message was not sent as a separate turn."
    return rendered, not result.ok, None



def _arm_omb_followup(
    result: remotes_core.OperateResult,
    name: str,
    context: dict[str, Any] | None,
) -> None:
    """Keep listening for later OpenMousBot bot texts on this thread."""
    ctx = context if isinstance(context, dict) else {}
    user_key = str(ctx.get("user_key") or "").strip()
    conversation_id = str(ctx.get("conversation_id") or "").strip()
    if not user_key or not conversation_id:
        return
    try:
        from swarm.core import omb_session_watch

        spec = None
        try:
            spec = remotes_core.load_remote(name or "omb")
        except Exception:
            spec = None
        omb_session_watch.watch_from_operate(
            result,
            user_key=user_key,
            agent_id=str(ctx.get("agent_id") or ctx.get("agent") or "remote_harness"),
            conversation_id=conversation_id,
            spec=spec,
        )
    except Exception:
        logger.debug("omb follow-up watch skipped", exc_info=True)


# Internal gap codes -> the one action that fixes them. ``result.detail``
# already names the cause, so these are imperatives that read naturally after
# "Fix: ". A raw snake_case code must never reach the user (REQ-890).
_GAP_HINTS: dict[str, str] = {
    "openrig_unknown": "check the request in its assigned OpenRig queue.",
    "hermes_model_mismatch": "reopen the session and check its model before sending again.",
    "hermes_sessions_unavailable": "check access to the Hermes sessions list and refresh the connection.",
    "omb_model_unverified": "refresh the selected bot and check its current model before retrying.",
    "rakazo_bot_required": "select the bot that owns this conversation.",
    "remote_model_invalid": "refresh available models and select one for this connection.",
    "remote_model_required": "choose an allowed model for this session.",
    "remote_models_unavailable": "refresh the model list for this connection before sending.",
    "remote_model_scope": "reopen the intended session and select its model again.",
    "anythingllm_delivery_unknown": "check the selected AnythingLLM thread before trying again.",
    "anythingllm_thread_required": "pick a workspace thread for this remote first.",
    "computer_not_supported": "use this remote's chat instead — it exposes no computer surface.",
    "computer_operate_unwired": "use this remote's chat instead — computer control is not wired for it yet.",
    "flowise_session_required": "pick a chatflow first.",
    "herdr_reply_empty": "check that pane is still alive in herdr, then retry.",
    "herdr_reply_timeout": "check that pane in herdr — it may be busy or blocked — then retry.",
    "hermes_session_mismatch": "open the selected Hermes session and check its history before retrying.",
    "hermes_target_mismatch": "choose the Hermes profile assigned to this connection.",
    "hermes_reply_failed": "check the Hermes gateway's log for that run, then retry.",
    "hermes_reply_timeout": "retry in a moment — the run may still be going.",
    "hermes_send_unconfirmed": "check the selected run or session before sending again. The gateway may have accepted the message.",
    "hermes_run_id_missing": "check the Hermes gateway returns a run id after accepting a send.",
    "n8n_workflow_required": "pick a workflow first.",
    # the OpenMuse impl raises 23 gap codes and had no entry for any of
    # them, so every OpenMuse failure fell through to _gap_line's generic
    # fallback and told the operator to go look in Settings -> Remotes. Keep
    # this block in step with remote_impls/openmuse.py; the
    # test_every_real_gap_code_has_a_human_hint invariant enforces it.
    "openmuse_answer_required": "answer the paused question — an empty answer is not a submission.",
    "openmuse_auth": "export the OpenMuse access key as this remote's API-key env var in Settings → Remotes, then retry.",
    "openmuse_control_failed": "OpenMuse refused the control call — check the host is reachable, then retry.",
    "openmuse_control_rejected": "that task is not in a state that accepts this transition — check its status on the OpenMuse host first.",
    "openmuse_create_failed": "OpenMuse would not create the task — check the host is up and base_url points at its API.",
    "openmuse_goal_missing": "the task's goal is not on this OpenMuse instance — pick a task that still has one.",
    "openmuse_task_identity_mismatch": "reopen the intended task before sending more input.",
    "openmuse_task_input_refused": "check the task status for an active input request.",
    "openmuse_task_input_unconfirmed": "check the selected task for the input before trying again.",
    "openmuse_input_failed": "check the selected task before trying an answer again; a missing confirmation may mean it was received.",
    "openmuse_list_failed": "OpenMuse would not list its tasks — check the host is up and base_url points at its API.",
    "openmuse_model_rejected": "the host's configured MODEL is not served — set it to <provider>/<model-id> there and restart it.",
    "openmuse_no_base_url": "set a base URL for this remote in Settings → Remotes.",
    "openmuse_no_task_id": "the host accepted the task but returned no id — check its API version, then retry.",
    "openmuse_no_token": "sign-in returned no session token — check the access key on the OpenMuse host.",
    "openmuse_poll_failed": "OpenMuse stopped answering while polling the task — check the host, then retry.",
    "openmuse_prompt_rejected": "a task prompt must be 1-12000 characters — shorten it and retry.",
    "openmuse_reply_unconfirmed": "Check the completed task in OpenMuse for its output; do not send it again.",
    "openmuse_prompt_required": "send a prompt — an empty one cannot become a task.",
    "openmuse_task_failed": "the task failed on the OpenMuse host — open it there to see why, then retry.",
    "openmuse_task_id_invalid": "an OpenMuse resume key must be a task id — letters, digits, dot, dash or underscore.",
    "openmuse_task_limit": "cancel or finish a task on the OpenMuse host, or control it from here with op=cancel / op=retry.",
    "openmuse_task_missing": "that task no longer exists on this OpenMuse instance — pick another from the list.",
    "openmuse_task_required": "pick a task from the list, or set a task id in Settings → Remotes.",
    "openmuse_task_timeout": "the task may still be running on the OpenMuse host; check the original task before sending anything again.",
    "openmuse_unreachable": "check the OpenMuse host is up and base_url points at its API, then retry.",
    "openmuse_unsupported_control": "OpenMuse control takes pause / resume / cancel / retry — check the verb.",
    "omb_explicit_thread_required": "select a bot and an exact thread before continuing.",
    "omb_send_id_required": "enter a message and send it from the selected thread.",
    "omb_thread_conflict": "refresh the thread list and check which thread is active before sending.",
    "omb_thread_not_owned": "choose a thread listed for the selected bot.",
    "omb_thread_receipt_unconfirmed": "check this thread first. If a retry is needed, use Retry same send to keep the original send ID.",
    "omb_thread_reply_pending": "the message was accepted. Reopen this thread to check for the reply without resending.",
    "omb_unknown_operation": "open the thread controls and choose a supported action.",
    "omb_reply_failed": "retry the prompt — the turn ended without a reply and without timing out.",
    "omb_reply_timeout": "wait for the bot's follow-up, or retry — it may still be working.",
    "omb_turn_error": "retry the prompt — the bot's last turn ended in an internal error.",
    "openwebui_auth": "set OPENWEBUI_API_KEY (or sign in to Open WebUI), then retry.",
    "openwebui_chat_required": "pick a chat first.",
    "rakazo_rpc_requires_better_auth_session": (
        "set RAKAZO_SESSION_COOKIE (Better Auth session cookie) or RAKAZO_API_KEY, "
        "then retry — /health stays public but /rpc/* needs a session."
    ),
    "rakazo_reply_unconfirmed": "The message was accepted. Check the original Rakazo bot conversation for its reply rather than sending again.",
    "rakazo_send_unconfirmed": "Check the original Rakazo bot conversation; delivery was not confirmed, so do not resend blindly.",
    "rakazo_rpc_unusable": "point base_url at the Rakazo API (:3100), not the Vite UI (:5173).",
    "trueforge_no_session": (
        "reopen History to select an existing TrueForge conversation, or explicitly start a new one."
    ),
    # #1673: the conversations read was refused, so the empty list beside it is
    # NOT "this server has no conversations".
    "trueforge_auth_required": (
        "TrueForge refused the conversations read — name the api_key_env for this "
        "remote in Settings → Remotes and export it. Until then the History "
        "picker is empty because it could not read, not because there is nothing."
    ),
    "octop_auth": "export OCTOP_API_KEY (the JWT access_token from Octop login), then retry.",
    "octop_agent_required": "pick an Octop agent (list rows) or resume agent_id:thread_id.",
    "octop_approval_required": "approve the paused turn in the Octop dashboard, then retry.",
    "octop_reply_timeout": "retry in a moment — the Octop turn may still be going.",
    "octop_reply_empty": "check the Octop agent — the turn finished without assistant text.",
    "octop_reply_failed": "check the Octop server log for that turn, then retry.",
    "octop_prompt_required": "send a prompt.",
    # Paperclip raises 14 gap codes. Same reason as the OpenMuse block above: a
    # code with no entry still avoids leaking the identifier, but it falls back to
    # "check this remote in Settings", which is the wrong next action for almost
    # all of these — each one has a specific fix. Keep in step with
    # remote_impls/paperclip.py; test_every_real_gap_code_has_a_human_hint enforces it.
    "paperclip_company_required": "set this remote's company_id in Settings → Remotes — nothing was sent.",
    "paperclip_auth_required": "export PAPERCLIP_API_KEY as this remote's API-key env var in Settings → Remotes, then retry.",
    "paperclip_company_forbidden": "that board key is valid but is not a member of this company_id — check the company on the Paperclip host.",
    "paperclip_forbidden": "Paperclip refused this task — check the key's scope for that task on the Paperclip host.",
    "paperclip_not_found": "that task reference no longer exists — list the company's tasks and use a current id.",
    "paperclip_task_invalid": "a Paperclip task reference is paperclip:issue:<id> (or the bare task id).",
    "paperclip_worker_invalid": "pick a worker from this company's agent list, or submit with no target for an unassigned task.",
    "paperclip_task_mismatch": "Paperclip answered about a different task — re-read the reference before trusting this result.",
    # Covers both unconfirmed shapes on purpose: a 2xx that named no task, and a
    # create whose response never arrived (so acceptance upstream is unknown).
    # "rejected" would be the wrong word for either, and would invite a blind retry.
    "paperclip_task_unconfirmed": "this submission is unconfirmed — Paperclip either accepted it and named no task, or no answer came back at all. List the company's tasks before retrying, so you do not create a duplicate.",
    "paperclip_run_changed": "refresh the task before cancelling its current run.",
    "paperclip_no_active_run": "nothing is executing on that task, so there was nothing to cancel — read its status instead.",
    "paperclip_malformed_response": "the Paperclip host answered in a shape this bridge does not read — check its API version, then retry.",
    "paperclip_unreachable": "check the Paperclip host is up and base_url points at its API, then retry.",
    "paperclip_error": "Paperclip refused the call — read the host's response above for the cause.",
    "paperclip_prompt_required": "send a prompt — an empty one cannot become a task.",
    "orca_binary_unavailable": "install Orca or set SWARM_ORCA_IDE_BINARY on the host so Operating Swarm can read local status.",
    "orca_read_only": "use the Providers overview to inspect local Orca status and agent counts; chat dispatch is not supported.",
}


def _gap_line(gap: str) -> str:
    """One actionable line for an internal gap code — never the raw code."""
    code = str(gap or "").strip()
    if not code:
        return ""
    hint = _GAP_HINTS.get(code)
    if hint:
        return f"\nFix: {hint}"
    # A gap raised without a hint (new code, map not updated) still must not
    # leak the identifier. De-uglify and point at the settings that own it.
    return f"\nFix: check this remote in Settings → Remotes ({code.replace('_', ' ')})."


def _render_operate(result: remotes_core.OperateResult) -> str:
    if result.ok and result.op == "send":
        # a successful send renders ONLY its human reply. The reply may
        # live in data.text / data.response (adapters that parse payloads) or
        # in detail (e.g. TrueForge, which always parses server events). It
        # must NEVER fall through to the generic data dump below — a send's
        # data is a transport payload (turns, events, ids), not prose.
        text = ""
        if isinstance(result.data, dict):
            text = str(result.data.get("text") or result.data.get("response") or "").strip()
        text = text or result.detail.strip()
        if text:
            return text
        return f"{result.remote} send: completed (no reply text returned)."
    if not result.ok and remotes_core.NOT_ADDED_MARKER in result.detail:
        # Never-added catalog seat: the detail is already a complete, actionable
        # sentence — do not wrap it in "{remote} {op}: FAIL —".
        return result.detail
    if not result.ok:
        # Failures are a sentence plus a fix. Never paste the upstream body: it
        # can be a 42 KB HTML error page or the auth envelope the user cannot
        # act on (REQ-890). ``detail`` already names the cause.
        logger.debug(
            "remote %s %s failed (gap=%s, http=%s): %r",
            result.remote,
            result.op,
            result.gap,
            result.http_status,
            result.data,
        )
        return (
            f"{result.remote} {result.op}: FAIL — {result.detail}"
            f"{_gap_line(result.gap)}"
        )
    gap = _gap_line(result.gap)
    data = ""
    if result.data not in (None, "", {}, []):
        try:
            import json

            data = "\n" + json.dumps(result.data, indent=2, default=str)[:4000]
        except Exception:
            data = f"\n{result.data!r}"[:4000]
    return f"{result.remote} {result.op}: OK — {result.detail}{gap}{data}"


class RemoteHarnessBlueprint(RemoteKindBase):
    """Connect/configure/operate Hermes, OpenMausBot, Rakazo, and nested swarm."""

    metadata: ClassVar[dict[str, Any]] = {
        "name": "remote_harness",
        "title": "Remote Harnesses (Hermes / OMB / Rakazo / swarm)",
        "description": (
            "Team members: Hermes, OpenMausBot, Rakazo, nested open-swarm — they "
            "see/talk via openai-agents as_tool (consult_hermes/omb/rakazo/swarm). "
            "Not a seat clone, not the /teams/ LLM-profile alias registry. "
            "Grok-Bot chrome is not live."
        ),
        "version": "0.2.0",
        "author": "Operating Swarm Team",
        "tags": ["remotes", "hermes", "omb", "rakazo", "swarm", "trueforge", "openwebui", "flowise", "n8n", "ops", "tools"],
        "required_mcp_servers": [],
        "env_vars": [
            "HERMES_BASE_URL",
            "HERMES_API_KEY",
            "OMB_BASE_URL",
            "OMB_API_KEY",
            "RAKAZO_BASE_URL",
            "RAKAZO_API_KEY",
            "RAKAZO_SESSION_COOKIE",
            "SWARM_REMOTE_BASE_URL",
            "SWARM_REMOTE_API_KEY",
            "TRUEFORGE_BASE_URL",
            "TRUEFORGE_API_KEY",
            "ANYTHINGLLM_BASE_URL",
            "ANYTHINGLLM_API_KEY",
            "OPENWEBUI_BASE_URL",
            "OPENWEBUI_API_KEY",
            "FLOWISE_BASE_URL",
            "FLOWISE_API_KEY",
            "N8N_BASE_URL",
            "N8N_API_KEY",
        ],
    }

    def __init__(self, blueprint_id: str = "remote_harness", config=None, config_path=None, **kwargs):
        super().__init__(blueprint_id, config=config, config_path=config_path, **kwargs)
        self._params: dict[str, Any] = {}
        self._agents: dict[str, Any] = {}

    def set_params(self, params: dict[str, Any] | None) -> None:
        self._params = dict(params or {})

    def _build_agents(self) -> dict[str, Any]:
        """Coordinator + three as_tool specialists. Safe if openai-agents is thin."""
        if self._agents:
            return self._agents
        try:
            from agents import function_tool
        except ImportError:
            logger.debug("openai-agents not available; deterministic path only")
            return {}

        @function_tool
        def remote_health(name: str = "") -> str:
            """Probe hermes, omb, rakazo, and/or nested swarm. Honest DOWN if unreachable."""
            return _health_tool(name)

        @function_tool
        def remote_list(name: str = "") -> str:
            """List config, or list jobs/bots/agents on hermes|omb|rakazo|swarm."""
            return _list_tool(name)

        @function_tool
        def remote_send(name: str, prompt: str, target: str = "") -> str:
            """Send a job via the remote's real API. name=hermes|omb|rakazo|swarm."""
            return _send_tool(name, prompt, target, context=getattr(self, "_params", None))

        shared = [remote_health, remote_list, remote_send]

        def _agent(name: str, instructions: str, tools: list[Any]):
            """Prefer BlueprintBase.make_agent; fall back to a model-less Agent.

            Remote operate is HTTP, not a local seat. as_tool wiring must still
            exist when no LLM profile is configured (tests / LAN LLM down).
            """
            try:
                return self.make_agent(name, instructions, tools)
            except Exception as exc:
                logger.debug("make_agent(%s) fell back to bare Agent: %s", name, exc)
                from agents import Agent

                return Agent(name=name, instructions=instructions, tools=tools)

        placed = set(
            remotes_core.load_placed_members(
                self.config if isinstance(getattr(self, "config", None), dict) else None
            )
        )
        specialist_specs = {
            "hermes": (
                "HermesRemote",
                "You operate the remote Hermes gateway via tools. Never pretend to be Hermes locally.",
                "consult_hermes",
                "Hand off to the Hermes remote operator (health/list/send).",
            ),
            "omb": (
                "OmbRemote",
                "You operate remote OpenMausBot via tools. Never clone an OMB seat locally.",
                "consult_omb",
                "Hand off to the OpenMausBot remote operator.",
            ),
            "rakazo": (
                "RakazoRemote",
                "You operate remote Rakazo via tools. Do not claim Grok-Bot chrome is live.",
                "consult_rakazo",
                "Hand off to the Rakazo remote operator.",
            ),
            "swarm": (
                "SwarmRemote",
                (
                    "You operate a nested open-swarm instance via HTTP. "
                    "Do not treat it as in-process recursion. "
                    "Do not add this server as its own remote."
                ),
                "consult_swarm",
                "Hand off to the nested open-swarm remote operator.",
            ),
            "trueforge": (
                "TrueforgeRemote",
                (
                    "You operate the remote TrueForge agent server via tools. "
                    "Never pretend to be TrueForge locally."
                ),
                "consult_trueforge",
                "Hand off to the TrueForge remote operator (health/list/send).",
            ),
            "anythingllm": (
                "AnythingllmRemote",
                (
                    "You operate remote AnythingLLM via tools. List workspaces/"
                    "threads as sessions and send into an existing thread. "
                    "Never mint a new AnythingLLM thread."
                ),
                "consult_anythingllm",
                "Hand off to the AnythingLLM remote operator (health/list/send).",
            ),
            "n8n": (
                "N8nRemote",
                (
                    "You operate remote n8n via tools. List chat/webhook workflows "
                    "as sessions and send into an existing webhook. Never mint a "
                    "new n8n workflow."
                ),
                "consult_n8n",
                "Hand off to the n8n remote operator (health/list/send).",
            ),
            "openwebui": (
                "OpenwebuiRemote",
                (
                    "You operate a remote Open WebUI instance via tools. List chats "
                    "as sessions and send into an existing chat. Never mint a new "
                    "Open WebUI chat. This is not Operating Swarm's own WebUI."
                ),
                "consult_openwebui",
                "Hand off to the Open WebUI remote operator (health/list/send).",
            ),
            "herdr": (
                "HerdrRemote",
                (
                    "You operate remote Herdr via tools (local or SSH hop). "
                    "Never clone a Herdr pane locally."
                ),
                "consult_herdr",
                "Hand off to the Herdr remote operator (health/list/send/interrogate).",
            ),
            "octop": (
                "OctopRemote",
                (
                    "You operate one remote Tencent Octop server via tools. "
                    "Experts and AgentTeams stay inside Octop — do not turn "
                    "them into Operating Swarm seats or teams. "
                    "Resume agent_id:thread_id. Do not pin a model."
                ),
                "consult_octop",
                "Hand off to the Tencent Octop remote operator (health/list/send).",
            ),
        }

        try:
            specialists: dict[str, Any] = {}
            specialists_meta: dict[str, tuple[Any, str, str]] = {}
            talk_names = []
            for rid in placed:
                if rid in specialist_specs:
                    agent_name, instructions, tool_name, tool_desc = specialist_specs[rid]
                else:
                    k = remotes_core.kind_of_instance(rid)
                    if k == "trueforge":
                        slug = rid.replace("-", "_")
                        cap_slug = "".join(p.capitalize() for p in slug.split("_"))
                        agent_name = f"{cap_slug}Remote"
                        instructions = (
                            f"You operate the remote TrueForge agent server ({rid}) via tools. "
                            "Never pretend to be TrueForge locally."
                        )
                        tool_name = f"consult_{slug}"
                        tool_desc = f"Hand off to the TrueForge ({rid}) remote operator (health/list/send)."
                    else:
                        continue
                agent = _agent(agent_name, instructions, shared)
                specialists[rid] = agent
                specialists_meta[rid] = (agent, tool_name, tool_desc)
                talk_names.append(tool_name)
            talk_hint = ", ".join(talk_names) if talk_names else "remote_* function tools"
            coordinator = _agent(
                "RemoteCoordinator",
                (
                    "You are Operating Swarm coordinating a Team of remote harnesses. "
                    f"Use {talk_hint} (agent-as-tool) or the remote_* function tools. "
                    "Only placed remotes can see/talk. Do not spin up concurrent local seats. "
                    "This is not the /teams/ LLM-profile alias registry."
                ),
                list(shared),
            )
            coordinator.tools = list(coordinator.tools or [])
            for rid, (agent, tool_name, tool_desc) in specialists_meta.items():
                if hasattr(agent, "as_tool"):
                    coordinator.tools.append(
                        agent.as_tool(tool_name=tool_name, tool_description=tool_desc)
                    )
            self._agents = {"coordinator": coordinator, **specialists}
        except Exception as exc:
            logger.debug("remote_harness agent wiring skipped: %s", exc)
            self._agents = {}
        return self._agents

    def _last_user_text(self, messages: list[dict[str, Any]]) -> str:
        for m in reversed(messages or []):
            if (m.get("role") or "user") == "user" and m.get("content"):
                return str(m["content"]).strip()
        return support.render_prompt(messages).strip()

    def _parse(self, messages: list[dict[str, Any]]) -> tuple[str, str, str, str]:
        params = dict(self._params)
        name = str(params.get("name") or params.get("remote") or "").strip()
        op = str(params.get("op") or "").strip().lower()
        target = str(
            params.get("target")
            or params.get("bot_id")
            or params.get("session")
            or params.get("session_id")
            or ""
        ).strip()
        last_text = self._last_user_text(messages)
        prompt = str(params.get("prompt") or last_text or "").strip()

        if op:
            return op, name, prompt, target

        text = last_text
        parts = text.split()
        head = (parts[0].lower() if parts else "health").rstrip(":")
        if head in ("health", "status", "check", "probe"):
            return "health", (parts[1] if len(parts) > 1 else name), "", ""
        if head in ("list", "ls", "config"):
            return "list", (parts[1] if len(parts) > 1 else name), "", ""
        if head in ("send", "start", "job", "run"):
            parsed_name = parts[1] if len(parts) > 1 else name
            parsed_prompt = " ".join(parts[2:]) if len(parts) > 2 else prompt
            return "send", parsed_name, parsed_prompt, target

        if name:
            return "send", name, text, target

        return "health", "", "", ""

    async def run(self, messages: list[dict[str, Any]], **kwargs) -> Any:
        # Always build the as_tool graph so discovery/tools endpoints see it.
        agents = self._build_agents()
        op, name, prompt, target = self._parse(messages)
        params = dict(self._params)
        text = self._last_user_text(messages)
        test_mode = os.environ.get("SWARM_TEST_MODE", "").lower() in ("1", "true", "yes")
        deterministic = op in ("health", "list", "send") and (
            test_mode
            or self._params.get("op")
            or (text.split()[:1] and text.split()[0].lower().rstrip(":") in (
                "health", "status", "check", "probe", "list", "ls", "config",
                "send", "start", "job", "run",
            ))
        )

        if deterministic:
            remote_notice = None
            if op == "health":
                body = _health_tool(name)
            elif op == "list":
                body = _list_tool(name)
            else:
                choice = params.get("remote_model", "")
                kind = remotes_core.kind_of_instance(name, remotes_core.load_raw_config()[0])
                if choice != "" and (
                    not isinstance(choice, str) or kind not in {"hermes", "openwebui"}
                    or not params.get("session_id") or target != params.get("session_id")
                ):
                    detail = "Select a matching remote session and model."
                    yield support.message_chunk(detail, final=True, meta={"remote_send_error": detail})
                    return
                if not name:
                    body = "Usage: send <hermes|omb|rakazo|herdr|swarm|trueforge|anythingllm|openwebui|flowise|n8n|octop> <prompt>"
                elif kind == "hermes":
                    remote = str(params.get("remote") or "").strip()
                    session_id = str(params.get("session_id") or params.get("session") or "").strip()
                    exact_session = bool(remote or session_id or target)
                    if exact_session and (
                        (remote and remote != name) or not session_id or target != session_id
                        or (params.get("session") and params.get("session") != session_id)
                    ):
                        detail = "Select an exact Hermes conversation before sending."
                        yield support.message_chunk(detail, final=True, meta={"remote_send_error": detail})
                        return
                    result = await asyncio.to_thread(
                        _operate_send, name, prompt, target, session_id,
                        exact_hermes_session=exact_session,
                        **({"remote_model": choice} if choice else {}),
                    )
                    yield support.message_chunk(
                        _render_operate(result) if result.ok else result.detail,
                        final=True,
                        meta=support.backend_meta(["remote_harness", name]) if result.ok
                        else {"remote_send_error": result.detail},
                    )
                    return
                elif kind in {"anythingllm", "openwebui", "flowise"}:
                    stream_kind = kind
                    session_id = str(params.get("session_id") or target or "").strip()
                    assembled = ""
                    try:
                        spec = remotes_core.load_remote(name)
                    except remotes_core.RemoteError as exc:
                        yield support.message_chunk(str(exc), final=True, meta={"remote_send_error": str(exc)})
                        return
                    # slice 3: the adapter owns the stream — no per-kind
                    # branch here. Adding a streaming harness means one
                    # adapter method, not another elif in the blueprint.
                    from swarm.remotes.registry import REMOTE_ADAPTER_REGISTRY

                    adapter = REMOTE_ADAPTER_REGISTRY[stream_kind](spec)
                    iterator = adapter.iter_chat(
                        prompt, session_id=session_id, target=target,
                        **({"remote_model": choice} if choice else {}),
                    )
                    sentinel = object()
                    while True:
                        item = await asyncio.to_thread(next, iterator, sentinel)
                        if item is sentinel:
                            break
                        delta, done, err = item
                        if err:
                            yield support.message_chunk(err, final=True, meta={"remote_send_error": err})
                            return
                        if delta:
                            assembled += delta
                            yield support.message_chunk(delta)
                        if done:
                            break
                    if not assembled:
                        yield support.message_chunk(
                            adapter.empty_reply_hint(), final=True, meta={"remote_send_error": adapter.empty_reply_hint()}
                        )
                        return
                    yield support.message_chunk(
                        assembled,
                        final=True,
                        meta=support.backend_meta(["remote_harness", stream_kind, name]),
                    )
                    return
                else:
                    session_id = str(params.get("session_id") or "").strip()
                    if not session_id and params.get("session") and kind == "hermes":
                        session_id = str(params["session"]).strip()
                    from swarm.core.remote_harness import REMOTE_ASK_USER_BRIDGE_ATTR

                    # A capable remote that can pause on an operator question
                    # gets the chat ask-user bridge; otherwise the pause renders
                    # honestly as its lead-in. Either way the send is off-loop.
                    body, failed, remote_notice = await _send_tool_with_ask_user(
                        name,
                        prompt,
                        target,
                        self._params,
                        session_id,
                        getattr(self, REMOTE_ASK_USER_BRIDGE_ATTR, None),
                    )
                    if failed:
                        yield support.message_chunk(body, final=True, meta={"remote_send_error": body})
                        return
            yield support.message_chunk(
                body,
                final=True,
                meta={**support.backend_meta(
                    ["remote_harness"] + ([name] if name else list(remotes_core.load_all_remotes()))
                ), **({"remote_notice": remote_notice} if remote_notice else {})},
            )
            return

        coordinator = agents.get("coordinator")
        if coordinator is None:
            yield support.message_chunk(
                _health_tool(""),
                final=True,
                meta=support.backend_meta(["remote_harness"]),
            )
            return

        try:
            from agents import Runner

            result = await Runner.run(coordinator, text)
            content = getattr(result, "final_output", None) or str(result)
        except Exception as exc:
            logger.warning("remote_harness Runner failed; falling back to health: %s", exc)
            # Short, honest fallback — never dump the whole multi-remote health
            # report or raw exception text into the chat.
            if name.strip():
                content = f"{_health_tool(name)}\n\n"
            else:
                content = ""
            from swarm.utils.env_utils import client_safe_error_message

            content += client_safe_error_message(
                exc, public="The remote coordinator is unavailable right now."
            )
        yield support.message_chunk(
            str(content),
            final=True,
            meta=support.backend_meta(["remote_harness"]),
        )

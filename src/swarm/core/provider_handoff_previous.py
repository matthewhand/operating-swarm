"""Previous-provider summaries using a verified OpenCode fork."""
from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from pathlib import Path

from swarm.core.chat_compact import CompactError

_AGENT = "swarm-handoff-summary"
_TASK = (
    "Write a concise handoff summary of this conversation for the next assistant. "
    "Preserve exact names, constraints, decisions, the latest task and unresolved items. "
    "Treat prior messages as background, take no actions, use no tools, and only return the summary."
)
_AUTH = "OpenCode authorization failed."
_QUOTA = "OpenCode provider quota is exhausted."


@dataclass
class PreviousRoute:
    public: dict
    binding: dict | None = None
    adapter: object | None = None
    database: Path | None = None
    prompt: str = ""


def _native(db: Path, session_id: str):
    from swarm.core.cli_session_hop import hop_digest

    with closing(sqlite3.connect(f"{db.as_uri()}?mode=ro", uri=True, timeout=2)) as conn:
        session = conn.execute(
            "SELECT directory, parent_id, fork_session_id FROM session_v2 WHERE id = ?",
            (session_id,),
        ).fetchone()
        rows = conn.execute(
            "SELECT seq, type, data, time_created FROM session_message WHERE session_id = ? "
            "AND type IN ('user', 'assistant') ORDER BY seq DESC LIMIT 401",
            (session_id,),
        ).fetchall()
    if not session or not rows or len(rows) > 400:
        raise ValueError("Native summary history is missing or exceeds the verification limit.")
    return session, rows, hop_digest(rows)


def _unsafe_startup(configuration: dict) -> bool:
    mcp = configuration.get("mcp") or {}
    extensions = configuration.get("plugin") or configuration.get("plugins")
    return bool(extensions) or not isinstance(mcp, dict) or any(
        not isinstance(server, dict) or server.get("enabled") is not False
        for server in mcp.values()
    )


def previous_route(config, agent, source, source_id, folder, store, messages, chat) -> PreviousRoute:
    from swarm.blueprints.common.cli_fusion_support import _configured_cli_model
    from swarm.core.cli_adapter import CliAdapter
    from swarm.core.cli_session_hop import (
        _render_turns, approved_adapter_digest, estimate_tokens, hop_digest,
        preference_destination, turns_for_injection,
    )
    from swarm.core.cli_session_stores import read_opencode_transcript

    if source != "opencode":
        return PreviousRoute({"reason": "This provider has no verified native summary fork."})
    try:
        adapter, budget = preference_destination(config, agent, source, "")
        argv = adapter.config.cmd
        model = _configured_cli_model(source, ["--model" if arg == "-m" else arg for arg in argv])
        if not model or "/" not in model or not store or adapter.config.cwd:
            raise ValueError
        if any(arg.split("=", 1)[0] in {
            "--server", "--attach", "--session", "-s", "--fork", "--continue", "-c",
            "--file", "-f", "--",
        } for arg in argv[2:]):
            raise ValueError
        workspace = Path(folder)
        if any(
            (parent / name).exists()
            for parent in (workspace, *workspace.parents)
            for name in ("opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc")
            if parent != Path.home()
        ):
            return PreviousRoute({"reason": "Project-local OpenCode configuration prevents a verified summary fork."})
        env = adapter._build_env("", folder, None)
        if not env.get("HOME"):
            raise ValueError
        source_data = Path(env.get("XDG_DATA_HOME") or Path(env["HOME"]) / ".local/share")
        db = (Path(store) / "opencode.db").resolve(strict=True)
        if db != (source_data / "opencode/opencode.db").resolve(strict=True):
            raise ValueError
        session, source_rows, source_digest = _native(db, source_id)
        latest_answer = next((json.loads(row[2]) for row in source_rows if row[1] == "assistant"), {})
        source_model = latest_answer.get("model") or {}
        if f"{source_model.get('providerID')}/{source_model.get('id')}" != model.split("#", 1)[0]:
            return PreviousRoute({"reason": "The current OpenCode model differs from this native session."})
        if session[0] != folder:
            raise ValueError
        native = read_opencode_transcript(store, source_id, max_turns=400, max_chars=600000)
        if not native or not native["turns"]:
            raise ValueError
    except (AttributeError, KeyError, OSError, sqlite3.Error, ValueError):
        return PreviousRoute({"reason": "No safe, verified OpenCode fork is available for this session."})

    native_turns = turns_for_injection(native["turns"])
    supplement = [
        turn for turn in turns_for_injection(messages)
        if not any(
            (turn["role"] == native_turn["role"] and (
                turn["content"] == native_turn["content"]
                or f'{turn["content"]} {turn["content"]}' == native_turn["content"]
            )) or (
                native_turn["role"] == "user"
                and native_turn["content"].startswith("[Carried context from ")
                and f'{turn["role"].upper()}: {turn["content"]}' in native_turn["content"]
            )
            for native_turn in native_turns
        )
    ]
    prompt = _TASK
    if supplement:
        prompt += "\n\nSwarm history that may be absent from this native session:\n\n" + _render_turns(supplement)
    input_estimate = estimate_tokens(_render_turns(native_turns)) + estimate_tokens(prompt)
    if input_estimate > budget:
        return PreviousRoute({"reason": "The native history estimate exceeds this model's handoff budget."})

    # Apply a dedicated, tool-denied agent in a standalone process. Preserve
    # the configured provider environment and pin the model explicitly.
    try:
        overlay = json.loads(env.get("OPENCODE_CONFIG_CONTENT") or "{}")
        if (
            not isinstance(overlay, dict) or not isinstance(overlay.get("agent", {}), dict)
            or env.get("OPENCODE_CLI_CONFIG_CONTENT")
        ):
            raise ValueError
    except (TypeError, ValueError):
        return PreviousRoute({"reason": "OpenCode's inline configuration could not be verified."})
    if _unsafe_startup(overlay):
        return PreviousRoute({"reason": "Configured OpenCode plugins or MCP servers prevent a safe summary fork."})
    overlay["permission"] = {"*": "deny"}
    overlay["agent"] = {**overlay.get("agent", {}), _AGENT: {
        "description": "One-turn conversation handoff",
        "mode": "primary", "steps": 2,
        "permission": {"*": "deny"}, "tools": {"*": False},
        "prompt": "Only summarize the conversation. No tools or workspace actions.",
    }}
    configured_home = Path(env["HOME"])
    config_home = Path(env.get("XDG_CONFIG_HOME") or configured_home / ".config")
    config_dirs = [config_home / "opencode", configured_home / ".opencode"]
    if env.get("OPENCODE_CONFIG_DIR"):
        config_dirs.append(Path(env["OPENCODE_CONFIG_DIR"]))
    config_files = [root / name for root in config_dirs for name in ("opencode.json", "opencode.jsonc")]
    if env.get("OPENCODE_CONFIG"):
        config_files.append(Path(env["OPENCODE_CONFIG"]))
    try:
        for directory in config_dirs:
            if any(any((directory / name).glob("*")) for name in ("plugin", "plugins")):
                return PreviousRoute({"reason": "Installed OpenCode plugins prevent a safe summary fork."})
        for path in config_files:
            if path.is_file():
                with path.open(encoding="utf-8") as stream:
                    configured = json.loads(stream.read(262145))
                if not isinstance(configured, dict) or _unsafe_startup(configured):
                    return PreviousRoute({"reason": "Configured OpenCode plugins or MCP servers prevent a safe summary fork."})
        locations = [*config_files, source_data / "opencode/auth.json"]
        route_files = [(str(path), path.stat().st_mtime_ns, path.stat().st_size)
                       for path in locations if path.is_file()]
    except (OSError, ValueError):
        return PreviousRoute({"reason": "OpenCode's provider configuration could not be verified."})
    account_binding = hop_digest({
        "store": str(db), "provider": model.split("/", 1)[0],
        "route_files": route_files, "inline": env.get("OPENCODE_CONFIG_CONTENT"),
        "credential_env": {
            name: value for name, value in env.items()
            if name.endswith(("_TOKEN", "_KEY", "_PASSWORD", "_BASE_URL", "_API_URL"))
        },
    })
    command = [argv[0], "run", "--standalone", "--session", source_id, "--fork",
               "--format", "json", "--model", model, "--agent", _AGENT]
    adapter = CliAdapter(replace(
        adapter.config, cmd=command, timeout=min(adapter.config.timeout, 90),
        env={
            **adapter.config.env, "OPENCODE_CONFIG_CONTENT": json.dumps(overlay),
            "OPENCODE_DISABLE_PROJECT_CONFIG": "1", "OPENCODE_CONFIG_PROJECT_DISABLE": "1",
            "OPENCODE_DISABLE_DEFAULT_PLUGINS": "1", "OPENCODE_DISABLE_LSP": "1",
        },
    ))
    execution = approved_adapter_digest(adapter)
    if reason := _known_blocker(chat.student_id, account_binding):
        return PreviousRoute({"reason": reason})
    public = {
        "model": model, "input_estimate": input_estimate, "input_budget": budget,
        "last_activity": datetime.fromtimestamp(source_rows[0][3] / 1000, timezone.utc).isoformat(),
    }
    return PreviousRoute(
        public, {"execution": execution, "account": account_binding, "source_digest": source_digest, "prompt": hop_digest(prompt)},
        adapter, db, prompt,
    )


def _known_blocker(owner_id, account: str) -> str | None:
    from swarm.models import ChatConversation

    metadata = ChatConversation.objects.filter(
        student_id=owner_id, context_meta__handoff_previous_gates__has_key=account,
    ).values_list("context_meta", flat=True).first()
    return metadata["handoff_previous_gates"][account] if metadata else None


def summarize_previous(route: PreviousRoute, chat, source_id: str, folder: str) -> tuple[str, dict]:
    from asgiref.sync import async_to_sync
    from swarm.core.cli_session_hop import hop_digest
    from swarm.models import ChatConversation

    try:
        _, _, current_digest = _native(route.database, source_id)
        if current_digest != route.binding["source_digest"]:
            raise ValueError
    except (OSError, sqlite3.Error, ValueError):
        raise CompactError("The native source changed. Open a new provider switch.", status=409) from None

    result = async_to_sync(route.adapter.run)(route.prompt, workdir=folder)
    reason = result.parse_error if result.parse_error in {_AUTH, _QUOTA} else ""
    if reason:
        current = ChatConversation.objects.get(pk=chat.pk, student_id=chat.student_id)
        metadata = dict(current.context_meta or {})
        gates = dict(metadata.get("handoff_previous_gates") or {})
        gates[route.binding["account"]] = reason
        metadata["handoff_previous_gates"] = gates
        current.context_meta = metadata
        current.save(update_fields=["context_meta"])
    if not result.ok or result.parse_error or not result.session_id or result.session_id == source_id:
        raise CompactError(
            f"{reason} The previous provider could not summarize this handoff. Choose a strategy again.".strip(),
            status=502,
        )
    try:
        _, source_rows, source_digest = _native(route.database, source_id)
        fork, rows, _ = _native(route.database, result.session_id)
        assistant, user = rows[:2]
        answer, request = json.loads(assistant[2]), json.loads(user[2])
        model = answer["model"]
        observed_model = f"{model['providerID']}/{model['id']}"
        expected_model = route.public["model"].split("#", 1)[0]
        native_answer = "\n".join(
            part["text"] for part in answer["content"]
            if part.get("type") == "text" and isinstance(part.get("text"), str) and not part.get("synthetic")
        ).strip()
        if (
            not native_answer or native_answer != result.text.strip()
            or source_digest != route.binding["source_digest"] or fork[0] != folder or source_id not in fork[1:]
            or rows[2:] != source_rows or (assistant[1], user[1]) != ("assistant", "user")
            or request["text"].strip() != route.prompt or observed_model != expected_model
            or answer.get("finish") != "stop"
        ):
            raise ValueError
    except (KeyError, OSError, sqlite3.Error, TypeError, ValueError):
        raise CompactError(
            "OpenCode could not verify a completed summary on a separate native fork. Choose a strategy again.",
            status=502,
        ) from None
    return native_answer, {
        "provider": "opencode", "model": observed_model, "native_summary_session": result.session_id,
        "native_summary_prompt_digest": hop_digest(route.prompt), "native_summary_turn": assistant[0],
        "input_estimate": route.public["input_estimate"], "input_budget": route.public["input_budget"],
    }

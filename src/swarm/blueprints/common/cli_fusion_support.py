"""Shared helpers for the CLI-agent blueprints (``cli_agent`` and ``cli_fusion``).

Keeps prompt rendering, adapter-registry construction, panelist selection, and
the chunk shapes blueprints yield in one place so the single-CLI and fusion
blueprints stay consistent.
"""

from __future__ import annotations

import logging
import os
import re
import shlex
from collections.abc import AsyncIterator, Iterator
from pathlib import PurePath
from contextlib import asynccontextmanager, contextmanager
from typing import Any

from swarm.core.cli_adapter import CliAdapter, CliAdapterError, CliAdapterRegistry
from swarm.core.grok_route_policy import known_grok_route
from swarm.utils.redact import SENSITIVE_PATTERNS, redact_uri_credentials

logger = logging.getLogger(__name__)

# Per-request param keys recognised across the CLI blueprints.
PARAM_CLI = "cli"            # single-CLI: which adapter to run
PARAM_PANEL = "panel"        # fusion: list of adapter names
PARAM_PRESET = "preset"      # fusion: named preset
PARAM_JUDGE = "judge"        # fusion: judge adapter/profile
PARAM_TIMEOUT = "timeout"    # override adapter timeout (seconds)
PARAM_MODEL = "model"        # pin CLI model flag (Chat send / apply_model)
PARAM_CLI_MODEL = "cli_model"  # Agent Router alias of model
# box id or host:port for serve attach
PARAM_CLI_REMOTE = "cli_remote"
PARAM_WORKDIR = "workdir"    # working directory for the CLI(s)
PARAM_CWD = "cwd"            # alias for workdir (MoA / hybrid twins)
PARAM_ISOLATE = "isolate"    # fusion: per-panelist workdir isolation (bool)
PARAM_FALLBACK = "fallback"  # single-CLI: explicit ordered failover list
PARAM_FAILOVER = "failover"  # single-CLI: auto-failover (off when params.cli is set)
PARAM_CONSENSUS = "consensus"  # single-CLI: per-request consensus override (bool/int/list/dict)
PARAM_SKILL = "skill"        # apply a named skill's instructions to the prompt
PARAM_PROFILE = "profile"    # desired inference traits {intelligence,speed,cost} 0..1

# REQ-868: in-app Manage CLI pointer (Settings → CLI Agents).
MANAGE_CLI_HREF = "/chat?settings=cli-agents"
MANAGE_CLI_LINK = f"[Manage CLI]({MANAGE_CLI_HREF})"
MANAGE_CLI_HINT = (
    f"Configure your installed CLIs in {MANAGE_CLI_LINK} (Settings → CLI Agents)."
)
UNCONFIGURED_CLI_AGENTS_MESSAGE = f"No CLI agents are configured. {MANAGE_CLI_HINT}"


def unconfigured_cli_message(lead: str | None = None) -> str:
    """Chat error when a CLI blueprint has no adapter to run (REQ-868)."""
    text = (lead or "").strip()
    if not text:
        return UNCONFIGURED_CLI_AGENTS_MESSAGE
    if not text.endswith("."):
        text += "."
    return f"{text} {MANAGE_CLI_HINT}"


def resolve_workdir(
    params: dict[str, Any] | None,
    *,
    create: bool = True,
    required: bool = True,
) -> str | None:
    """Resolve ``params['workdir']`` / ``params['cwd']`` under the workspaces root.

    Confines client-supplied paths so WorkspaceTools and sandbox-bypassing CLIs
    cannot write outside ``SWARM_WORKSPACES_DIR`` / XDG ``workspaces/``. Blank
    or missing values mint a marked per-run directory when *required* is true
    (the default — API/WS write paths must not inherit the Django process CWD).
    Pass ``required=False`` only for callers that truly have no cwd. Raises
    :class:`~swarm.core.workdir.WorkdirEscapeError` on escape.
    """
    from swarm.core.workdir import resolve_confined_workdir

    params = params or {}
    raw = params.get(PARAM_WORKDIR)
    if raw is None or (isinstance(raw, str) and not str(raw).strip()):
        raw = params.get(PARAM_CWD)
    if raw is None or (isinstance(raw, str) and not str(raw).strip()):
        if not required:
            return None
        return str(resolve_confined_workdir(None, create=create))
    return str(resolve_confined_workdir(raw, create=create))


@contextmanager
def cli_turn_workdir(
    agent_id: str | None,
    params: dict[str, Any] | None = None,
) -> Iterator[str]:
    """Use the seat's Folder or a confined workspace for one CLI turn.

    Only an automatically minted workspace is cleaned up. Explicit folders
    and request workspaces keep their files, including when dispatch fails or
    the task is cancelled. An unset folder never means the server's cwd.
    """
    from swarm.core.agent_folder import resolve_session_cwd
    from swarm.core.workdir import cleanup_run_workdir, is_auto_workdir_request

    params = params or {}
    folder = resolve_session_cwd(
        agent_id=agent_id,
        params=params,
    )
    automatic = False
    if folder:
        workdir = folder
    else:
        automatic = is_auto_workdir_request(
            params.get(PARAM_WORKDIR) or params.get(PARAM_CWD)
        )
        workdir = resolve_workdir(params, required=True)
    try:
        yield workdir
    finally:
        if automatic:
            cleanup_run_workdir(workdir)


@asynccontextmanager
async def async_cli_turn_workdir(
    agent_id: str | None, params: dict[str, Any] | None = None
) -> AsyncIterator[str]:
    """Await the DB-backed cwd before ever creating a temporary workspace.

    If the await times out or is cancelled, no workspace exists and no adapter
    can start. Subsequent filesystem-only work mirrors cli_turn_workdir, with
    its cleanup guarded by the async context's finally block.
    """
    from swarm.core.agent_folder import resolve_session_cwd_async
    from swarm.core.workdir import cleanup_run_workdir, is_auto_workdir_request

    params = params or {}
    folder = await resolve_session_cwd_async(agent_id=agent_id, params=params)
    automatic = False
    if folder:
        workdir = folder
    else:
        automatic = is_auto_workdir_request(
            params.get(PARAM_WORKDIR) or params.get(PARAM_CWD)
        )
        workdir = resolve_workdir(params, required=True)
    try:
        yield workdir
    finally:
        if automatic:
            cleanup_run_workdir(workdir)


def latest_user_prompt(messages: list[dict[str, Any]]) -> str:
    """The newest user turn — used when a CLI session is being resumed.

    With a thread ref, the resumed prompt is this text. ``_turn_prompt`` is
    the path with no thread ref. The timestamp tag is chrome from time
    awareness, so it is not part of that turn. The stamper writes one
    separator space. Spaces after that separator stay, and so do spaces the
    message already had at either end. A blank row is not a turn. An older
    user turn is not a substitute when the newest one is only a tag.
    """
    from swarm.core.time_awareness import strip_message_timestamp

    for message in reversed(messages or []):
        if not isinstance(message, dict):
            continue
        if (message.get("role") or "user") != "user":
            continue
        content = message.get("content")
        text = content if isinstance(content, str) else str(content or "")
        if not text.strip():
            continue
        return strip_message_timestamp(text)
    return ""


def _is_injected_timezone_header(message: dict[str, Any]) -> bool:
    """True for the one-line header time awareness inserts.

    A longer system body that mentions the same words is a real instruction
    and stays in the transcript. The injected header is always a single line
    of the form ``User timezone: <zone> (UTC…)``.
    """
    role = str(message.get("role") or "").strip().lower()
    if role not in {"system", "developer"}:
        return False
    text = message.get("content")
    if not isinstance(text, str):
        return False
    body = text.strip()
    if not body or "\n" in body or " (UTC" not in body:
        return False
    from swarm.core.time_awareness import TIMEZONE_CONTEXT_PREFIX

    return body.startswith(f"{TIMEZONE_CONTEXT_PREFIX} ")


def _verbatim_lone_user_text(messages: list[dict[str, Any]]) -> str | None:
    """The raw user text when timezone chrome is the only extra row.

    The chat path stamps the user turn and prepends a timezone header before
    the blueprint runs. That pair is still one prompt. Any other role, a
    second user turn, or a non-text body keeps the transcript. The timestamp
    tag is not part of the text. Spaces the message already had stay.
    """
    from swarm.core.speaker_identity import speaker_name

    user_texts: list[str] = []
    for message in messages:
        if _is_injected_timezone_header(message):
            continue
        role = str(message.get("role") or "user").strip().lower()
        content = message.get("content")
        # A named lone turn still uses the delimiter wrap. Timezone chrome
        # is the only row this path is allowed to drop.
        if (
            role != "user"
            or not isinstance(content, str)
            or not content.strip()
            or speaker_name(message)
        ):
            return None
        user_texts.append(content)
    if len(user_texts) != 1:
        return None
    from swarm.core.time_awareness import strip_message_timestamp

    return strip_message_timestamp(user_texts[0])


def render_prompt(messages: list[dict[str, Any]]) -> str:
    """Flatten an OpenAI-style message list into a single prompt string.

    A lone user message is passed through verbatim. An injected one-line
    timezone header, and the timestamp tag on that same turn, do not make it
    a transcript. A multi-turn conversation is rendered as a simple
    ``ROLE: content`` transcript so a one-shot CLI sees the full context,
    and that header stays. UI-only status/info rows and the REQ-104
    ``prior_history`` archive pill are dropped (REQ-70). Real ``system``
    instructions stay. CLI adapters strip a structured ``name`` field, so
    speaker identity uses the tested delimiter wrap.
    """
    from swarm.core.speaker_identity import apply_speaker_identity
    from swarm.core.transcript_roles import messages_for_model

    model_msgs = [
        m
        for m in messages_for_model(messages)
        if isinstance(m, dict) and m.get("content")
    ]
    lone = _verbatim_lone_user_text(model_msgs)
    if lone is not None:
        return lone
    labeled = apply_speaker_identity(
        model_msgs,
        adapter_id="cli",
    )
    msgs = [m for m in labeled if isinstance(m, dict) and m.get("content")]
    if not msgs:
        return ""
    if len(msgs) == 1:
        return str(msgs[0]["content"]).strip()
    lines = []
    for m in msgs:
        role = (m.get("role") or "user").upper()
        lines.append(f"{role}: {str(m['content']).strip()}")
    return "\n\n".join(lines)


def apply_skills_to_prompt(
    prompt: str,
    params: dict[str, Any] | None,
    workdir: str | None = None,
    agent_id: str | None = None,
) -> tuple[str, list[str], list[str]]:
    """Apply ``params['skill']`` and/or ``params['skills']`` to ``prompt``.

    Returns ``(prompt, applied_names, missing_names)``. Unknown names leave the
    prompt unchanged for those entries (the caller can warn) — we never fail
    the run over a bad skill name. Skills load from ``<project>/skills/**/SKILL.md``.
    Per-agent prose skills overlay the library when ``agent_id`` is set.

    When ``workdir`` is given and a skill bundles assets (scripts/templates),
    they are copied into ``workdir`` so a write-mode CLI can read or execute them.
    """
    from swarm.core import skills  # lazy: only pay discovery cost when used

    found, missing = skills.resolve_skills(params, agent_id=agent_id)
    if not found:
        return prompt, [], missing
    if workdir:
        for skill in found:
            if skill.assets:
                skills.stage_assets(skill, workdir)
    return skills.apply_skills(found, prompt), [skill.name for skill in found], missing


def apply_skill_to_prompt(
    prompt: str, params: dict[str, Any] | None, workdir: str | None = None
) -> tuple[str, str | None]:
    """Apply a named skill (``params['skill']`` / ``skills``) to ``prompt``.

    Returns ``(prompt, applied_name)``. With no skill requested, the prompt is
    unchanged and ``applied_name`` is None. An unknown skill name also leaves
    the prompt unchanged (the caller can warn) — we never fail the run over a
    bad skill name. Skills load from the standard ``skills/`` directory.

    When ``workdir`` is given and the skill bundles assets (scripts/templates),
    they are copied into ``workdir`` so a write-mode CLI can read or execute them.

    Multiple requested skills apply in order; ``applied_name`` is the first
    successfully loaded name (callers that need the full list should use
    :func:`apply_skills_to_prompt`).
    """
    new_prompt, applied, _missing = apply_skills_to_prompt(prompt, params, workdir=workdir)
    return new_prompt, applied[0] if applied else None


def build_registry(config: dict[str, Any] | None) -> CliAdapterRegistry:
    """Build the CLI adapter registry from swarm config only.

    REQ-157: an empty ``cli_agents`` block stays empty. Host PATH discovery
    prepopulates Settings suggestions / ``GET /v1/cli-agents/`` candidates —
    it does not auto-wire adapters into the runtime registry.
    """
    return CliAdapterRegistry.from_config(dict(config or {}))


def _fusion_config(config: dict[str, Any] | None) -> dict[str, Any]:
    return ((config or {}).get("cli_fusion") or {})


_KNOWN_EXECUTABLES = frozenset({
    "agy", "antigravity", "claude", "gemini", "codex", "opencode",
    "omp", "pi", "qwen", "kilo", "kilocode", "ocr",
})


def _marker(value: Any) -> bool:
    return known_grok_route(value)


def _executable_leaf(value: str) -> str:
    return PurePath(value.replace("\\", "/")).name.lower().removesuffix(".exe").removesuffix(".cmd")


def _effective_executable(argv: list[str]) -> str | None:
    """Resolve only transparent env wrappers, never arbitrary shell scripts."""
    if not argv:
        return None
    first = _executable_leaf(argv[0])
    if first != "env":
        return first
    iterator = iter(argv[1:])
    for arg in iterator:
        if arg in ("-i", "--ignore-environment", "--"):
            continue
        if arg in ("-u", "--unset"):
            next(iterator, None)
            continue
        if arg.startswith("--unset="):
            continue
        if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", arg):
            continue
        if arg.startswith("-"):
            return None  # e.g. env -S is another command parser.
        return _executable_leaf(arg)
    return None


def _raw_cli_entry(name: str, config=None) -> dict[str, Any]:
    raw = ((config or {}).get("cli_agents") or {}).get(name) or {}
    return raw if isinstance(raw, dict) else {}


_MULTI_PROVIDER_CLIS = frozenset({"opencode", "omp", "pi", "kilo", "kilocode", "codex", "claude"})


def _native_option_bounds(argv: list[str]) -> tuple[int, int] | None:
    """Return native argv slice, not env arguments or positional prompt data."""
    if not argv:
        return None
    start = 1
    if _executable_leaf(argv[0]) == "env":
        executable = _effective_executable(argv)
        if executable is None:
            return None
        i = 1
        while i < len(argv):
            arg = argv[i]
            if arg in ("-u", "--unset"):
                i += 2
                continue
            if arg in ("-i", "--ignore-environment", "--") or arg.startswith("--unset=") or re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", arg):
                i += 1
                continue
            if arg.startswith("-"):
                return None
            start = i + 1
            break
        else:
            return None
    end = start
    while end < len(argv) and argv[end] != "--" and "{prompt}" not in argv[end]:
        end += 1
    return start, end


def _native_options(argv: list[str]) -> list[str]:
    bounds = _native_option_bounds(argv)
    return argv[bounds[0]:bounds[1]] if bounds else []


def _routing_overrides(argv: list[str]) -> tuple[list[str], bool]:
    """Parse declared provider/config flags. Unknown routing overrides fail closed."""
    opts = _native_options(argv)
    values: list[str] = []
    ambiguous = False
    route_flags = {
        "--provider", "--model-provider", "--model", "-m",
        "--base-url", "--api-base", "--openai-base-url", "--endpoint",
        "--api-url", "--provider-url",
    }
    for i, arg in enumerate(opts):
        value = None
        if arg.split("=", 1)[0] in ("--profile", "--settings", "--settings-file", "--config-file") and _effective_executable(argv) in _MULTI_PROVIDER_CLIS:
            ambiguous = True
            continue
        if arg in route_flags:
            if i + 1 >= len(opts) or opts[i+1].startswith("-"):
                ambiguous = True
            else:
                values.append(opts[i+1].strip("\"'"))
            continue
        if "=" in arg and arg.split("=", 1)[0] in route_flags:
            values.append(arg.split("=", 1)[1].strip("\"'"))
            continue
        if arg in ("-c", "--config") and i + 1 < len(opts):
            value = opts[i+1]
        elif arg.startswith(("--config=", "-c=")):
            value = arg.split("=", 1)[1]
        if value is None:
            continue
        key, sep, data = value.partition("=")
        key = key.strip().lower()
        if not sep:
            # -c script/file may mean different things per harness. It cannot
            # authorize automatic routing to an unknown loaded configuration.
            if _effective_executable(argv) in _MULTI_PROVIDER_CLIS:
                ambiguous = True
            continue
        if key in ("model_provider", "provider", "model"):
            values.append(data.strip().strip("\"'"))
        elif any(marker in key for marker in ("provider", "base_url", "api_base", "model", "config", "profile")):
            ambiguous = True
            values.append(data.strip().strip("\"'"))
    return values, ambiguous


def _declared_model(argv: list[str], raw: dict[str, Any]) -> str | None:
    opts = _native_options(argv)
    values = []
    for i, arg in enumerate(opts):
        if arg in ("--model", "-m") and i + 1 < len(opts):
            values.append(opts[i + 1])
        elif arg.startswith(("--model=", "-m=")):
            values.append(arg.split("=", 1)[1])
        elif arg in ("-c", "--config") and i + 1 < len(opts) and opts[i + 1].startswith("model="):
            values.append(opts[i + 1].split("=", 1)[1].strip("'\""))
    if values:
        if len(set(values)) != 1 or any(v.startswith("-") for v in values):
            return None
        return values[0]
    model = raw.get("model") or raw.get("default_model")
    return model if isinstance(model, str) and model.strip() else None


def _model_identity(model: str | None, raw: dict[str, Any]) -> tuple[str | None, list[Any]]:
    """Resolve explicit model aliases without treating their labels as identity."""
    models = raw.get("models") or {}
    if not isinstance(models, dict):
        return None, [model]
    seen: set[str] = set()
    evidence: list[Any] = []
    while model:
        if model in seen:
            return None, evidence
        seen.add(model)
        evidence.append(model)
        entry = models.get(model)
        if entry is None:
            return model, evidence
        if not isinstance(entry, dict):
            return None, evidence
        for k in ("model", "model_id", "provider", "model_provider",
                  "base_url", "api_base"):
            evidence.append(entry.get(k))
        evidence.extend(_store_identity(entry.get("list_store_dir")))
        target = entry.get("model") or entry.get("model_id")
        if target is None or target == model:
            return model, evidence
        if not isinstance(target, str) or not target.strip():
            return None, evidence
        model = target.strip()
    return None, evidence


def routing_env_values(env: dict[str, Any]) -> list[Any]:
    """Only routing fields; never inspect API keys, tokens or credential values."""
    def routing_key(key: str) -> bool:
        upper = key.upper()
        return not any(secret in upper for secret in ("KEY", "TOKEN", "SECRET", "PASSWORD", "AUTH")) and (
            any(part in upper for part in ("BASE_URL", "API_BASE", "ENDPOINT", "MODEL_PROVIDER"))
            or upper.endswith(("_MODEL", "_PROVIDER"))
        )

    return [env[key] for key in env if routing_key(str(key))]


def _routing_env_metadata(cfg, raw: dict[str, Any]) -> list[Any]:
    explicit = getattr(cfg, "env", None) or raw.get("env") or {}
    allowlist = getattr(cfg, "env_allowlist", None)
    inherited = {key: os.environ[key] for key in routing_env_values({key: key for key in os.environ}) if allowlist is None or key in allowlist}
    if isinstance(explicit, dict):
        inherited.update(explicit)
    return routing_env_values(inherited)


def _store_identity(path: Any) -> list[str]:
    # These are native provider store identifiers, not arbitrary folder names
    # such as a QA checkout named grok-v6-review or a user project.
    if not isinstance(path, str):
        return []
    return [piece for piece in path.replace("\\", "/").split("/")
            if piece.lower() in {"grok", ".grok", "xai", ".xai", "x-ai", ".x-ai", "x.ai", ".x.ai"}]


def _shell_route_identities(argv: list[str]) -> list[str]:
    """Recognize direct Grok commands in opaque shell wrappers.

    This is deliberately not a trusted automatic route parser. Do not inspect
    arbitrary program/script source, echo arguments or prompt text as identity.
    """
    if _effective_executable(argv) not in {"sh", "bash", "zsh", "dash", "ksh"}:
        return []
    bounds = _native_option_bounds(argv)
    if not bounds:
        return []
    options = argv[bounds[0]:]
    for i, arg in enumerate(options[:-1]):
        if arg not in {"-c", "-lc", "-cl"}:
            continue
        command = options[i + 1]
        # A shell command may contain the prompt placeholder; parse only its
        # configured command words, not the rendered user input.
        try:
            lex = shlex.shlex(command, posix=True, punctuation_chars=";&|")
            lex.whitespace_split = True
            tokens = list(lex)
        except ValueError:
            return []
        identities = []
        at_start = True
        for token in tokens:
            if token and all(c in ";&|" for c in token):
                at_start = True
                continue
            if at_start:
                if token in {"exec", "command", "env"} or re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", token):
                    continue
                identities.append(_executable_leaf(token))
                at_start = False
        return identities
    return []


def _route_metadata(name: str, registry: CliAdapterRegistry, config=None):
    try:
        cfg = getattr(registry.get(name), "config", None)
    except (CliAdapterError, KeyError):
        cfg = None
    raw = _raw_cli_entry(name, config)
    argv = list(getattr(cfg, "cmd", None) or raw.get("cmd") or [])
    overrides, _ambiguous = _routing_overrides(argv)
    bounds = _native_option_bounds(argv)
    # Inspect only executable identity, explicit provider/model/url flags,
    # and routing env assignments. Never classify a prompt, script body or
    # ancestor folder as a provider route. Opaque commands remain ineligible
    # for automatic selection; known Grok executable/metadata still refuse.
    executable = _effective_executable(argv)
    executable_identities = [executable]
    if bounds:
        actual = argv[bounds[0] - 1]
        if os.path.isabs(actual):
            executable_identities.append(_executable_leaf(os.path.realpath(actual)))
    prefix = argv[:bounds[0] - 1] if bounds else []
    explicit_env = dict(arg.split("=", 1) for arg in prefix
                        if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", arg))
    metadata = [name, *executable_identities, *_shell_route_identities(argv), *overrides, *routing_env_values(explicit_env),
                *_routing_env_metadata(cfg, raw)]
    for key in ("provider", "model", "default_model", "model_provider", "base_url", "api_base"):
        metadata.extend([raw.get(key), getattr(cfg, key, None)])
    metadata.extend(_store_identity(raw.get("list_store_dir")))
    metadata.extend(_store_identity(getattr(cfg, "list_store_dir", None)))
    remote = getattr(cfg, "remote", None) or raw.get("remote")
    if isinstance(remote, dict):
        metadata.extend(remote.get(key) for key in ("host", "url", "base_url", "provider", "model"))
    _model, alias_metadata = _model_identity(_declared_model(argv, raw), raw)
    return argv, metadata + alias_metadata


def is_grok_target(name: str, registry: CliAdapterRegistry, config=None) -> bool:
    """Recognize vendor, store and model markers independently of aliases."""
    _argv, metadata = _route_metadata(name, registry, config)
    return any(_marker(value) for value in metadata)


def implicit_cli_safe(name: str, registry: CliAdapterRegistry, config=None) -> bool:
    """Automatic routing needs a native provider identity, not only a model flag."""
    argv, metadata = _route_metadata(name, registry, config)
    executable = _effective_executable(argv)
    _overrides, ambiguous = _routing_overrides(argv)
    cfg = getattr(registry.get(name), "config", None)
    raw = _raw_cli_entry(name, config)
    if (ambiguous or any(_marker(value) for value in metadata)
            or executable not in _KNOWN_EXECUTABLES
            or getattr(cfg, "remote", None) or raw.get("remote")):
        return False
    declared = _declared_model(argv, {})
    resolved, _evidence = _model_identity(declared, raw)
    if declared and not resolved:
        return False
    # These harnesses can load provider endpoints/account configuration outside
    # argv. A provider/model spelling or a model flag is not a verified actual
    # endpoint, even when a native model catalogue lists that id. Until a
    # provider-specific runtime preflight proves it, never auto-select it.
    if executable in _MULTI_PROVIDER_CLIS:
        # Only explicitly configured raw Pi native-default candidates have
        # a dispatch-time gateway proof. Never quietly change ACP transport.
        if (executable == "pi" and name == "pi"
                and getattr(cfg, "provider_default_model", False)
                and not declared and not _overrides
                and (raw.get("acp_mode") or raw.get("cli_mode")) == "raw"):
            from swarm.core.local_native_gateway import candidate_configured
            return candidate_configured()
        return False
    return True


def _catalog_executable(argv: list[str]) -> str | None:
    executable = _effective_executable(argv)
    return {"antigravity": "agy", "kilo": "kilocode"}.get(executable, executable)


def profile_model_pin(name: str, model: str, registry: CliAdapterRegistry, config=None) -> dict[str, Any] | None:
    """Build and verify the exact native model flag before scoring/dispatch."""
    from swarm.core import cli_catalog

    raw = _raw_cli_entry(name, config)
    argv, metadata = _route_metadata(name, registry, config)
    canonical = _catalog_executable(argv)
    resolved, aliases = _model_identity(model, raw)
    _overrides, ambiguous = _routing_overrides(argv)
    if ambiguous or not resolved or any(_marker(value) for value in [*metadata, *aliases]):
        return None
    if canonical not in cli_catalog.MODEL_FLAG or not argv or not raw:
        return None
    # Reject model overrides in -c/config flags (not safe to overwrite with
    # a second setting). Normalize simple model flags to exactly one.
    if any(arg in ("-c", "--config") and i + 1 < len(argv) and argv[i+1].partition("=")[0].strip() in {"model", "model_provider", "provider"}
           for i,arg in enumerate(argv)) or any(arg.startswith(("--config=model", "-c=model", "--provider=", "--model-provider=")) or arg in ("--provider", "--model-provider") for arg in _native_options(argv)):
        return None
    bounds = _native_option_bounds(argv)
    if bounds is None:
        return None
    start, end = bounds
    # Preserve the effective executable and all transparent env prefix bytes.
    # The native catalog helper only sees native options, never positional
    # --model-looking data beyond the end-of-options delimiter.
    cleaned = [argv[start - 1]]
    native = argv[start:end]
    i = 0
    while i < len(native):
        arg = native[i]
        if arg in ("--model", "-m"):
            if i+1 >= len(native) or native[i+1].startswith("-"):
                return None
            i += 2
            continue
        if arg.startswith(("--model=", "-m=")):
            i += 1
            continue
        cleaned.append(arg)
        i += 1
    pinned = cli_catalog.apply_model({**raw, "cmd": cleaned}, canonical, resolved)
    pinned["cmd"] = [*argv[:start-1], *pinned["cmd"], *argv[end:]]
    actual = _declared_model(list(pinned.get("cmd") or []), {})
    return pinned if actual == resolved else None


def implicit_cli_candidates(registry: CliAdapterRegistry, *, available_only: bool = False, config=None) -> list[str]:
    """An installation alone is not permission to spend on Grok."""
    names = registry.available()
    if not names and not available_only:
        names = registry.names()
    return [name for name in names if implicit_cli_safe(name, registry, config)]


def inherited_cli_choice(name: str | None, registry: CliAdapterRegistry, config=None) -> str | None:
    """Saved or generated routes are not current explicit operator choices."""
    if not name or name not in registry.names():
        return None
    return name if implicit_cli_safe(name, registry, config) else None


def inherited_cli_panel(names, registry: CliAdapterRegistry, config=None) -> list[str]:
    return [name for name in (names or []) if inherited_cli_choice(name, registry, config)]


def select_single_cli(
    config: dict[str, Any] | None,
    params: dict[str, Any] | None,
    registry: CliAdapterRegistry,
) -> str | None:
    """Pick the adapter name for the single-CLI blueprint.

    Priority: per-request ``cli`` param > config ``cli_fusion.default_cli`` >
    explicit inference-profile match. Returns None without a routing policy.
    """
    params = params or {}
    requested = params.get(PARAM_CLI)
    if requested:
        return requested
    # An explicit ``default_cli`` is a deliberate global choice and wins over a
    # blueprint's soft profile suggestion.
    default = _fusion_config(config).get("default_cli")
    if default:
        return inherited_cli_choice(default, registry, config)
    # Inference-profile match: a blueprint (or request) can declare *desired*
    # traits instead of naming a CLI; resolve to the closest available backend.
    # Opt-in — only engages when a profile is present and no default_cli is set.
    desired = params.get(PARAM_PROFILE) or _fusion_config(config).get("profile")
    if desired:
        picked, model = resolve_profile_candidate(desired, config, registry)
        if picked and not model:
            return picked
    # Missing routing policy is not authorization to choose another provider.
    return None


def candidate_traits(
    config: dict[str, Any] | None, registry: CliAdapterRegistry
) -> dict[str, dict[str, Any]]:
    """Capability traits per resolution candidate for the *available* CLIs.

    Two granularities of candidate, keyed so the result maps back to a runnable
    target:
    * ``"<cli>"`` — the provider default (config ``traits`` > catalog
      ``CLI_TRAITS`` > neutral). All models from that provider inherit it.
    * ``"<cli>@<model>"`` — a per-model override, for each model the config
      declares under that CLI's ``models`` block (model ``traits`` > catalog
      ``MODEL_TRAITS`` > the provider default). Lets gemini-flash and gemini-pro
      be told apart.
    """
    from swarm.core import cli_catalog

    cli_agents = (config or {}).get("cli_agents") or {}
    out: dict[str, dict[str, Any]] = {}
    for name in registry.available():
        entry = _raw_cli_entry(name, config)
        provider = entry.get("traits") or cli_catalog.cli_traits(name) or {}
        if implicit_cli_safe(name, registry, config):
            out[name] = provider
        # Model aliases and even actual native --model flags cannot establish
        # the effective provider/endpoint. No candidate without route evidence.
        if not implicit_cli_safe(name, registry, config):
            continue
        models = entry.get("models") or {}
        if not isinstance(models, dict):
            continue
        for model_id, mcfg in models.items():
            resolved, _evidence = _model_identity(model_id, entry)
            if not resolved or profile_model_pin(name, model_id, registry, config) is None:
                continue
            mtraits = (mcfg or {}).get("traits") or cli_catalog.model_traits(resolved) or provider
            out[f"{name}@{resolved}"] = mtraits
    return out


def split_candidate(key: str) -> tuple[str, str | None]:
    """Split a candidate key into ``(cli, model_or_None)`` (``"cli@model"``)."""
    cli, sep, model = key.partition("@")
    return (cli, model) if sep else (cli, None)


def resolve_profile_candidate(
    desired: dict[str, Any] | None,
    config: dict[str, Any] | None,
    registry: CliAdapterRegistry,
) -> tuple[str | None, str | None]:
    """Closest ``(cli, model)`` to the desired profile, or ``(None, None)``."""
    from swarm.core import inference_profile

    candidates = candidate_traits(config, registry)
    if not candidates:
        return (None, None)
    key = inference_profile.resolve(desired, candidates)
    return split_candidate(key) if key else (None, None)


def resolve_by_profile(
    desired: dict[str, Any] | None,
    config: dict[str, Any] | None,
    registry: CliAdapterRegistry,
) -> str | None:
    """Pick the available CLI (provider granularity) best matching ``desired``."""
    return resolve_profile_candidate(desired, config, registry)[0]


def resolve_panel(
    config: dict[str, Any] | None,
    params: dict[str, Any] | None,
    registry: CliAdapterRegistry,
) -> tuple[list[str], str | None]:
    """Resolve (panel_names, judge_name) for the fusion blueprint.

    Priority for the panel: per-request ``panel`` list > per-request ``preset``
    > config ``cli_fusion.default_preset``. Otherwise returns an empty panel.
    """
    params = params or {}
    fusion = _fusion_config(config)
    presets = fusion.get("presets") or {}

    panel: list[str] | None = params.get(PARAM_PANEL)
    judge: str | None = params.get(PARAM_JUDGE)

    preset_name = params.get(PARAM_PRESET) or (None if panel else fusion.get("default_preset"))
    if PARAM_PANEL not in params and not panel and preset_name and preset_name in presets:
        preset = presets[preset_name] or {}
        panel = preset.get("panel")
        if PARAM_JUDGE not in params:
            judge = preset.get("judge")

    if not panel:
        panel = []

    # Drop names with no configured adapter, keeping order.
    known = set(registry.names())
    panel = [n for n in panel if n in known] if isinstance(panel, list) else []
    if PARAM_PANEL not in params:
        panel = inherited_cli_panel(panel, registry, config)
    designated = bool(judge)
    if PARAM_JUDGE not in params:
        judge = inherited_cli_choice(judge, registry, config)
    if designated and (not isinstance(judge, str) or not judge.strip() or judge not in known):
        return [], None
    if not isinstance(judge, str) or not judge.strip() or judge not in known:
        judge = None
    return panel, judge


def resolve_failover_chain(
    config: dict[str, Any] | None,
    params: dict[str, Any] | None,
    registry: CliAdapterRegistry,
) -> list[str]:
    """Ordered adapter names the single-CLI blueprint should try, in order.

    The primary is :func:`select_single_cli`. Then:

    * an explicit ``params['fallback']`` list is appended in order, **or**
    * if ``params['failover']`` is true, every other *installed* adapter is
      appended (opt-in auto-failover).

    An explicit ``params['cli']`` (dropdown / request) is **strict**: other
    installed CLIs are not appended unless the caller passed ``failover: true``
    or a ``fallback`` list. Auto-failover is opt-in, and cannot append Grok
    based on installation alone.

    Names are deduped (order preserved) and filtered to configured adapters.
    Returns ``[]`` when nothing is configured.
    """
    params = params or {}
    primary = select_single_cli(config, params, registry)
    if not primary:
        return []
    chain = [primary]
    fallback = params.get(PARAM_FALLBACK)
    if isinstance(fallback, list):
        chain.extend(str(n) for n in fallback)
    else:
        if params.get(PARAM_FAILOVER, False):
            chain.extend(n for n in implicit_cli_candidates(registry, available_only=True, config=config) if n not in chain)

    known = set(registry.names())
    seen: set[str] = set()
    out: list[str] = []
    for n in chain:
        if n in known and n not in seen:
            seen.add(n)
            out.append(n)
    return out


def resolve_consensus_spec(
    spec: Any, name: str | None, registry: CliAdapterRegistry, *, config=None,
    explicit: bool = True,
) -> tuple[list[str], str | None] | None:
    """Resolve a consensus ``spec`` into (panel_names, judge_name), or None.

    ``spec`` may be:
    * ``True`` — panel of every available CLI (real CLIs, not other designations);
    * an ``int`` N≥2 — **self-consensus**: the same persona (``name``) run N times;
    * a list — an explicit **whitelist**; an empty match stays empty;
    * a dict ``{"panel": [...], "judge": "<cli>"}`` — explicit (same empty-match behavior).

    Anything falsy (``None``/``False``/``0``/``[]``) returns None (single call).
    The judge defaults to the persona when it's in the panel, else the first.
    """
    if not spec:
        return None

    known = set(registry.names())
    available = registry.available()
    available_set = set(available)

    def _non_consensus(names: list[str]) -> list[str]:
        # The default panel is real CLIs, not other consensus *designations*.
        return [n for n in names if not getattr(registry.get(n).config, "consensus", None)]

    default_panel = _non_consensus(implicit_cli_candidates(registry, config=config))
    judge: str | None = None

    if spec is True:
        panel = list(default_panel)
    elif isinstance(spec, int) and not isinstance(spec, bool):
        if spec < 2 or not name:
            return None  # <2 is just a single call
        panel = [name] * min(int(spec), 16)  # self-consensus: same persona, N times
    elif isinstance(spec, list):
        preferred = [n for n in spec if n in available_set]
        panel = preferred  # An explicit whitelist must not silently expand.
    elif isinstance(spec, dict):
        wl = [n for n in (spec.get("panel") or []) if n in known]
        preferred = [n for n in wl if n in available_set] or wl
        panel = preferred
        designated = bool(spec.get("judge"))
        judge = spec.get("judge") if spec.get("judge") in known else None
        if designated and not judge:
            return [], None
    else:
        return None

    if not explicit:
        panel = inherited_cli_panel(panel, registry, config)
        designated = isinstance(spec, dict) and bool(spec.get("judge"))
        if designated and (not judge or not inherited_cli_choice(judge, registry, config)):
            return [], None
    if judge is None:
        judge = name if name in panel else (panel[0] if panel else None)
    return panel, judge


def resolve_agent_consensus(
    cfg, registry: CliAdapterRegistry, *, config=None
) -> tuple[list[str], str | None] | None:
    """Resolve the consensus panel for a configured agent (its ``cfg.consensus``)."""
    return resolve_consensus_spec(getattr(cfg, "consensus", None), getattr(cfg, "name", None), registry, config=config, explicit=False)


def requested_cli_model(params: dict[str, Any] | None) -> str | None:
    """Chat ``params.model`` or Agent Router ``cli_model``. Skip empty / ``default``."""
    params = params or {}
    for key in (PARAM_MODEL, PARAM_CLI_MODEL):
        raw = params.get(key)
        if isinstance(raw, str):
            value = raw.strip()
            if value and value.lower() != "default":
                return value
    return None


# CLI-proven ``opencode/*`` free ids that work with ``opencode run --auto``
# on OpenRig/Docker dogfood (GAMINGPC). Other ``opencode/*`` ids stay
# app-gated.
_OPENCODE_CLI_RUNNABLE_FREE_MODELS = frozenset(
    {
        "opencode/space-bunny-free",
    }
)


def is_app_gated_cli_model(name: str, model: str) -> bool:
    """True when ``model`` cannot run through CLI ``name`` (app-only provider).

    Most of OpenCode's own ``opencode/*`` free tier answers
    "OpenCode's free tier can only be used from within OpenCode" when invoked
    as ``opencode run``. The subscription CLI-runnable provider is
    ``opencode-go/*``. Exception: allowlisted free ids (notably
    ``opencode/space-bunny-free``) are proven with ``opencode run --auto`` on
    OpenRig dogfood and must remain selectable.
    """
    if (name or "").strip().lower() != "opencode":
        return False
    text = (model or "").strip()
    if not text:
        return False
    if text.lower() in _OPENCODE_CLI_RUNNABLE_FREE_MODELS:
        return False
    if "/" not in text:
        # A bare id (no ``provider/`` prefix) resolves against opencode's own
        # app-only default tier, so it is app-gated too. Runnable providers
        # (``opencode-go/*``, ``litellm/*``, …) always carry a prefix.
        return True
    provider = text.split("/", 1)[0].strip().lower()
    return provider == "opencode"


# Provider prefixes produced by API / LLM-profile ids (``/v1/llm-profiles/``).
# These live in a different namespace from a CLI's own model ids: a request
# carrying one is honoured only when the CLI demonstrably exposes that provider
# (it appears in the CLI's cached live list or its catalog presets).
_API_MODEL_PROVIDERS = frozenset(
    {
        "anthropic",
        "azure",
        "azure-openai",
        "bedrock",
        "cohere",
        "deepseek",
        "fireworks",
        "gemini",
        "google",
        "groq",
        "litellm",
        "litellm-fly",
        "litellm-local",
        "mistral",
        "mistralai",
        "ollama",
        "openai",
        "openrouter",
        "perplexity",
        "together",
        "vertex",
        "vertex-ai",
        "xai",
    }
)


def _model_provider(model: str) -> str | None:
    """The lower-cased ``provider`` of a ``provider/model`` id, or None."""
    text = (model or "").strip()
    if "/" not in text:
        return None
    provider = text.split("/", 1)[0].strip().lower()
    return provider or None


def _cli_known_models(name: str) -> tuple[set[str], set[str]]:
    """``(known ids, exposed provider prefixes)`` for CLI ``name``.

    Union of the catalog ``CLI_MODELS`` presets and the live list-models cache
    (``swarm.core.cli_models``, keyed per CLI, TTL-cached). Read-only — never
    triggers a probe.
    """
    from swarm.core import cli_catalog, cli_models

    known: set[str] = set()
    for raw in cli_catalog.CLI_MODELS.get(name) or []:
        text = str(raw).strip()
        if text:
            known.add(text)
    for raw in cli_models.cached_models(name):
        text = str(raw).strip()
        if text:
            known.add(text)
    exposed = {provider for model in known if (provider := _model_provider(model))}
    return known, exposed


def _configured_cli_model(name: str, cmd: list[str] | None) -> str | None:
    """The model already pinned in ``cmd``, or None.

    Recognises both the CLI's ``MODEL_FLAG`` (``--model x`` / ``-m x``, also
    the ``--model=x`` spelled form) and a model embedded in a config override
    (codex: ``-c model=delegation``). The seat's own working model is the
    escape hatch the namespace validator must accept, even when the CLI never
    lists it (e.g. a private gateway slug).
    """
    from swarm.core import cli_catalog

    if not cmd:
        return None
    if name == "pi" and "--" in cmd:
        cmd = cmd[:cmd.index("--")]
    flag = cli_catalog.MODEL_FLAG.get(name)
    if flag:
        value = _flag_model_value(cmd, flag)
        if value:
            return value
    if name == "codex" and flag != "-m":
        value = _flag_model_value(cmd, "-m")
        if value:
            return value
    return _embedded_model_value(cmd)


def _flag_model_value(cmd: list[str], flag: str) -> str | None:
    """Value of ``flag`` in ``cmd`` for both ``flag value`` and ``flag=value``."""
    for index, part in enumerate(cmd):
        if not isinstance(part, str):
            continue
        if part == flag:
            nxt = cmd[index + 1] if index + 1 < len(cmd) else None
            if isinstance(nxt, str) and nxt.strip() and nxt != "--":
                return nxt.strip()
            return None
        if part.startswith(f"{flag}="):
            value = part[len(flag) + 1 :].strip()
            if value:
                return value
    return None


def _embedded_model_value(cmd: list[str]) -> str | None:
    """A model embedded in a config override (``-c model=delegation``)."""
    for index, part in enumerate(cmd):
        if not isinstance(part, str):
            continue
        if part in ("-c", "--config"):
            nxt = cmd[index + 1] if index + 1 < len(cmd) else None
            value = _assignment_model_value(nxt)
            if value:
                return value
            continue
        for prefix in ("-c=", "--config="):
            if part.startswith(prefix):
                value = _assignment_model_value(part[len(prefix) :])
                if value:
                    return value
        value = _assignment_model_value(part)
        if value:
            return value
    return None


def _assignment_model_value(token: object) -> str | None:
    """The value of a ``model=<value>`` assignment, or None."""
    if not isinstance(token, str) or "=" not in token:
        return None
    key, _, value = token.partition("=")
    if key.strip().lower() != "model":
        return None
    cleaned = value.strip().strip("\"'").strip()
    return cleaned or None


def model_allowed_for_cli(
    name: str, model: str, *, configured_model: str | None = None
) -> bool:
    """True when ``model`` is a model CLI ``name`` actually exposes.

    API model ids and CLI model ids are **different namespaces**. A per-request
    model may only be pinned onto a CLI adapter when this CLI's own list
    contains it:

    * the seat's currently configured/default model is always allowed;
    * an id present in the cached live list-models result
      (:mod:`swarm.core.cli_models`) or the CLI's ``cli_catalog.CLI_MODELS``
      presets is allowed;
    * a ``provider/id`` whose provider the CLI demonstrably exposes (it appears
      in that known list) is allowed;
    * otherwise the id is foreign and must be ignored — notably API /
      LLM-profile ids such as ``litellm/orchestration`` requested against a CLI
      that never listed ``litellm`` (e.g. ``agy``).

    When the CLI has no known list at all (no presets, nothing cached) the
    namespace is unknown, so the id cannot be proven foreign and is allowed.
    """
    text = (model or "").strip()
    if not text or text.lower() == "default":
        return False
    if configured_model and text == configured_model.strip():
        return True
    known, exposed = _cli_known_models(name)
    if text in known:
        return True
    provider = _model_provider(text)
    if provider is not None and provider in exposed:
        return True
    if not known:
        return True
    if provider is not None and provider in _API_MODEL_PROVIDERS:
        # An API / LLM-profile id this CLI never exposed.
        return False
    # Any id not in this CLI's known set is foreign.
    return False


def apply_overrides(
    registry: CliAdapterRegistry,
    params: dict[str, Any] | None,
    config: dict[str, Any] | None = None,
) -> CliAdapterRegistry:
    """Apply per-request timeout, model pin, and remote attach overrides."""
    params = params or {}
    timeout = params.get(PARAM_TIMEOUT)
    model = requested_cli_model(params)
    remote_hint = params.get(PARAM_CLI_REMOTE) or params.get("remote")
    if timeout is None and not model and not remote_hint:
        return registry
    from swarm.core import cli_catalog
    from swarm.core.cli_remote import resolve_cli_remote

    names = list(registry.names())
    requested = params.get(PARAM_CLI)
    if isinstance(requested, str) and requested.strip() and requested.strip() in names:
        model_targets = [requested.strip()]
    else:
        model_targets = names
    patch: dict[str, dict[str, Any]] = {}
    for name in names:
        entry: dict[str, Any] = {}
        if timeout is not None:
            entry["timeout"] = float(timeout)
        if model and name in model_targets and name in cli_catalog.MODEL_FLAG:
            adapter = registry.get(name)
            configured = _configured_cli_model(name, list(adapter.config.cmd))
            # ONE central namespace rule: a CLI seat only accepts ids from its
            # own namespace (app-gated tiers and API / LLM-profile ids fall back
            # to the seat's configured model).
            from swarm.core.model_namespace import model_valid_for_provider

            if not model_valid_for_provider(
                "cli", name, model, config=config, configured_model=configured
            ):
                logger.info(
                    "Ignoring model %r not valid for CLI %s; keeping configured model %r",
                    model,
                    name,
                    configured,
                )
                continue
            pinned = cli_catalog.apply_model(
                {"cmd": list(adapter.config.cmd)}, name, model
            )
            pinned_cmd = pinned.get("cmd")
            if isinstance(pinned_cmd, list) and pinned_cmd:
                entry["cmd"] = pinned_cmd
        if remote_hint and name in model_targets:
            endpoint = resolve_cli_remote(name, config=config, params=params)
            if endpoint:
                entry["remote"] = endpoint
        if entry:
            patch[name] = entry
    return registry.with_overrides(patch) if patch else registry


# --- Chunk helpers (match what swarm.views.chat_views expects to consume) --- #

def message_chunk(
    content: str, *, final: bool = False, role: str = "assistant", meta: dict[str, Any] | None = None
) -> dict:
    """A content-bearing chunk. ``final=True`` lets the API short-circuit.

    ``meta`` (e.g. ``{"backends": ["gemini", "claude"], "judge": "claude"}``) is a
    side-channel the API view reads to populate ``system_fingerprint`` — which
    CLI(s) actually answered. It is not part of the message content.
    """
    chunk: dict[str, Any] = {"messages": [{"role": role, "content": content}]}
    if final:
        chunk["final"] = True
    if meta:
        chunk["meta"] = meta
    return chunk


def backend_meta(backends: list[str], judge: str | None = None) -> dict[str, Any]:
    """Build the ``meta`` payload naming the resolved CLI backends (+ optional judge)."""
    meta: dict[str, Any] = {"backends": [b for b in backends if b]}
    if judge:
        meta["judge"] = judge
    return meta


def fatal_config_meta(meta: dict[str, Any] | None = None) -> dict[str, Any]:
    """Mark a chunk as a terminal CLI/config failure."""
    from swarm.core.cli_session_error import FATAL_CONFIG_ERROR_KEY

    out = dict(meta or {})
    out[FATAL_CONFIG_ERROR_KEY] = True
    return out


def dispatch_failed_meta(meta: dict[str, Any] | None = None) -> dict[str, Any]:
    """Mark a chunk as a CLI turn that produced no answer.

    The failure text is a sentence written for a person; this is the same fact in
    a form a durable caller can act on, so a job whose CLI never answered is
    recorded as failed rather than completed with an apology in its output.
    """
    from swarm.core.cli_session_error import DISPATCH_FAILED_KEY

    out = dict(meta or {})
    out[DISPATCH_FAILED_KEY] = True
    return out


#: Chunk ``type`` for fusion progress side-channel events.
PROGRESS_TYPE = "fusion_progress"
#: Honest CLI session line (new vs resumed). Not a chat bubble.
SESSION_NOTICE_TYPE = "cli_session_notice"


def progress_chunk(content: str) -> dict:
    """A progress event on a side-channel that vanilla OpenAI clients drop.

    Deliberately carries no ``messages``/``message``/``choices`` key, so
    ``swarm.views.chat_views._extract_message_from_chunk`` returns None and the
    line never leaks into the synthesized answer. Swarm-aware UIs can render it
    by inspecting ``chunk["type"] == PROGRESS_TYPE``.
    """
    return {"type": PROGRESS_TYPE, "content": content}


_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
_PROGRESS_SECRET_PATTERNS = tuple(re.compile(p) for p in SENSITIVE_PATTERNS)


def cli_progress_lines(
    text: str, *, max_lines: int = 20, max_chars: int = 240
) -> list[str]:
    """ANSI-stripped, redacted progress lines from a CLI's stderr.

    An agentic CLI prints its subagent/tool progress to stderr, not stdout (e.g.
    ``opencode`` emits ``⚙ tool …`` lines there). That output is context for the
    turn, not the answer, so it is surfaced as bubble-less status lines and never
    persisted as the assistant reply. Sensitive-looking tokens are redacted and
    the list is bounded so a chatty CLI cannot flood the transcript.
    """
    if not isinstance(text, str) or not text:
        return []
    cleaned = _ANSI_ESCAPE_RE.sub("", text)
    out: list[str] = []
    seen: set[str] = set()
    for raw in cleaned.splitlines():
        line = raw.strip()
        if not line:
            continue
        for pattern in _PROGRESS_SECRET_PATTERNS:
            line = pattern.sub("[REDACTED]", line)
        line = redact_uri_credentials(line).strip()
        if not line or line in seen:
            continue
        seen.add(line)
        if len(line) > max_chars:
            line = line[: max_chars - 1].rstrip() + "…"
        out.append(line)
    return out[-max_lines:]


def cli_progress_chunk(content: str) -> dict:
    """A transient CLI tool/progress line (status-only; never persisted)."""
    chunk = progress_chunk(content)
    chunk["transient"] = True
    return chunk


def session_notice_chunk(
    cli_name: str,
    *,
    resumed: bool,
    host: str | None = None,
    text: str | None = None,
    recovered: bool = False,
    forked: bool = False,
) -> dict:
    """Bubble-less session line. ``resumed`` only when the stored id was used.

    ``text`` overrides the generated copy for a line that needs to say more
    than "new" or "resumed" — a turn that recovered from a session the CLI no
    longer recognises names that instead. ``recovered`` marks the chunk so a
    hydrated transcript can tell it from a deliberate first turn.

    ``forked`` marks a turn that started a **new** native thread because the
    conversation's own session was already live. It is neither a resume nor a
    recovery, and a hydrated transcript that rendered it as either would tell
    the operator the wrong thing about the thread they are looking at.
    """
    from swarm.core.cli_sessions import session_notice_text

    label = str(host or "").strip() or None
    body = str(text).strip() if text else session_notice_text(
        cli_name, resumed=resumed, host=label
    )
    chunk = {
        "type": SESSION_NOTICE_TYPE,
        "content": body,
        "resumed": resumed,
        "session_notice": True,
    }
    if recovered:
        chunk["session_recovered"] = True
    if forked:
        chunk["session_forked"] = True
    if label:
        chunk["host"] = label
    return chunk


def terminated_notice_chunk() -> dict:
    """Bubble-less status when the user stops a CLI process (REQ-114)."""
    return {
        "type": SESSION_NOTICE_TYPE,
        "content": "Terminated",
        "terminated": True,
        "session_notice": True,
    }


def context_carried_chunk(text: str) -> dict:
    """Bubble-less line — distinct from the dropdown-change status."""
    return {
        "type": SESSION_NOTICE_TYPE,
        "content": text,
        "kind": "context_carried",
        "context_carried": True,
        "session_notice": True,
    }


def agy_account_verification_notice(cli: str, error: str) -> str | None:
    if cli != "agy":
        return None
    lowered = error.casefold()
    if "eligibility check failed" in lowered or (
        "eligibility" in lowered and ("verify your account" in lowered or "account verification" in lowered)
    ):
        return (
            "Antigravity requires account verification. Open Antigravity on the host "
            "and choose Sign in. Verify your account there before sending again."
        )
    return None


def format_cli_error(adapter: CliAdapter, error: str) -> str:
    if notice := agy_account_verification_notice(adapter.name, error):
        return notice
    return f"[{adapter.name}] failed: {error}"


def annotate_cli_failure(error: str) -> str:
    """append a remedy to known CLI failure classes.

    The raw Bun/Node dump names the syscall but not the fix; the classifier
    turns it into "path - remedy" so the operator sees the mount/XDG move
    instead of a bare "All CLI candidates failed". Exit-126 Windows-host
    binaries (Docker Desktop) get the bake/rebuild hint. Non-matching
    failures pass through untouched.
    """
    from swarm.core.cli_session_error import classify_state_dir_eacces

    text = error or ""
    lowered = text.lower()
    if "exited 126" in lowered or "windows host binary not executable" in lowered:
        return (
            f"{text} - rebuild the OpenRig image so Linux opencode is at "
            "/usr/local/bin (Dockerfile bake, #1718); host Windows PATH "
            "mounts are not executable inside the Linux container"
        )
    hit = classify_state_dir_eacces(error)
    if not hit:
        return error
    return f"{error} - {hit['remedy']} (path: {hit['path']})"

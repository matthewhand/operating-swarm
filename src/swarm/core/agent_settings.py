"""Per-agent settings store (REQ-65).

File-backed JSON so the SPA editor, CoS handoffs, API session create, and
CLI/remote resume gates share one source of truth. Default is reuse (off).

Layout::

    <user-config>/agent_settings.json

    {
      "schema": 1,
      "agents": {
        "<agent_id>": {
          "new_chat_per_task": false,
          "use_suggestions": false,
          "suggestions_count": 3,
          "cli_session_id": null,
          "remote_session_id": null,
          "folder": null,
          "speech_mode": "inherit",
          "tts_voice": "",
          "tts_voice_instruction": "",
          "stt_base_url": "",
          "stt_model": "",
          "stt_api_key_env": "",
          "tts_base_url": "",
          "tts_model": "",
          "tts_api_key_env": "",
          "tts_endpoint_primary": "",
          "tts_endpoint_fallback": "",
          "auto_speak_replies": false,
          "default_model_provider": "",
          "default_model": "",
          "specialty": "",
          "command_allowlist": {"allow": [], "deny": [], "ask": []},
          "mcp_tool_grants": [],
          "mcp_tool_grants_set": false,
          "profile": {
            "display_name": "",
            "description": "",
            "title": "",
            "role": "",
            "avatar_shape": "circle",
            "avatar_color": "",
            "avatar_body_shape": "",
            "avatar_path": null
          }
        }
      }
    }

This is **not** global Settings (Remotes / Retention / Hostname). Agent-scoped
only — see the SPA ``AgentEditorSheet``. Speech bind stores env-var
names only, never live tokens.

``default_model_provider`` / ``default_model`` are the **home** for a
per-agent default model: two explicit values rather than one profile id, so
the provider dimension is representable. ``agent_model_default`` owns the
precedence that reads them and is the only module that decides which rung
answers; this module is only the storage. Both are plain per-agent text
fields, so a PATCH of the model and a PATCH of, say, the folder merge instead
of replacing each other.

``specialty`` is a **one-line statement of what this agent is for**, and it is
the first field of the agent editor for that reason: a routed group chat reads
it to decide which member answers, so it is identity rather than configuration.
It is optional and gates nothing — routing falls back to the system
instruction when it is empty, so an absent specialty is a worse route, not a
broken one.

The name is not invented here. ``router_designs`` already calls the same thing
an agent's ``specialty``, already caps it at the same 160 characters, and
already seeds it for every built-in seat (``cli_catalog``, ``remote_teams``,
``support_agent``); ``team_rosters`` falls back to it when a member carries no
description of its own. The one place the concept has been missing is the
operator's own seat, which is what this key adds.

It is a different field from ``profile.description``, which is the storefront
blurb: that one is deliberately multi-line (``AgentEditor`` gives it a textarea
and says "Enter adds a line") and is rendered as a template summary, while a
specialty is pasted into a routing prompt once per candidate. Reusing the
blurb would have meant either shipping a paragraph into every routing prompt or
quietly re-defining a field another surface documents as multi-line.

Every whitespace run collapses to a single space, so a pasted paragraph cannot
become a multi-line block in a prompt that asked for one line. That is enforced
here rather than in the editor, because the editor is not the only writer.
"""

from __future__ import annotations

import json
import logging
import os
import re
import tempfile
from pathlib import Path
from typing import Any, Callable

from swarm.core.agent_model_default import validate_agent_default
from swarm.core.agent_profile import (
    KEY_ROLE,
    apply_profile_patch,
    canonical_seat_role,
    default_profile,
    normalize_profile,
    profile_for_replace,
    public_profile,
    role_decision_from_row,
)
from swarm.core.chat_store import normalize_agent_id
from swarm.core.command_allowlist import KEY as KEY_COMMAND_ALLOWLIST
from swarm.core.command_allowlist import empty_policy as _empty_command_policy
from swarm.core.command_allowlist import normalize_policy as _normalize_command_policy
from swarm.core.mcp_tool_grants import KEY as KEY_MCP_TOOL_GRANTS
from swarm.core.mcp_tool_grants import KEY_SET as KEY_MCP_TOOL_GRANTS_SET
from swarm.core.mcp_tool_grants import empty_grants as _empty_mcp_tool_grants
from swarm.core.mcp_tool_grants import normalize_mcp_tool_grants as _normalize_mcp_tool_grants
from swarm.core.starter_prompts import KEY as KEY_STARTER_PROMPTS
from swarm.core.starter_prompts import KEY_SET as KEY_STARTER_PROMPTS_SET
from swarm.core.starter_prompts import empty_starter_prompts as _empty_starter_prompts
from swarm.core.starter_prompts import normalize_starter_prompts as _normalize_starter_prompts
from swarm.core.desktop_pool import KEY_DESKTOP_POOL
from swarm.core.desktop_pool import empty_desktop_pool_config as _empty_desktop_pool_config
from swarm.core.desktop_pool import normalize_desktop_pool_config as _normalize_desktop_pool_config
from swarm.core.paths import (
    ensure_swarm_directories_exist,
    get_user_config_dir_for_swarm,
)

logger = logging.getLogger(__name__)

SCHEMA = 1
ENV_SETTINGS_PATH = "SWARM_AGENT_SETTINGS_PATH"
KEY_NEW_CHAT_PER_TASK = "new_chat_per_task"
KEY_USE_SUGGESTIONS = "use_suggestions"
_SUGGESTIONS_PREFERENCE_SET = "suggestions_preference_set"
# How many follow-up chips this seat asks for, for the seats that ask for chips
# at all (`use_suggestions`). The 3-4 contract and the clamp that enforces it
# belong to `swarm.core.suggestions`, which is also where the validator reads
# them; this module stores the choice and asks that clamp rather than keeping a
# second copy of the bounds, so a seat's row can never promise a count the
# contract would refuse. `None` in DEFAULTS means "no choice stored", which
# reads back as the contract default - see `suggestions_count_for`.
KEY_SUGGESTIONS_COUNT = "suggestions_count"
KEY_CLI_SESSION = "cli_session_id"
KEY_REMOTE_SESSION = "remote_session_id"
KEY_FOLDER = "folder"
KEY_SPEECH_MODE = "speech_mode"
KEY_TTS_VOICE = "tts_voice"
KEY_TTS_VOICE_INSTRUCTION = "tts_voice_instruction"
KEY_STT_BASE_URL = "stt_base_url"
KEY_STT_MODEL = "stt_model"
KEY_STT_API_KEY_ENV = "stt_api_key_env"
KEY_TTS_BASE_URL = "tts_base_url"
KEY_TTS_MODEL = "tts_model"
KEY_TTS_API_KEY_ENV = "tts_api_key_env"
# Ordered TTS endpoints for this agent. `tts_endpoint_breeze` is a
# self-hosted worker and is tried first -- the only position in which naming it
# changes the voice you hear; `tts_endpoint_primary` is the host the text
# should go to if it answers, which may be off-host; `tts_endpoint_fallback`
# is where it goes when they do not. All three empty means "use the globals",
# and any one of them empty means that slot is simply not this agent's.
KEY_TTS_ENDPOINT_BREEZE = "tts_endpoint_breeze"
KEY_TTS_ENDPOINT_PRIMARY = "tts_endpoint_primary"
KEY_TTS_ENDPOINT_FALLBACK = "tts_endpoint_fallback"
KEY_AUTO_SPEAK_REPLIES = "auto_speak_replies"
# Per-agent default model. Two explicit values, never one opaque profile id:
# `agent_model_default` is the module that resolves them and owns the
# precedence, and it is also what reads these two keys back.
KEY_DEFAULT_MODEL_PROVIDER = "default_model_provider"
KEY_DEFAULT_MODEL = "default_model"
# The agent's one-line statement of what it is FOR. See the module docstring:
# optional, never gating, and read by a routed group chat as the signal for
# which member answers. Named for the concept `router_designs` already calls
# `specialty`, not `description` — `profile.description` is the multi-line
# storefront blurb and is a different field with a different shape.
KEY_SPECIALTY = "specialty"
KEY_RUNTIME_INSTRUCTION = "runtime_instruction"
KEY_PROFILE = "profile"
KEY_STT_API_KEY = "stt_api_key"
KEY_TTS_API_KEY = "tts_api_key"
KEY_TIME_AWARENESS = "time_awareness"
# per-bot exact command allowlist (allow / deny / ask). Empty = inactive.
# per-bot MCP / connector tool grants. Unset = inactive; saved [] = deny-all.

SPEECH_MODE_INHERIT = "inherit"
SPEECH_MODE_VOICE = "voice"
SPEECH_MODE_ENDPOINT = "endpoint"
SPEECH_MODES = (SPEECH_MODE_INHERIT, SPEECH_MODE_VOICE, SPEECH_MODE_ENDPOINT)

_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
# Same ceiling `router_designs` already applies to an agent's `specialty`, so
# the two spellings of one concept cannot disagree about how long it may be.
MAX_SPECIALTY = 160
# Every whitespace run, not just the newlines: a `\r` pasted out of a terminal
# is a line break too, and a routing prompt asked for one line.
_SPECIALTY_WHITESPACE_RE = re.compile(r"\s+")


def normalize_specialty(value: Any) -> str:
    """Collapse a specialty to one line and clip it.

    One line is the whole point. This string is pasted into a routing prompt
    once per candidate, so a pasted paragraph would arrive as a multi-line
    block in a list the model is meant to read as a list — and the cap alone
    would not have stopped it, because 160 characters of one sentence is not
    the failure and 160 characters of a paragraph is. Collapsing whitespace
    makes the stored value and the rendered value the same string, which is
    also why this lives here rather than in the editor: the editor is not the
    only writer.
    """
    if value is None:
        return ""
    return _SPECIALTY_WHITESPACE_RE.sub(" ", str(value)).strip()[:MAX_SPECIALTY]
_SECRET_PATCH_KEYS = frozenset({"api_key", KEY_STT_API_KEY, KEY_TTS_API_KEY})

DEFAULTS: dict[str, Any] = {
    KEY_NEW_CHAT_PER_TASK: False,
    KEY_USE_SUGGESTIONS: False,
    KEY_SUGGESTIONS_COUNT: None,
    KEY_CLI_SESSION: None,
    KEY_REMOTE_SESSION: None,
    KEY_FOLDER: None,
    KEY_SPEECH_MODE: SPEECH_MODE_INHERIT,
    KEY_TTS_VOICE: "",
    KEY_TTS_VOICE_INSTRUCTION: "",
    KEY_STT_BASE_URL: "",
    KEY_STT_MODEL: "",
    KEY_STT_API_KEY_ENV: "",
    KEY_TTS_BASE_URL: "",
    KEY_TTS_MODEL: "",
    KEY_TTS_API_KEY_ENV: "",
    KEY_TTS_ENDPOINT_BREEZE: "",
    KEY_TTS_ENDPOINT_PRIMARY: "",
    KEY_TTS_ENDPOINT_FALLBACK: "",
    KEY_AUTO_SPEAK_REPLIES: False,
    KEY_DEFAULT_MODEL_PROVIDER: "",
    KEY_DEFAULT_MODEL: "",
    KEY_SPECIALTY: "",
    KEY_RUNTIME_INSTRUCTION: "",
    KEY_COMMAND_ALLOWLIST: _empty_command_policy(),
    KEY_MCP_TOOL_GRANTS: _empty_mcp_tool_grants(),
    KEY_MCP_TOOL_GRANTS_SET: False,
    KEY_STARTER_PROMPTS: _empty_starter_prompts(),
    KEY_STARTER_PROMPTS_SET: False,
    KEY_PROFILE: default_profile(),
    KEY_TIME_AWARENESS: True,
    KEY_DESKTOP_POOL: _empty_desktop_pool_config(),
}

_ALLOWED_KEYS = frozenset(DEFAULTS)
_BOOL_KEYS = frozenset({
    KEY_NEW_CHAT_PER_TASK,
    KEY_USE_SUGGESTIONS,
    KEY_AUTO_SPEAK_REPLIES,
    KEY_MCP_TOOL_GRANTS_SET,
    KEY_STARTER_PROMPTS_SET,
    KEY_TIME_AWARENESS,
})
_ID_KEYS = frozenset({KEY_CLI_SESSION, KEY_REMOTE_SESSION})
_PATH_KEYS = frozenset({KEY_FOLDER})
_URL_KEYS = frozenset({
    KEY_STT_BASE_URL,
    KEY_TTS_BASE_URL,
    KEY_TTS_ENDPOINT_BREEZE,
    KEY_TTS_ENDPOINT_PRIMARY,
    KEY_TTS_ENDPOINT_FALLBACK,
})
_ENV_KEYS = frozenset({KEY_STT_API_KEY_ENV, KEY_TTS_API_KEY_ENV})
_TEXT_KEYS = frozenset({
    KEY_TTS_VOICE,
    KEY_TTS_VOICE_INSTRUCTION,
    KEY_STT_MODEL,
    KEY_TTS_MODEL,
    KEY_DEFAULT_MODEL_PROVIDER,
    KEY_DEFAULT_MODEL,
})

_cache: dict[str, Any] | None = None


def settings_path() -> Path:
    """Path of the agent-settings JSON file."""
    env = (os.environ.get(ENV_SETTINGS_PATH) or "").strip()
    if env:
        return Path(env)
    ensure_swarm_directories_exist()
    return get_user_config_dir_for_swarm() / "agent_settings.json"


def reset_agent_settings_cache() -> None:
    """Drop the in-process cache (tests)."""
    global _cache
    _cache = None


def _empty_store() -> dict[str, Any]:
    return {"schema": SCHEMA, "agents": {}}


def _read_store() -> dict[str, Any]:
    global _cache
    if _cache is not None:
        return _cache
    path = settings_path()
    if not path.is_file():
        _cache = _empty_store()
        return _cache
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        logger.warning("Could not read agent settings at %s", path, exc_info=True)
        _cache = _empty_store()
        return _cache
    if not isinstance(data, dict):
        _cache = _empty_store()
        return _cache
    agents = data.get("agents")
    if not isinstance(agents, dict):
        agents = {}
    _cache = {"schema": SCHEMA, "agents": dict(agents)}
    return _cache


def _write_store(store: dict[str, Any]) -> None:
    global _cache
    path = settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {"schema": SCHEMA, "agents": store.get("agents") or {}}
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2, default=str)
            handle.write("\n")
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    _cache = payload


def _as_env_name(value: str) -> str:
    raw = (value or "").strip()
    if raw.startswith("${") and raw.endswith("}") and len(raw) > 3:
        inner = raw[2:-1].strip()
        if inner and _ENV_NAME_RE.match(inner):
            return inner
        return ""
    if raw and _ENV_NAME_RE.match(raw):
        return raw
    return ""


def _normalize_bind_url(key: str, value: Any) -> str:
    text = "" if value is None else str(value).strip().rstrip("/")
    if not text:
        return ""
    if "://" not in text:
        text = f"http://{text}"
    from swarm.core.speech import (
        SpeechError,
        _forbidden_host_reason,
        _looks_like_forbidden_host,
    )

    if _looks_like_forbidden_host(text):
        reason = _forbidden_host_reason(text)
        raise ValueError(
            f"Refusing to persist a {reason} host as the {key} endpoint. "
            "Set the OpenAI-compatible audio endpoint you actually run."
        )
    try:
        from swarm.core.speech import _normalize_base_url

        return _normalize_base_url(text)
    except SpeechError as exc:
        raise ValueError(str(exc)) from exc


def _placeholder_for_env(env_name: str) -> str:
    name = (env_name or "").strip()
    return f"${{{name}}}" if name else ""


def _suggestions_count(value: Any) -> int:
    """The chip count for one stored row, clamped by the contract's own owner.

    ``swarm.core.suggestions.clamp_suggestions_count`` is the only place the
    3-4 bounds exist; this asks it instead of restating them, so a row can never
    persist a count the validator would refuse. Imported here rather than at
    module scope because this is the lowest layer in the settings tree and the
    suggestions module reaches back into it.
    """
    from swarm.core.suggestions import clamp_suggestions_count

    return clamp_suggestions_count(value)


def _normalize_value(key: str, value: Any) -> Any:
    if key in _BOOL_KEYS:
        if isinstance(value, bool):
            return value
        if isinstance(value, (int, float)) and value in (0, 1):
            return bool(value)
        if isinstance(value, str):
            lowered = value.strip().lower()
            if lowered in ("true", "1", "yes", "on"):
                return True
            if lowered in ("false", "0", "no", "off", ""):
                return False
        raise ValueError(f"{key} must be a boolean.")
    if key in _ID_KEYS or key in _PATH_KEYS:
        if value is None:
            return None
        text = str(value).strip()
        return text or None
    if key == KEY_SPEECH_MODE:
        text = ("" if value is None else str(value)).strip().lower() or SPEECH_MODE_INHERIT
        if text not in SPEECH_MODES:
            raise ValueError(
                f"{KEY_SPEECH_MODE} must be one of {', '.join(SPEECH_MODES)}."
            )
        return text
    if key in _URL_KEYS:
        return _normalize_bind_url(key, value)
    if key in _ENV_KEYS:
        if value is None:
            return ""
        text = str(value).strip()
        if not text:
            return ""
        env_name = _as_env_name(text)
        if not env_name:
            raise ValueError(
                f"{key} must be an environment variable name (for example STT_API_KEY), never a live token."
            )
        return env_name
    if key in _TEXT_KEYS:
        if value is None:
            return ""
        return str(value).strip()
    if key == KEY_RUNTIME_INSTRUCTION:
        from swarm.core.runtime_instruction import normalize_runtime_instruction

        return normalize_runtime_instruction(value)
    if key == KEY_SPECIALTY:
        return normalize_specialty(value)
    if key == KEY_COMMAND_ALLOWLIST:
        try:
            return _normalize_command_policy(value)
        except ValueError as exc:
            raise ValueError(f"{KEY_COMMAND_ALLOWLIST}: {exc}") from exc
    if key == KEY_MCP_TOOL_GRANTS:
        try:
            return _normalize_mcp_tool_grants(value)
        except ValueError as exc:
            raise ValueError(f"{KEY_MCP_TOOL_GRANTS}: {exc}") from exc
    if key == KEY_STARTER_PROMPTS:
        try:
            return _normalize_starter_prompts(value)
        except ValueError as exc:
            raise ValueError(f"{KEY_STARTER_PROMPTS}: {exc}") from exc
    if key == KEY_PROFILE:
        return normalize_profile(value)
    if key == KEY_SUGGESTIONS_COUNT:
        return _suggestions_count(value)
    if key == KEY_DESKTOP_POOL:
        return _normalize_desktop_pool_config(value)
    return value


def public_settings(raw: dict[str, Any] | None = None) -> dict[str, Any]:
    """Stable JSON shape for the editor / API."""
    merged = dict(DEFAULTS)
    profile_raw = None
    if isinstance(raw, dict):
        profile_raw = raw.get(KEY_PROFILE)
        for key in _ALLOWED_KEYS:
            if key == KEY_PROFILE or key not in raw:
                continue
            try:
                merged[key] = _normalize_value(key, raw[key])
            except ValueError:
                continue
    return {
        KEY_NEW_CHAT_PER_TASK: bool(merged[KEY_NEW_CHAT_PER_TASK]),
        KEY_USE_SUGGESTIONS: bool(merged[KEY_USE_SUGGESTIONS]),
        KEY_SUGGESTIONS_COUNT: _suggestions_count(merged[KEY_SUGGESTIONS_COUNT]),
        KEY_CLI_SESSION: merged[KEY_CLI_SESSION],
        KEY_REMOTE_SESSION: merged[KEY_REMOTE_SESSION],
        KEY_FOLDER: merged[KEY_FOLDER],
        KEY_SPEECH_MODE: merged[KEY_SPEECH_MODE] or SPEECH_MODE_INHERIT,
        KEY_TTS_VOICE: str(merged[KEY_TTS_VOICE] or ""),
        KEY_TTS_VOICE_INSTRUCTION: str(merged[KEY_TTS_VOICE_INSTRUCTION] or ""),
        KEY_STT_BASE_URL: str(merged[KEY_STT_BASE_URL] or ""),
        KEY_STT_MODEL: str(merged[KEY_STT_MODEL] or ""),
        KEY_STT_API_KEY_ENV: str(merged[KEY_STT_API_KEY_ENV] or ""),
        KEY_TTS_BASE_URL: str(merged[KEY_TTS_BASE_URL] or ""),
        KEY_TTS_MODEL: str(merged[KEY_TTS_MODEL] or ""),
        KEY_TTS_API_KEY_ENV: str(merged[KEY_TTS_API_KEY_ENV] or ""),
        KEY_TTS_ENDPOINT_BREEZE: str(merged[KEY_TTS_ENDPOINT_BREEZE] or ""),
        KEY_TTS_ENDPOINT_PRIMARY: str(merged[KEY_TTS_ENDPOINT_PRIMARY] or ""),
        KEY_TTS_ENDPOINT_FALLBACK: str(merged[KEY_TTS_ENDPOINT_FALLBACK] or ""),
        KEY_AUTO_SPEAK_REPLIES: bool(merged[KEY_AUTO_SPEAK_REPLIES]),
        KEY_DEFAULT_MODEL_PROVIDER: str(merged[KEY_DEFAULT_MODEL_PROVIDER] or ""),
        KEY_DEFAULT_MODEL: str(merged[KEY_DEFAULT_MODEL] or ""),
        KEY_SPECIALTY: normalize_specialty(merged[KEY_SPECIALTY]),
        KEY_COMMAND_ALLOWLIST: _normalize_command_policy(merged[KEY_COMMAND_ALLOWLIST]),
        KEY_MCP_TOOL_GRANTS: _normalize_mcp_tool_grants(merged[KEY_MCP_TOOL_GRANTS]),
        KEY_MCP_TOOL_GRANTS_SET: bool(merged[KEY_MCP_TOOL_GRANTS_SET]),
        KEY_STARTER_PROMPTS: _normalize_starter_prompts(merged[KEY_STARTER_PROMPTS], allow_drop_blank=True),
        KEY_STARTER_PROMPTS_SET: bool(merged[KEY_STARTER_PROMPTS_SET]),
        KEY_PROFILE: public_profile(profile_raw),
        KEY_TIME_AWARENESS: bool(merged[KEY_TIME_AWARENESS]),
        KEY_DESKTOP_POOL: _normalize_desktop_pool_config(merged[KEY_DESKTOP_POOL]),
    }


def get_settings(agent_id: str) -> dict[str, Any]:
    """Return settings for one agent. Missing agents get defaults (toggle off)."""
    agent = normalize_agent_id(agent_id)
    store = _read_store()
    raw = store["agents"].get(agent)
    return public_settings(raw if isinstance(raw, dict) else None)


def raw_settings(agent_id: str) -> dict[str, Any]:
    """One agent's stored row, **un**normalised.

    :func:`get_settings` is the API shape: a value it cannot accept is dropped so
    one bad field cannot wedge the whole row. That is right for a payload and
    wrong for a reader that has to *report* the bad value — a hand-edited
    endpoint URL would simply vanish, leaving "nothing configured" as the only
    thing anyone can say about it. Readers that need to name what they rejected
    use this instead.
    """
    agent = normalize_agent_id(agent_id)
    raw = _read_store()["agents"].get(agent)
    return dict(raw) if isinstance(raw, dict) else {}


def _record_for_disk(public: dict[str, Any]) -> dict[str, Any]:
    """Persist env placeholders next to env names. Never a live token."""
    record = dict(public)
    for env_key, secret_key in (
        (KEY_STT_API_KEY_ENV, KEY_STT_API_KEY),
        (KEY_TTS_API_KEY_ENV, KEY_TTS_API_KEY),
    ):
        placeholder = _placeholder_for_env(str(record.get(env_key) or ""))
        if placeholder:
            record[secret_key] = placeholder
        else:
            record.pop(secret_key, None)
    return record


def _reject_incapable_role(agent_id: str, incoming: dict[str, Any]) -> None:
    """D.16 — refuse a role write a seat cannot carry.

    Every agent-settings write (PATCH and PUT) funnels through
    :func:`update_settings`, so this is the one place the settings API can
    reject a role. It asks :func:`validate_role_for_kind` — the single
    decision point — rather than re-deriving which seats are role-capable, so
    this rejection and the editor's field suppression cannot disagree.

    A patch that does not mention a role is untouched: the gate fires on the
    *write*, not on the seat's current state, so an ordinary settings save for
    a team id (voice, folder, …) is not collateral damage.
    """
    from swarm.core.roles.registry import role_seat_kind_for, validate_role_for_kind

    profile = incoming.get(KEY_PROFILE)
    if not isinstance(profile, dict) or KEY_ROLE not in profile:
        return
    raw_role = profile.get(KEY_ROLE)
    if raw_role is None or not str(raw_role).strip():
        return
    error = validate_role_for_kind(str(raw_role), role_seat_kind_for(agent_id))
    if error:
        raise ValueError(error)


def _reject_new_retired_role(agent_id: str, incoming: dict[str, Any]) -> None:
    """#1762 — refuse a **new** assignment of a retired role.

    The third role gate on this write, and the one that closes the last route by
    which a retired seat could be created: ``RETIRED_ROLE_IDS`` keeps ``support``
    registered so an install that already carries one keeps resolving its badge
    and its wiring, but nothing stopped ``{"role": "support"}`` from *assigning*
    it to a seat that never held it.

    It runs **after** :func:`_reject_incapable_role` on purpose. A CLI or team
    seat asking for Support has been a kind error since #853/#1706, and that
    message is the more specific one; a second gate in front of it would quietly
    rewrite every such response.

    ``agent_id`` is the RAW id for the same reason the other two take it: the
    exemption is "the seat already holds this role", and a normalized id would
    not match the key the store is read under. An empty or absent role *clears*
    the seat and is left alone — clearing is how a legacy Support seat is
    retired.
    """
    role = _incoming_role(incoming)
    if not role:
        return
    from swarm.core.role_cardinality import reject_retired_role_assignment

    error = reject_retired_role_assignment(role, agent_id)
    if error:
        raise ValueError(error)


def _incoming_role(incoming: dict[str, Any]) -> str:
    """The role this patch assigns, or ``""`` when it assigns none.

    An empty/blank/absent role *clears* the seat's role rather than assigning
    one, and a clear can never break a singleton, so it returns ``""`` and
    the cardinality gate stays out of the way.
    """
    profile = incoming.get(KEY_PROFILE)
    if not isinstance(profile, dict) or KEY_ROLE not in profile:
        return ""
    raw = profile.get(KEY_ROLE)
    return str(raw or "").strip()


def _mentions_role(incoming: dict[str, Any]) -> bool:
    """Does this patch write a ``role`` key at all — a role **or** a clear?

    :func:`_incoming_role` answers ``""`` for a clear, which is what keeps the
    cardinality gate out of the way, but it cannot distinguish "no role in this
    patch" from "this patch clears the role". A clear is a role mutation, so
    ``update_settings`` asks this to decide whether the role write lock applies,
    and separately asks :func:`_incoming_role` to decide whether the singleton
    gate applies. Two questions, one reader each, instead of one answer doing
    both jobs — which is how a clear ended up outside the lock.
    """
    profile = incoming.get(KEY_PROFILE)
    return isinstance(profile, dict) and KEY_ROLE in profile


def _reject_duplicate_singleton_role(agent_id: str, incoming: dict[str, Any]) -> None:
    """Refuse a second seat holding a singleton role.

    The counterpart to :func:`_reject_incapable_role`: that one asks "may
    this seat kind carry the role at all", this one asks "does anyone else
    already carry it". Both ask
    :mod:`~swarm.core.roles.registry` — the one place role rules are decided
    — rather than restating a ``role == "primary"`` test here.

    Imported inside the function for the same reason
    :func:`_reject_incapable_role` imports its own registry: the module stays
    a leaf at import time, so a store can ask for its own lock without an
    import cycle through the reader that uses it.

    ``agent_id`` is the RAW id, matching the D.16 gate above — the exclusion
    must be the same seat the write is about, or re-saving an unrelated field
    on the incumbent would read as a second assignment.
    """
    role = _incoming_role(incoming)
    if not role:
        return
    from swarm.core.role_cardinality import reject_duplicate_singleton_role

    error = reject_duplicate_singleton_role(role, agent_id)
    if error:
        raise ValueError(error)


def _role_key_for_disk(
    merged_profile: dict[str, Any],
    stored_row: Any,
    incoming: dict[str, Any],
) -> dict[str, Any]:
    """The profile as it must be stored, with the ``role`` key decided by the patch.

    :func:`normalize_profile` fills ``role: ""`` from :func:`default_profile`, so
    the merged profile always *has* a role key and writing it verbatim would say
    "this seat decided to hold no role" on behalf of a caller who never mentioned
    one. That is how an unrelated settings save turns into a silent role clear,
    and how a cleared role later comes back from a creation-time declaration.

    So the key's **presence** is what carries the decision, and this is the one
    place that decides it:

    * the patch mentioned ``role`` → write it, blank included. That is the
      operator's own answer and it is authoritative.
    * the patch did not → carry the stored row's own key forward verbatim:
      present-and-blank stays present-and-blank, absent stays absent. An
      unrelated edit therefore cannot create a decision, and cannot destroy one
      either, which is what makes repeated loads idempotent.
    """
    profile = dict(merged_profile)
    if _mentions_role(incoming):
        return profile
    stored_profile = stored_row.get(KEY_PROFILE) if isinstance(stored_row, dict) else None
    if isinstance(stored_profile, dict) and KEY_ROLE in stored_profile:
        profile[KEY_ROLE] = stored_profile[KEY_ROLE]
    else:
        profile.pop(KEY_ROLE, None)
    return profile


def _merge_and_persist(agent: str, incoming: dict[str, Any]) -> dict[str, Any]:
    """Apply *incoming* to one agent's row and write the store."""
    current = get_settings(agent)
    if KEY_DEFAULT_MODEL in incoming or KEY_DEFAULT_MODEL_PROVIDER in incoming:
        # Validated as a *pair* against the merged row, before any write: a
        # provider with no model is a half-configured default, and accepting
        # one leaves the agent in a state whose resolution has to be explained
        # rather than repaired. PATCH semantics are per-field, so a caller that
        # sends only one half is merged with what is already stored — that is
        # what makes two concurrent writers of different halves safe.
        merged_pair = validate_agent_default(
            incoming.get(KEY_DEFAULT_MODEL_PROVIDER, current.get(KEY_DEFAULT_MODEL_PROVIDER)),
            incoming.get(KEY_DEFAULT_MODEL, current.get(KEY_DEFAULT_MODEL)),
        )
        incoming[KEY_DEFAULT_MODEL_PROVIDER] = merged_pair[KEY_DEFAULT_MODEL_PROVIDER]
        incoming[KEY_DEFAULT_MODEL] = merged_pair[KEY_DEFAULT_MODEL]
    for key, value in incoming.items():
        if key == KEY_PROFILE:
            current[key] = apply_profile_patch(current.get(KEY_PROFILE), value)
        else:
            current[key] = _normalize_value(key, value)
    # Saving the list, including [], marks the policy as configured so an
    # explicit "all off" stays deny-all instead of looking unset.
    if KEY_MCP_TOOL_GRANTS in incoming:
        current[KEY_MCP_TOOL_GRANTS_SET] = True
    # Saving starter_prompts (including []) marks it configured so a
    # deliberately empty custom list never resets to defaults. Explicit null
    # resets back to built-in defaults.
    if KEY_STARTER_PROMPTS in incoming:
        if incoming[KEY_STARTER_PROMPTS] is None:
            current[KEY_STARTER_PROMPTS] = _empty_starter_prompts()
            current[KEY_STARTER_PROMPTS_SET] = False
        else:
            current[KEY_STARTER_PROMPTS_SET] = True
    store = _read_store()
    agents = dict(store.get("agents") or {})
    stored_row = agents.get(agent)
    current[KEY_PROFILE] = _role_key_for_disk(current[KEY_PROFILE], stored_row, incoming)
    record = _record_for_disk(current)
    if (KEY_RUNTIME_INSTRUCTION not in incoming and isinstance(stored_row, dict)
            and KEY_RUNTIME_INSTRUCTION in stored_row):
        record[KEY_RUNTIME_INSTRUCTION] = stored_row[KEY_RUNTIME_INSTRUCTION]
    if KEY_USE_SUGGESTIONS in incoming or (
        isinstance(stored_row, dict) and stored_row.get(_SUGGESTIONS_PREFERENCE_SET) is True
    ):
        record[_SUGGESTIONS_PREFERENCE_SET] = True
    agents[agent] = record
    _write_store({"schema": SCHEMA, "agents": agents})
    from swarm.core.activity_log import emit_activity

    emit_activity(
        action="settings.patched",
        entity_type="agent",
        entity_id=agent,
        agent_id=agent,
        detail={"keys": sorted(incoming.keys())},
    )
    return dict(current)


def update_settings(agent_id: str, patch: dict[str, Any] | None) -> dict[str, Any]:
    """Merge ``patch`` into one agent's settings and persist."""
    agent = normalize_agent_id(agent_id)
    incoming = dict(patch) if isinstance(patch, dict) else {}
    # Derived from a saved grant list. A client must not clear deny-all, or
    # arm it, by writing this flag on its own.
    incoming.pop(KEY_MCP_TOOL_GRANTS_SET, None)
    incoming.pop(KEY_STARTER_PROMPTS_SET, None)
    secret_keys = [key for key in incoming if key in _SECRET_PATCH_KEYS]
    if secret_keys:
        raise ValueError(
            "Send stt_api_key_env / tts_api_key_env (environment variable name) only. Never a live token."
        )
    unknown = [key for key in incoming if key not in _ALLOWED_KEYS]
    if unknown:
        raise ValueError(f"Unknown agent setting(s): {', '.join(sorted(unknown))}.")
    # Every write to this store is a read-modify-write of ONE json blob, so every
    # write takes the same critical section - not only the ones whose patch
    # mentions a role. A profile is a single blob per agent: an ordinary save
    # that read the file before a role write and rewrote it afterwards silently
    # undid that role write, which is the same lost update as two role writers
    # racing, reached without any role involved. The lock is one short file
    # writer; correctness is not optional here. This module is also the store's
    # only writer (``_write_store`` has exactly one call site, below), so holding
    # it here covers every writer by construction rather than by discipline.
    #
    # `agent_id` for the gates is the RAW id: `normalize_agent_id` slugs a
    # `chat:` / `team:` row id into something that no longer classifies. Both
    # gates run INSIDE the section now, because they read the seat's current
    # role to decide whether a write is a new assignment - a decision taken from
    # a pre-lock row is a decision about a state that no longer exists.
    from swarm.core.role_cardinality import role_write_lock

    with role_write_lock(settings_path()):
        reset_agent_settings_cache()
        # D.16 — before any write, so a rejected role leaves the store as it
        # was.
        _reject_incapable_role(agent_id, incoming)
        # #1762 — after the kind gate, so a non-API seat still gets the kind
        # reason.
        _reject_new_retired_role(agent_id, incoming)
        # A clear cannot break a singleton, so the cardinality gate is asked only
        # when this patch actually assigns a role.
        if _incoming_role(incoming):
            _reject_duplicate_singleton_role(agent_id, incoming)
        return _merge_and_persist(agent, incoming)



def initialize_agent_model_default(
    agent_id: str, provider: str, model: str, *, commit: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Initialize a creation-time API profile without overwriting an old pick.

    When a lifecycle caller supplies the short library-save callback, write the
    canonical pair first, then expose the seat. A failed callback undoes only
    the new pair while still holding the settings writer lock. A stale or
    concurrent explicit settings row belongs to the operator, not the recipe.
    """
    from swarm.core.role_cardinality import role_write_lock

    agent = normalize_agent_id(agent_id)
    pair = validate_agent_default(provider, model)
    with role_write_lock(settings_path()):
        reset_agent_settings_cache()
        current = get_settings(agent)
        existing = {
            KEY_DEFAULT_MODEL_PROVIDER: current.get(KEY_DEFAULT_MODEL_PROVIDER, ""),
            KEY_DEFAULT_MODEL: current.get(KEY_DEFAULT_MODEL, ""),
        }
        initialized = not any(existing.values())
        if not initialized:
            # The old single-id representation is compatible if its exact
            # named profile matches. Do not rewrite even that legacy value.
            compatible = existing[KEY_DEFAULT_MODEL] == pair[KEY_DEFAULT_MODEL] and (
                not existing[KEY_DEFAULT_MODEL_PROVIDER]
                or existing[KEY_DEFAULT_MODEL_PROVIDER] == pair[KEY_DEFAULT_MODEL_PROVIDER]
            )
            if not compatible:
                raise ValueError("This agent already has a different model default.")
            result = current
        else:
            result = _merge_and_persist(agent, dict(pair))
        try:
            if commit is not None and not commit():
                raise RuntimeError("Could not save the new rail seat.")
        except Exception:
            if initialized:
                _merge_and_persist(agent, existing)
            raise
        return result

def is_new_chat_per_task(agent_id: str | None) -> bool:
    """True when this agent starts a fresh session per task (default False)."""
    if not (agent_id or "").strip():
        return False
    return bool(get_settings(agent_id)[KEY_NEW_CHAT_PER_TASK])


def is_use_suggestions(agent_id: str | None) -> bool:
    """True when this consumer wires the suggestions role (default False)."""
    if not (agent_id or "").strip():
        return False
    return bool(get_settings(agent_id)[KEY_USE_SUGGESTIONS])


def suggestions_preference_is_explicit(agent_id: str | None) -> bool:
    # Historical settings writes serialized the default False alongside
    # unrelated fields. Only a recorded toggle write is a known opt-out.
    return bool(agent_id and raw_settings(agent_id).get(_SUGGESTIONS_PREFERENCE_SET) is True)


def suggestions_count_for(agent_id: str | None) -> int:
    """How many follow-up chips this seat asks for, inside the 3-4 contract.

    The stored choice when there is one, the contract default when there is not.
    Every caller goes through here - the post-turn socket frame, the REST query
    and the editor read - so none of them can invent a count the others would
    not ask for. An empty or unknown id asks for the default rather than
    failing: a caller that has no seat yet still needs a legal number.
    """
    if not (agent_id or "").strip():
        return _suggestions_count(None)
    return _suggestions_count(get_settings(agent_id)[KEY_SUGGESTIONS_COUNT])


def stored_cli_session_id(agent_id: str) -> str | None:
    value = get_settings(agent_id).get(KEY_CLI_SESSION)
    return str(value) if value else None


def stored_remote_session_id(agent_id: str) -> str | None:
    value = get_settings(agent_id).get(KEY_REMOTE_SESSION)
    return str(value) if value else None


def set_cli_session_id(agent_id: str, session_id: str | None) -> dict[str, Any]:
    return update_settings(agent_id, {KEY_CLI_SESSION: session_id})


def set_remote_session_id(agent_id: str, session_id: str | None) -> dict[str, Any]:
    return update_settings(agent_id, {KEY_REMOTE_SESSION: session_id})


def stored_folder(agent_id: str) -> str | None:
    value = get_settings(agent_id).get(KEY_FOLDER)
    return str(value) if value else None


def set_folder(agent_id: str, folder: str | None) -> dict[str, Any]:
    return update_settings(agent_id, {KEY_FOLDER: folder})


def is_auto_speak_replies(agent_id: str | None) -> bool:
    """True when this agent's chat should read assistant replies aloud."""
    if not (agent_id or "").strip():
        return False
    return bool(get_settings(agent_id)[KEY_AUTO_SPEAK_REPLIES])


def get_profile(agent_id: str) -> dict[str, Any]:
    """Public storefront / rail profile for one agent."""
    return dict(get_settings(agent_id)[KEY_PROFILE])


def seat_role_decision(agent_id: str) -> str | None:
    """What this seat's canonical record has decided about its role, or ``None``.

    ``None`` means the seat has never decided — see
    :func:`swarm.core.agent_profile.role_decision_from_row`, which owns the
    three-way answer. This is the *only* durable role decision, so it is the
    first thing every reader asks.
    """
    return role_decision_from_row(raw_settings(agent_id))


class RoleSeedRefused(ValueError):
    """A creation-time role was **refused** by a role gate, so it was not decided.

    A :class:`ValueError` so every existing caller that already turns a rejected
    settings write into a 400 keeps working untouched — but a *named* type, so
    the caller that has to compensate can tell a refusal from an I/O failure.

    That distinction is the whole point. A refused role (retired, already held by
    another seat, or one this seat kind may not carry) means the operator's
    request is not satisfiable: the seat must not be created carrying a role that
    only a declaration supplies, because that is precisely the two-owner split
    this module exists to remove. An I/O failure means the request *was*
    satisfiable and the store was unavailable; the seat still exists and its
    declaration still resolves and still occupies its cardinality slot, so the
    honest outcome is the created seat, not a phantom refusal.
    """


def seed_seat_role(agent_id: str, role: str) -> bool:
    """Compare-and-set a creation-time role into the one canonical owner.

    ``True`` when this call is what decided the seat's role, ``False`` when there
    was nothing to do. Raises :class:`RoleSeedRefused` when a role gate refuses.

    **The compare happens inside the write.** ``update_settings`` takes
    :func:`~swarm.core.role_cardinality.role_write_lock` for the read, the
    decision and the write as one critical section, and a seed that checked
    "has this seat decided?" *before* asking for that lock could overwrite a
    clear or a change that landed in between — the seed would become a second
    writer with weaker serialization than the one it shares a store with. So the
    three gates, the re-read and the merge are done here, under the lock, once.
    The lock is deliberately **not** re-entered around
    :func:`update_settings`: :func:`~swarm.core.role_cardinality.settings_role_lock`
    is ``fcntl.flock`` on a freshly opened descriptor, so nesting it in the same
    thread would block on itself for good. Same critical section as every
    explicit mutation, therefore — a clear included.

    The gates are the existing ones, asked again under the lock rather than
    restated: :func:`_reject_incapable_role` (D.16 kind),
    :func:`_reject_new_retired_role` (#1762) and
    :func:`_reject_duplicate_singleton_role` (singleton cardinality). Only the
    refusal channel is wrapped into :class:`RoleSeedRefused`; every other failure
    propagates unchanged, so the caller can still tell a broken store from a
    refused request.
    """
    role = str(role or "").strip()
    if not role:
        return False
    agent = normalize_agent_id(agent_id)
    incoming = {KEY_PROFILE: {KEY_ROLE: role}}
    from swarm.core.role_cardinality import role_write_lock

    with role_write_lock(settings_path()):
        # The cache is dropped first for the reason `update_settings` gives: the
        # check and the merge must both see the file, not an entry a writer that
        # never took this lock left behind.
        reset_agent_settings_cache()
        if role_decision_from_row(raw_settings(agent)) is not None:
            return False
        try:
            _reject_incapable_role(agent_id, incoming)
            _reject_new_retired_role(agent_id, incoming)
            _reject_duplicate_singleton_role(agent_id, incoming)
        except ValueError as exc:
            raise RoleSeedRefused(str(exc)) from exc
        _merge_and_persist(agent, incoming)
    return True


def canonical_seat_role_for(agent_id: str, declared: Any = None) -> str:
    """The seat's one runtime role, read from the canonical owner.

    The rail badge, the role the editor shows and the role cardinality counts are
    all this answer, so they cannot disagree about which of two durable rows a
    seat really has.

    ``declared`` is the creation-time role the designer, the Add-agent library or
    a router persona holds — either this seat's own string or the whole
    ``seat id -> role`` map from :func:`swarm.core.role_cardinality.declared_seat_roles`.
    It is used **only** when :func:`seat_role_decision` says the seat has never
    decided, which is what keeps an install created before the canonical owner
    existed resolving the role it was created with. Callers looping over a roster
    pass the map and pay for the two side stores once.
    """
    decision = seat_role_decision(agent_id)
    if decision is not None:
        return decision
    if isinstance(declared, dict):
        declared = declared.get(normalize_agent_id(agent_id), "")
    elif not declared:
        from swarm.core.role_cardinality import declared_seat_roles

        declared = declared_seat_roles().get(normalize_agent_id(agent_id), "")
    return canonical_seat_role(decision, declared)


def seat_exists(agent_id: str, *, kind: str | None = None) -> bool:
    """Whether a roster projection may keep *agent_id*.

    Settings storage is one seat source. The rail also lists designed agents,
    discovered blueprints, catalog and configured CLIs, and configured remotes.
    :func:`swarm.core.seat_catalog.load_seat_census` reads those accessors. A
    member is dropped only when that census finished and did not list the id,
    or when a blueprint tombstone names it.

    A missing or unreadable settings store still degrades to "keep": an outage
    is not a deletion. An unfinished CLI, remote, design or blueprint read is
    the same answer for that kind — a partial list must not shrink the roster.
    :func:`seat_may_run` is the stricter question a turn asks before it invokes.
    """
    ident = normalize_agent_id(agent_id)
    if not ident:
        return False
    try:
        from swarm.core.seat_catalog import load_seat_census

        return load_seat_census().retains(ident, kind=kind)
    except Exception:
        logger.info("seat census failed for %s", ident, exc_info=True)
        return True


def seat_may_run(agent_id: str, *, held: bool = False) -> bool:
    """Whether a turn may invoke *agent_id*.

    A positive census listing may run. A tombstone, a finished miss and an
    unfinished probe may not, even when the caller still holds a stale handle:
    the roster row stays (see :func:`seat_exists`) and the turn waits until a
    source lists the id. A census that itself fails refuses too.

    A settings store that cannot be read is not a finished miss. An id that is
    only a roster string still cannot run. An id the caller already holds
    (``held``) can: the process resolved that seat, and the outage must not
    pretend the handle was never loaded.
    """
    ident = normalize_agent_id(agent_id)
    if not ident:
        return False
    try:
        from swarm.core.seat_catalog import load_seat_census

        census = load_seat_census()
    except Exception:
        logger.info("seat invocation census failed for %s", ident, exc_info=True)
        return False
    if census.invocable(ident):
        return True
    if ident in census.tombstoned:
        return False
    return bool(held and census.settings_unreadable)


def stored_specialty(agent_id: str) -> str:
    """This agent's one-line specialty, or ``""`` when none was written.

    The reader a routed group chat's candidate text starts from. Empty is a
    normal answer, not a failure: the routing precedence falls back to the
    system instruction, so a seat without a specialty is routed on a weaker
    signal rather than not routed at all. The name says ``stored`` because
    that is what it returns — the merged public row, which already collapsed
    the value to one line, rather than whatever is on disk.
    """
    return normalize_specialty(get_settings(agent_id)[KEY_SPECIALTY])


def set_specialty(agent_id: str, value: Any) -> str:
    """Write this agent's specialty and return what was stored."""
    return normalize_specialty(update_settings(agent_id, {KEY_SPECIALTY: value})[KEY_SPECIALTY])


def update_profile(agent_id: str, patch: dict[str, Any] | None) -> dict[str, Any]:
    """Merge ``patch`` into one agent's profile and persist."""
    return update_settings(agent_id, {KEY_PROFILE: patch})[KEY_PROFILE]


def replace_profile(agent_id: str, profile: dict[str, Any] | None) -> dict[str, Any]:
    """Replace one agent's profile (PUT). Missing fields become defaults."""
    current = get_profile(agent_id)
    return update_settings(agent_id, {KEY_PROFILE: profile_for_replace(current, profile)})[KEY_PROFILE]


def get_command_allowlist(agent_id: str) -> dict[str, list[str]]:
    """Return this agent's exact-command allowlist (empty dicts = inactive)."""
    return _normalize_command_policy(get_settings(agent_id)[KEY_COMMAND_ALLOWLIST])


def set_command_allowlist(
    agent_id: str, policy: dict[str, Any] | None
) -> dict[str, Any]:
    """Persist this agent's exact-command allowlist policy."""
    return update_settings(agent_id, {KEY_COMMAND_ALLOWLIST: policy})


def get_mcp_tool_grants(agent_id: str) -> list[str]:
    """Return this agent's persisted MCP tool grant names.

    Empty is deny-all only when ``mcp_tool_grants_set`` is true. Flag false
    means the operator has never saved a list.
    """
    return _normalize_mcp_tool_grants(get_settings(agent_id)[KEY_MCP_TOOL_GRANTS])


def set_mcp_tool_grants(agent_id: str, grants: Any) -> dict[str, Any]:
    """Persist this agent's MCP / connector tool grant list."""
    return update_settings(agent_id, {KEY_MCP_TOOL_GRANTS: grants})


def is_time_awareness_enabled(agent_id: str | None) -> bool:
    """Return whether time awareness message stamping is enabled for this agent."""
    if not agent_id:
        return True
    return bool(get_settings(agent_id).get(KEY_TIME_AWARENESS, True))


def set_time_awareness(agent_id: str, enabled: bool) -> dict[str, Any]:
    """Persist the time awareness toggle for this agent."""
    return update_settings(agent_id, {KEY_TIME_AWARENESS: bool(enabled)})



def get_desktop_pool(agent_id: str) -> dict[str, Any]:
    """Return normalized desktop_pool settings for one agent."""
    return _normalize_desktop_pool_config(get_settings(agent_id).get(KEY_DESKTOP_POOL))


def update_desktop_pool(agent_id: str, patch: dict[str, Any] | None, *, partial: bool = False) -> dict[str, Any]:
    """Validate and persist desktop_pool settings for one agent."""
    if partial:
        if not isinstance(patch, dict):
            raise ValueError("desktop_pool patch must be an object.")
        merged = {**get_desktop_pool(agent_id), **patch}
        normalized = _normalize_desktop_pool_config(merged)
    else:
        normalized = _normalize_desktop_pool_config(patch)
    updated = update_settings(agent_id, {KEY_DESKTOP_POOL: normalized})
    saved = _normalize_desktop_pool_config(updated.get(KEY_DESKTOP_POOL))
    if saved.get("mode") in ("fixed", "auto"):
        # desktop-x11 exposes the same screenshot/input tool names; drop it so it
        # cannot shadow desktop-pool for this agent.
        from swarm.core.desktop_pool import strip_desktop_x11_from_agent_mcp

        strip_desktop_x11_from_agent_mcp(agent_id)
    return saved

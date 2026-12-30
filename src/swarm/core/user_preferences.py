"""Registry + get/set helpers for per-user UI preferences (REQ-144).

Known first-class keys live in ``PREF_REGISTRY``. Extra keys may be stored in
the same JSON bag later without a migration. Secret-shaped keys are rejected.
"""

from __future__ import annotations

import re
from typing import Any

from django.conf import settings as django_settings

from swarm.auth import request_principal, token_principal
from swarm.core.activity_log import (
    DEFAULT_VISIBILITY,
    PREF_ACTIVITY_LOG_VISIBILITY,
    coerce_visibility,
    set_activity_log_visibility,
)
from swarm.core.context_idle_compaction import IDLE_PREF_KEY, defaults as idle_defaults, normalize as normalize_idle
from swarm.core.context_compress_policy import (
    AUTO_COMPRESS_PCT_KEY,
    CONTEXT_COMPRESS_API_ONLY,
    DEFAULT_AUTO_COMPRESS_PCT,
    normalize_auto_compress_pct,
)
from swarm.core.context_cull_policy import (
    CONTEXT_STRATEGY_KEY,
    CULL_FRACTION_PCT_KEY,
    CULL_TRIGGER_PCT_KEY,
    DEFAULT_CONTEXT_STRATEGY,
    DEFAULT_CULL_FRACTION_PCT,
    DEFAULT_CULL_TRIGGER_PCT,
    normalize_context_strategy,
    normalize_cull_fraction_pct,
    normalize_cull_trigger_pct,
)
from swarm.core.role_assignments import (
    EMPTY_ROLE_ASSIGNMENTS,
    ROLE_ASSIGNMENTS_KEY,
    ROLE_ASSIGNMENTS_PROBLEMS_KEY,
    normalize_role_assignments,
    role_assignment_problems,
)

# The #1901 floating-badge preference key, declared ahead of ``PREF_REGISTRY``
# because the registry entry below names it.
FLOATING_BADGE_FIELDS_KEY = "floating_badge_fields"

# #1833 — the model catalog's pin list. Declared here, ahead of
# ``PREF_REGISTRY``, for the same reason as the key above: the registry entry
# names it. A model's *capability declarations* are NOT a preference — they
# describe the model and belong to the connection record
# (``llm_connection_policy.MODEL_CAPABILITIES_KEY``). Only the operator's choice
# to keep a model at hand is per-user state, and keeping those two apart is what
# stops "the operator pinned it" from being read as "the server knows it can".
MODEL_FAVOURITES_KEY = "model_favourites"

#: How many pinned models one operator may keep. A pin list, not an archive, and
#: the same number the browser cache uses, so the two cannot disagree about what
#: "capped" means.
MODEL_FAVOURITES_MAX = 24

USER_REACTION_EMOJIS_KEY = "user_reaction_emojis"
DEFAULT_USER_REACTION_EMOJIS_PREF = ["👍", "👎"]

# The composer-draft tint toggle. Declared ahead of ``PREF_REGISTRY`` because the
# registry entry below names it. The default is ON: an install that has never
# been asked about this preference should show the tint, so the "unset" answer and
# the "on" answer are the same one — the only value that turns it off is an
# explicit ``False``. A boolean whose unset state is also its on state cannot be
# normalized with ``normalize_bool``'s ``default=False``, which is why
# ``normalize_composer_target_tint`` exists rather than a bare
# ``normalize_bool(value)``.
COMPOSER_TARGET_TINT_KEY = "composer_target_tint"
DEFAULT_COMPOSER_TARGET_TINT_PREF = True

# First-class rail chrome. More knobs (theme, …) can join this registry
# without a new table — they persist in UserPreference.values.
#
# ORDER CONTRACT: this dict is the single declaration order, and
# ``public_payload()["registry"]`` republishes it verbatim as a published
# key-for-key list (``tests/core/test_user_preferences.py`` and
# ``tests/views/test_preferences_api.py`` both pin it). The list is therefore
# APPEND-ONLY: a new key goes at the end, and nothing may reorder existing
# entries to make room. Corollary for tests: never assert "I am the last key"
# (it rots the moment the next preference lands) — assert that the key is
# registered, and that its value is surfaced.
PREF_REGISTRY: dict[str, dict[str, str]] = {
    "favourites": {
        "type": "pin_list",
        "description": "Ordered favourite tiles (id + display name).",
    },
    "hidden_agents": {
        "type": "id_list",
        "description": "Hidden rail / Hidden Bots agent ids.",
    },
    "hostname_override": {
        "type": "hostname_string",
        "description": "Display / system-name hostname override (not a secret).",
    },
    AUTO_COMPRESS_PCT_KEY: {
        "type": "percent_1_99",
        "description": "Auto-compress context at this percent of known max (default 80).",
    },
    CONTEXT_STRATEGY_KEY: {
        "type": "enum_compress_cull",
        "description": "API context strategy: compress (summarise) or cull (drop oldest slice).",
    },
    CULL_TRIGGER_PCT_KEY: {
        "type": "percent_1_99",
        "description": "Auto-cull context at this percent of known max (default 90).",
    },
    CULL_FRACTION_PCT_KEY: {
        "type": "percent_1_99",
        "description": "Oldest fraction to drop on auto-cull (default 50).",
    },
    CONTEXT_COMPRESS_API_ONLY: {
        "type": "boolean",
        "description": "Enable API-only mode — skip compression/culling for CLI agents.",
    },
    "theme": {
        "type": "enum_theme",
        "description": "UI theme preference (system, light, dark).",
    },
    "theme_navbar_mode": {
        "type": "enum_navbar_mode",
        "description": "Top navbar theme toggle visibility mode (if_not_system, always, never).",
    },
    "bubble_theme": {
        "type": "bubble_theme_string",
        "description": "Chat message bubble styling theme.",
    },
    "rail_sections": {
        "type": "rail_sections",
        "description": (
            "Sidepane custom sections, agent membership, collapsed states (#786), "
            "and each section's default working Folder (#2364)."
        ),
    },
    "hide_unsupported_agent_picker": {
        "type": "boolean",
        "description": "Unmount the navbar Agent selector when the seat cannot support it (default false).",
    },
    "hide_unsupported_session_picker": {
        "type": "boolean",
        "description": "Unmount the navbar Session selector when the seat cannot support it (default false).",
    },
    "operator_profile": {
        "type": "operator_profile",
        "description": "Operator About me card (name, timezone, notes) injected into chat context (#1323).",
    },
    "about_me": {
        "type": "about_me_string",
        "description": "Global operator profile injected into agent instructions as [Operator profile] (#1323).",
    },
    PREF_ACTIVITY_LOG_VISIBILITY: {
        "type": "enum_off_operator_all",
        "description": "Who can read the operator activity log (off, operator, all).",
    },
    ROLE_ASSIGNMENTS_KEY: {
        "type": "role_assignments",
        "description": (
            "Role wiring: provider id -> role -> consumer ids. Durable per "
            "operator, so a wire-up follows the operator to another browser."
        ),
    },
    FLOATING_BADGE_FIELDS_KEY: {
        "type": "badge_hidden_fields",
        "description": (
            "Per viewport tier, the optional floating-badge fields switched off "
            "(profileTitle, roleAddress, workspace). A view filter, not access "
            "control; empty lists mean every field is painted, which is the "
            "shipped default."
        ),
    },
    MODEL_FAVOURITES_KEY: {
        "type": "model_id_list",
        "description": (
            "Model ids the operator pinned in the model catalog, "
            "most-recent-first. Durable per operator, so a pin follows them to "
            "another browser. A preference, never a routing input (#1833)."
        ),
    },
    USER_REACTION_EMOJIS_KEY: {
        "type": "emoji_list",
        "description": "Allowed user chat reaction emojis (defaults to 👍, 👎).",
    },
    COMPOSER_TARGET_TINT_KEY: {
        "type": "boolean",
        "description": (
            "Tint the in-progress composer draft with the addressed seat's avatar "
            "colour, derived for contrast against the composer fill (default true). "
            "A view preference for the draft only; sent bubbles are unaffected."
        ),
    },
    IDLE_PREF_KEY: {"type": "idle_provider_policy", "description": "Provider-aware idle compaction timing, context threshold and cache-cost opt-in."},
    "timezone": {
        "type": "timezone_string",
        "description": "User's configured timezone name (e.g. Australia/Sydney). Source of truth for agent time awareness.",
    },
}

SECRET_KEY_FRAGMENTS = (
    "secret",
    "password",
    "passwd",
    "token",
    "api_key",
    "apikey",
    "credential",
    "private_key",
)

FAVOURITES_KEY = "favourites"
HIDDEN_KEY = "hidden_agents"
HOSTNAME_KEY = "hostname_override"
AUTO_COMPRESS_KEY = AUTO_COMPRESS_PCT_KEY
CONTEXT_STRATEGY = CONTEXT_STRATEGY_KEY
CULL_TRIGGER_KEY = CULL_TRIGGER_PCT_KEY
CULL_FRACTION_KEY = CULL_FRACTION_PCT_KEY
THEME_KEY = "theme"
THEME_NAVBAR_MODE_KEY = "theme_navbar_mode"
BUBBLE_THEME_KEY = "bubble_theme"
RAIL_SECTIONS_KEY = "rail_sections"
#: Derived-only field in the GET payload: why a stored section Folder is not
#: clean. Never stored — a *read* is allowed to report damage it cannot repair.
RAIL_SECTIONS_PROBLEMS_KEY = "rail_sections_problems"
HIDE_UNSUPPORTED_AGENT_PICKER_KEY = "hide_unsupported_agent_picker"
HIDE_UNSUPPORTED_SESSION_PICKER_KEY = "hide_unsupported_session_picker"
OPERATOR_PROFILE_KEY = "operator_profile"
ABOUT_ME_KEY = "about_me"
TIMEZONE_KEY = "timezone"
ACTIVITY_LOG_VISIBILITY_KEY = PREF_ACTIVITY_LOG_VISIBILITY

OPERATOR_PROFILE_NAME_MAX = 120
OPERATOR_PROFILE_TZ_MAX = 64
OPERATOR_PROFILE_ABOUT_MAX = 4000
OPERATOR_PROFILE_FIELDS = ("name", "timezone", "about")
TIMEZONE_MAX = 64
ABOUT_ME_MAX = 4000

DEFAULT_THEME = "system"
VALID_THEMES = ("system", "light", "dark")

DEFAULT_NAVBAR_THEME_MODE = "if_not_system"
VALID_NAVBAR_THEME_MODES = ("if_not_system", "always", "never")

BUBBLE_THEME_MAX_LEN = 64
AGENT_DROPDOWNS_KEY = "agent_dropdowns"
HOSTNAME_MAX_LEN = 255
# The model dimension of this bag is ``api`` (an LLM profile id). ``model`` is a
# CLI model id and ``effort`` a CLI reasoning-effort token — different
# namespaces, both written by the chat routing picker, and both listed here
# because a field this normalizer drops is a field the *server* silently deletes
# from the operator's stored value on the next save. ``effort`` was missing
# while the SPA had carried it since REQ-200, so every sync round-trip through
# this bag erased it.
AGENT_DROPDOWN_FIELDS = ("cli", "model", "remote", "blueprint", "api", "effort")


def is_secret_key(name: str) -> bool:
    lowered = (name or "").strip().lower()
    return any(fragment in lowered for fragment in SECRET_KEY_FRAGMENTS)


# Assignment keys ("api_key=…", "password: …") and common token spellings.
# The whole note is not passed to is_secret_key — a sentence that mentions
# "token" is not a secret.
_SECRET_ASSIGNMENT_RE = re.compile(
    r"""(?ix)
    (?:^|[\s,;{(])
    ["']?
    ([A-Za-z][A-Za-z0-9_.-]{1,63})
    ["']?
    \s*[:=]
    \s*\S
    """
)
_SECRET_TOKEN_RE = re.compile(
    r"(?i)(?:^|[^A-Za-z0-9])"
    r"(?:sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{8,})"
    r"(?:[^A-Za-z0-9]|$)"
)


def secret_looking_content(text: str) -> bool:
    """True when free text carries a secret-shaped assignment or token."""
    if not isinstance(text, str) or not text.strip():
        return False
    if _SECRET_TOKEN_RE.search(text):
        return True
    for match in _SECRET_ASSIGNMENT_RE.finditer(text):
        if is_secret_key(match.group(1)):
            return True
    return False


def primary_operator_principal() -> str:
    """Principal of the primary installation operator.

    The first active superuser's username when one exists, else ``admin``.
    Used as the guest fallback so an operator's rail layout follows them
    across browsers/devices instead of fragmenting per ephemeral session.
    """
    username = "admin"
    try:
        from django.contrib.auth import get_user_model

        User = get_user_model()
        operator = (
            User.objects.filter(is_superuser=True, is_active=True)
            .order_by("pk")
            .only("username")
            .first()
        )
        if operator is not None and operator.get_username().strip():
            username = operator.get_username().strip()
    except Exception:
        # Any DB problem falls back to the static 'admin' principal — the
        # preferences row must never fail to resolve because of this lookup.
        pass
    return f"user:{username}"


def django_user_principal(user: Any = None) -> str:
    """Return principal string for a user instance, or fallback to primary operator."""
    if user is not None and getattr(user, "is_authenticated", False):
        getter = getattr(user, "get_username", None)
        if callable(getter):
            val = getter()
        else:
            val = getattr(user, "username", "")
        if val and str(val).strip():
            return f"user:{str(val).strip()}"
    return primary_operator_principal()


def hide_agent_for_user(user: Any, agent_id: str) -> None:
    """Add an agent to the authenticated owner's existing Hidden Bots list."""
    from django.db import transaction

    from swarm.models.preferences import UserPreference

    with transaction.atomic():
        rows = UserPreference.objects.select_for_update()
        row = rows.filter(user=user).first()
        if row is None:
            row, _ = rows.get_or_create(
                principal=django_user_principal(user), defaults={"user": user}
            )
        values = coerce_values(row.values)
        if agent_id not in values[HIDDEN_KEY]:
            row.values = merge_values(values, {HIDDEN_KEY: [*values[HIDDEN_KEY], agent_id]})
            row.save(update_fields=["values", "updated_at"])


def preference_identity(request) -> tuple[object | None, str, bool]:
    """Return ``(user_or_None, principal, is_guest)`` for this request.

    Logged-in Django user (including ``swarm-anon-preview``) → ``user:<name>``.
    Bearer / X-API-Key → ``token:<hash>``.
    Otherwise a Django session principal (guest). A session is minted if needed
    so the same browser can round-trip GET then PATCH.
    """
    user = getattr(request, "user", None)
    if user is not None and getattr(user, "is_authenticated", False):
        return user, f"user:{user.get_username()}", False

    principal = request_principal(request)
    if principal:
        return None, principal, False

    # when API auth is not configured, guests resolve to the primary
    # installation operator (first active superuser, else 'admin') instead of
    # minting disjoint ephemeral session keys — an operator's rail layout
    # follows them across browsers/devices. Authenticated user/token rows
    # still win above; with auth enabled, session guests stay isolated.
    if not bool(getattr(django_settings, "ENABLE_API_AUTH", False)):
        return None, primary_operator_principal(), True

    session = getattr(request, "session", None)
    if session is not None:
        if not session.session_key:
            session.save()
        if session.session_key:
            return None, f"session:{session.session_key}", True

    # No session middleware — still land on the shared operator bag.
    return None, primary_operator_principal(), True


def normalize_favourite(value: Any) -> dict[str, str] | None:
    if isinstance(value, str) and value.strip():
        ident = value.strip()
        return {"id": ident, "name": ident}
    if not isinstance(value, dict):
        return None
    ident = value.get("id")
    if not isinstance(ident, str) or not ident.strip():
        return None
    ident = ident.strip()
    name = value.get("name")
    label = name.strip() if isinstance(name, str) and name.strip() else ident
    return {"id": ident, "name": label}


def normalize_favourites(raw: Any) -> list[dict[str, str]]:
    if not isinstance(raw, list):
        return []
    seen: set[str] = set()
    pins: list[dict[str, str]] = []
    for item in raw:
        pin = normalize_favourite(item)
        if pin is None or pin["id"] in seen:
            continue
        seen.add(pin["id"])
        pins.append(pin)
    return pins


def normalize_id_list(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    seen: set[str] = set()
    ids: list[str] = []
    for item in raw:
        if not isinstance(item, str) or not item.strip():
            continue
        ident = item.strip()
        if ident in seen:
            continue
        seen.add(ident)
        ids.append(ident)
    return ids


def normalize_agent_dropdown_choice(raw: Any) -> dict[str, str] | None:
    """Non-secret CLI / API / remote / blueprint / effort ids only."""
    if not isinstance(raw, dict):
        return None
    choice: dict[str, str] = {}
    for field in AGENT_DROPDOWN_FIELDS:
        value = raw.get(field)
        if not isinstance(value, str):
            continue
        trimmed = value.strip()
        if trimmed:
            choice[field] = trimmed
    return choice or None


def normalize_model_favourites(raw: Any) -> list[str]:
    """The operator's pinned model ids, most-recent-first, capped (#1833).

    Order is the operator's own — a pin list is an ordered list, and the browser
    puts the newest pin first — so this preserves the stored order and only
    removes what is not a model id. It is a *preference*, so an unreadable value
    degrades to "nothing pinned" rather than refusing the save: a pin the server
    cannot parse must not cost the operator the rest of their settings.
    """
    if not isinstance(raw, list):
        return []
    seen: set[str] = set()
    ids: list[str] = []
    for item in raw:
        if isinstance(item, dict):
            # Tolerate the `{"id": ...}` spelling `favourites` uses, so one
            # caller cannot post a shape the server silently empties.
            item = item.get("id")
        if not isinstance(item, str) or not item.strip():
            continue
        ident = item.strip()
        if ident in seen or is_secret_key(ident):
            continue
        seen.add(ident)
        ids.append(ident)
        if len(ids) >= MODEL_FAVOURITES_MAX:
            break
    return ids


def normalize_composer_target_tint(raw: Any) -> bool:
    """Coerce the composer-draft tint flag, defaulting to ON.

    ``normalize_bool`` defaults to ``False`` because almost every flag in this bag
    ships off. This one ships on, so the *absent* value must resolve to ``True``:
    a row written before the key existed, a key absent from the bag, and a blank
    string all mean "nobody has an opinion", and that is the ON state here.
    Turning the tint off is a deliberate act, so it has to be spelled.
    """
    if raw is None or raw == "":
        return DEFAULT_COMPOSER_TARGET_TINT_PREF
    return normalize_bool(raw, default=DEFAULT_COMPOSER_TARGET_TINT_PREF)


def normalize_user_reaction_emojis(raw: Any) -> list[str]:
    """Allowed user reaction emojis. De-duplicates and preserves order."""
    if not isinstance(raw, list):
        return list(DEFAULT_USER_REACTION_EMOJIS_PREF)
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            continue
        text = item.strip()
        if text and text not in seen and len(text) <= 32:
            seen.add(text)
            cleaned.append(text)
    return cleaned


def get_user_reaction_emojis(user: Any) -> list[str]:
    """Return the allowed user reaction emojis for user, defaulting to ['👍', '👎']."""
    if not user:
        return list(DEFAULT_USER_REACTION_EMOJIS_PREF)
    try:
        from swarm.models import UserPreference
        pref = UserPreference.objects.filter(user=user).first()
        if pref and isinstance(pref.values, dict):
            stored = pref.values.get(USER_REACTION_EMOJIS_KEY)
            if stored is not None:
                normalized = normalize_user_reaction_emojis(stored)
                if normalized:
                    return normalized
    except Exception:
        pass
    return list(DEFAULT_USER_REACTION_EMOJIS_PREF)


def normalize_agent_dropdowns(raw: Any) -> dict[str, dict[str, str]]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, str]] = {}
    for agent_id, value in raw.items():
        if not isinstance(agent_id, str) or not agent_id.strip():
            continue
        if is_secret_key(agent_id):
            continue
        choice = normalize_agent_dropdown_choice(value)
        if choice is None:
            continue
        out[agent_id.strip()] = choice
    return out


def _safe_fetch_user_preference(principal: str) -> Any:
    """Read UserPreference row safely from both sync and async execution contexts."""
    import asyncio
    import concurrent.futures

    try:
        from swarm.models.preferences import UserPreference
    except Exception:
        return None

    try:
        asyncio.get_running_loop()
        in_async_loop = True
    except RuntimeError:
        in_async_loop = False

    if in_async_loop:
        def _fetch():
            from django.db import connection
            try:
                return UserPreference.objects.filter(principal=principal).first()
            finally:
                connection.close()

        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                return pool.submit(_fetch).result()
        except Exception:
            return None
    else:
        try:
            return UserPreference.objects.filter(principal=principal).first()
        except Exception:
            return None


class SectionFolderReadError(RuntimeError):
    """An unexpected database failure while reading a section layout.

    Deliberately distinct from "no row": a missing preferences row is a
    closed rail gid with nothing in it, but a DatabaseError/OperationalError
    from the row fetch is a broken read. The section-folder caller must not
    confuse the two, because collapsing the failure into "no folder" would
    silently promote a global fallback store (``agent_sections.json``) — a
    store that is not per-principal — into the answer. ``__cause__`` keeps
    the original database exception for diagnosis.
    """


def _strict_fetch_user_preference(principal: str) -> Any:
    """Synchronous strict lookup. Async callers must offload its *whole* owner.

    Unlike the best-effort preferences readers, database/backend failure is never
    indistinguishable from an absent row. Never create a per-request executor
    from a running event loop: its context-manager join defeats timeouts.
    """
    import asyncio

    try:
        from django.db import DatabaseError, OperationalError
        from swarm.models.preferences import UserPreference
    except Exception as exc:
        raise SectionFolderReadError("Section folder preferences backend unavailable") from exc

    try:
        asyncio.get_running_loop()
    except RuntimeError:
        pass
    else:
        from django.core.exceptions import SynchronousOnlyOperation

        raise SectionFolderReadError(
            "Section folder lookup requires an asynchronous caller handoff"
        ) from SynchronousOnlyOperation("sync ORM attempted in an event loop")

    try:
        return UserPreference.objects.filter(principal=principal).first()
    except (DatabaseError, OperationalError) as exc:
        raise SectionFolderReadError("Section folder preferences read unavailable") from exc
    except Exception as exc:
        raise SectionFolderReadError("Section folder preferences read unavailable") from exc


def strict_section_folder_for_agent(principal: str, agent_id: str | None) -> str:
    """The section-default Folder for ``agent_id`` from ``principal``'s row.

    The strict counterpart of :func:`section_folder_for_agent` for the
    section-folder read only. Same three ``""`` answers (not filed, section
    without a folder, no row) — but an unexpected database failure raises
    :class:`SectionFolderReadError` instead of answering ``""``, so the
    caller can tell "this principal filed nothing" from "the read broke".
    """
    agent = str(agent_id or "").strip()
    if not agent:
        return ""
    who = str(principal or "").strip()
    if not who:
        return ""
    row = _strict_fetch_user_preference(who)  # may raise SectionFolderReadError
    if row is None or not isinstance(row.values, dict):
        return ""
    bag = normalize_rail_sections(row.values.get(RAIL_SECTIONS_KEY))
    section_id = bag["membership"].get(agent, "")
    if not section_id or section_id == "unassigned":
        return ""
    for section in bag["sections"]:
        if section["id"] == section_id:
            return str(section.get("folder") or "")
    return ""


def agent_dropdown_choice(principal: str, agent_id: str) -> dict[str, str]:
    """One agent's row from this principal's legacy dropdown bag, or ``{}``.

    The legacy home of a per-agent model default: an LLM profile id under
    ``api``, written by the chat routing picker and mirrored here by
    ``saveUserPrefs({agent_dropdowns})``. Read-only — the per-agent default now
    lives on the agent settings resource
    (:mod:`swarm.core.agent_model_default`), and this row survives so an
    operator who set one before that field existed does not silently get the
    installation default instead. Never raises: a missing or unreadable
    preferences row is "this rung has nothing", not a failed settings read.
    """
    key = str(agent_id or "").strip()
    who = str(principal or "").strip()
    if not key or not who:
        return {}
    row = _safe_fetch_user_preference(who)
    if row is None:
        return {}
    values = row.values if isinstance(row.values, dict) else {}
    bag = values.get(AGENT_DROPDOWNS_KEY)
    choice = bag.get(key) if isinstance(bag, dict) else None
    return normalize_agent_dropdown_choice(choice) or {}


def stored_role_assignments(principal: str) -> dict[str, dict[str, list[str]]]:
    """One principal's stored role wiring, or ``{}``.

    The preferences row is the only durable home of the map
    (:mod:`swarm.core.role_assignments` owns the shape, not the store), so every
    server-side reader needs this hop — ``pr_review_routine`` reads it
    installation-wide because a PR-review gate has no operator, while this
    suggestions chip path is per-operator.

    Never raises, for the same reason :func:`agent_dropdown_choice` does: a
    missing or unreadable row is "this principal has wired nothing", not a
    failed read. A caller that needs to tell those apart reads
    :func:`~swarm.core.role_assignments.role_assignment_problems` from the
    published payload.
    """
    who = str(principal or "").strip()
    if not who:
        return {}
    try:
        from swarm.models.preferences import UserPreference

        row = UserPreference.objects.filter(principal=who).first()
    except Exception:
        return {}
    if row is None:
        return {}
    values = row.values if isinstance(row.values, dict) else {}
    return normalize_role_assignments(values.get(ROLE_ASSIGNMENTS_KEY))


def _printable_one_line(raw: Any, max_len: int) -> str:
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raw = str(raw)
    cleaned = "".join(ch for ch in raw if ch.isprintable() and ch not in "\r\n\t")
    return cleaned.strip()[:max_len]


def _without_secret_content(text: str) -> str:
    if text and secret_looking_content(text):
        return ""
    return text


def normalize_operator_profile(raw: Any) -> dict[str, str]:
    """Shape-validating About me card. Unknown and secret keys are dropped.

    Secret-looking field *values* (``api_key=…``, ``password=…``) are rejected
    the same way as secret keys: the field is stored blank and never injected.
    """
    empty = {"name": "", "timezone": "", "about": ""}
    if raw is None:
        return empty
    if not isinstance(raw, dict):
        return empty
    name = _without_secret_content(
        _printable_one_line(raw.get("name"), OPERATOR_PROFILE_NAME_MAX)
    )
    timezone = _without_secret_content(
        _printable_one_line(raw.get("timezone"), OPERATOR_PROFILE_TZ_MAX)
    )
    about_raw = raw.get("about")
    if about_raw is None:
        about = ""
    else:
        if not isinstance(about_raw, str):
            about_raw = str(about_raw)
        about = _without_secret_content(
            about_raw.replace("\x00", "").strip()[:OPERATOR_PROFILE_ABOUT_MAX]
        )
    return {"name": name, "timezone": timezone, "about": about}


def normalize_about_me(raw: Any) -> str:
    """Length-bounded operator note. Secret-looking content is rejected (blank)."""
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raw = str(raw)
    cleaned = raw.replace("\x00", "").strip()
    if secret_looking_content(cleaned):
        return ""
    return cleaned[:ABOUT_ME_MAX]


def normalize_timezone(raw: Any) -> str:
    """Length-bounded and validated timezone name. Secret-looking or invalid names return ''."""
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raw = str(raw)
    cleaned = _without_secret_content(_printable_one_line(raw, TIMEZONE_MAX))
    if not cleaned:
        return ""
    try:
        import zoneinfo
        zoneinfo.ZoneInfo(cleaned)
        return cleaned
    except Exception:
        return ""



def operator_profile_has_content(profile: dict[str, Any] | None) -> bool:
    if not isinstance(profile, dict):
        return False
    return any(str(profile.get(field) or "").strip() for field in OPERATOR_PROFILE_FIELDS)


def normalize_hostname_override(raw: Any) -> str:
    """Display label only — strip controls and cap length.

    Does **not** run ``is_secret_key`` on the *value*: names like ``token-box``
    are valid hostnames. Secret-shaped *keys* are still dropped elsewhere.
    """
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raw = str(raw)
    cleaned = "".join(ch for ch in raw if ch.isprintable() and ch not in "\r\n\t")
    cleaned = cleaned.strip()
    if len(cleaned) > HOSTNAME_MAX_LEN:
        cleaned = cleaned[:HOSTNAME_MAX_LEN].rstrip()
    return cleaned


def normalize_bool(raw: Any, default: bool = False) -> bool:
    """Coerce a stored/patched flag to a real bool.

    Accepts native bools, numeric 0/1, and the usual string spellings; anything
    unrecognised falls back to ``default`` rather than Python's truthy-string trap.
    """
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, (int, float)):
        return raw != 0
    if isinstance(raw, str):
        lowered = raw.strip().lower()
        if lowered in ("1", "true", "yes", "on"):
            return True
        if lowered in ("0", "false", "no", "off", ""):
            return False
    return default


def normalize_theme(raw: Any) -> str:
    if isinstance(raw, str) and raw.strip().lower() in VALID_THEMES:
        return raw.strip().lower()
    return DEFAULT_THEME


def normalize_theme_navbar_mode(raw: Any) -> str:
    if isinstance(raw, str) and raw.strip().lower() in VALID_NAVBAR_THEME_MODES:
        return raw.strip().lower()
    return DEFAULT_NAVBAR_THEME_MODE


def normalize_bubble_theme(raw: Any) -> str:
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raw = str(raw)
    cleaned = "".join(ch for ch in raw if ch.isalnum() or ch in "-_").strip().lower()
    return cleaned[:BUBBLE_THEME_MAX_LEN]


# --------------------------------------------------------------- #2364
#
# A Section's optional working Folder. It is a *default*, not an override:
# `agent_folder.lookup_agent_folder` consults the request's explicit `folder`
# and the seat's own stored Folder first, and only falls through to this. So a
# section folder can never move work a seat was already pinned to, and clearing
# it returns the seat to whatever it resolved before.
#
# It lives on the section entry of the existing `rail_sections` bag rather than
# in a new key, a new table or a new grouping: a Section is already the durable
# per-operator grouping, and `grouping.py` declares `section` as the one `none`
# relation, so a folder is a property of an existing grouping rather than a new
# grouping that needs a name.
#
# Existence on disk is deliberately NOT checked on write — the path may name a
# directory on another host, or one that is unmounted right now. `resolve_agent_folder`
# checks existence at the moment the value is used as a cwd, which is the only
# moment it is a claim about a real directory. What is rejected on write is a
# string that could never be a path: the same character class the SPA's Folder
# field rejects, and a length ceiling.


class RailSectionsError(ValueError):
    """One reason a submitted rail-sections payload cannot be stored."""


#: Ceiling for one stored Folder string. A path is not a document; this exists
#: so one preferences row cannot be filled with megabytes of text.
MAX_SECTION_FOLDER_LEN = 4096


def clean_section_folder(raw: Any) -> str | None:
    """A storable Folder string, ``""`` for "unset", or ``None`` if unusable.

    ``None`` means "this value is not a path at all" and is the only reason the
    writer refuses a submission — so a bad folder is a 400 naming the section,
    rather than a silently-dropped property that reads back as "no folder
    assigned", which is a different fact.
    """
    if raw is None:
        return ""
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return ""
    if len(text) > MAX_SECTION_FOLDER_LEN:
        return None
    from swarm.core.agent_folder import INVALID_FOLDER_CHARS_RE

    if INVALID_FOLDER_CHARS_RE.search(text):
        return None
    return text


def validate_rail_sections(raw: Any) -> dict[str, Any]:
    """Return the storable sections bag, or raise :class:`RailSectionsError`.

    The **writer** counterpart to :func:`normalize_rail_sections`, exactly as
    :func:`~swarm.core.role_assignments.validate_role_assignments` is to
    :func:`~swarm.core.role_assignments.normalize_role_assignments`. It rejects
    a folder it cannot store instead of normalizing the rejection away, so the
    operator who typed the bad path is told, rather than the folder appearing to
    have been set and then reading back empty.

    Everything the normalizer drops as *shape* damage (a non-list ``sections``,
    a non-dict row) is still accepted here and normalized, because those are not
    something the operator typed into a form — they are a stale client payload.
    """
    if not isinstance(raw, dict):
        raise RailSectionsError("Sections payload must be an object.")
    bag = normalize_rail_sections(raw)
    raw_sections = raw.get("sections")
    if raw_sections is not None and not isinstance(raw_sections, list):
        raise RailSectionsError("Sections must be a list.")
    if isinstance(raw_sections, list):
        for item in raw_sections:
            if not isinstance(item, dict):
                continue
            section_id = item.get("id")
            if not isinstance(section_id, str) or not section_id.strip() or section_id.strip() == "unassigned":
                continue
            clean_id = section_id.strip()
            folder_raw = item.get("folder")
            if folder_raw is not None and clean_section_folder(folder_raw) is None:
                sec_name = item.get("name")
                display = (
                    f"{clean_id} ({sec_name.strip()})"
                    if isinstance(sec_name, str) and sec_name.strip()
                    else clean_id
                )
                raise RailSectionsError(
                    f"Section {display}: folder is not a valid directory path."
                )
    return bag


def normalize_rail_sections(raw: Any) -> dict[str, Any]:
    """Shape-validating normalizer for the sidepane layout bag.

    Keeps only well-formed sections (id + optional name/collapsed/internalOnly/
    folder), an id→id membership map, and the unassigned-collapsed flag. Anything
    malformed is dropped, never raised — a corrupt client payload must not
    wedge the whole preferences row.

    A section with no folder keeps ``folder: ""`` rather than omitting the key:
    "assigned no folder" has to be a stored value the rail can render, so that
    clearing a folder and never having set one are the same state — and the one
    that shows no indicator. Rows written before #2364 have no ``folder`` key at
    all and normalize to exactly that, which is why this is backward compatible.
    """
    if not isinstance(raw, dict):
        return {"sections": [], "membership": {}, "unassignedCollapsed": False}
    sections: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw.get("sections") or []:
        if not isinstance(item, dict):
            continue
        section_id = item.get("id")
        if not isinstance(section_id, str) or not section_id.strip():
            continue
        section_id = section_id.strip()
        if section_id in seen or section_id == "unassigned":
            continue
        seen.add(section_id)
        name = item.get("name")
        # A folder this reader cannot vouch for is dropped to "unset" rather than
        # raised; `rail_section_problems` reports why, and the writer refuses it
        # outright on the way in.
        folder = clean_section_folder(item.get("folder"))
        sections.append(
            {
                "id": section_id,
                "name": name.strip() if isinstance(name, str) else "",
                "collapsed": bool(item.get("collapsed")),
                "internalOnly": bool(item.get("internalOnly")),
                "folder": folder or "",
            }
        )
    valid_ids = {s["id"] for s in sections}
    membership: dict[str, str] = {}
    raw_membership = raw.get("membership")
    if isinstance(raw_membership, dict):
        for agent_id, section_id in raw_membership.items():
            if (
                isinstance(agent_id, str)
                and agent_id.strip()
                and isinstance(section_id, str)
                and section_id.strip() in valid_ids
            ):
                membership[agent_id.strip()] = section_id.strip()
    return {
        "sections": sections,
        "membership": membership,
        "unassignedCollapsed": bool(raw.get("unassignedCollapsed")),
    }


def rail_section_problems(raw: Any) -> list[str]:
    """Every reason `raw` is not a clean sections bag. Empty when it is.

    Read off the RAW row rather than the normalized one, for the same reason
    ``role_assignment_problems`` is: once a bad folder has been normalized to
    ``""`` it is indistinguishable from a section that was deliberately cleared,
    and a caller has to be able to tell "the operator cleared this" from "the
    stored value was unusable and the read dropped it".
    """
    if not isinstance(raw, dict):
        return []
    problems: list[str] = []
    for item in raw.get("sections") or []:
        if not isinstance(item, dict):
            continue
        section_id = item.get("id")
        name = section_id.strip() if isinstance(section_id, str) else ""
        if clean_section_folder(item.get("folder")) is None:
            problems.append(f"Section {name or '<unnamed>'}: folder is not a valid directory path.")
    return problems


def stored_rail_sections(principal: str) -> dict[str, Any]:
    """One principal's stored sidepane layout, or the empty bag.

    The same hop, and the same never-raises contract, as
    :func:`stored_role_assignments`: the preferences row is the only durable home
    of the layout, so a server-side reader has to fetch it explicitly. A missing
    or unreadable row is "this principal filed nothing", not a failed read.
    """
    who = str(principal or "").strip()
    if not who:
        return normalize_rail_sections(None)
    row = _safe_fetch_user_preference(who)
    if row is None:
        return normalize_rail_sections(None)
    values = row.values if isinstance(row.values, dict) else {}
    return normalize_rail_sections(values.get(RAIL_SECTIONS_KEY))


def section_folder_principal(explicit: str | None = None) -> str:
    """The principal whose section Folders may be read, or ``""`` for "none".

    The only supported way in is a principal the *server* already vouched for —
    ``preference_identity(request)``'s output, handed down by a view. A caller
    must never pass something a client can name (``request.data["principal"]``,
    a query param, a header echoed from the body): that value would select whose
    preferences row supplies the cwd, which is authorization, not a parameter.

    Failing *closed* is the whole point of the empty answer. On an install with
    ``ENABLE_API_AUTH`` there is no single principal a request-less caller can
    be assumed to be: the guest rail layout resolves to
    ``primary_operator_principal()`` only because ``preference_identity`` minted
    it for a browser session, and repeating that guess inside a Folder lookup
    would hand every authenticated tenant the *admin's* section folders — a
    cross-tenant cwd disclosure dressed up as a default. So under auth the
    answer is "no row", and the seat keeps resolving to no folder until the
    caller threads a trusted principal. Below auth there is exactly one
    operator, and the fallback is that one row.
    """
    who = str(explicit or "").strip()
    if who:
        return who
    try:
        from swarm.core.agent_folder import _SECTION_PRINCIPAL

        bound = _SECTION_PRINCIPAL.get()
        if bound:
            return bound
    except Exception:
        pass
    try:
        if bool(getattr(django_settings, "ENABLE_API_AUTH", False)):
            return ""
    except Exception:
        # Settings unavailable: a missing question is not permission to guess.
        return ""
    return primary_operator_principal()


def section_folder_for_agent(principal: str, agent_id: str | None) -> str:
    """The section-default Folder for `agent_id`, or ``""`` when it has none.

    Three ways this can be ``""``, and they are all the same answer by design:
    the agent is not filed into any section, the section it is filed into has no
    folder, or there is no preferences row to read. The implicit ``unassigned``
    bucket is not a section and never carries a folder, so it lands here too.

    Membership is read at call time from the stored bag rather than snapshotted,
    which is what makes the change propagate to new sessions: a seat moved into
    (or out of) a section picks up (or loses) the default the next time its
    folder is resolved. An already-running CLI session keeps the cwd its process
    was started with — nothing here touches a live process.
    """
    agent = str(agent_id or "").strip()
    if not agent:
        return ""
    bag = stored_rail_sections(principal)
    section_id = bag["membership"].get(agent, "")
    if not section_id or section_id == "unassigned":
        return ""
    for section in bag["sections"]:
        if section["id"] == section_id:
            return str(section.get("folder") or "")
    return ""


# --------------------------------------------------------------- #1901 badge
#
# Which of the floating agent badge's OPTIONAL fields it paints, per viewport
# tier. One value, not one per field: a set of the fields that are switched OFF
# is the shape that can be written atomically, and it is stored as a SET rather
# than a set of enabled fields so that a field added to the badge LATER reads as
# on for an operator who has already configured the others. An enabled-set
# would deliver the next field switched off, silently, to everyone who had set
# up the first three.
#
# The badge's floor — the seat's face, its name, the selected member's name — is
# deliberately absent from BADGE_HIDDEN_FIELDS. Those are what the badge is
# for, and because this is the only membership test on the way in, no stored
# value can name one of them and switch it off.
#
# The mirror of this table is `BADGE_OPTIONAL_FIELDS` in
# `webui/frontend/src/lib/badgeFields.ts`; the two are asserted equal
# by `tests/unit/test_badge_hidden_fields_1901.py` rather than by a comment,
# because a client that hides a field the server drops (or the reverse) shows a
# badge the operator cannot reproduce.
BADGE_HIDDEN_FIELDS: tuple[str, ...] = ("profileTitle", "roleAddress", "workspace")
BADGE_VIEWPORT_TIERS: tuple[str, ...] = ("mobile", "tablet", "desktop")


def default_floating_badge_fields() -> dict[str, list[str]]:
    """Every field shown, on every tier — the shipped default and the empty state.

    The same value answers "the operator never opened the pane" and "the
    operator turned everything off": the second still shows the floor, so the
    badge is never blank, and both are one list per tier.
    """
    return {tier: [] for tier in BADGE_VIEWPORT_TIERS}


def normalize_floating_badge_fields(raw: Any) -> dict[str, list[str]]:
    """Canonicalise the per-tier hidden-field map.

    Three properties, each of which a stored row can otherwise lose:

    - UNKNOWN ids are dropped, not passed through. A field name from a newer
      build, or a typo, must not become a value no reader can interpret.
    - DUPLICATES are dropped, so the stored bytes are a function of the set and
      not of how many times it was written.
    - The result is in ``BADGE_HIDDEN_FIELDS`` order whatever order it arrived
      in, so two clients that hid the same two fields store the same JSON.

    A tier whose value is not a list normalises to "nothing hidden on that
    tier" rather than taking another tier's value or failing the read: a corrupt
    entry costs one tier's setting and the other two still work. A missing or
    non-mapping value is all-defaults, which is also what an untouched install
    gets.
    """
    source = raw if isinstance(raw, dict) else {}
    out: dict[str, list[str]] = {}
    for tier in BADGE_VIEWPORT_TIERS:
        entries = source.get(tier)
        if not isinstance(entries, list):
            out[tier] = []
            continue
        seen = {entry for entry in entries if entry in BADGE_HIDDEN_FIELDS}
        out[tier] = [field for field in BADGE_HIDDEN_FIELDS if field in seen]
    return out


def empty_values() -> dict[str, Any]:
    return {
        FAVOURITES_KEY: [],
        HIDDEN_KEY: [],
        HOSTNAME_KEY: "",
        AUTO_COMPRESS_KEY: DEFAULT_AUTO_COMPRESS_PCT,
        IDLE_PREF_KEY: idle_defaults(),
        CONTEXT_STRATEGY: DEFAULT_CONTEXT_STRATEGY,
        CULL_TRIGGER_KEY: DEFAULT_CULL_TRIGGER_PCT,
        CULL_FRACTION_KEY: DEFAULT_CULL_FRACTION_PCT,
        THEME_KEY: DEFAULT_THEME,
        THEME_NAVBAR_MODE_KEY: DEFAULT_NAVBAR_THEME_MODE,
        BUBBLE_THEME_KEY: "",
        RAIL_SECTIONS_KEY: {"sections": [], "membership": {}, "unassignedCollapsed": False},
        HIDE_UNSUPPORTED_AGENT_PICKER_KEY: False,
        HIDE_UNSUPPORTED_SESSION_PICKER_KEY: False,
        OPERATOR_PROFILE_KEY: {"name": "", "timezone": "", "about": ""},
        ABOUT_ME_KEY: "",
        ACTIVITY_LOG_VISIBILITY_KEY: DEFAULT_VISIBILITY,
        ROLE_ASSIGNMENTS_KEY: dict(EMPTY_ROLE_ASSIGNMENTS),
        FLOATING_BADGE_FIELDS_KEY: default_floating_badge_fields(),
        MODEL_FAVOURITES_KEY: [],
        USER_REACTION_EMOJIS_KEY: list(DEFAULT_USER_REACTION_EMOJIS_PREF),
        COMPOSER_TARGET_TINT_KEY: DEFAULT_COMPOSER_TARGET_TINT_PREF,
    }


def coerce_values(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return empty_values()
    out: dict[str, Any] = {}
    for key, value in raw.items():
        if not isinstance(key, str) or not key or is_secret_key(key):
            continue
        if key == FAVOURITES_KEY:
            out[key] = normalize_favourites(value)
        elif key == HIDDEN_KEY:
            out[key] = normalize_id_list(value)
        elif key == HOSTNAME_KEY:
            out[key] = normalize_hostname_override(value)
        elif key == AUTO_COMPRESS_KEY:
            out[key] = normalize_auto_compress_pct(value)
        elif key == IDLE_PREF_KEY:
            out[key] = normalize_idle(value)
        elif key == CONTEXT_STRATEGY:
            out[key] = normalize_context_strategy(value)
        elif key == CULL_TRIGGER_KEY:
            out[key] = normalize_cull_trigger_pct(value)
        elif key == CULL_FRACTION_KEY:
            out[key] = normalize_cull_fraction_pct(value)
        elif key == THEME_KEY:
            out[key] = normalize_theme(value)
        elif key == THEME_NAVBAR_MODE_KEY:
            out[key] = normalize_theme_navbar_mode(value)
        elif key == BUBBLE_THEME_KEY:
            out[key] = normalize_bubble_theme(value)
        elif key == RAIL_SECTIONS_KEY:
            out[key] = normalize_rail_sections(value)
        elif key == AGENT_DROPDOWNS_KEY:
            out[key] = normalize_agent_dropdowns(value)
        elif key == HIDE_UNSUPPORTED_AGENT_PICKER_KEY:
            out[key] = normalize_bool(value)
        elif key == HIDE_UNSUPPORTED_SESSION_PICKER_KEY:
            out[key] = normalize_bool(value)
        elif key == OPERATOR_PROFILE_KEY:
            out[key] = normalize_operator_profile(value)
        elif key == ABOUT_ME_KEY:
            out[key] = normalize_about_me(value)
        elif key == TIMEZONE_KEY:
            out[key] = normalize_timezone(value)
        elif key == ACTIVITY_LOG_VISIBILITY_KEY:
            out[key] = coerce_visibility(value)
        elif key == ROLE_ASSIGNMENTS_KEY:
            out[key] = normalize_role_assignments(value)
        elif key == FLOATING_BADGE_FIELDS_KEY:
            out[key] = normalize_floating_badge_fields(value)
        elif key == MODEL_FAVOURITES_KEY:
            out[key] = normalize_model_favourites(value)
        elif key == USER_REACTION_EMOJIS_KEY:
            out[key] = normalize_user_reaction_emojis(value)
        elif key == COMPOSER_TARGET_TINT_KEY:
            out[key] = normalize_composer_target_tint(value)
        else:
            out[key] = value
    out.setdefault(FAVOURITES_KEY, [])
    out.setdefault(HIDDEN_KEY, [])
    out.setdefault(HOSTNAME_KEY, "")
    out.setdefault(AUTO_COMPRESS_KEY, DEFAULT_AUTO_COMPRESS_PCT)
    out.setdefault(IDLE_PREF_KEY, idle_defaults())
    out.setdefault(CONTEXT_STRATEGY, DEFAULT_CONTEXT_STRATEGY)
    out.setdefault(CULL_TRIGGER_KEY, DEFAULT_CULL_TRIGGER_PCT)
    out.setdefault(CULL_FRACTION_KEY, DEFAULT_CULL_FRACTION_PCT)
    out.setdefault(THEME_KEY, DEFAULT_THEME)
    out.setdefault(THEME_NAVBAR_MODE_KEY, DEFAULT_NAVBAR_THEME_MODE)
    out.setdefault(BUBBLE_THEME_KEY, "")
    out.setdefault(HIDE_UNSUPPORTED_AGENT_PICKER_KEY, False)
    out.setdefault(HIDE_UNSUPPORTED_SESSION_PICKER_KEY, False)
    out.setdefault(OPERATOR_PROFILE_KEY, {"name": "", "timezone": "", "about": ""})
    out.setdefault(ABOUT_ME_KEY, "")
    out.setdefault(ACTIVITY_LOG_VISIBILITY_KEY, DEFAULT_VISIBILITY)
    out.setdefault(ROLE_ASSIGNMENTS_KEY, dict(EMPTY_ROLE_ASSIGNMENTS))
    out.setdefault(FLOATING_BADGE_FIELDS_KEY, default_floating_badge_fields())
    out.setdefault(MODEL_FAVOURITES_KEY, [])
    out.setdefault(USER_REACTION_EMOJIS_KEY, list(DEFAULT_USER_REACTION_EMOJIS_PREF))
    out.setdefault(COMPOSER_TARGET_TINT_KEY, DEFAULT_COMPOSER_TARGET_TINT_PREF)
    return out


def merge_values(current: dict[str, Any], patch: dict[str, Any]) -> dict[str, Any]:
    merged = coerce_values(current)
    incoming = patch if isinstance(patch, dict) else {}
    for key, value in incoming.items():
        if not isinstance(key, str) or not key or is_secret_key(key):
            continue
        if key == FAVOURITES_KEY:
            merged[key] = normalize_favourites(value)
        elif key == HIDDEN_KEY:
            merged[key] = normalize_id_list(value)
        elif key == HOSTNAME_KEY:
            merged[key] = normalize_hostname_override(value)
        elif key == AUTO_COMPRESS_KEY:
            merged[key] = normalize_auto_compress_pct(value)
        elif key == IDLE_PREF_KEY:
            merged[key] = normalize_idle(value)
        elif key == CONTEXT_STRATEGY:
            merged[key] = normalize_context_strategy(value)
        elif key == CULL_TRIGGER_KEY:
            merged[key] = normalize_cull_trigger_pct(value)
        elif key == CULL_FRACTION_KEY:
            merged[key] = normalize_cull_fraction_pct(value)
        elif key == THEME_KEY:
            merged[key] = normalize_theme(value)
        elif key == THEME_NAVBAR_MODE_KEY:
            merged[key] = normalize_theme_navbar_mode(value)
        elif key == BUBBLE_THEME_KEY:
            merged[key] = normalize_bubble_theme(value)
        elif key == RAIL_SECTIONS_KEY:
            merged[key] = validate_rail_sections(value)
        elif key == AGENT_DROPDOWNS_KEY:
            merged[key] = normalize_agent_dropdowns(value)
        elif key == HIDE_UNSUPPORTED_AGENT_PICKER_KEY:
            merged[key] = normalize_bool(value)
        elif key == HIDE_UNSUPPORTED_SESSION_PICKER_KEY:
            merged[key] = normalize_bool(value)
        elif key == OPERATOR_PROFILE_KEY:
            merged[key] = normalize_operator_profile(value)
        elif key == ABOUT_ME_KEY:
            merged[key] = normalize_about_me(value)
        elif key == TIMEZONE_KEY:
            merged[key] = normalize_timezone(value)
        elif key == ACTIVITY_LOG_VISIBILITY_KEY:
            mode = coerce_visibility(value)
            merged[key] = mode
            try:
                set_activity_log_visibility(mode)
            except OSError:
                pass
        elif key == ROLE_ASSIGNMENTS_KEY:
            merged[key] = normalize_role_assignments(value)
        elif key == FLOATING_BADGE_FIELDS_KEY:
            merged[key] = normalize_floating_badge_fields(value)
        elif key == MODEL_FAVOURITES_KEY:
            merged[key] = normalize_model_favourites(value)
        elif key == USER_REACTION_EMOJIS_KEY:
            merged[key] = normalize_user_reaction_emojis(value)
        elif key == COMPOSER_TARGET_TINT_KEY:
            merged[key] = normalize_composer_target_tint(value)
        else:
            merged[key] = value
    return merged

def extras_bag(values: dict[str, Any]) -> dict[str, Any]:
    return {
        key: value
        for key, value in values.items()
        if key not in PREF_REGISTRY
    }


def public_payload(
    *,
    principal: str,
    guest: bool,
    empty: bool,
    values: dict[str, Any] | None = None,
) -> dict[str, Any]:
    bag = coerce_values(values or {})
    # A damaged stored wiring map must be *reported*, not normalized into
    # silence: problems are read off the raw row, because by the time it has
    # been through coerce_values the damage is indistinguishable from a clean
    # empty map. A caller that sees a problem keeps whatever it has locally
    # rather than adopting an empty map as "nothing is wired".
    raw_values = values if isinstance(values, dict) else {}
    return {
        "object": "user_preferences",
        "principal": principal,
        "guest": guest,
        "empty": empty,
        "favourites": bag[FAVOURITES_KEY],
        "hidden_agents": bag[HIDDEN_KEY],
        "hostname_override": bag[HOSTNAME_KEY],
        AUTO_COMPRESS_KEY: normalize_auto_compress_pct(bag.get(AUTO_COMPRESS_KEY)),
        IDLE_PREF_KEY: normalize_idle(bag.get(IDLE_PREF_KEY)),
        CONTEXT_STRATEGY: normalize_context_strategy(bag.get(CONTEXT_STRATEGY)),
        CULL_TRIGGER_KEY: normalize_cull_trigger_pct(bag.get(CULL_TRIGGER_KEY)),
        CULL_FRACTION_KEY: normalize_cull_fraction_pct(bag.get(CULL_FRACTION_KEY)),
        THEME_KEY: normalize_theme(bag.get(THEME_KEY)),
        THEME_NAVBAR_MODE_KEY: normalize_theme_navbar_mode(bag.get(THEME_NAVBAR_MODE_KEY)),
        BUBBLE_THEME_KEY: normalize_bubble_theme(bag.get(BUBBLE_THEME_KEY)),
        RAIL_SECTIONS_KEY: normalize_rail_sections(bag.get(RAIL_SECTIONS_KEY)),
        RAIL_SECTIONS_PROBLEMS_KEY: rail_section_problems(
            raw_values.get(RAIL_SECTIONS_KEY)
        ),
        HIDE_UNSUPPORTED_AGENT_PICKER_KEY: normalize_bool(
            bag.get(HIDE_UNSUPPORTED_AGENT_PICKER_KEY)
        ),
        HIDE_UNSUPPORTED_SESSION_PICKER_KEY: normalize_bool(
            bag.get(HIDE_UNSUPPORTED_SESSION_PICKER_KEY)
        ),
        OPERATOR_PROFILE_KEY: normalize_operator_profile(bag.get(OPERATOR_PROFILE_KEY)),
        ABOUT_ME_KEY: normalize_about_me(bag.get(ABOUT_ME_KEY)),
        ACTIVITY_LOG_VISIBILITY_KEY: coerce_visibility(
            bag.get(ACTIVITY_LOG_VISIBILITY_KEY)
        ),
        ROLE_ASSIGNMENTS_KEY: normalize_role_assignments(
            bag.get(ROLE_ASSIGNMENTS_KEY)
        ),
        ROLE_ASSIGNMENTS_PROBLEMS_KEY: role_assignment_problems(
            raw_values.get(ROLE_ASSIGNMENTS_KEY)
        ),
        FLOATING_BADGE_FIELDS_KEY: normalize_floating_badge_fields(
            bag.get(FLOATING_BADGE_FIELDS_KEY)
        ),
        MODEL_FAVOURITES_KEY: normalize_model_favourites(bag.get(MODEL_FAVOURITES_KEY)),
        USER_REACTION_EMOJIS_KEY: normalize_user_reaction_emojis(bag.get(USER_REACTION_EMOJIS_KEY)),
        COMPOSER_TARGET_TINT_KEY: normalize_composer_target_tint(bag.get(COMPOSER_TARGET_TINT_KEY)),
        TIMEZONE_KEY: normalize_timezone(bag.get(TIMEZONE_KEY)),
        "values": extras_bag(bag),
        "registry": [
            {"key": key, **meta} for key, meta in PREF_REGISTRY.items()
        ],
    }


# Re-export so views can stamp token principals without importing auth twice.
__all__ = [
    "ACTIVITY_LOG_VISIBILITY_KEY",
    "AGENT_DROPDOWN_FIELDS",
    "AGENT_DROPDOWNS_KEY",
    "AUTO_COMPRESS_KEY",
    "BUBBLE_THEME_KEY",
    "CONTEXT_STRATEGY",
    "CULL_FRACTION_KEY",
    "CULL_TRIGGER_KEY",
    "DEFAULT_NAVBAR_THEME_MODE",
    "DEFAULT_THEME",
    "BADGE_HIDDEN_FIELDS",
    "BADGE_VIEWPORT_TIERS",
    "FLOATING_BADGE_FIELDS_KEY",
    "FAVOURITES_KEY",
    "HIDDEN_KEY",
    "HIDE_UNSUPPORTED_AGENT_PICKER_KEY",
    "HIDE_UNSUPPORTED_SESSION_PICKER_KEY",
    "HOSTNAME_KEY",
    "MODEL_FAVOURITES_KEY",
    "MODEL_FAVOURITES_MAX",
    "USER_REACTION_EMOJIS_KEY",
    "ABOUT_ME_KEY",
    "OPERATOR_PROFILE_KEY",
    "PREF_REGISTRY",
    "MAX_SECTION_FOLDER_LEN",
    "RAIL_SECTIONS_KEY",
    "RAIL_SECTIONS_PROBLEMS_KEY",
    "RailSectionsError",
    "SectionFolderReadError",
    "strict_section_folder_for_agent",
    "clean_section_folder",
    "rail_section_problems",
    "section_folder_for_agent",
    "stored_rail_sections",
    "validate_rail_sections",
    "ROLE_ASSIGNMENTS_KEY",
    "ROLE_ASSIGNMENTS_PROBLEMS_KEY",
    "THEME_KEY",
    "THEME_NAVBAR_MODE_KEY",
    "TIMEZONE_KEY",
    "normalize_timezone",
    "agent_dropdown_choice",
    "coerce_values",
    "default_floating_badge_fields",
    "empty_values",
    "extras_bag",
    "get_user_reaction_emojis",
    "is_secret_key",
    "merge_values",
    "normalize_about_me",
    "normalize_agent_dropdowns",
    "normalize_bool",
    "normalize_bubble_theme",
    "normalize_favourites",
    "normalize_floating_badge_fields",
    "normalize_hostname_override",
    "normalize_id_list",
    "normalize_model_favourites",
    "normalize_user_reaction_emojis",
    "normalize_operator_profile",
    "operator_profile_has_content",
    "normalize_rail_sections",
    "normalize_theme",
    "normalize_theme_navbar_mode",
    "secret_looking_content",
    "stored_role_assignments",
    "preference_identity",
    "primary_operator_principal",
    "public_payload",
    "token_principal",
]

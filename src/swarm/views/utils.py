import logging
import sys

from asgiref.sync import async_to_sync, sync_to_async
from django.conf import settings

from swarm.blueprints.dynamic_team.blueprint_dynamic_team import DynamicTeamBlueprint

# Assuming the discovery functions are correctly located now
from swarm.core.agent_kind import (
    API_AGENT_BLUEPRINT_ID,
    API_AGENT_RAIL_ID,
    STARTER_SUPPORT_BLUEPRINT_ID,
    STARTER_SUPPORT_RAIL_ID,
    resolve_chat_blueprint_id,
)
from swarm.core.blueprint_discovery import (
    apply_blueprint_aliases,
    discover_blueprints,
    merge_community_blueprints,
)
from swarm.core.paths import (
    ensure_swarm_directories_exist,
    get_user_config_dir_for_swarm,
)

logger = logging.getLogger(__name__)

# Bridge module aliasing between 'swarm' and 'src.swarm' imports so globals are shared
try:
    if __name__ == 'swarm.views.utils':
        sys.modules.setdefault('src.swarm.views.utils', sys.modules[__name__])
    elif __name__ == 'src.swarm.views.utils':
        sys.modules.setdefault('swarm.views.utils', sys.modules[__name__])
except Exception:
    pass

# --- Caching ---
# Cache blueprint class/metadata only — never live instances. Instances are
# mutable (agents, params, run state) and must not be shared across requests.
_blueprint_meta_cache = None  # Cache for the {name: class} mapping
_dynamic_registry: dict[str, dict] = {}


def _dynamic_registry_path():
    ensure_swarm_directories_exist()
    return get_user_config_dir_for_swarm() / "teams.json"


def load_dynamic_registry() -> dict[str, dict]:
    global _dynamic_registry
    if _dynamic_registry:
        return _dynamic_registry
    try:
        path = _dynamic_registry_path()
        if path.exists():
            import json
            raw = path.read_text(encoding="utf-8")
            if not raw.strip():
                # Empty file is treated as an empty registry (common after truncate).
                _dynamic_registry = {}
            else:
                _dynamic_registry = json.loads(raw) or {}
        else:
            _dynamic_registry = {}
    except Exception:
        logger.exception("Failed to load dynamic teams registry; using empty registry.")
        _dynamic_registry = {}
    return _dynamic_registry


def save_dynamic_registry() -> None:
    """Persist the in-memory dynamic teams registry to teams.json.

    Raises on I/O or serialization failure so callers can surface errors
    instead of reporting a false success.
    """
    path = _dynamic_registry_path()
    import json
    try:
        path.write_text(json.dumps(_dynamic_registry, indent=2), encoding="utf-8")
    except Exception:
        logger.exception("Failed to persist dynamic teams registry to %s", path)
        raise


def register_dynamic_team(team_id: str, description: str | None = None, llm_profile: str | None = None) -> None:
    """Registers a dynamic team in memory and persists to disk.

    team_id is both the human-facing team name/slug and the model id exposed via /v1/models.
    Raises if the registry cannot be persisted.
    """
    reg = load_dynamic_registry()
    reg[team_id] = {
        "id": team_id,
        "description": description or "Dynamic team",
        "llm_profile": llm_profile or "default",
    }
    global _blueprint_meta_cache
    _blueprint_meta_cache = None  # Force rebuild on next access
    save_dynamic_registry()


def deregister_dynamic_team(team_id: str) -> bool:
    """Removes a dynamic team from the registry. Returns True if removed.

    Raises if the team existed but the registry could not be persisted.
    """
    reg = load_dynamic_registry()
    if team_id in reg:
        reg.pop(team_id, None)
        global _blueprint_meta_cache
        _blueprint_meta_cache = None
        save_dynamic_registry()
        return True
    return False


def reset_dynamic_registry() -> None:
    """Clears all dynamic teams and persists an empty registry.

    Raises if the empty registry cannot be persisted.
    """
    global _dynamic_registry, _blueprint_meta_cache
    _dynamic_registry = {}
    _blueprint_meta_cache = None
    save_dynamic_registry()

# --- Blueprint Metadata Loading ---
def _load_all_blueprint_metadata_sync():
    """Synchronous helper to perform blueprint discovery."""
    global _blueprint_meta_cache
    logger.info("Discovering blueprint classes (sync)...")
    blueprint_classes = discover_blueprints(settings.BLUEPRINT_DIRECTORY)
    blueprint_classes = merge_community_blueprints(
        blueprint_classes, getattr(settings, "BLUEPRINT_EXTRA_DIRS", None)
    )
    blueprint_classes = apply_blueprint_aliases(blueprint_classes)

    # Rail API seat is not a package; advertise the same recipe websocket uses
    # so GET /v1/models lists ``api_agent`` and POST model=api_agent resolves.
    if (
        API_AGENT_BLUEPRINT_ID in blueprint_classes
        and API_AGENT_RAIL_ID not in blueprint_classes
    ):
        info = dict(blueprint_classes[API_AGENT_BLUEPRINT_ID])
        meta = dict(info.get("metadata") or {})
        meta = {**meta, "name": API_AGENT_RAIL_ID}
        info["metadata"] = meta
        blueprint_classes[API_AGENT_RAIL_ID] = info

    # Same recipe for the builtin Support seat: the rail calls it
    # ``starter-support``, the blueprint is ``support``. Without this the
    # roster advertised the seat as an ``api`` row and every completion 404ed.
    if (
        STARTER_SUPPORT_BLUEPRINT_ID in blueprint_classes
        and STARTER_SUPPORT_RAIL_ID not in blueprint_classes
    ):
        info = dict(blueprint_classes[STARTER_SUPPORT_BLUEPRINT_ID])
        meta = dict(info.get("metadata") or {})
        meta = {**meta, "name": STARTER_SUPPORT_RAIL_ID}
        info["metadata"] = meta
        blueprint_classes[STARTER_SUPPORT_RAIL_ID] = info

    # Merge dynamic teams as blueprints
    dyn = load_dynamic_registry()
    for team_id, meta in dyn.items():
        blueprint_classes[team_id] = {
            "class_type": DynamicTeamBlueprint,
            "metadata": {
                "name": team_id,
                "description": meta.get("description", "Dynamic team"),
                "abbreviation": None,
                "tags": ["team", "dynamic"],
            },
        }

    # Merge custom library blueprints (Support-created NL teams, custom API/CLI seats)
    try:
        from swarm.views.api_views import _custom_library_items
        custom_items = _custom_library_items()
    except Exception:
        custom_items = []

    for item in custom_items:
        if not isinstance(item, dict):
            continue
        ident = str(item.get("id") or item.get("name") or "").strip()
        if not ident or ident in blueprint_classes:
            continue

        tags = list(item.get("tags") or [])
        template = str(item.get("template") or "").lower()
        code = str(item.get("code") or "")
        class_type = None

        if code:
            try:
                ns = {}
                exec(code, ns)
                from swarm.core.blueprint_base import BlueprintBase
                from swarm.core.kind_bases import (
                    ApiKindBase,
                    CliKindBase,
                    KindBase,
                    RemoteKindBase,
                    TeamKindBase,
                )
                for val in ns.values():
                    if (
                        isinstance(val, type)
                        and issubclass(val, BlueprintBase)
                        and val not in (
                            BlueprintBase,
                            KindBase,
                            ApiKindBase,
                            CliKindBase,
                            RemoteKindBase,
                            TeamKindBase,
                        )
                    ):
                        class_type = val
                        break
            except Exception as exc:
                logger.warning("Could not compile custom blueprint '%s' code: %s", ident, exc)

        if class_type is None:
            if any(t in ("pipeline", "handoff", "tester", "sdlc") for t in tags) or template in ("pipeline", "sdlc"):
                from swarm.blueprints.sdlc_handoff.blueprint_sdlc_handoff import SdlcHandoffBlueprint
                class_type = SdlcHandoffBlueprint
            else:
                class_type = DynamicTeamBlueprint

        blueprint_classes[ident] = {
            "class_type": class_type,
            "metadata": {
                "name": ident,
                "title": item.get("name") or item.get("title") or ident,
                "description": item.get("description", "Custom blueprint"),
                "abbreviation": item.get("abbreviation"),
                "tags": tags,
                "rail": bool(item.get("rail", True)),
                "kind": item.get("kind", "api"),
                "role": item.get("role") or "default",
                "provider": item.get("provider") or "",
                "model": item.get("model") or "",
                "upstream_model": item.get("upstream_model") or "",
                "model_source": item.get("model_source") or "",
                "plugins": list(item.get("plugins") or []),
                "required_mcp_servers": list(
                    item.get("required_mcp_servers") or item.get("plugins") or []
                ),
                "instructions": item.get("instructions") or "",
            },
        }

    logger.info(f"Found blueprint classes: {list(blueprint_classes.keys())}")
    _blueprint_meta_cache = blueprint_classes
    return blueprint_classes


def invalidate_blueprint_meta_cache() -> None:
    """Drop the cached blueprint metadata map.

    Every writer of custom blueprint seats must call this after a successful
    persist — otherwise a long-running server keeps serving the map built
    before the seat existed and chat 404s ("was not found or could not be
    initialized"). Cheap and idempotent: the next reader rebuilds.
    """
    global _blueprint_meta_cache
    _blueprint_meta_cache = None


def get_available_blueprints_sync():
    """Sync blueprint metadata map — safe inside an already-running event loop.

    Prefer this from sync helpers invoked by async chat turns. The
    ``@sync_to_async`` wrapper below must be *awaited* (or driven via
    ``async_to_sync`` only from a thread with no running loop).

    Prefer this from any coroutine that a **sync** view may also drive. Django
    runs a sync view on asgiref's ``CurrentThreadExecutor``; a coroutine such
    as :func:`get_blueprint_instance` reaches ``run_coro_sync`` →
    ``asyncio.run`` on that executor's own thread, so an awaited
    ``@sync_to_async`` inside it submits work onto the thread it is already
    running on and asgiref refuses: *"You cannot submit onto CurrentThreadExecutor
    from its own thread"*. ``get_agent_info`` already reads the cache this way;
    every coroutine with the same exposure must do the same. Discovery is
    memoised in ``_blueprint_meta_cache``: measured cold it is ~92ms for 72
    blueprints, once per process, and the warm read is ~0.001ms.
    """
    global _blueprint_meta_cache
    if _blueprint_meta_cache is None:
        _load_all_blueprint_metadata_sync()
    return _blueprint_meta_cache


@sync_to_async
def get_available_blueprints():
     """Asynchronously retrieves available blueprint classes."""
     return get_available_blueprints_sync()

# --- Blueprint Instance Loading ---
# Removed _load_blueprint_class_sync


def _persisted_sandbox_param(blueprint_id: str) -> dict | None:
    """the custom seat's persisted sandbox opt-in, when it has one."""
    try:
        from swarm.views.blueprint_library_views import get_user_blueprint_library

        for item in get_user_blueprint_library().get("custom", []) or []:
            if isinstance(item, dict) and item.get("id") == blueprint_id:
                sandbox = item.get("sandbox")
                return dict(sandbox) if isinstance(sandbox, dict) and sandbox else None
    except Exception:
        pass
    return None


#: The two recipe blueprint ids CLI and remote seats are routed to by
#: ``resolve_chat_blueprint_id``. A seat that lands on one of these is not an API
#: seat whatever its own id suggests, so an API model default never applies.
_NON_API_BLUEPRINT_IDS = frozenset({"cli_agent", "remote_harness"})

#: Provenance label for the request's own ``params.model`` / ``params.llm_profile``
#: pick. Deliberately *not* a rung of ``agent_model_default.MODEL_SOURCES``: that
#: tuple ranks what is *stored*, and a request is not stored. It is the rung above
#: all of them, and it is named here so a reader of the instance can tell the two
#: apart instead of seeing "explicit" for a value that was never persisted.
SOURCE_REQUEST = "request"


def _seat_accepts_api_model_default(instance, blueprint_id: str) -> bool:
    """Whether an API-namespace model default is applicable to this seat.

    Asked of the *class the resolver chose*, not of the seat's id string:
    ``classify_agent_kind`` answers ``api`` for ``grok_agent`` (it is a catalog CLI
    seat) and for ``example_remote_minimal``, while ``isinstance(_, ApiKindBase)``
    answers False for API seats that predate the kind bases (``SupportBlueprint``,
    ``SoftwareDevBlueprint``). The class's own ``kind`` stamp is the declaration
    the runtime already publishes, so it is the honest answer; the two recipe ids
    cover the legacy classes that stamp nothing.

    False means the seat keeps its canonical resolved params untouched: a CLI
    seat's native model and a remote's harness config are not API profiles and
    must not be rewritten from a per-agent API default.
    """
    kind = str(getattr(type(instance), "kind", "") or "").strip().lower()
    if kind in ("cli", "remote"):
        return False
    if str(blueprint_id or "").strip() in _NON_API_BLUEPRINT_IDS:
        return False
    return hasattr(instance, "llm_profile_name")


def _request_model_override(params: dict | None, config: dict | None) -> str:
    """The request's own explicit model pick, when it is a *valid* API id.

    ``params.model`` / ``params.llm_profile`` is the channel the websocket chat
    path already honours (see ``swarm.chat.stubs_mixin``). It is validated with
    ``model_namespace.model_valid_for_provider`` — the same predicate that path
    uses — so a CLI-namespace id or an unknown profile is ignored rather than
    pinned, and ``"default"`` stays the API "no pin" sentinel it already is.
    """
    if not isinstance(params, dict):
        return ""
    raw = params.get("model") or params.get("llm_profile")
    text = raw.strip() if isinstance(raw, str) else ""
    if not text or text == "default":
        return ""
    from swarm.core.model_namespace import model_valid_for_provider

    if model_valid_for_provider("api", "", text, config=config):
        return text
    logger.info("Ignoring request model %r not valid for an API seat; keeping the seat default.", text)
    return ""


def _installation_default() -> str:
    """``settings.default_llm_profile``, or ``""``. Never raises."""
    try:
        from swarm.core import llm_task_routing as routing

        return str(routing.stored_default_profile(routing.load_swarm_config()) or "")
    except Exception:  # pragma: no cover - defensive
        logger.warning("Could not read the installation default model.", exc_info=True)
        return ""


def _known_models() -> set[str] | None:
    """The configured profile ids, or ``None`` when the catalogue is unreadable.

    ``None`` disables the dangling check rather than reporting every default as
    dangling, which is the same contract ``agent_settings_api`` documents for its
    own use of the resolver.
    """
    try:
        from swarm.core import llm_task_routing as routing

        return {name for name, _spec in routing.iter_llm_profiles(routing.load_swarm_config())}
    except Exception:  # pragma: no cover - defensive
        logger.warning("Could not read the model profile catalogue.", exc_info=True)
        return None


def apply_seat_model_default(instance, seat_id: str, blueprint_id: str, params: dict | None) -> dict:
    """Give this seat the model default it was configured with, and say which.

    This is the **execution** leg of #1834. ``agent_settings`` stores the pair,
    ``PATCH /v1/agents/<id>/settings/`` writes it, and
    ``agent_model_default.resolve_agent_model_default`` ranks it — but until now
    the only caller of that resolver was the settings API that *publishes* it, so
    a turn kept answering from ``swarm_config`` alone. This function is the
    missing reader, placed at the one chokepoint every send path already goes
    through, so Completions, Responses, the background worker, websocket chat and
    roster/routine dispatch all get the same answer from the same ladder.

    Precedence, most specific first, and nothing new invented for any of it:

    1. a profile already pinned on the instance (a team roster's ``llm_profile``,
       a top-level config ``llm_profile``) — left exactly as it is;
    2. the request's own explicit, **valid** ``params.model`` /
       ``params.llm_profile`` (``model_namespace``'s documented predicate, the
       same one the websocket path already applies);
    3. the seat's persisted default, resolved by the one ladder
       ``resolve_agent_model_default``;
    4. otherwise nothing is pinned and ``BlueprintBase._resolve_llm_profile``
       answers as it always did.

    The ``preferences`` rung is deliberately not consulted here: the legacy
    ``agent_dropdowns`` bag is keyed by *principal*, and dispatch has no request
    and therefore no principal. Reading it without one would answer with another
    operator's pick. It stays a reporting-only rung on the settings GET, and a
    composer's own per-conversation pick reaches a turn through rung 2.

    ``legacy_dropdowns`` is therefore passed as ``None`` and the stored row is the
    only input — one preference source, not a second one.

    Returns the provenance recorded on ``instance.agent_model_resolution``: the
    ladder's own ``public_dict()`` (which is exactly what the settings GET
    publishes) plus ``dispatch_model`` / ``dispatch_source``, so a reader can tell
    "the stored default answered" from "the request asked for something else" and
    from "nothing was pinned".
    """
    from swarm.core.agent_model_default import SOURCE_UNSET, resolve_agent_model_default

    if not _seat_accepts_api_model_default(instance, blueprint_id):
        # CLI / remote seats keep their native identity, blueprint id and
        # canonical resolved params. Nothing is recorded, nothing is written.
        return {}

    seat = str(seat_id or "").strip()
    config = getattr(instance, "_config", None)
    already = str(getattr(instance, "_llm_profile_name", "") or "").strip()
    requested = _request_model_override(params, config if isinstance(config, dict) else None)

    stored = {}
    try:
        from swarm.core.agent_settings import get_settings

        stored = get_settings(seat) if seat else {}
    except Exception:  # pragma: no cover - defensive
        logger.warning("Could not read the seat settings row for %r.", seat, exc_info=True)

    resolution = resolve_agent_model_default(
        agent_settings=stored,
        legacy_dropdowns=None,
        agent_id=seat,
        task_profile="",
        installation_default=_installation_default(),
        known_models=_known_models(),
    )

    if already:
        pinned, origin = already, "existing-override"
    elif requested:
        pinned, origin = requested, SOURCE_REQUEST
    elif resolution.model:
        pinned, origin = resolution.model, resolution.source
    else:
        pinned, origin = "", SOURCE_UNSET

    if pinned:
        instance.llm_profile_name = pinned
    record = {
        **resolution.public_dict(),
        "dispatch_model": pinned,
        "dispatch_source": origin,
    }
    instance.agent_model_resolution = record
    if pinned and origin not in ("existing-override",):
        logger.info(
            "Seat %r dispatches with LLM profile %r (source=%s).",
            seat or blueprint_id,
            pinned,
            origin,
        )
    if resolution.dangling:
        logger.warning(
            "Seat %r has a dangling default LLM profile: %s",
            seat or blueprint_id,
            "; ".join(resolution.problems),
        )
    return record


async def get_blueprint_instance(blueprint_id: str, params: dict = None, seat_id: str = ""):
    """Asynchronously gets a fresh instance of a specific blueprint.

    Always instantiates per call so concurrent requests never share mutable
    blueprint state.

    ``seat_id`` names the seat whose persisted settings should be consulted,
    when the caller already resolved ``blueprint_id`` to its recipe (websocket
    chat passes the rail id ``api_agent`` and the recipe ``chatbot``). It
    defaults to ``blueprint_id``, which is the right answer for every caller that
    hands over the seat id directly.

    Reads the blueprint map through :func:`get_available_blueprints_sync`, not
    through an awaited ``@sync_to_async``. A sync view that drives this
    coroutine already runs on asgiref's ``CurrentThreadExecutor`` —
    ``POST /v1/agents/<seat>/send/`` does, via ``run_coro_sync`` →
    ``asyncio.run``, and ``POST /v1/agents/route/`` does the same through
    ``_run_sync`` — so the awaited wrapper cannot hand its work to an executor,
    and every blueprint seat answered with *"Could not load blueprint … You
    cannot submit onto CurrentThreadExecutor from its own thread"*.
    """
    if params and "custom_model_id" in params:
        # Only authenticated chat admission/execution binds the exact model
        # against its owner and configured connection. Other routes must not
        # silently ignore this distinct request field and dispatch a default.
        from swarm.core.custom_api_model import CustomApiModelError
        raise CustomApiModelError("Custom model selection requires authenticated API chat.")

    logger.debug(f"Getting instance for blueprint: {blueprint_id} with params: {params}")

    original_id = blueprint_id
    from swarm.core.cli_catalog import cli_from_rail_id
    cli_name = cli_from_rail_id(original_id)

    available_blueprint_classes = get_available_blueprints_sync()
    blueprint_id = resolve_chat_blueprint_id(blueprint_id)

    if not isinstance(available_blueprint_classes, dict) or blueprint_id not in available_blueprint_classes:
        logger.error(f"Blueprint ID '{blueprint_id}' not found in available blueprint classes.")
        return None

    blueprint_info = available_blueprint_classes[blueprint_id]
    blueprint_class = blueprint_info['class_type']

    try:
        # Instantiate without params; blueprints that need them use set_params.
        instance = blueprint_class(blueprint_id=blueprint_id)
        # If it's a dynamic team blueprint and llm_profile is specified in registry, set it
        try:
            reg = load_dynamic_registry()
            team_info = reg.get(blueprint_id)
            if team_info and team_info.get("llm_profile") and hasattr(instance, "llm_profile_name"):
                # Trigger only an API-namespace profile: a foreign (e.g. CLI)
                # id must not overwrite the seat's resolved default.
                from swarm.core.model_namespace import model_valid_for_provider

                if model_valid_for_provider(
                    "api",
                    "",
                    team_info["llm_profile"],
                    config=getattr(instance, "_config", None),
                ):
                    instance.llm_profile_name = team_info["llm_profile"]
                else:
                    logger.warning(
                        "Ignoring team llm_profile %r not valid for an API seat",
                        team_info["llm_profile"],
                    )
        except Exception:
            pass
        logger.info(f"Successfully instantiated blueprint: {blueprint_id}")
        # #1834's execution leg: the seat's persisted default model, resolved by
        # the one ladder. Runs after the team-roster pin above (that binding is
        # more specific and must keep winning) and before set_params, so a turn
        # never runs against a seat whose model was chosen after its params.
        try:
            apply_seat_model_default(
                instance, str(seat_id or original_id or ""), blueprint_id, params
            )
        except Exception:
            logger.warning(
                "Could not apply the seat model default for %r; keeping the resolved default.",
                original_id,
                exc_info=True,
            )
        if hasattr(instance, 'set_params') and callable(instance.set_params):
             effective_params = dict(params or {})
             if "cli" not in effective_params and cli_name:
                 effective_params["cli"] = cli_name
             # designed personality/swarm seats route through
             # agent_router with a direct target — feed the seat params
             # unless the caller already supplied routing explicitly.
             from swarm.core.router_designs import designed_seat_params
             for k, v in designed_seat_params(original_id).items():
                 effective_params.setdefault(k, v)
             tags = blueprint_info.get("metadata", {}).get("tags") or []
             if "variant" not in effective_params and "skeptic" in tags:
                 effective_params["variant"] = "skeptic_loop"
             from swarm.core.remote_harness import is_remote_impl_id, normalize_impl_id

             if blueprint_id == "remote_harness" and is_remote_impl_id(original_id):
                 remote_name = normalize_impl_id(original_id) or original_id
                 effective_params.setdefault("name", remote_name)
                 effective_params.setdefault("remote", remote_name)
                 effective_params.setdefault("op", "send")
             # the seat's persisted sandbox opt-in rides set_params so
             # make_agent can honour it for this agent alone.
             try:
                 seat_sandbox = _persisted_sandbox_param(original_id)
                 if seat_sandbox:
                     effective_params.setdefault("sandbox", seat_sandbox)
             except Exception:
                 pass
             instance.set_params(effective_params)

        if seat_id:
            from swarm.core.runtime_instruction import bind_runtime_instruction

            bind_runtime_instruction(instance, seat_id, blueprint_id, params)
        return instance
    except Exception as e:
        # Catch potential TypeError during instantiation too
        logger.error(f"Failed to instantiate blueprint class '{blueprint_id}': {e}", exc_info=True)
        return None

# --- Model Access Validation ---
def validate_model_access(user, model_name):
     """Synchronous permission check."""
     logger.debug(f"Validating access for user '{user}' to model '{model_name}'...")
     try:
         # Never async_to_sync(@sync_to_async) here: chat views already call this
         # via sync_to_async, and nested thread_sensitive scheduling deadlocks
         # the single ASGI worker (agent_router / poets prove hangs).
         available = get_available_blueprints_sync()
         is_available = resolve_chat_blueprint_id(model_name) in available
         logger.debug(f"Model '{model_name}' availability: {is_available}")
         return is_available
     except Exception as e:
         logger.error(f"Error checking model availability during validation: {e}", exc_info=True)
         return False

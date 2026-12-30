"""REST surface for REQ-43 Settings default LLM + per-task override.

GET    /v1/llm-profiles/     configured profiles + effective default / map
POST   /v1/llm-profiles/     upsert a named profile (id + model + optional base_url)
PUT    /v1/llm-profiles/     same as POST
PATCH  /v1/llm-profiles/     persist settings.default_llm_profile (+ override)
DELETE /v1/llm-profiles/<id>/ remove one profile record (409 while referenced)
POST   /v1/llm-profiles/test live key/model probe (REQ-854). Persists a
                          four-field, non-secret verdict on the record *only*
                          when the request named a stored ``profile_id``.

every profile carries a ``model_type`` (``chat`` / ``categorizer``).
System1 is a first-class type here, not a hidden custom base URL. A
``categorizer`` profile is a gate and can never become the chat default or a
chat task-class route, so the API refuses those writes instead of accepting a
mis-assignment that would only fail at request time.

Permissions follow ``api_permission_classes()`` — never guest-only. Responses
never include api keys or other secrets.
"""

from __future__ import annotations

import logging
import time

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema, inline_serializer
from rest_framework import serializers, status
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import api_permission_classes
from swarm.core import llm_connection_policy as connection_policy
from swarm.core import llm_profile_credentials as credentials
from swarm.core import llm_task_routing as routing
from swarm.core.llm_provider import (
    MODEL_TYPE_CATEGORIZER,
    MODEL_TYPES,
    is_categorizer_model_type,
    model_type_for_provider,
)
from swarm.core.llm_task_routing import model_type_for_profile

logger = logging.getLogger(__name__)

#: #1828 — the write-side spelling of a credential reference. A client sends
#: the environment variable's *name*; the `${NAME}` placeholder syntax stays
#: here, where it cannot be misspelled into `${}` or a bare word.
API_KEY_ENV_FIELD = "api_key_env"

#: Config / library keys whose value is an *LLM profile id* (never a model id).
#: Each one is a reference that goes dangling if the record behind it is
#: removed, so each one is a dependent the operator has to see first.
_PROFILE_REF_KEYS = ("llm_profile", "default_model", "default_profile")


def _is_ref(value: object, profile_id: str) -> bool:
    return isinstance(value, str) and value.strip() == profile_id


def config_profile_dependents(profile_id: str, config: dict | None) -> list[dict]:
    """Every stored reference to ``profile_id``, read from swarm_config alone.

    The backend is the source of truth here — the SPA must not re-derive this
    (see ``providerUsage.ts`` for the shape the client consumes).
    """
    pid = str(profile_id or "").strip()
    cfg = config if isinstance(config, dict) else {}
    rows: list[dict] = []
    if not pid:
        return rows
    if routing.stored_default_profile(cfg) == pid:
        rows.append(
            {
                "kind": "default",
                "ref": routing.SETTINGS_DEFAULT_KEY,
                "label": "The stored default chat model",
            }
        )
    for task_class, named in sorted(routing.stored_task_map(cfg).items()):
        if named == pid:
            rows.append(
                {
                    "kind": "task_class",
                    "ref": task_class,
                    "label": f"Task class {task_class}",
                }
            )
    blueprints = cfg.get("blueprints")
    if isinstance(blueprints, dict):
        for blueprint_id, spec in blueprints.items():
            if not isinstance(spec, dict):
                continue
            hit = next((key for key in _PROFILE_REF_KEYS if _is_ref(spec.get(key), pid)), None)
            if hit is None:
                continue
            rows.append(
                {
                    "kind": "blueprint",
                    "ref": str(blueprint_id),
                    "label": str(spec.get("name") or blueprint_id),
                }
            )
    hit = next((key for key in _PROFILE_REF_KEYS if _is_ref(cfg.get(key), pid)), None)
    if hit is not None:
        rows.append(
            {
                "kind": "installation",
                "ref": hit,
                "label": "The installation-wide model pin",
            }
        )
    return rows


def library_profile_dependents(profile_id: str) -> list[dict]:
    """Custom seats in the blueprint library that name ``profile_id``."""
    from swarm.views.blueprint_library_views import get_user_blueprint_library

    pid = str(profile_id or "").strip()
    if not pid:
        return []
    rows: list[dict] = []
    try:
        library = get_user_blueprint_library() or {}
    except Exception:
        logger.debug("llm profiles could not read the blueprint library", exc_info=True)
        return []
    seats = library.get("custom")
    if not isinstance(seats, list):
        return rows
    for seat in seats:
        if not isinstance(seat, dict):
            continue
        if not any(_is_ref(seat.get(key), pid) for key in _PROFILE_REF_KEYS):
            continue
        seat_id = str(seat.get("id") or "").strip()
        rows.append(
            {
                "kind": "seat",
                "ref": seat_id,
                "label": str(seat.get("name") or seat_id),
            }
        )
    return rows


def profile_dependents(profile_id: str, config: dict | None = None) -> list[dict]:
    """Config references + library seats that would dangle on delete."""
    cfg = config if isinstance(config, dict) else routing.load_swarm_config()
    return config_profile_dependents(profile_id, cfg) + library_profile_dependents(profile_id)


def _payload(config=None) -> dict:
    """Public payload with the per-row dependent stamp Settings needs.

    A row is ``removable`` only when its id is a stored profile record: the
    catalog also lists each profile's *model id* as its own row, and there is
    no record behind that one to delete.
    """
    cfg = config if isinstance(config, dict) else routing.load_swarm_config()
    payload = routing.settings_public_payload(cfg)
    stored = {name for name, _spec in routing.iter_llm_profiles(cfg)}
    # #1817 — both halves get the stamp, because both name stored records. The
    # disabled half is exactly where a Remove would 404 if it were skipped: those
    # ids are not in the pickable catalog, so nothing else would mark them.
    for key in ("profiles", "disabled_profiles", "hidden_models"):
        for row in payload.get(key) or []:
            if not isinstance(row, dict):
                continue
            pid = str(row.get("id") or "")
            is_record = pid in stored
            row["removable"] = is_record
            if not is_record:
                continue
            dependents = profile_dependents(pid, cfg)
            if dependents:
                row["dependents"] = dependents
    return payload


def _truthy(raw) -> bool:
    if isinstance(raw, str):
        return raw.strip().lower() in {"1", "true", "yes", "on"}
    return bool(raw)


def _spec_model_type(spec: dict) -> str:
    """The model type an upsert payload is asking for."""
    raw = spec.get(routing.MODEL_TYPE_KEY)
    if raw is None or not str(raw).strip():
        for legacy in routing._LEGACY_MODEL_TYPE_KEYS:
            if str(spec.get(legacy) or "").strip():
                raw = spec.get(legacy)
                break
    return model_type_for_provider(spec.get("provider"), raw)


def _categorizer_refusal(profile, what: str) -> dict | None:
    """400 body when ``profile`` is a System1 categorizer, else ``None``."""
    if not isinstance(profile, dict):
        return None
    if not is_categorizer_model_type(model_type_for_profile(profile)):
        return None
    return {
        "error": (
            f"{what} resolves to a System1 categorizer "
            f"(model_type={MODEL_TYPE_CATEGORIZER!r}). Categorizers gate seats; "
            "they cannot serve chat or a chat task class."
        ),
        "code": "categorizer_not_chat",
    }


def _upsert_named_profile(body: dict):
    from swarm.core.config_ownership import ConfigOwnershipError

    nested = body.get("profile") if isinstance(body.get("profile"), dict) else None
    src = nested if nested is not None else body
    profile_id = str(src.get("id") or src.get("name") or body.get("id") or "").strip()
    skip = {
        "id",
        "name",
        "object",
        "set_default",
        "default_llm_profile",
        "override_per_task",
        "task_llm_profiles",
        "profile",
    }
    spec = {key: value for key, value in src.items() if key not in skip}
    # #1828 — a client may name the environment variable a profile should read
    # its credential from, instead of hand-writing the `${NAME}` placeholder.
    env_name = str(spec.pop(API_KEY_ENV_FIELD, "") or "").strip()
    if env_name:
        from swarm.core.config_ownership import ConfigOwnershipError
        from swarm.core.llm_profile_credentials import credential_env_name

        # Refuse a name that is not one, rather than storing `${not a name}` and
        # reporting the profile as configured. A credential that silently reads
        # from nowhere is worse than a rejected save.
        if credential_env_name(env_name) != env_name:
            raise ConfigOwnershipError(
                f"{API_KEY_ENV_FIELD} must be an environment variable name "
                "(uppercase letters, digits and underscores).",
                status=400,
                code="bad_credential_env",
            )
        spec.setdefault("api_key", "${" + env_name + "}")
    set_default = _truthy(src.get("set_default") if "set_default" in src else body.get("set_default"))
    if str(body.get("default_llm_profile") or "").strip() == profile_id:
        set_default = True
    # a System1 categorizer gates a seat; it is not a chat model. Refuse
    # the default before it is written rather than leaving chat unroutable.
    if set_default and is_categorizer_model_type(_spec_model_type(spec)):
        raise ConfigOwnershipError(
            f"{profile_id!r} is a System1 categorizer "
            f"(model_type={MODEL_TYPE_CATEGORIZER!r}) and cannot be the default "
            "chat model. Pick a chat LLM profile instead.",
            status=400,
            code="categorizer_not_default",
        )
    return routing.persist_named_llm_profile(
        profile_id=profile_id,
        spec=spec,
        set_default=set_default,
    )


def _ownership_error_response(exc):
    from swarm.core.config_ownership import ConfigOwnershipError

    if isinstance(exc, ConfigOwnershipError):
        return Response({"error": str(exc), "code": exc.code}, status=exc.status)
    if isinstance(exc, OSError):
        logger.exception("Failed to persist LLM profile")
        return Response(
            {"error": f"failed to persist: {exc}"},
            status=status.HTTP_500_INTERNAL_SERVER_ERROR,
        )
    raise exc


class LlmProfilesView(APIView):
    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_llm_profiles_get",
        summary="List configured LLM profiles and the effective default / task map",
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, _request, *_args, **_kwargs):
        try:
            return Response(_payload())
        except Exception:
            logger.exception("Failed to load LLM profile settings")
            return Response(
                {
                    "object": "llm_profiles",
                    "profiles": [],
                    "disabled_profiles": [],
                    "hidden_models": [],
                    "default_llm_profile": routing.BUILTIN_FALLBACK,
                    "default_is_auto": True,
                    "override_per_task": False,
                    "task_llm_profiles": {},
                    "auto_picks": {},
                    "warnings": ["Failed to load LLM profiles; using default."],
                    "routes": {},
                    "task_classes": list(routing.TASK_CLASSES),
                    "model_types": list(MODEL_TYPES),
                    "list_models_source": "stub",
                    "cli_model_lists": [],
                },
                status=status.HTTP_200_OK,
            )

    @extend_schema(
        operation_id="v1_llm_profiles_post",
        summary="Create or replace a named LLM profile (model + optional base URL)",
        request=inline_serializer(
            name="LlmProfilesUpsertRequest",
            fields={
                "id": serializers.CharField(),
                "model": serializers.CharField(),
                "base_url": serializers.CharField(required=False, allow_blank=True),
                "provider": serializers.CharField(required=False, allow_blank=True),
                "model_type": serializers.CharField(required=False, allow_blank=True),
                "api_key_env": serializers.CharField(required=False, allow_blank=True),
                "api_key": serializers.CharField(required=False, allow_blank=True),
                "set_default": serializers.BooleanField(required=False),
                # #1817 — the connection fields. Omit any of them to keep what is
                # stored: the record is replaced wholesale, and an operator who
                # never opened the Advanced disclosure must not switch their
                # connection off by leaving it alone.
                "enabled": serializers.BooleanField(required=False),
                "model_ids": serializers.ListField(
                    child=serializers.CharField(), required=False
                ),
                # #1833 — the per-model axis of the same lifecycle: withdraw one
                # model from every picker, and declare what a model can do. Both
                # are operator-authored; nothing here is inferred from a provider
                # brand or a substring of a model id.
                "hidden_model_ids": serializers.ListField(
                    child=serializers.CharField(), required=False
                ),
                "model_capabilities": serializers.DictField(required=False),
                "prefix_id": serializers.CharField(required=False, allow_blank=True),
            },
        ),
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT, 409: OpenApiTypes.OBJECT},
    )
    def post(self, request, *_args, **_kwargs):
        body = request.data if isinstance(request.data, dict) else {}
        try:
            cfg, path = _upsert_named_profile(body)
        except Exception as exc:
            return _ownership_error_response(exc)
        payload = _payload(cfg)
        payload["persisted_to"] = str(path)
        return Response(payload)

    def put(self, request, *_args, **_kwargs):
        return self.post(request, *_args, **_kwargs)

    @extend_schema(
        operation_id="v1_llm_profiles_patch",
        summary="Persist default LLM profile and optional per-task override",
        request=inline_serializer(
            name="LlmProfilesPatchRequest",
            fields={
                "default_llm_profile": serializers.CharField(required=False, allow_blank=True),
                "override_per_task": serializers.BooleanField(required=False),
                "task_llm_profiles": serializers.DictField(required=False),
            },
        ),
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT},
    )
    def patch(self, request, *_args, **_kwargs):
        body = request.data if isinstance(request.data, dict) else {}
        if not any(
            key in body
            for key in ("default_llm_profile", "override_per_task", "task_llm_profiles")
        ):
            return Response(
                {
                    "error": (
                        "Provide at least one of default_llm_profile, "
                        "override_per_task, task_llm_profiles."
                    )
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        if "default_llm_profile" in body:
            raw_default = body.get("default_llm_profile")
            default = "" if raw_default is None else str(raw_default)
        else:
            default = None

        override = body.get("override_per_task") if "override_per_task" in body else None
        if override is not None:
            if isinstance(override, str):
                override = override.strip().lower() in {"1", "true", "yes", "on"}
            else:
                override = bool(override)

        task_map = body.get("task_llm_profiles") if "task_llm_profiles" in body else None
        if task_map is not None and not isinstance(task_map, dict):
            return Response(
                {"error": "task_llm_profiles must be an object of task class → model id."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # a System1 categorizer gates a seat. Neither the chat default nor
        # a chat task class may point at one — refuse the write so a gate can
        # never become the model a user's turn is routed to.
        if default:
            refusal = _categorizer_refusal(
                routing.get_profile_dict(default, routing.load_swarm_config()),
                f"default_llm_profile {default!r}",
            )
            if refusal is not None:
                return Response(refusal, status=status.HTTP_400_BAD_REQUEST)
        for cls, name in (task_map or {}).items():
            if not str(name or "").strip():
                continue
            refusal = _categorizer_refusal(
                routing.get_profile_dict(str(name), routing.load_swarm_config()),
                f"task profile {name!r} for {cls}",
            )
            if refusal is not None:
                return Response(refusal, status=status.HTTP_400_BAD_REQUEST)

        try:
            cfg, path = routing.persist_llm_settings(
                default_llm_profile=default,
                override_per_task=override,
                task_llm_profiles=task_map,
            )
        except Exception as exc:
            from swarm.core.config_ownership import ConfigOwnershipError

            if isinstance(exc, ConfigOwnershipError):
                return Response(
                    {"error": str(exc), "code": exc.code},
                    status=exc.status,
                )
            if isinstance(exc, OSError):
                logger.exception("Failed to persist LLM profile settings")
                return Response(
                    {"error": f"failed to persist: {exc}"},
                    status=status.HTTP_500_INTERNAL_SERVER_ERROR,
                )
            raise

        payload = _payload(cfg)
        payload["persisted_to"] = str(path)
        return Response(payload)

    @extend_schema(
        operation_id="v1_llm_profiles_delete",
        summary="Remove one named LLM profile record",
        responses={
            200: OpenApiTypes.OBJECT,
            404: OpenApiTypes.OBJECT,
            409: OpenApiTypes.OBJECT,
        },
    )
    def delete(self, _request, profile_id: str, *_args, **_kwargs):
        """DELETE /v1/llm-profiles/<id>/ — remove the record, or refuse with the list.

        Two guards, and they are not the same guard. *Consent* is the client's
        confirm dialog; this is *correctness* — a profile that something still
        names must not vanish, because the id would dangle at dispatch time.

        ``settings`` is never silently repaired: if the operator wants the
        default or a task class repointed, that is a PATCH they own, made in
        the same breath as the delete they asked for.
        """
        pid = str(profile_id or "").strip()
        cfg = routing.load_swarm_config()
        dependents = profile_dependents(pid, cfg)
        if dependents:
            return Response(
                {
                    "error": (
                        f"LLM profile {pid!r} is still referenced by "
                        f"{len(dependents)} configuration "
                        f"{'entry' if len(dependents) == 1 else 'entries'}. "
                        "Repoint or remove them first — nothing was deleted."
                    ),
                    "code": "profile_in_use",
                    "profile": pid,
                    "dependents": dependents,
                },
                status=status.HTTP_409_CONFLICT,
            )
        try:
            deleted, path, _cfg = routing.delete_named_llm_profile(profile_id=pid)
        except Exception as exc:
            return _ownership_error_response(exc)
        return Response({"id": deleted, "deleted": True, "persisted_to": str(path)})


class LlmProfilesTestView(APIView):
    """POST /v1/llm-profiles/test — live provider probe of a connection.

    Two ways to ask, one probe:

    * an unsaved connection — ``base_url`` + ``api_key_env`` + optional
      ``model``, for the verify-before-save affordance on the add/edit form.
      **This path writes nothing at all.** A connection that does not exist yet
      must not acquire a record because somebody pressed Test.
    * a *stored* connection — ``profile_id`` alone, for the Test control on a row
      that already exists. The endpoint reads the stored record's base URL,
      credential reference and model and probes those, so the row's button and
      the form's button run identical code against identical inputs. **This path
      persists the verdict** onto that record, as four non-secret fields, so the
      answer survives a reload.

    The stored path is therefore a write endpoint. It is deliberately narrow:
    same permission class as every other profile route, only reachable with the
    record's own id, and refused outright when the record does not exist. A write
    that fails does not lose the measurement — the probe result is returned
    either way, with ``health_persisted`` saying whether it will still be there
    after a reload.

    A failed probe is reported, never enforced: nothing here refuses a save.
    """

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_llm_profiles_test",
        summary="Test an LLM provider key and optionally list models",
        request=inline_serializer(
            name="LlmProfilesTestRequest",
            fields={
                "profile_id": serializers.CharField(
                    required=False, allow_blank=True
                ),
                "base_url": serializers.CharField(required=False, allow_blank=True),
                "api_key_env": serializers.CharField(required=False, allow_blank=True),
                "api_key_ref": serializers.CharField(required=False, allow_blank=True),
                "model": serializers.CharField(required=False, allow_blank=True),
                "action": serializers.CharField(required=False, allow_blank=True),
            },
        ),
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT, 404: OpenApiTypes.OBJECT},
    )
    def post(self, request, *_args, **_kwargs):
        from swarm.core.config_ownership import ConfigOwnershipError
        from swarm.core.llm_profile_probe import (
            ACTION_TEST,
            configuration_fingerprint,
            probe_llm_profile,
        )

        body = request.data if isinstance(request.data, dict) else {}
        base_url = body.get("base_url")
        api_key_env = body.get("api_key_env")
        api_key_ref = body.get("api_key_ref")
        model = body.get("model")
        action = str(body.get("action") or ACTION_TEST).strip().lower() or ACTION_TEST
        stored_id = str(body.get("profile_id") or "").strip()
        # What was probed, captured *before* the probe runs. Passing this to the
        # writer rather than letting it recompute is what stops a slow answer
        # being filed against a configuration the operator has since edited.
        measured_fingerprint = ""
        if stored_id and not str(base_url or "").strip():
            # Probe what is stored, not what a client remembers. The reference is
            # resolved from the record and only ever travels as a *name*.
            stored = routing.get_profile_dict(stored_id, routing.load_swarm_config())
            if stored is None:
                return Response(
                    {
                        "object": "llm_profile_probe",
                        "ok": False,
                        "latency_ms": 0,
                        "error_class": "invalid",
                        "hint": "No such LLM profile.",
                        "state": "error",
                        "broken": True,
                        "checked_at": int(time.time() * 1000),
                        "error": f"LLM profile {stored_id!r} is not configured.",
                        "code": "unknown_profile",
                    },
                    status=status.HTTP_404_NOT_FOUND,
                )
            measured_fingerprint = configuration_fingerprint(stored)
            base_url = stored.get("base_url") or ""
            presence = credentials.credential_presence(stored)
            saved_env = (presence.get("api_key_env") or "").strip()
            allowed_saved_envs = {saved_env} if saved_env and not api_key_env else None
            api_key_env = api_key_env or saved_env
            api_key_ref = stored.get("api_key") or ""
            model = model or connection_policy.upstream_model(stored) or None
        else:
            allowed_saved_envs = None
        try:
            result = probe_llm_profile(
                base_url=base_url,
                api_key_env=api_key_env,
                api_key_ref=api_key_ref,
                model=model,
                action=action,
                allowed_saved_envs=allowed_saved_envs,
            )
        except ConfigOwnershipError as exc:
            return Response(
                {
                    "object": "llm_profile_probe",
                    "ok": False,
                    "latency_ms": 0,
                    "error_class": "invalid",
                    "hint": str(exc),
                    "state": "error",
                    "broken": True,
                    "checked_at": int(time.time() * 1000),
                    "error": str(exc),
                    "code": exc.code,
                    "health_persisted": False,
                },
                status=exc.status,
            )
        result["health_persisted"] = False
        # Only a *health* check of a stored connection leaves a verdict. Listing a
        # provider's models is a form-filling step, and recording it as "this
        # connection is healthy" would let a dropdown opening assert health.
        if measured_fingerprint and action == ACTION_TEST:
            try:
                result["health_persisted"] = routing.persist_probe_verdict(
                    profile_id=stored_id,
                    result=result,
                    expected_fingerprint=measured_fingerprint,
                )
            except Exception:
                # The operator asked a question and it has been answered. A
                # config file that refuses the write must not turn that into a
                # 500 and lose the measurement.
                logger.exception("Failed to persist the probe verdict for %s", stored_id)
        return Response(result)

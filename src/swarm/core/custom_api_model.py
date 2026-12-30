"""Bind an explicit upstream model to one configured API connection per turn.

A model slug is never a profile identifier. Discovery is advisory, but a
connection's declared allowlist and the owner's Company policy remain binding.
"""
from copy import deepcopy
from dataclasses import dataclass
from urllib.parse import urlsplit

from swarm.core.company_model_policy import evaluate_model_policy, normalize_model_id
from swarm.core.grok_route_policy import known_grok_route
from swarm.core.config_loader import get_resolved_llm_profile, raw_llm_profile
from swarm.core.llm_connection_policy import ConnectionPolicyError, connection_enabled, normalize_allowlist
from swarm.core.llm_provider import is_openai_chat_provider, model_type_for_provider
from swarm.middleware import is_shared_preview_user


class CustomApiModelError(ValueError):
    """An exact-model request cannot safely execute."""


@dataclass(frozen=True)
class CustomApiModel:
    profile_id: str
    model_id: str


def validate_company_scope(user, seat_id: str, model_id: str) -> None:
    from swarm.core.org_policy import select_company
    from swarm.models.company import Company
    from swarm.views.blueprint_library_views import get_user_blueprint_library

    try:
        # Unlike the advisory catalog, an unreadable policy store must not
        # be interpreted as no policy. Evaluate actual rows before dispatch.
        rows = [{"id": str(row.pk), "slug": row.slug, "model_policy": row.model_policy,
                 "created_by": row.created_by.get_username() if row.created_by else ""}
                for row in Company.objects.select_related("created_by").all()]
        configured = get_user_blueprint_library(strict=True).get("custom", [])
        if isinstance(configured, dict):
            configured = list(configured.values())
        if not isinstance(configured, list) or any(not isinstance(entry, dict) for entry in configured):
            raise CustomApiModelError("The bot's Company policy assignment could not be verified.")
        matches = [entry for entry in configured if str(entry.get("id") or "") == seat_id]
        if len(matches) > 1:
            raise CustomApiModelError("The bot's Company policy assignment is ambiguous.")
        entry = matches[0] if matches else {}
        company_id = entry.get("company_id") or entry.get("company")
        if company_id:
            company = next((row for row in rows if str(company_id) in
                            (str(row.get("id")), str(row.get("slug")))), None)
            if company is None:
                raise CustomApiModelError("The bot's Company model policy could not be found.")
        else:
            company = select_company(f"user:{user.get_username()}", rows)
            if rows and company is None:
                raise CustomApiModelError("Choose a Company before using a custom model.")
        if company and not evaluate_model_policy(company.get("model_policy"), model_id).allowed:
            raise CustomApiModelError("Company policy does not permit this exact model.")
    except CustomApiModelError:
        raise
    except Exception as exc:
        raise CustomApiModelError("Company model policy could not be validated.") from exc


def bind_custom_api_model(bp, seat_id: str, recipe_id: str, params: dict, user) -> CustomApiModel | None:
    if "custom_model_id" not in params:
        return None
    if not all(getattr(user, key, False) for key in ("is_authenticated", "is_active", "is_staff")) or is_shared_preview_user(user):
        raise CustomApiModelError("Custom model selection requires an authenticated operator.")
    from swarm.views.utils import _seat_accepts_api_model_default
    from swarm.core.chat_jobs import cli_route_for_seat
    if (bp is None or not _seat_accepts_api_model_default(bp, recipe_id)
            or cli_route_for_seat(seat_id, params)
            or str(getattr(type(bp), "kind", "")) == "team"
            or any(params.get(key) for key in ("remote", "remote_id", "name", "team", "scale_out", "inference_list"))):
        raise CustomApiModelError("Choose a single API connection to use a custom model.")
    profile_id = params.get("model")
    if not isinstance(profile_id, str) or not profile_id or params.get("llm_profile", profile_id) != profile_id:
        raise CustomApiModelError("Choose the configured API connection first.")
    raw_id = params["custom_model_id"]
    try:
        model_id = normalize_model_id(raw_id)
    except ValueError as exc:
        raise CustomApiModelError("Enter a valid exact model ID, not credentials.") from exc
    if not model_id or model_id != raw_id or not model_id.isprintable() or any(c.isspace() for c in model_id) or "${" in model_id:
        raise CustomApiModelError("Enter a valid exact model ID without whitespace or placeholders.")
    cfg = bp._config
    raw = raw_llm_profile(cfg, profile_id)
    if not raw or not connection_enabled(raw):
        raise CustomApiModelError("The selected API connection is unavailable. [Manage providers](settings:providers)")
    resolved = get_resolved_llm_profile(cfg, profile_id, allow_missing=False)
    provider = str((resolved or {}).get("provider") or "")
    url = str((resolved or {}).get("base_url") or "")
    try:
        endpoint = urlsplit(url)
    except ValueError as exc:
        raise CustomApiModelError("The selected connection has an invalid endpoint.") from exc
    if not resolved or not is_openai_chat_provider(provider) or model_type_for_provider(provider, raw.get("model_type")) != "chat" or endpoint.scheme not in ("http", "https") or not endpoint.hostname:
        raise CustomApiModelError("The selected connection does not support an exact chat model ID.")
    if known_grok_route(model_id, provider, url):
        raise CustomApiModelError("Grok/xAI model routing is disabled.")
    try:
        allowed = normalize_allowlist(raw.get("model_ids"))
    except ConnectionPolicyError as exc:
        raise CustomApiModelError("The selected connection's model allowlist is invalid.") from exc
    if allowed and model_id not in allowed:
        raise CustomApiModelError("This exact model ID is not allowed by the selected connection.")
    validate_company_scope(user, seat_id, model_id)
    per_turn = deepcopy(cfg)
    llm = per_turn["llm"]
    if isinstance(llm.get(profile_id), dict) and llm[profile_id]:
        entry = llm[profile_id]
    else:
        entry = llm["profiles"][profile_id]
    entry["model"] = model_id
    actual = get_resolved_llm_profile(per_turn, profile_id, allow_missing=False)
    if not actual or actual.get("model") != model_id or any(
        actual.get(key) != resolved.get(key) for key in ("provider", "base_url", "api_key")
    ):
        raise CustomApiModelError("The exact model cannot be bound without changing its connection.")
    bp._config = per_turn
    bp.llm_profile_name = profile_id
    return CustomApiModel(profile_id, model_id)

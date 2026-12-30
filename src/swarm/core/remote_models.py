"""Native model choices are scoped to a configured connection, independent of chat IDs."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from swarm.core.remotes import RemoteSpec


def model_ids(body: Any) -> list[str]:
    rows = body.get("data", body.get("models")) if isinstance(body, dict) else body
    if not isinstance(rows, list):
        return []
    result: dict[str, None] = {}
    for row in rows:
        value = row.get("id") if isinstance(row, dict) else row
        if isinstance(value, str) and value and value.isprintable() and value == value.strip() and len(value) <= 256:
            result[value] = None
    return list(result)


def available_models(spec: RemoteSpec, timeout: float) -> list[str]:
    """Read fresh native IDs. Never substitute a display label or another provider."""
    from swarm.core import remotes as r

    timeout = min(8.0, timeout)
    if spec.kind == "hermes":
        response = r.http_json(
            "GET", f"{spec.base_url}/v1/models", headers=r._auth_headers(spec), timeout=timeout
        )
    elif spec.kind == "openwebui":
        from swarm.core.openwebui_remote import _get_json

        response = _get_json(spec, "/api/models", timeout)
        if response.status == 404:
            response = _get_json(spec, "/api/v1/models", timeout)
    else:
        return []
    if response.status not in r._UP:
        return []
    ids = model_ids(response.body)
    if spec.allowed_models is not None:
        return [mid for mid in ids if mid in spec.allowed_models]
    return ids


def model_error(spec: RemoteSpec, model: str, session: str | None, timeout: float) -> str:
    if not session:
        return "Select a session before choosing a model."
    if not isinstance(model, str) or model not in available_models(spec, timeout):
        return "Selected model is unavailable on this remote. Refresh models and select again."
    return ""



def model_operation(spec, action, timeout, *, target, session_id, resume_id, remote_model, model_view):
    """Validate an override or handle a catalog operation before adapter dispatch."""
    from swarm.core.remotes import OperateResult

    rid, rkind = spec.id, spec.kind or spec.id
    if action in {"bot-models", "set-bot-model"}:
        if rkind != "omb":
            return OperateResult(rid, action, False, "Bot models require OpenMausBot.")
        from swarm.remotes.omb_models import operate_bot_model

        return operate_bot_model(
            spec, action, timeout, bot_id=target, model=remote_model, view=model_view,
        )
    if action == "models":
        choices = available_models(spec, timeout)
        return OperateResult(
            remote=rid, op=action, ok=bool(choices),
            detail="Models listed" if choices else "No selectable models available.",
            data={"models": choices, "required": spec.allowed_models is not None},
        )
    if remote_model != "" and (
        action != "send" or rkind not in {"hermes", "openwebui"}
        or not session_id or session_id != resume_id or target not in ("", session_id, rid)
    ):
        return OperateResult(
            remote=rid, op=action, ok=False,
            detail="Model selection requires a matching remote session.", gap="remote_model_scope",
        )
    return None

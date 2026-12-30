"""Explicit model management for one OpenMausBot agent, never a provider switch."""

from __future__ import annotations

import hashlib
import json
import re

from swarm.core import remotes as r
from swarm.core.remote_impls.omb import _omb_bots_from
from swarm.core.remote_models import model_ids


def operate_bot_model(spec, op, timeout, *, bot_id, model, view):
    if op != "set-bot-model" or not spec.exclusive_bot_models:
        return _operate(spec, op, timeout, bot_id=bot_id, model=model, view=view)

    # Serialize read / compare / patch / readback across workers sharing the store.
    # The same native bot may be exposed by multiple named aliases.
    from filelock import FileLock, Timeout
    from swarm.core.chat_store import store_dir

    identity = json.dumps([spec.base_url.rstrip("/"), bot_id]).encode()
    key = hashlib.sha256(identity).hexdigest()
    directory = store_dir() / ".bot-model-locks"
    try:
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        with FileLock(directory / f"{key}.lock", timeout=0):
            return _operate(spec, op, timeout, bot_id=bot_id, model=model, view=view)
    except (Timeout, OSError):
        return r.OperateResult(
            spec.id, op, False, "Bot model is busy. Refresh before applying.", gap="omb_model_unverified",
        )


def _operate(spec, op, timeout, *, bot_id, model, view):
    def result(ok, detail, **extra):
        return r.OperateResult(
            spec.id, op, ok, detail, data={"bot_id": bot_id, **extra},
            gap="" if ok else "omb_model_unverified",
        )

    if not re.fullmatch(r"[\w-]{1,120}", bot_id, re.ASCII):
        return result(False, "Select a bot.")
    headers = r._auth_headers(spec)

    def request(method, path, body=None):
        res = r.http_json(method, spec.base_url + path, headers=headers, body=body, timeout=min(6.0, timeout))
        return res.body if res.status == 200 and isinstance(res.body, dict) else {}

    def read_bot():
        rows = _omb_bots_from(request("GET", "/api/bots?messages=0"))
        matches = [b for b in rows if isinstance(b, dict) and b.get("id") == bot_id]
        return matches[0] if len(matches) == 1 else {}

    bot = read_bot()
    current = bot.get("modelSelection")
    if not isinstance(current, dict) or not all(
        isinstance(current.get(key), str) and current[key] for key in ("instanceId", "model")
    ):
        return result(False, "Open the bot in OpenMausBot to configure its provider.")
    # The bot-wide change must be reviewed against the same provider and selection.
    fingerprint = hashlib.sha256(json.dumps([spec.id, bot_id, current], sort_keys=True).encode()).hexdigest()
    instances = request("GET", "/api/instances").get("instances") or []
    matches = [row for row in instances if isinstance(row, dict) and row.get("instanceId") == current["instanceId"]]
    if len(matches) != 1 or (matches[0].get("snapshot") or {}).get("state") != "available":
        return result(False, "The selected bot’s provider is unavailable.")
    offered = matches[0].get("models") or {}
    if not isinstance(offered, dict) or not isinstance(offered.get("options", []), list):
        return result(False, "Cannot verify this provider's models.")
    models = model_ids([offered.get("default"), *offered.get("options", [])])
    if spec.allowed_models is not None:
        models = [mid for mid in models if mid in spec.allowed_models]
    if not models:
        return result(False, "This bot has no available models.")
    if op == "bot-models":
        return result(True, "Models loaded.", models=models, current=current["model"], view=fingerprint,
                      editable=spec.exclusive_bot_models)
    # Native PATCH has no precondition support. Only offer edits on a dedicated bot host.
    if not spec.exclusive_bot_models:
        return result(False, "Use OpenMausBot to change models on a shared connection.")
    if op != "set-bot-model" or view != fingerprint or model not in models or bot.get("busy"):
        return result(False, "Bot busy or selection changed. Refresh before applying.")
    if current["model"] != model:
        latest = read_bot()
        if latest.get("busy") or latest.get("modelSelection") != current:
            return result(False, "Bot changed. Refresh before applying.")
        desired = {key: value for key, value in current.items() if key in {"instanceId", "effort"}}
        desired["model"] = model
        request("PATCH", f"/api/bots/{bot_id}", {"modelSelection": desired, "requireAvailableModel": True})
        if read_bot().get("modelSelection") != desired:
            return result(False, "Model change unconfirmed. Refresh before retrying.")
    return result(True, "Bot model confirmed.", current=model)

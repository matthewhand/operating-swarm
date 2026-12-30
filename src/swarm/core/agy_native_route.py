"""Exact named AGY receipt and runtime identity checks; no inference."""
from __future__ import annotations
import hashlib
import re
from pathlib import Path

from swarm.core import chat_store

NAMED_AGY = {"agy_agent", "agy"}


def store_fingerprint(store):
    return hashlib.sha256(str(Path(store).expanduser().resolve()).encode()).hexdigest() if store else ""


def owned_chat(user_key, agent, cid, *, lock=False):
    from swarm.core.chat_db import user_from_key
    from swarm.models import ChatConversation
    user = user_from_key(user_key)
    if user is None or not user.is_active or not cid or agent not in NAMED_AGY:
        return None
    rows = ChatConversation.objects.filter(
        student=user, agent_id=agent, conversation_id=cid, trashed_at=None, purged_at=None,
    )
    return (rows.select_for_update() if lock else rows).first()


def stamp_binding(user_key, agent, cid, sid, store, model=None):
    from django.db import transaction
    from swarm.core.cli_session_stores import agy_selected_history
    if agent not in NAMED_AGY or not sid or not store:
        return False
    try:
        agy_selected_history(store, sid)
    except (OSError, ValueError):
        return False
    record = chat_store.load(user_key, agent, conversation_id=cid, allow_shared_webhook=False)
    if not record or record.get("conversation_id") != cid or chat_store.normalize_cli_sessions(record.get("cli_sessions")) != {"agy": sid}:
        return False
    with transaction.atomic():
        chat = owned_chat(user_key, agent, cid, lock=True)
        if chat is None:
            return False
        bag = dict(chat.context_meta or {})
        previous = bag.get("agy_native_binding", {})
        fingerprint = store_fingerprint(store)
        if not model and (previous.get("session_id"), previous.get("store")) == (sid, fingerprint):
            model = previous.get("last_model")
        bag["agy_native_binding"] = {"provider": "agy", "session_id": sid, "store": fingerprint}
        if model:
            bag["agy_native_binding"]["last_model"] = model
        chat.context_meta = bag
        chat.save(update_fields=["context_meta"])
    return True


def verified_binding(user_key, agent, cid, sid, store, *, first_turn=False):
    """A historical route requires exact recorded owner, native ID and store."""
    chat = owned_chat(user_key, agent, cid)
    if chat is None:
        return False
    if not sid:
        return first_turn and not chat.cli_session_id and not (chat.context_meta or {}).get("agy_native_binding") and chat.chat_messages.count() <= 1
    from swarm.core.cli_session_stores import agy_selected_history
    receipt = (chat.context_meta or {}).get("agy_native_binding", {})
    if (chat.cli_session_id and chat.cli_session_id != sid) or (
        receipt.get("provider"), receipt.get("session_id"), receipt.get("store")
    ) != ("agy", sid, store_fingerprint(store)):
        return False
    try:
        agy_selected_history(store, sid)
    except (OSError, ValueError):
        return False
    return True


def route_receipt(user_key, agent, cid):
    from swarm.core.cli_session_hop import approved_cli_route
    if owned_chat(user_key, agent, cid) is None:
        return None
    route = approved_cli_route(user_key, agent, cid)
    if not route:
        return None
    return {k: route[k] for k in ("id", "target", "model") if k in route}


def execution_identity(adapter, store, requested_model):
    """Only direct local AGY raw invocation, exact selected model and native store."""
    from swarm.blueprints.common.cli_fusion_support import _configured_cli_model
    from swarm.core.cli_catalog import which_cli
    cfg = adapter.config
    cmd = list(cfg.cmd or [])
    if (adapter.name != "agy" or cfg.remote or not cmd or Path(cmd[0]).name.lower() not in {"agy", "agy.exe"}):
        return False
    resolved = which_cli(cmd[0])
    if not resolved or Path(resolved).resolve().name.lower() not in {"agy", "agy.exe"}:
        return False
    if any(k in cfg.env for k in ("HOME", "PATH", "AGY_HOME", "AGY_CONFIG_DIR", "GEMINI_HOME")):
        # Alternate homes might make a valid listing resume a different store.
        return False
    if store_fingerprint(store) != store_fingerprint(Path.home()/".gemini/antigravity-cli/conversations"):
        return False
    selectors = [part.split("=",1)[0] for part in cmd[1:]]
    if selectors.count("--model") > 1 or any(part in {"--conversation", "--resume", "--continue", "--session-id", "--fork-session"}
                                              for part in selectors):
        return False
    if getattr(cfg, "resume_argv", None) not in (None, ["--conversation", "{session_id}"]):
        return False
    if getattr(cfg, "resume_insert", None) not in (None, 1):
        return False
    configured_model = _configured_cli_model("agy", cmd)
    if requested_model and configured_model != requested_model:
        return False
    if configured_model and re.search(r"(?:^|[/_.-])(?:grok|xai|x-ai)(?:$|[/_.-])", configured_model, re.I):
        return False
    return True

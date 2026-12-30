"""Owner-checked native history shared by HTTP restore and the first socket turn."""

from contextvars import ContextVar
from datetime import UTC, datetime

# Only the authenticated composer commit carries this task-local route.
# Disconnect and unrelated transcript updates must never mint a binding.
composer_route = ContextVar("native_composer_route", default=None)


class NativeHistoryUnavailable(Exception):
    """A resume must never turn an unreadable history into a new empty session."""


def verified_rows(rows, strict):
    if rows is None and strict:
        raise NativeHistoryUnavailable
    return rows or []


def clear_revision(user, cid):
    """Return the durable clear marker for this owner's remote socket."""
    from swarm.models import ChatConversation

    meta = ChatConversation.objects.filter(
        conversation_id=cid, student=user, agent_id="remote_harness"
    ).values_list("context_meta", flat=True).first()
    return (meta or {}).get("native_history_cleared", False)


def _may_import(chat, user, *, strict):
    # First-page preview can display a configured remote before a local row
    # exists. An actual send requires an owned local binding.
    if chat is None:
        if strict:
            raise NativeHistoryUnavailable
        return True
    if (chat.student_id != user.pk or chat.agent_id != "remote_harness"
            or chat.trashed_at or chat.purged_at):
        if strict:
            raise NativeHistoryUnavailable
        return False
    return not (chat.context_meta or {}).get("native_history_cleared") and not chat.chat_messages.exists()


def check_cached_native_access(user, rail_id, cid):
    """Apply native owner and instance checks before reading a cached transcript."""
    from swarm.core.remotes import kind_of_instance, load_raw_config
    from swarm.middleware import is_shared_preview_user
    from swarm.models import ChatConversation

    if not cid.startswith("remote-"):
        return
    remote = rail_id[7:] if isinstance(rail_id, str) and rail_id.startswith(("remote:", "remote-")) else ""
    metadata = ChatConversation.objects.filter(
        pk=cid, student=user, agent_id="remote_harness",
    ).values_list("context_meta", flat=True).first()
    bound = (metadata or {}).get("native_remote_id") or ""
    config = load_raw_config()[0] or {}
    private_kinds = {"openmuse", "trueforge"}
    known = {*private_kinds, *(config.get("remotes") or {})}
    private = any(
        candidate and kind_of_instance(candidate, config) in private_kinds
        for candidate in (remote, bound)
    ) or any(
        cid.startswith(f"remote-{candidate}-") and kind_of_instance(candidate, config) in private_kinds
        for candidate in known
    )
    if not private:
        return
    if is_shared_preview_user(user):
        raise NativeHistoryUnavailable("private_native")
    if remote and (
        (bound and bound != remote) or
        (cid != f"remote-{remote}" and not cid.startswith(f"remote-{remote}-"))
    ):
        raise NativeHistoryUnavailable("native_instance_mismatch")


def native_session_history(user, agent: str, cid: str, limit: int | None, *, strict=False) -> list[dict]:
    """Reopen the exact native branch on a first-page miss.

    Connecting a socket writes an empty JSON cache even when a chat has only
    native messages. Use the canonical owner and explicit clear state instead.
    """
    from swarm.core.remotes import (
        kind_of_instance,
        is_trueforge_remote,
        load_raw_config,
        normalize_instance_id,
    )
    from swarm.models import ChatConversation

    if not getattr(user, "is_authenticated", False) or not isinstance(agent, str):
        return []
    if not agent.startswith(("remote:", "remote-")) or not isinstance(cid, str):
        return []
    remote_id = agent[len("remote:") :]
    prefix = f"remote-{remote_id}-"
    # Aliases share credentials but would create a second local identity.
    # Only catalog IDs can address an owner-scoped native conversation.
    if not remote_id or remote_id != normalize_instance_id(remote_id):
        return []
    if not cid.startswith(prefix) or not cid[len(prefix) :]:
        return []
    kind = kind_of_instance(remote_id, load_raw_config()[0])
    if is_trueforge_remote(remote_id):
        kind = "trueforge"
    if kind not in {"hermes", "openwebui", "openmuse", "trueforge"} or (kind == "openmuse" and cid[len(prefix):] == "new-task"):
        return []
    from swarm.middleware import is_shared_preview_user
    if kind in {"openmuse", "trueforge"} and is_shared_preview_user(user):
        raise NativeHistoryUnavailable("private_native")

    query = ChatConversation.objects.filter(conversation_id=cid)
    chat = query.first()
    if chat is not None and (chat.context_meta or {}).get("native_remote_id", remote_id) != remote_id:
        if strict:
            raise NativeHistoryUnavailable
        return []
    if not _may_import(chat, user, strict=strict):
        return []

    options = {"strict": True} if strict else {}
    if kind == "hermes":
        from swarm.core.remote_impls.hermes import read_hermes_recent_turns

        native = read_hermes_recent_turns(remote_id, cid[len(prefix) :], timeout=12.0, **options)
    elif kind in {"openmuse", "trueforge"}:
        if kind == "openmuse":
            from swarm.core.remote_impls.openmuse import read_openmuse_recent_turns as read_native
        else:
            from swarm.core.remote_impls.trueforge import read_trueforge_recent_turns as read_native
        from swarm.core.remotes import RemoteError
        try:
            native = read_native(remote_id, cid[len(prefix):], timeout=12.0, strict=True)
        except RemoteError as exc:
            raise NativeHistoryUnavailable(kind) from exc
    else:
        from swarm.core.openwebui_remote import read_openwebui_recent_turns

        native = read_openwebui_recent_turns(remote_id, cid[len(prefix) :], **options)
    # The provider call can outlive a clear, deletion or another local
    # claimant. Re-read even if the initial lookup missed.
    current = query.first()
    if current is not None and (current.context_meta or {}).get("native_remote_id", remote_id) != remote_id:
        if strict:
            raise NativeHistoryUnavailable
        return []
    if (chat is not None and current is None) or not _may_import(current, user, strict=strict):
        if strict and current is None:
            raise NativeHistoryUnavailable
        return []
    if limit:
        native = native[-limit:]
    fallback_ts = datetime.now(UTC).isoformat()
    out: list[dict] = []
    for row in native:
        raw_ts = row.get("ts") or row.get("timestamp") or row.get("created_at")
        ts = str(raw_ts).strip() if raw_ts else fallback_ts
        out.append({**row, "ts": ts, **({"rail_time_unknown": True} if not raw_ts else {})})
    return out


def socket_seat(cid, seat):
    """Map a remote rail spelling to the seat used by the turn dispatcher."""
    if not isinstance(cid, str) or not cid.startswith("remote-") or seat == "remote_harness":
        return seat
    if not seat:
        from swarm.models import ChatConversation

        if ChatConversation.objects.filter(pk=cid, agent_id="remote_harness").exists():
            return "remote_harness"
    elif isinstance(seat, str) and seat.startswith(("remote:", "remote-")):
        if cid.startswith(f"remote-{seat[7:]}-"):
            return "remote_harness"
    return seat


def check_native_binding(cid: str, params: dict, *, user=None) -> tuple[str, str] | None:
    """Accept a reconnect only when its explicit route matches the owned socket."""
    from swarm.core.remotes import (
        kind_of_instance,
        load_raw_config,
        normalize_instance_id,
    )

    remote = params.get("remote") or params.get("name")
    session = params.get("session_id")
    native_kinds = {"hermes", "openwebui", "openmuse", "trueforge"}
    config = load_raw_config()[0] or {}
    catalog = config.get("remotes") or {}
    native_socket = isinstance(cid, str) and any(
        cid.startswith(f"remote-{key}-") and kind_of_instance(key, config) in native_kinds
        for key in {*native_kinds, *catalog}
    )
    if native_socket:
        if (not getattr(user, "is_authenticated", False)
                or not isinstance(remote, str) or not remote
                or kind_of_instance(remote, config) not in native_kinds
                or params.get("op", "send") != "send" or params.get("new_session")):
            raise NativeHistoryUnavailable
        # Some reconnects retain target but drop session_id. Never infer a
        # destination from a display name, a client owner field or the CID.
        if "session_id" not in params:
            session = params.get("target")
        if not session or params.get("session", session) != session:
            raise NativeHistoryUnavailable
    elif (not isinstance(remote, str) or not remote or not session
          or params.get("op", "send") != "send" or params.get("new_session")
          or kind_of_instance(remote, config) not in native_kinds):
        return
    # Named instances can resolve by kind even before registration. Require
    # the same authenticated owner on that path before normalizing parameters.
    if (not getattr(user, "is_authenticated", False)
            or not isinstance(session, str) or not session.strip()
            or remote != normalize_instance_id(remote)
            or params.get("name", remote) != remote
            or params.get("target", session) != session
            or cid != f"remote-{remote}-{session}"):
        raise NativeHistoryUnavailable
    from swarm.middleware import is_shared_preview_user
    if kind_of_instance(remote, config) in {"openmuse", "trueforge"} and is_shared_preview_user(user):
        raise NativeHistoryUnavailable("private_native")
    # Hand the very same explicit route to history lookup and dispatch.
    params["session_id"] = session
    params["remote"] = remote
    params.setdefault("name", remote)
    params.setdefault("op", "send")
    params.setdefault("target", session)
    return cid, remote


def first_turn_history(user, cid: str, params: dict) -> list[dict]:
    """Seed a new local transcript only for an exact, explicitly resumed native chat."""
    remote = params.get("remote")
    session = params.get("session_id")
    if (
        not getattr(user, "is_authenticated", False)
        or not isinstance(remote, str) or not remote
        or not isinstance(session, str) or not session
        or params.get("name", remote) != remote
        or params.get("target", session) != session
        or params.get("op") != "send" or params.get("new_session")
        or cid != f"remote-{remote}-{session}"
    ):
        return []
    from swarm.core.agent_sessions import get_or_create_session
    from swarm.core.remotes import (
        kind_of_instance,
        load_raw_config,
        normalize_instance_id,
    )

    if remote != normalize_instance_id(remote) or kind_of_instance(remote, load_raw_config()[0]) not in {
        "hermes", "openwebui", "openmuse", "trueforge",
    }:
        return []
    from swarm.middleware import is_shared_preview_user
    if kind_of_instance(remote, load_raw_config()[0]) in {"openmuse","trueforge"} and is_shared_preview_user(user):
        raise NativeHistoryUnavailable("private_native")
    # Claim the same canonical seat the composer uses, before asking for
    # history. A failed native read must never yield a new provider session.
    try:
        get_or_create_session(user, cid, agent_id="remote_harness")
    except PermissionError as exc:
        raise NativeHistoryUnavailable from exc
    # Only the display is paged. Persist every verified turn on first send.
    return native_session_history(user, f"remote:{remote}", cid, None, strict=True)

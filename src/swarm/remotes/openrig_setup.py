"""Administrator-only create of a new scoped OpenRig connection.

Never accept arbitrary environment variable names or a pasted token. Bind
a dedicated pre-provisioned native grant with a fixed ID-derived reference.
Only create new identities: re-binding an existing remote could make historic
request receipts refer to a different native authority.
"""

from __future__ import annotations

import asyncio
import copy
import re
from typing import Any

from swarm.core import remotes
from swarm.core.chat_store import user_key_for
from swarm.middleware import is_shared_preview_user
from swarm.remotes.openrig_native import (
    OpenRigError,
    call,
    connection_for,
    native_session,
    offered_tools,
    team_rows,
)

_NATIVE_TOOLS = {"rig_team", "rig_queue_create", "rig_queue_show"}


def can_setup(user) -> bool:
    return bool(
        getattr(user, "is_authenticated", False)
        and getattr(user, "is_active", False)
        and getattr(user, "is_staff", False)
        and getattr(user, "is_superuser", False)
        and not is_shared_preview_user(user)
    )


def owns_connection(spec, config, user) -> bool:
    if not (
        getattr(user, "is_authenticated", False)
        and getattr(user, "is_active", False)
        and getattr(user, "is_staff", False)
        and not is_shared_preview_user(user)
    ):
        return False
    try:
        connection_for(spec, config, user_key_for(user), require_token=False)
        return True
    except (OpenRigError, AttributeError, TypeError):
        return False


def credential_name(remote_id: str) -> str:
    if (
        not isinstance(remote_id, str)
        or not re.fullmatch(r"openrig(?:-[a-z0-9]+)*", remote_id)
        or len(remote_id) > 48
    ):
        raise OpenRigError(
            "openrig_id",
            "Use an ID such as openrig or openrig-work, up to 48 lowercase characters.",
        )
    return "OSWARM_" + remote_id.upper().replace("-", "_") + "_TOKEN"


def _candidate(config: dict, remote_id: str, entry: dict) -> dict:
    if not isinstance(config.get("remotes", {}), dict):
        raise OpenRigError(
            "openrig_configuration", "Remote configuration is unavailable."
        )
    if any(
        remotes.normalize_instance_id(key) == remote_id
        for key in config.get("remotes", {})
    ):
        raise OpenRigError(
            "openrig_conflict",
            "That remote ID already exists; its native grant cannot be replaced.",
        )
    if remotes.is_configured(remote_id, config):
        raise OpenRigError("openrig_conflict", "That remote ID already exists.")
    candidate = copy.deepcopy(config)
    candidate.setdefault("remotes", {})[remote_id] = entry
    return candidate


async def probe_setup(connection):
    async with asyncio.timeout(12):
        async with native_session(connection, 12) as session:
            tools = await offered_tools(session)
            # The browser setup is explicitly for a least-privilege native file
            # grant. Reject an owner grant or a token missing necessary tools.
            expected = set(_NATIVE_TOOLS)
            if connection.native_inbox:
                expected.add("rig_queue_list")
            if connection.person:
                expected.update({"rig_question_list", "rig_question_answer"})
            if tools != expected:
                return False
            rows = team_rows(
                await call(session, "rig_team", {"rigId": connection.rig}),
                connection.rig,
            )
            if connection.sender not in {r["id"] for r in rows}:
                return False
            if connection.person:
                result = await call(session, "rig_question_list", {})
                if (
                    not isinstance(result, dict)
                    or result.get("person") != connection.person + "@external"
                ):
                    return False
            return True


def register_openrig(user, body: dict[str, Any]):
    if not can_setup(user):
        raise OpenRigError(
            "openrig_not_owner",
            "An administrator must configure the scoped OpenRig grant.",
        )
    if any(
        key in body
        for key in (
            "api_key",
            "api_key_env",
            "token",
            "cookie",
            "owner_key",
            "token_env",
        )
    ):
        raise OpenRigError(
            "openrig_configuration",
            "Use the dedicated server environment credential, not a browser token or environment override.",
        )
    remote_id = body.get("id", "openrig") or "openrig"
    token_env = credential_name(remote_id)
    endpoint, rig, sender = (
        body.get(k) for k in ("base_url", "openrig_rig", "openrig_sender")
    )
    title = body.get("title", "") or f"OpenRig ({remote_id})"
    if (
        not isinstance(title, str)
        or len(title) > 128
        or any(ord(c) < 32 for c in title)
    ):
        raise OpenRigError(
            "openrig_configuration", "Use a short readable connection name."
        )
    native_inbox = body.get("openrig_native_inbox", False)
    person = body.get("openrig_person", "")
    if type(native_inbox) is not bool or not isinstance(person, str):
        raise OpenRigError(
            "openrig_configuration", "Invalid native inbox or person setting."
        )
    entry = {
        "kind": "openrig",
        "title": title,
        "base_url": endpoint,
        "openrig_bridge": {
            "owner_key": user_key_for(user),
            "rig": rig,
            "sender": sender,
            "endpoint": endpoint,
            "token_env": token_env,
            "native_inbox": native_inbox,
            "person": person,
        },
    }
    current, path = remotes.load_raw_config(strict=True)
    candidate = _candidate(current, remote_id, entry)
    spec = remotes.load_remote(remote_id, candidate)
    connection = connection_for(spec, candidate, user_key_for(user))
    # File-issued OpenRig grants use a 32-byte base64url token. Other grant
    # principals can be configured outside the browser by the server operator.
    if not re.fullmatch(r"orm_[A-Za-z0-9_-]{43}", connection.token):
        raise OpenRigError(
            "openrig_configuration",
            "Provision the dedicated native OpenRig file grant first.",
        )
    try:
        verified = asyncio.run(probe_setup(connection))
    except Exception as exc:
        raise OpenRigError(
            "openrig_configuration",
            "Could not verify the exact OpenRig rig and scoped grant.",
        ) from exc
    if not verified:
        raise OpenRigError(
            "openrig_configuration",
            "The grant must offer exactly the selected scoped operations, sender in the rig, and configured native person if enabled.",
        )
    # Re-read after the network probe and merge under the existing config lock.
    # A new identity only; no concurrent create or credential change can replace it.
    with remotes.lock_remote_config(path.resolve()):
        from django.contrib.auth import get_user_model

        fresh_user = get_user_model().objects.filter(pk=user.pk).first()
        if not can_setup(fresh_user):
            raise OpenRigError("openrig_not_owner", "OpenRig setup authority changed.")
        fresh, current_path = remotes.load_raw_config(path, strict=True)
        candidate = _candidate(fresh, remote_id, entry)
        spec = remotes.load_remote(remote_id, candidate)
        if connection_for(spec, candidate, user_key_for(fresh_user)) != connection:
            raise OpenRigError(
                "openrig_configuration",
                "The dedicated credential changed while checking the native connection.",
            )
        remotes._write_remote_config(current_path, candidate)
        from swarm.core.config_ownership import refresh_app_config

        refresh_app_config(candidate)
        return spec.public_dict(candidate)

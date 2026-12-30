"""OpenRig's native scoped MCP queue, not a terminal or chat emulation.

A connection is provisioned by the server operator, not by client input.
No generic chat/picker or MCP write tool is exposed by this adapter.  Every
request is one upstream qitem, with a deterministic owner-scoped ID so a
lost receipt can always be checked without making a second request.
"""

from __future__ import annotations

import asyncio
import contextvars
import json
import logging
import os
import re
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit
from uuid import UUID

import httpx

if TYPE_CHECKING:
    from swarm.core.remotes import RemoteSpec

_private_mcp_call = contextvars.ContextVar("openrig_private_call", default=False)


class _PrivateMcpLogFilter(logging.Filter):
    def filter(self, _record):
        # MCP SDK DEBUG records contain entire JSON-RPC prompts and results.
        # Do not change global log levels or affect other MCP integrations.
        return not _private_mcp_call.get()


logging.getLogger("mcp.client.streamable_http").addFilter(_PrivateMcpLogFilter())


class OpenRigError(Exception):
    def __init__(self, code: str, detail: str, *, missing: bool = False):
        super().__init__(detail)
        self.code = code
        self.missing = missing


@dataclass(frozen=True)
class Connection:
    endpoint: str
    rig: str
    owner: str
    sender: str
    token: str = field(repr=False)
    native_inbox: bool = False
    person: str = ""


def connection_for(
    spec: RemoteSpec, config: dict[str, Any], owner: str, *, require_token: bool = True
) -> Connection:
    entry = config.get("remotes", {}).get(spec.id, {})
    cfg = entry.get("openrig_bridge", {}) if isinstance(entry, dict) else {}
    if (
        not isinstance(cfg, dict)
        or not owner
        or owner == "u0"
        or cfg.get("owner_key") != owner
    ):
        raise OpenRigError(
            "openrig_not_owner",
            "This OpenRig connection is not assigned to your account.",
        )
    endpoint, rig, sender, token_env = (
        cfg.get(k) for k in ("endpoint", "rig", "sender", "token_env")
    )
    if not all(
        isinstance(v, str) and v and v == v.strip()
        for v in (endpoint, rig, sender, token_env)
    ):
        raise OpenRigError(
            "openrig_configuration",
            "OpenRig needs an exact server-managed endpoint, rig and scoped credential.",
        )
    try:
        parsed = urlsplit(endpoint)
        valid = (
            parsed.scheme in ("http", "https")
            and parsed.hostname
            and parsed.username is None
            and parsed.password is None
            and not parsed.query
            and not parsed.fragment
            and parsed.path.endswith("/mcp")
            and not any(c.isspace() for c in endpoint)
            and parsed.port != 0
            and (parsed.scheme == "https" or parsed.hostname in ("127.0.0.1", "::1"))
        )
    except ValueError:
        valid = False
    if not valid or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}", rig):
        raise OpenRigError(
            "openrig_configuration",
            "Use an HTTPS or loopback HTTP /mcp endpoint and exact OpenRig rig name.",
        )
    if not sender.endswith("@" + rig) or len(sender) > 255:
        raise OpenRigError(
            "openrig_configuration", "Configure the exact native grant sender seat."
        )
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", token_env):
        raise OpenRigError(
            "openrig_configuration", "Invalid OpenRig credential reference."
        )
    token = os.environ.get(token_env, "") if require_token else ""
    if require_token and (not token or any(c.isspace() or ord(c) < 32 for c in token)):
        raise OpenRigError(
            "openrig_configuration", "OpenRig scoped credential is unavailable."
        )
    person = cfg.get("person", "")
    native_inbox = cfg.get("native_inbox", False)
    if (
        type(native_inbox) is not bool
        or not isinstance(person, str)
        or (
            person
            and (
                len(person) > 128
                or not re.fullmatch(r"[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?", person)
            )
        )
    ):
        raise OpenRigError(
            "openrig_configuration",
            "Invalid scoped native person or inbox configuration.",
        )
    return Connection(endpoint, rig, owner, sender, token, native_inbox, person)


def qitem_id(connection: Connection, remote: str, request_id: str) -> str:
    from django.utils.crypto import salted_hmac

    try:
        rid = str(UUID(request_id))
    except (ValueError, TypeError, AttributeError) as exc:
        raise OpenRigError(
            "openrig_request_id", "An exact UUID request ID is required."
        ) from exc
    # Do not include the body/destination: changed intent using the same ID must
    # conflict with the existing item, not silently create another one.
    return (
        "qitem-"
        + salted_hmac(
            "oswarm.openrig.request.v1",
            json.dumps([connection.owner, remote, connection.rig, rid]),
            algorithm="sha256",
        ).hexdigest()[:48]
    )


def read_tool_result(result: Any) -> Any:
    """OpenRig maps results to JSON text plus structured failure metadata."""
    structured = getattr(result, "structuredContent", None)
    if getattr(result, "isError", False):
        error = structured if isinstance(structured, dict) else {}
        code = error.get("code")
        if code == "qitem_not_found" and error.get("status") == 404:
            raise OpenRigError("openrig_missing", "Request not found.", missing=True)
        # Never propagate raw provider error text: can contain auth or other data.
        raise OpenRigError(
            "openrig_refused",
            "OpenRig refused the operation; check the scoped grant and native request.",
        )
    parts = [
        getattr(p, "text", "")
        for p in getattr(result, "content", ())
        if getattr(p, "type", "") == "text"
    ]
    text = "\n".join(parts)
    try:
        return (
            json.loads(text)
            if text and len(text.encode()) <= 2_000_000
            else _invalid_response()
        )
    except (TypeError, ValueError) as exc:
        raise OpenRigError(
            "openrig_protocol", "OpenRig returned an invalid response."
        ) from exc


def _invalid_response():
    raise OpenRigError(
        "openrig_protocol", "OpenRig returned an invalid or oversized response."
    )


@asynccontextmanager
async def native_session(connection: Connection, timeout: float):
    from mcp import ClientSession
    from mcp.client.streamable_http import streamable_http_client

    # No ambient proxy/credentials, no redirects (including same origin), no
    # disable-verify switch. The bearer goes only to the configured origin.
    token = _private_mcp_call.set(True)
    try:
        async with (
            httpx.AsyncClient(
                headers={"Authorization": "Bearer " + connection.token},
                follow_redirects=False,
                trust_env=False,
                timeout=httpx.Timeout(timeout),
            ) as http,
            streamable_http_client(connection.endpoint, http_client=http) as (
                read,
                write,
                _,
            ),
            ClientSession(read, write) as session,
        ):
            await session.initialize()
            yield session

    finally:
        _private_mcp_call.reset(token)


async def call(session, name, arguments):
    return read_tool_result(await session.call_tool(name, arguments))


async def offered_tools(session) -> set[str]:
    tools, seen = set(), set()
    cursor = None
    for _ in range(20):
        page = await session.list_tools(cursor=cursor)
        tools.update(t.name for t in page.tools)
        cursor = page.nextCursor
        if not cursor:
            return tools
        if cursor in seen:
            break
        seen.add(cursor)
    raise OpenRigError("openrig_protocol", "OpenRig tool discovery is incomplete.")


def team_rows(value: Any, rig: str) -> list[dict]:
    if (
        not isinstance(value, dict)
        or not isinstance(value.get("rig"), dict)
        or value["rig"].get("name") != rig
    ):
        raise OpenRigError(
            "openrig_rig", "The exact configured OpenRig rig was not returned."
        )
    rows, seen = [], set()
    for key in ("seats", "hostedMembers"):
        source = value.get(key, [])
        if not isinstance(source, list):
            raise OpenRigError("openrig_protocol", "OpenRig roster is malformed.")
        for item in source:
            if not isinstance(item, dict):
                raise OpenRigError(
                    "openrig_protocol", "OpenRig roster entry is malformed."
                )
            address = item.get("session")
            if (
                not isinstance(address, str)
                or not address.endswith("@" + rig)
                or len(address) > 255
            ):
                continue
            if address in seen:
                raise OpenRigError(
                    "openrig_rig", "OpenRig returned an ambiguous seat address."
                )
            seen.add(address)
            # Exact address remains the route. Names and activity are display only.
            label = item.get("label") or address
            row = {
                "id": address,
                "name": str(label)[:255],
                "activity": str(item.get("activity") or "unknown")[:80],
                "sessionStatus": str(item.get("sessionStatus") or "unknown")[:80],
                "runtime": str(item.get("runtime") or "unknown")[:80],
                "automatic_pickup": False
                if item.get("runtime") == "terminal"
                else None,
                "takesRequests": item.get("takesRequests")
                if type(item.get("takesRequests")) is bool
                else None,
            }
            # Keep declared native identity/role/configuration distinct from
            # Swarm role transforms or permission authority. Unknown stays absent.
            for field_name in ("logicalId", "pod", "role", "kind"):
                field_value = item.get(field_name)
                if isinstance(field_value, str) and field_value:
                    row[field_name] = field_value[:255]
            for field_name in ("reportsTo", "delegatesTo"):
                field_value = item.get(field_name)
                if isinstance(field_value, list):
                    row[field_name] = [
                        v[:255] for v in field_value[:500] if isinstance(v, str) and v
                    ]
            rows.append(row)
            if len(rows) > 500:
                raise OpenRigError(
                    "openrig_protocol", "OpenRig roster exceeds the supported bound."
                )
    return rows


def verified_item(
    value: Any, ref: str, target: str, sender: str, *, body: str | None = None
) -> dict:
    if not isinstance(value, dict):
        raise OpenRigError("openrig_protocol", "OpenRig returned no request receipt.")
    row = value.get("item", value)
    if (
        not isinstance(row, dict)
        or row.get("qitemId") != ref
        or row.get("destinationSession") != target
        or row.get("sourceSession") != sender
    ):
        raise OpenRigError(
            "openrig_mismatch", "OpenRig request identity or destination did not match."
        )
    viewer, creator = value.get("viewer"), row.get("createdBy")
    if not (
        isinstance(viewer, dict)
        and viewer.get("seat") == sender
        and viewer.get("you") is True
        and isinstance(creator, dict)
        and creator.get("seat") == sender
        and creator.get("you") is True
    ):
        raise OpenRigError(
            "openrig_mismatch", "OpenRig did not verify this grant created the request."
        )
    if (
        value.get("createWarning")
        or row.get("createWarning")
        or (body is not None and row.get("body") != body)
    ):
        raise OpenRigError(
            "openrig_conflict",
            "Request ID already refers to different work; no replacement was submitted.",
        )
    status = row.get("state")
    if not isinstance(status, str) or not status:
        raise OpenRigError(
            "openrig_protocol", "OpenRig did not return a request state."
        )
    resolution = row.get("resolution")
    closure = row.get("closureReason")
    transition = row.get("closingTransition")
    actor = transition.get("actorSession") if isinstance(transition, dict) else None
    answered = (
        status == "done"
        and closure == "no-follow-on"
        and actor == target
        and isinstance(resolution, str)
        and bool(resolution.strip())
    )
    pickup = row.get("pickup")
    nudge = row.get("lastNudgeResult")
    delivery = (
        "failed"
        if isinstance(nudge, str) and nudge.startswith("failed:")
        else "unknown"
    )
    receipt = {
        "qitem_id": ref,
        "destination": target,
        "source": sender,
        "state": status,
        "accepted": True,
        "answered": answered,
        "result": resolution if answered else None,
        "answered_by": actor if answered else None,
        "pickup": str(pickup.get("state") or "unknown")[:80]
        if isinstance(pickup, dict)
        else "unknown",
        "delivery": delivery,
        "closure_reason": closure,
        "native_updated_at": row.get("tsUpdated")
        if isinstance(row.get("tsUpdated"), str)
        else None,
        "native_revision": row.get("decisionRevision")
        if isinstance(row.get("decisionRevision"), str)
        else None,
        "terminal": status in {"done", "failed", "denied", "canceled", "handed-off"},
        # A downstream handoff is not a reply. Never follow an unknown host
        # using a broader credential or create another item to get a result.
        "handoff": status == "handed-off" or closure == "handed_off_to",
    }
    return receipt


async def _team(session, connection):
    native = await call(session, "rig_team", {"rigId": connection.rig})
    rows = team_rows(native, connection.rig)
    native_id = native["rig"].get("id")
    native_lead = native.get("lead")
    lead = native_lead.get("session") if isinstance(native_lead, dict) else None
    lead = lead if lead in {r["id"] for r in rows} else None
    return {
        "seats": rows,
        "lead": lead,
        **(
            {"native_rig_id": native_id}
            if isinstance(native_id, str) and native_id
            else {}
        ),
    }


def _workspace_capabilities(connection, tools):
    from swarm.remotes.openrig_workspace import native_capabilities

    return native_capabilities(connection, tools)


async def _operate_session(
    session, connection, op, target, prompt, ref, allow_create, claim_create
):
    tools = await offered_tools(session)
    if op == "openrig-team":
        if "rig_team" not in tools:
            raise OpenRigError(
                "openrig_capability", "OpenRig does not offer scoped team discovery."
            )
        team = await _team(session, connection)
        return {
            **team,
            "rig": connection.rig,
            "seats": [s for s in team["seats"] if s["id"] != connection.sender],
            "can_submit": {"rig_queue_create", "rig_queue_show"} <= tools,
            "can_read": "rig_queue_show" in tools,
            **_workspace_capabilities(connection, tools),
        }
    if "rig_queue_show" not in tools:
        raise OpenRigError(
            "openrig_capability", "OpenRig does not offer request status."
        )
    if (
        not isinstance(target, str)
        or len(target) > 255
        or not target.endswith("@" + connection.rig)
        or target == connection.sender
    ):
        raise OpenRigError("openrig_target", "Select the exact OpenRig seat address.")
    if op == "openrig-result":
        return verified_item(
            await call(session, "rig_queue_show", {"qitemId": ref}),
            ref,
            target,
            connection.sender,
        )
    if op != "openrig-submit":
        raise OpenRigError(
            "openrig_capability", "This OpenRig operation is not supported."
        )
    if (
        not isinstance(prompt, str)
        or not prompt.strip()
        or len(prompt.encode("utf-8")) > 32000
    ):
        raise OpenRigError(
            "openrig_prompt", "Enter a request of up to 32,000 UTF-8 bytes."
        )
    # Before ANY create, check the same id. An inaccessible/malformed/unknown
    # read is not an absent item. An ordinary retry only returns existing work.
    try:
        shown = await call(session, "rig_queue_show", {"qitemId": ref})
    except OpenRigError as exc:
        if not exc.missing:
            raise
    else:
        return verified_item(shown, ref, target, connection.sender, body=prompt)
    if not allow_create:
        raise OpenRigError(
            "openrig_unknown",
            "The previous submission is unconfirmed. No duplicate request was created.",
        )
    if not {"rig_team", "rig_queue_create"} <= tools:
        raise OpenRigError(
            "openrig_capability", "OpenRig does not offer verified request submission."
        )
    seats = (await _team(session, connection))["seats"]
    selected = [s for s in seats if s["id"] == target]
    if connection.sender not in {s["id"] for s in seats}:
        raise OpenRigError(
            "openrig_target", "The configured sender is not in the native team."
        )
    if len(selected) != 1 or selected[0]["takesRequests"] is False:
        raise OpenRigError(
            "openrig_target",
            "This exact OpenRig seat does not accept requests or is unavailable.",
        )
    if not await asyncio.to_thread(claim_create):
        raise OpenRigError(
            "openrig_unknown",
            "Another attempt claimed this request; check the same ID.",
        )
    try:
        created = await call(
            session,
            "rig_queue_create",
            {"qitemId": ref, "destination": target, "body": prompt},
        )
        if (
            not isinstance(created, dict)
            or created.get("qitemId") != ref
            or created.get("createWarning")
        ):
            raise OpenRigError(
                "openrig_mismatch", "The create receipt was not verified."
            )
        # The create acknowledgement does not prove grant provenance. Read
        # the exact native row with scoped viewer + creator attribution.
        shown = await call(session, "rig_queue_show", {"qitemId": ref})
        return verified_item(shown, ref, target, connection.sender, body=prompt)
    except Exception as exc:
        # A lost create may have reached OpenRig. Never re-create in this
        # call, never use a different ID, and never interpret it as a reply.
        try:
            shown = await call(session, "rig_queue_show", {"qitemId": ref})
            return verified_item(shown, ref, target, connection.sender, body=prompt)
        except Exception:
            raise OpenRigError(
                "openrig_unknown",
                "Submission is unconfirmed. Check the same request ID before retrying.",
            ) from exc

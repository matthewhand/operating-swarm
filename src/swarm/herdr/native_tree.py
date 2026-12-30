"""Native Herdr catalogue. Machine labels and terminal transcripts are never IDs."""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Mapping


class NativeTreeError(ValueError):
    pass


_MACHINE = re.compile(r"^[a-f0-9]{32}$")


def _id(value):
    return (
        value
        if isinstance(value, str)
        and 0 < len(value) <= 256
        and not value.startswith("-")
        and not any(ord(c) < 32 or ord(c) == 127 for c in value)
        else ""
    )


def _rows(records):
    return (
        [x for x in records if isinstance(x, Mapping)]
        if isinstance(records, list)
        else []
    )


def _label(row, key, fallback):
    value = row.get(key)
    return value.strip()[:160] if isinstance(value, str) and value.strip() else fallback


def machines(client):
    rows = [{"id": "local", "label": "Local Herdr"}]
    seen = {"local"}
    for row in _rows(client.machine_list()):
        mid = _id(row.get("id"))
        if not _MACHINE.fullmatch(mid) or row.get("enabled") is not True:
            continue
        if mid in seen:
            raise NativeTreeError("Herdr machine catalogue contains duplicate IDs.")
        seen.add(mid)
        rows.append({"id": mid, "label": _label(row, "label", "Remote machine")})
    counts = Counter(r["label"] for r in rows)
    for r in rows:
        if counts[r["label"]] > 1:
            r["label"] += " · " + r["id"][:6]
    return rows


def _snapshot(client):
    payload = client.session_snapshot()
    result = payload.get("result", {}) if isinstance(payload, Mapping) else {}
    snap = result.get("snapshot") if isinstance(result, Mapping) else None
    if not isinstance(snap, Mapping):
        raise NativeTreeError("Herdr did not return a native snapshot.")
    return snap


def _selected(client, machine_id):
    if machine_id not in {r["id"] for r in machines(client)}:
        raise NativeTreeError("Select a currently configured Herdr machine.")
    return client if machine_id == "local" else client.for_machine(machine_id)


def _workspaces(snapshot):
    for field, key in (
        ("workspaces", "workspace_id"),
        ("tabs", "tab_id"),
        ("panes", "pane_id"),
        ("panes", "terminal_id"),
        ("agents", "pane_id"),
        ("agents", "terminal_id"),
    ):
        ids = [_id(r.get(key)) for r in _rows(snapshot.get(field)) if _id(r.get(key))]
        if len(ids) != len(set(ids)):
            raise NativeTreeError("Ambiguous Herdr native snapshot identity.")
    workspaces = []
    seen = set()
    # Native IDs carry scope; don't derive them from labels or pane number regexes.
    agents = {
        (_id(a.get("pane_id")), _id(a.get("terminal_id"))): a
        for a in _rows(snapshot.get("agents"))
    }
    tabs = _rows(snapshot.get("tabs"))
    panes = _rows(snapshot.get("panes"))
    for workspace in _rows(snapshot.get("workspaces")):
        wid = _id(workspace.get("workspace_id"))
        if not wid or wid in seen:
            continue
        seen.add(wid)
        result = {
            "id": wid,
            "label": _label(workspace, "label", "Workspace"),
            "tabs": [],
        }
        tids = set()
        for tab in tabs:
            tid = _id(tab.get("tab_id"))
            if tab.get("workspace_id") != wid or not tid or tid in tids:
                continue
            tids.add(tid)
            row = {
                "id": tid,
                "workspace_id": wid,
                "label": _label(tab, "label", "Tab"),
                "panes": [],
            }
            pids = set()
            for pane in panes:
                pid = _id(pane.get("pane_id"))
                terminal = _id(pane.get("terminal_id"))
                if (
                    pane.get("workspace_id") != wid
                    or pane.get("tab_id") != tid
                    or not pid
                    or not terminal
                    or pid in pids
                ):
                    continue
                pids.add(pid)
                agent = agents.get((pid, terminal))
                if agent and (
                    agent.get("workspace_id") != wid or agent.get("tab_id") != tid
                ):
                    raise NativeTreeError(
                        "Herdr agent identity moved. Refresh the native snapshot."
                    )
                # Only the genuine live detected agent row can authorize a prompt action.
                status = (agent or {}).get("agent_status")
                row["panes"].append(
                    {
                        "pane_id": pid,
                        "terminal_id": terminal,
                        "state": status
                        if status in ("idle", "done", "blocked", "working")
                        else "unknown",
                        "agent": bool(agent),
                        "label": _label(pane, "label", "Terminal"),
                    }
                )
            result["tabs"].append(row)
        workspaces.append(result)
    return workspaces


def native_catalog(client, machine_id):
    listed = machines(client)
    if machine_id not in {r["id"] for r in listed}:
        raise NativeTreeError("Select a currently configured Herdr machine.")
    selected = client if machine_id == "local" else client.for_machine(machine_id)
    return {
        "machines": listed,
        "machine_id": machine_id,
        "workspaces": _workspaces(_snapshot(selected)),
    }


def resolve_tab(client, machine_id, workspace_id, tab_id, pane_id, terminal_id):
    selected = _selected(client, machine_id)
    for workspace in _workspaces(_snapshot(selected)):
        if workspace["id"] == workspace_id:
            for tab in workspace["tabs"]:
                if tab["id"] == tab_id:
                    for pane in tab["panes"]:
                        if (
                            pane["pane_id"] == pane_id
                            and pane["terminal_id"] == terminal_id
                        ):
                            return selected, pane
    raise NativeTreeError(
        "Selected Herdr terminal is stale. Refresh and select its tab again."
    )


def require_native_operator(user):
    """Herdr connections are host-global operator resources, not tenant stores."""
    from swarm.middleware import is_shared_preview_user

    if (
        not getattr(user, "is_authenticated", False)
        or not getattr(user, "is_staff", False)
        or not getattr(user, "is_active", False)
        or is_shared_preview_user(user)
    ):
        raise PermissionError("Sign in as a Herdr operator.")


def operate_native(user, spec, op, body):
    """Host-global operator-only revalidated read; no terminal-bound atomic API."""
    from swarm.herdr.remote import herdr_client_from_spec, uses_local_http_health

    require_native_operator(user)
    if op not in {"herdr-native-catalog", "herdr-native-read"}:
        raise NativeTreeError(
            "Herdr terminal is read-only. Exact prompt dispatch is not available."
        )
    if uses_local_http_health(spec):
        raise NativeTreeError(
            "Configure Herdr's native CLI or SSH transport, not HTTP."
        )
    client = herdr_client_from_spec(spec)
    mid = body.get("machine_id")
    if not _id(mid):
        raise NativeTreeError("Select an exact Herdr machine.")
    if op == "herdr-native-catalog":
        try:
            return native_catalog(client, mid)
        except Exception:
            return {
                "machines": machines(client),
                "machine_id": mid,
                "workspaces": [],
                "unavailable": "Selected machine unavailable. Choose a reachable machine.",
            }
    wid = body.get("workspace_id")
    tid = body.get("tab_id")
    pid = body.get("pane_id")
    terminal = body.get("terminal_id")
    if not all(_id(value) for value in (wid, tid, pid, terminal)):
        raise NativeTreeError("Select an exact Herdr terminal.")
    selected, _ = resolve_tab(client, mid, wid, tid, pid, terminal)
    text = selected.pane_visible(pid)
    # Herdr reads by mutable pane ID. Recheck exact terminal and tab before
    # returning bytes; discard on any observed change. An ABA replacement
    # between snapshots cannot be excluded by Herdr protocol 22 pane.read.
    # This is deliberately not claimed to be an atomic terminal-id read.
    _, current = resolve_tab(client, mid, wid, tid, pid, terminal)
    return {
        "kind": "terminal",
        "text": text[:200000],
        "pane": current,
        "machine_id": mid,
        "tab_id": tid,
        "identity": {"remote_id": spec.id, "machine_id": mid, "workspace_id": wid,
                     "tab_id": tid, "pane_id": pid, "terminal_id": terminal},
        "read_consistency": "revalidated_not_atomic",
    }

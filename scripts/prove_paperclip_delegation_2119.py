"""#2119 — read back ONE real delegated task and correlate its external ids.

The installation proof established that the Paperclip instance is alive and refusing
anonymous reads. That says nothing about whether delegation works, so this leaf submitted
one real task (``docs/proofs/paperclip-real-delegation-2119.md``) and this script is the
re-runnable half: given a task reference, it re-reads the task through OS's own read path
and through the instance's REST, and it refuses to report agreement unless the ids match.

What this script can and cannot prove, stated up front because it is the whole point:

* It compares what **OS's bridge code** extracted against what this script read **directly
  from the instance**. A disagreement means the two extraction paths describe different
  worlds -- OS is reading a different task, a stale field, or nothing at all.
* It cannot prove the task *executed*. It correlates provider records for the
  same issue, and only compares a result for a completed issue. A comment must
  come from the matching succeeded run after it finished.

Read-only. It submits nothing, wakes nobody, starts nothing, stops nothing, and never prints
a credential value -- only the credential's file name.

Run:
    PYTHONPATH=src .venv/bin/python scripts/prove_paperclip_delegation_2119.py \\
        --task paperclip:issue:<id>
    PC_ROOT=~/paperclip-2119 PYTHONPATH=src .venv/bin/python \\
        scripts/prove_paperclip_delegation_2119.py --task paperclip:issue:<id>

Exit 0 only when every correlated field agrees. Exit 1 on any disagreement, an unreadable
task, or a refused credential -- a disagreement must never be reported as a pass.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime
from urllib.parse import quote
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from swarm.core.remote_impls.paperclip import (  # noqa: E402
    _paperclip_task,
    paperclip_task_id_of,
)
from swarm.core.remotes import RemoteSpec  # noqa: E402

ROOT = Path(os.environ.get("PC_ROOT", "~/paperclip-2119")).expanduser()
CREDENTIALS = ROOT / "credentials"

# `/api/companies/<id>/agents` is board-scoped, so the board-integration token is the one
# that answers it; the OS reviewer credential returns 401 against the same route. Both are
# tried, in that order, because a script that took the first token-shaped file would report
# a refusal as if it were the fleet state.
_CREDENTIAL_CANDIDATES = ("board-integration-token.txt", "os-integration-board-token.txt")

#: ``(label, OS DTO key, REST view key)`` for each field that must agree. Kept as data so
#: a dropped check is visible: the regression file asserts this set is exactly the set of
#: labels ``correlate`` emits.
CHECKS: tuple[tuple[str, str, str], ...] = (
    ("task id", "task_id", "task_id"),
    ("identifier", "identifier", "identifier"),
    ("assignee", "assignee_agent_id", "assignee_agent_id"),
    ("status", "status", "status"),
    ("company", "company_id", "company_id"),
)


def correlate(os_view: dict[str, Any], rest_view: dict[str, Any]) -> list[tuple[str, Any, Any, bool]]:
    """Field-by-field agreement. Returns ``(label, os value, rest value, agrees)``.

    Split out from the I/O so the comparison itself is testable with two hand-built views
    that disagree. That is the only way to prove the comparison can fail: driving a single
    loopback instance cannot do it, because both sides would then read the same server and
    agree by construction however wrong the extraction was.
    """
    rows: list[tuple[str, Any, Any, bool]] = []
    for label, os_key, rest_key in CHECKS:
        left = os_view.get(os_key)
        right = rest_view.get(rest_key)
        rows.append((label, left, right, left == right))

    os_runs = os_view.get("runs") or []
    rest_runs = rest_view.get("runs") or []
    os_run_ids = sorted(
        str(row.get("run_id")) for row in os_runs if isinstance(row, dict)
    )
    rest_run_ids = sorted(
        str(row.get("run_id") or row.get("id"))
        for row in rest_runs
        if isinstance(row, dict)
    )
    rows.append(("run count", len(os_runs), len(rest_runs), len(os_runs) == len(rest_runs)))
    rows.append(("run ids", os_run_ids, rest_run_ids, os_run_ids == rest_run_ids))

    os_result = str(os_view.get("result") or "")
    rest_result = str(rest_view.get("agent_result_text") or "")
    rows.append(("result text", os_result, rest_result, os_result == rest_result))
    return rows


def _credential() -> tuple[str, str]:
    """(file name for display, token value). Never logs the value."""
    for name in _CREDENTIAL_CANDIDATES:
        path = CREDENTIALS / name
        try:
            value = path.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if value:
            return name, value
    raise SystemExit(
        f"no board credential under {CREDENTIALS}; cannot verify anything, so say so "
        "rather than exit clean"
    )


def _company() -> str:
    try:
        return (CREDENTIALS / "demo-company-id.txt").read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise SystemExit(f"cannot read the company id: {exc}") from exc


def _spec(token: str, company: str, base_url: str) -> RemoteSpec:
    """An in-process spec. Never persisted: server metadata is the settings owner's."""
    return RemoteSpec(
        id="paperclip",
        title="Paperclip (#2119 verification)",
        host_label="local",
        base_url=base_url,
        api_key=token,
        # The NAME a credential would be stored under. The value never goes into a field
        # a config file could be written from.
        api_key_env="PAPERCLIP_BOARD_TOKEN",
        kind="paperclip",
        company_id=company,
    )


def _rest(base_url: str, token: str, path: str) -> tuple[int, Any]:
    request = urllib.request.Request(base_url.rstrip("/") + path, method="GET")
    request.add_header("Authorization", f"Bearer {token}")
    request.add_header("Accept", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return response.status, json.loads(response.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        try:
            return exc.code, json.loads(body)
        except ValueError:
            return exc.code, body
    except OSError as exc:
        return 0, f"transport failed: {exc}"


def _as_rows(payload: Any, *keys: str) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [row for row in payload if isinstance(row, dict)]
    if isinstance(payload, dict):
        for key in keys:
            value = payload.get(key)
            if isinstance(value, list):
                return [row for row in value if isinstance(row, dict)]
    return []


def _as_dict(result: object) -> dict[str, Any]:
    as_dict = getattr(result, "as_dict", None)
    if callable(as_dict):
        try:
            return dict(as_dict())
        except TypeError:
            pass
    return dict(getattr(result, "__dict__", {}) or {})


def _rest_view(base_url: str, token: str, task_id: str, company: str) -> tuple[dict[str, Any], str]:
    """What the instance itself says, read without going through OS."""
    status, issue = _rest(base_url, token, f"/api/issues/{task_id}")
    if status != 200 or not isinstance(issue, dict):
        return {}, f"instance answered {status} for GET /api/issues/{task_id}"
    run_status, runs_raw = _rest(base_url, token, f"/api/issues/{task_id}/runs")
    comment_status, comments_raw = _rest(base_url, token, f"/api/issues/{task_id}/comments")
    run_rows = _as_rows(runs_raw, "runs", "data")
    comment_rows = _as_rows(comments_raw, "comments", "data")

    def instant(row, field):
        value = row.get(field)
        if not isinstance(value, str):
            return None
        try:
            parsed = datetime.fromisoformat(value)
            return parsed if parsed.utcoffset() is not None else None
        except ValueError:
            return None

    text = ""
    if issue.get("status") in {"done", "completed"}:
        summary = issue.get("resultSummary") or issue.get("result_summary")
        result = issue.get("result")
        if not (isinstance(summary, str) and summary.strip()) and isinstance(result, dict):
            summary = next((result[key] for key in ("summary", "text", "output")
                            if isinstance(result.get(key), str) and result[key].strip()), None)
        if isinstance(summary, str):
            text = summary.strip()

        successes = [row for row in run_rows if row.get("status") == "succeeded"]
        if not text and successes:
            run = max(reversed(successes), key=lambda row: row.get("startedAt") or "")
            run_id = run.get("runId") or run.get("id")
            finished = instant(run, "finishedAt")
            completed = []
            for row in comment_rows:
                if (
                    not run_id or finished is None or row.get("createdByRunId") != run_id
                    or row.get("issueId") != task_id or row.get("deletedAt")
                    or row.get("authorType") != "agent"
                    or (run.get("agentId") and row.get("authorAgentId") != run["agentId"])
                ):
                    continue
                at = instant(row, "createdAt")
                body = row.get("body")
                if at is not None and at >= finished and isinstance(body, str) and body.strip():
                    completed.append((at, body.strip()))
            if completed:
                text = max(reversed(completed), key=lambda row: row[0])[1]
            elif run_id:
                code, detail = _rest(base_url, token, f"/api/heartbeat-runs/{quote(run_id, safe='')}")
                if (code == 200 and isinstance(detail, dict)
                        and (detail.get("runId") or detail.get("id")) == run_id
                        and detail.get("status") == "succeeded"):
                    result = detail.get("resultJson")
                    summary = result.get("summary") if isinstance(result, dict) else None
                    if isinstance(summary, str):
                        text = summary.strip()

    view = {
        "task_id": issue.get("id"),
        "identifier": issue.get("identifier"),
        "assignee_agent_id": issue.get("assigneeAgentId"),
        "company_id": issue.get("companyId") or company,
        "status": issue.get("status"),
        "runs": [
            {
                "run_id": row.get("runId") or row.get("id"),
                "status": row.get("status"),
                "agent_id": row.get("agentId"),
                "started_at": row.get("startedAt"),
                "finished_at": row.get("finishedAt"),
            }
            for row in run_rows
        ],
        "agent_result_text": text,
    }
    return view, f"comments route answered {comment_status}; runs route answered {run_status}"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--task", required=True, help="paperclip:issue:<id> or a bare id")
    parser.add_argument("--base-url", default="http://127.0.0.1:3100")
    args = parser.parse_args(argv)

    cred_name, token = _credential()
    company = _company()
    spec = _spec(token, company, args.base_url)
    task_id = paperclip_task_id_of(args.task) or str(args.task).strip()
    if not task_id:
        print("no task id could be read out of --task")
        return 1

    print(f"credential  {cred_name} (value never printed)")
    print(f"company     {company}")
    print(f"task        {task_id}")

    print("\n== A. OS read path (shipped bridge) ==")
    os_row = _as_dict(_paperclip_task(spec, args.task, 15.0))
    os_data = os_row.get("data") if isinstance(os_row.get("data"), dict) else {}
    print(json.dumps(os_data, indent=2, default=str)[:2500])
    if not os_row.get("ok"):
        print(f"\nFAIL: OS could not read the task (gap={os_row.get('gap')!r})")
        return 1

    print("\n== B. the instance's own REST ==")
    rest_data, routes_note = _rest_view(args.base_url, token, task_id, company)
    if not rest_data:
        print(f"FAIL: {routes_note}")
        return 1
    print(json.dumps(rest_data, indent=2, default=str))

    print("\n== C. correlation ==")
    disagree: list[str] = []
    for label, left, right, agrees in correlate(os_data, rest_data):
        print(f"  {'ok  ' if agrees else 'DIFF'}  {label}: os={left!r} rest={right!r}")
        if not agrees:
            disagree.append(label)

    print(f"\n{routes_note}")
    if disagree:
        print(f"\nFAIL: {len(disagree)} disagreement(s): {', '.join(disagree)}")
        return 1
    print("\nPASS: OS and the instance agree on every correlated id.")
    print(
        "not proved by this script: that the task executed rather than being projected. "
        f"A projected status has no run and no agent comment. run_count="
        f"{len(rest_data.get('runs') or [])} agent_result_text="
        f"{rest_data.get('agent_result_text')!r}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

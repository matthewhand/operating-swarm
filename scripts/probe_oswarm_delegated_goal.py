#!/usr/bin/env python3
"""Prove the real cli_planner dispatch loop with bounded local child processes.

By default, two deterministic worker CLIs and a deterministic planner run
in a disposable workspace without models or network. The opt-in --live-free
variant invokes two explicit free-model OpenCode worker processes using
authentication available to that user's HOME. It is NOT a filesystem sandbox:
the readonly adapter mode is informational, and OpenCode plan mode plus
prompt instructions do not enforce tool or file restrictions. The harness
only writes its disposable workspace, but model-backed tools are not
filesystem-sandboxed by this wrapper. The planner is deterministic.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path
import shutil
import sys
from tempfile import TemporaryDirectory

from swarm.blueprints.cli_planner.blueprint_cli_planner import CliPlannerBlueprint

PLANNER_SCRIPT = """import json, sys
prompt = sys.argv[-1]
if "PLAN THE GOAL" in prompt:
    print(json.dumps({"subtasks": ["audit command surface"]}))
elif "PROGRESS REVIEW" in prompt:
    if "verify hook isolation" in prompt:
        print(json.dumps({"done": True, "synthesis": "CLI goal verified"}))
    else:
        print(json.dumps({"done": False, "new_subtasks": ["verify hook isolation"],
                          "synthesis": "follow-up required"}))
else:
    print("CLI goal verified")
"""

WORKER_SCRIPT = """import json, pathlib, sys
role, logfile, prompt = sys.argv[1:]
with pathlib.Path(logfile).open("a", encoding="utf-8") as out:
    out.write(json.dumps({"role": role, "subtask": prompt, "pid": __import__("os").getpid()}) + "\\n")
print(f"{role}: completed {prompt}")
"""


# Optional real model-backed worker. It *must* opt into an explicitly pinned
# free model; no automatic/default provider selection or external repo files.
LIVE_WORKER_SCRIPT = r"""
import json, os, pathlib, signal, subprocess, sys
role, binary, model, logfile, prompt = sys.argv[1:]
args = [
    binary, "run", "--pure", "--agent", "plan", "--model", model,
    "--format", "json",
    "Read-only, no tools, no file access. Answer this bounded auditing task in one sentence: " + prompt,
]
try:
    # A separate POSIX session allows timeout cleanup of the OpenCode child
    # AND its descendants, without affecting unrelated agent process groups.
    process = subprocess.Popen(
        args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, text=True,
        start_new_session=(os.name == "posix"),
    )
    def stop_worker():
        if os.name == "posix":
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        elif process.poll() is None:
            # Windows cannot use POSIX groups; stop only the immediate child.
            process.kill()

    def cancelled(signum, _frame):
        # CliAdapter may cancel its wrapper before the nested 75-second timeout.
        # The model child has its own process group and would otherwise survive.
        stop_worker()
        try:
            process.communicate(timeout=2)
        except subprocess.TimeoutExpired:
            pass
        raise SystemExit(128 + signum)

    if os.name == "posix":
        signal.signal(signal.SIGTERM, cancelled)
        signal.signal(signal.SIGINT, cancelled)
    try:
        stdout, stderr = process.communicate(timeout=75)
    except subprocess.TimeoutExpired:
        stop_worker()
        try:
            process.communicate(timeout=2)
        except subprocess.TimeoutExpired:
            pass
        raise
    returncode = process.returncode
except (OSError, subprocess.TimeoutExpired) as exc:
    with pathlib.Path(logfile).open("a", encoding="utf-8") as out:
        out.write(json.dumps({"role": role, "subtask": prompt, "pid": os.getpid(),
                              "ai_completed": False, "failure": type(exc).__name__}) + "\n")
    sys.exit(1)
texts = []
error_events = 0
for line in stdout.splitlines():
    try:
        event = json.loads(line)
        if not isinstance(event, dict):
            continue
        part = event.get("part", {})
        if event.get("type") in ("error", "session.error"):
            error_events += 1
        if isinstance(part, dict):
            if part.get("type") == "error":
                error_events += 1
            if part.get("type") == "text" and isinstance(part.get("text"), str):
                texts.append(part["text"])
    except ValueError:
        pass
if returncode != 0 or not texts or error_events:
    # No provider stderr/stdout is copied into the receipt: those may contain
    # private configuration, credential diagnostics or prompt text.
    with pathlib.Path(logfile).open("a", encoding="utf-8") as out:
        out.write(json.dumps({"role": role, "subtask": prompt, "pid": os.getpid(),
                              "ai_completed": False, "returncode": returncode,
                              "event_count": len(stdout.splitlines()),
                              "text_events": len(texts), "error_events": error_events}) + "\n")
    sys.exit(1)
with pathlib.Path(logfile).open("a", encoding="utf-8") as out:
    out.write(json.dumps({"role": role, "subtask": prompt, "pid": os.getpid(),
                          "model": model, "ai_completed": True}) + "\n")
print(role + ": " + " ".join(texts)[:500])
"""


def _final(chunks: list[dict]) -> str | None:
    for chunk in reversed(chunks):
        messages = chunk.get("messages")
        if isinstance(messages, list) and messages:
            return messages[0].get("content")
    return None


def _resolve_opencode_executable(explicit: Path | None) -> str | None:
    """Require an executable absolute path if OpenCode is not discoverable."""
    if explicit is not None:
        return str(explicit) if (
            explicit.is_absolute() and explicit.is_file() and os.access(explicit, os.X_OK)
        ) else None
    return shutil.which("opencode")


async def demonstrate(
    root: Path, *, live_free: bool = False, opencode_executable: Path | None = None
) -> dict:
    root.mkdir(parents=True, exist_ok=True)
    workspace = root / "workspace"
    workspace.mkdir(exist_ok=True)
    log = root / "child-processes.jsonl"
    child = root / "worker.py"
    opencode_binary = _resolve_opencode_executable(opencode_executable) if live_free else None
    if live_free and not opencode_binary:
        return {"verdict": "not_run", "reason": "opencode unavailable"}
    child.write_text(LIVE_WORKER_SCRIPT if live_free else WORKER_SCRIPT, encoding="utf-8")
    models = ("opencode/step-5-preview-free", "opencode/space-bunny-free")
    def worker_cmd(role: str, model: str) -> list[str]:
        parts = [sys.executable, str(child), role]
        if live_free:
            parts.extend([opencode_binary, model])
        return [*parts, str(log), "{prompt}"]
    configs = {
        "planner": {"cmd": [sys.executable, "-c", PLANNER_SCRIPT, "{prompt}"], "parse": "text"},
        "auditor": {"cmd": worker_cmd("auditor", models[0]), "parse": "text"},
        "verifier": {"cmd": worker_cmd("verifier", models[1]), "parse": "text"},
    }
    # Do not inherit provider tokens unrelated to this free-model test.
    allowlist = ["PATH", "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
                 "XDG_CACHE_HOME", "LANG", "LC_ALL", "TERM", "SSL_CERT_FILE",
                 "REQUESTS_CA_BUNDLE"]
    for agent in configs.values():
        agent["env_allowlist"] = allowlist
        agent["mode"] = "readonly"
    config = {
        "cli_agents": configs,
        "cli_planner": {"planner": "planner", "workers": ["auditor", "verifier"], "max_rounds": 3},
    }
    # Explicit isolated owner workspace: this probe requires no user config or external CLI.
    old = os.environ.get("SWARM_WORKSPACES_DIR")
    os.environ["SWARM_WORKSPACES_DIR"] = str(root)
    try:
        planner = CliPlannerBlueprint(config=config)
        planner.set_params({"workdir": str(workspace), "planner": "planner", "workers": ["auditor", "verifier"]})
        chunks = [c async for c in planner.run([
            {"role": "user", "content": "verify bounded CLI delegation and evidence"}
        ])]
    finally:
        if old is None:
            os.environ.pop("SWARM_WORKSPACES_DIR", None)
        else:
            os.environ["SWARM_WORKSPACES_DIR"] = old
    progress = [c["content"] for c in chunks if c.get("type") == "fusion_progress"]
    calls = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()] if log.exists() else []
    final = _final(chunks)
    expected_roles = ["auditor", "verifier"]
    success = (
        len(calls) == 2
        and [c["role"] for c in calls] == expected_roles
        and [c["subtask"] for c in calls] == ["audit command surface", "verify hook isolation"]
        and len({c["pid"] for c in calls}) == 2
        and any("Re-planned: added subtask" in c for c in progress)
        and any("goal met" in c for c in progress)
        and final == "CLI goal verified"
        and (not live_free or all(call.get("ai_completed") is True for call in calls))
        and (not live_free or [call.get("model") for call in calls] == list(models))
    )
    return {
        "verdict": "pass" if success else "fail",
        "mode": "explicit free OpenCode model-backed workers" if live_free else "deterministic scripted workers",
        "subprocess_roles": [c.get("role") for c in calls],
        "distinct_subprocesses": len({c.get("pid") for c in calls}),
        "rounds": len([c for c in calls if c.get("ai_completed", True)]),
        "failed_roles": [c.get("role") for c in calls if c.get("ai_completed") is False],
        "worker_errors": [
            {k: c.get(k) for k in ("role", "failure", "returncode", "event_count", "text_events", "error_events") if k in c}
            for c in calls if c.get("ai_completed") is False
        ],
        "replanned": any("Re-planned: added subtask" in c for c in progress),
        "goal_met": any("goal met" in c for c in progress),
        "final": final,
        "scope": (
            "two explicit free model-backed OpenCode child CLIs; no production or other repositories"
            if live_free else
            "deterministic child CLI agents only; no LLM, provider or production use"
        ),
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="Optional local JSON receipt, no private task content")
    parser.add_argument(
        "--live-free", action="store_true",
        help="OPT-IN two local OpenCode plan agents pinned to Step-5 Preview Free / Space Bunny Free; consumes free model quota",
    )
    parser.add_argument(
        "--opencode-executable", type=Path,
        help="Absolute path to the installed OpenCode binary; requires --live-free",
    )
    args = parser.parse_args(argv)
    if args.opencode_executable and not args.live_free:
        parser.error("--opencode-executable requires --live-free")
    with TemporaryDirectory(prefix="oswarm-goal-loop-") as temp:
        result = asyncio.run(demonstrate(
            Path(temp), live_free=args.live_free,
            opencode_executable=args.opencode_executable,
        ))
    formatted = json.dumps(result, indent=2, sort_keys=True)
    if args.output:
        args.output.write_text(formatted + "\n", encoding="utf-8")
    print(formatted)
    return 0 if result["verdict"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())

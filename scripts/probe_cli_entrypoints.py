#!/usr/bin/env python3
"""Evidence-oriented, non-mutating CLI entrypoint parity probe.

Run against pinned main BEFORE adopting oswarm:
    uv run --no-sync python scripts/probe_cli_entrypoints.py --phase before
Then run on the candidate branch:
    uv run --no-sync python scripts/probe_cli_entrypoints.py --phase after

Only --help paths run by default. --read-only adds three explicitly harmless
catalog reads in an isolated HOME/XDG tree; it never invokes models or writes
the operator's configuration. Neither phase proves remote auth/workflow parity.
Output includes verdicts and normalized hashes, never raw credentials or data.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

HELP_PATHS = {
    "root": ["--help"],
    "session": ["session", "--help"],
    "config": ["config", "--help"],
    "chat-jobs": ["chat-jobs", "--help"],
    "llm-profiles": ["llm-profiles", "--help"],
    "agent-settings": ["agent-settings", "--help"],
    "preferences": ["preferences", "--help"],
    "routines": ["routines", "--help"],
    "cli-agents": ["cli-agents", "--help"],
    "remotes": ["remotes", "--help"],
    "task": ["task", "--help"],
    "tui": ["tui", "--help"],
    "moa": ["moa", "--help"],
    "list": ["list", "--help"],
    "skills": ["skills", "--help"],
    "wizard": ["wizard", "--help"],
    "launch": ["launch", "--help"],
}
# Opt-in expanded nonexecuting help coverage for server-owned resources.
# These are registered in the main Typer tree and don't perform operations.
DEEP_HELP_PATHS = {
    "session-list": ["session", "list", "--help"],
    "session-show": ["session", "show", "--help"],
    "session-dump": ["session", "dump", "--help"],
    "session-last-message": ["session", "last-message", "--help"],
    "profile-list": ["llm-profiles", "list", "--help"],
    "profile-test": ["llm-profiles", "test", "--help"],
    "profile-create": ["llm-profiles", "create", "--help"],
    "profile-update": ["llm-profiles", "update", "--help"],
    "profile-delete": ["llm-profiles", "delete", "--help"],
    "job-list": ["chat-jobs", "list", "--help"],
    "job-show": ["chat-jobs", "show", "--help"],
    "job-create": ["chat-jobs", "create", "--help"],
    "job-cancel": ["chat-jobs", "cancel", "--help"],
    "routines-list": ["routines", "list", "--help"],
    "routines-show": ["routines", "show", "--help"],
    "routines-create": ["routines", "create", "--help"],
    "routines-update": ["routines", "update", "--help"],
    "routines-pause": ["routines", "pause", "--help"],
    "routines-resume": ["routines", "resume", "--help"],
    "routines-delete": ["routines", "delete", "--help"],
    "routines-test": ["routines", "test", "--help"],
    "routines-run": ["routines", "run", "--help"],
    "agent-settings-show": ["agent-settings", "show", "--help"],
    "agent-settings-update": ["agent-settings", "update", "--help"],
    "preferences-show": ["preferences", "show", "--help"],
    "preferences-update": ["preferences", "update", "--help"],
}
# No auth checks, model calls, mutations, interactive TUI or network probing.
READ_ONLY_PATHS = {
    "blueprint-discovery": ["list", "--available"],
    "skills-catalog": ["skills", "--json"],
    "cli-agent-inventory": ["cli-agents", "--json"],
    "empty-session-inspection": ["session", "list", "--agent", "oswarm-absent-proof", "--json"],
}
PROGRAM_NAME = re.compile(r"(?<![\w-])(?:oswarm|os-cli|os)(?![\w-])")
ANSI = re.compile(r"\x1b\[[0-9;]*m")


def executable(name: str) -> str | None:
    # Prefer the same local environment, not another version on system PATH.
    base = Path(sys.prefix)
    for path in (base / "bin" / name, base / "Scripts" / (name + ".exe")):
        if path.is_file():
            return str(path)
    # Never silently fall back to PATH: it may contain an unrelated 'oswarm'
    # tool or an older installation with a different implementation.
    return None


def run(executable_path: str, args: list[str], env: dict[str, str]) -> dict:
    try:
        process = subprocess.run(
            [executable_path, *args],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            errors="replace",
            timeout=25,
            env=env,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return {"verdict": "error", "exit": None, "fingerprint": None}
    # Scrub the executable spelling and terminal formatting before comparing
    # help outputs. The raw output is not written to disk or printed.
    plain = ANSI.sub("", process.stdout)
    normalized = " ".join(PROGRAM_NAME.sub("<CLI>", plain).split())
    valid_json = None
    if "--json" in args:
        try:
            decoded = json.loads(plain)
            valid_json = isinstance(decoded, (dict, list))
        except ValueError:
            valid_json = False
    return {
        "verdict": "ok" if process.returncode == 0 and bool(normalized)
                   and valid_json is not False else "error",
        "exit": process.returncode,
        "fingerprint": hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:16],
        "valid_json": valid_json,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--phase", required=True, choices=("before", "after"))
    parser.add_argument("--read-only", action="store_true",
                        help="also run local catalog commands without auth/model requests")
    parser.add_argument("--deep-help", action="store_true",
                        help="also check registered nested command help without executing them")
    parser.add_argument("--output", type=Path,
                        help="write a credential-free JSON report to this file")
    parser.add_argument("--baseline-report", type=Path,
                        help="in after phase compare against a previous before report")
    args = parser.parse_args()
    if args.baseline_report and args.phase != "after":
        parser.error("--baseline-report requires --phase after")
    names = ["os-cli", "os"] if args.phase == "before" else ["oswarm", "os-cli", "os"]
    found = {name: executable(name) for name in names}
    missing = [name for name, path in found.items() if path is None]
    if missing:
        print(json.dumps({"phase": args.phase, "verdict": "missing-entrypoints",
                          "missing": missing}, indent=2))
        return 1
    # Avoid touching the operator's configuration, cache or data.
    with tempfile.TemporaryDirectory(prefix="oswarm-probe-") as temporary:
        root = Path(temporary)
        # An allow-list, not os.environ.copy(): inherited session files, API
        # tokens or config paths would silently turn "local" reads into live
        # requests and spoil the baseline. PATH remains for child tool discovery,
        # though no external tool is invoked by these selected probes.
        passthrough = (
            "PATH", "SYSTEMROOT", "WINDIR", "PATHEXT", "TMPDIR", "TEMP", "TMP",
            "LANG", "LC_ALL", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE",
        )
        env = {key: os.environ[key] for key in passthrough if key in os.environ}
        env.update({
            "HOME": str(root),
            "XDG_CONFIG_HOME": str(root / "config"),
            "XDG_DATA_HOME": str(root / "data"),
            "XDG_CACHE_HOME": str(root / "cache"),
            "SWARM_TEST_MODE": "1",
            "NO_COLOR": "1",
            "CLICOLOR": "0",
            "TERM": "dumb",
            "COLUMNS": "120",
            "PYTHONDONTWRITEBYTECODE": "1",
        })
        help_paths = {**HELP_PATHS, **(DEEP_HELP_PATHS if args.deep_help else {})}
        checks = dict(help_paths)
        if args.read_only:
            checks.update(READ_ONLY_PATHS)
        output = {}
        good = True
        for label, argv in checks.items():
            outcomes = {name: run(found[name], argv, env) for name in names}
            healthy = all(x["verdict"] == "ok" for x in outcomes.values())
            # Help is deterministic after normalizing the command alias; the
            # read-only data catalogs may legitimately change between runs.
            comparable = label in help_paths
            equivalent = len({x["fingerprint"] for x in outcomes.values()}) == 1
            passed = healthy and (not comparable or equivalent)
            good &= passed
            output[label] = {
                "verdict": "pass" if passed else "fail",
                "kind": "help" if comparable else "local-catalog-read",
                "exits": {name: x["exit"] for name, x in outcomes.items()},
                "normalized_equal": equivalent if comparable else None,
                "fingerprints": {name: x["fingerprint"] for name, x in outcomes.items()},
                "valid_json": {name: x.get("valid_json") for name, x in outcomes.items()},
            }
    baseline = None
    if args.baseline_report:
        try:
            baseline = json.loads(args.baseline_report.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            parser.error(f"cannot read baseline report: {exc}")
        if baseline.get("phase") != "before" or baseline.get("verdict") != "pass":
            parser.error("baseline report must be a passing --phase before result")
        if set(baseline.get("checks", {})) != set(help_paths) | (
            set(READ_ONLY_PATHS) if args.read_only else set()
        ):
            parser.error("baseline report commands differ from this run")
        unchanged = []
        changed = []
        for label in help_paths:
            # The main help banner deliberately changes to recommend oswarm;
            # each subcommand help surface should remain behaviorally identical.
            if label == "root":
                continue
            old = baseline["checks"][label]["fingerprints"].get("os-cli")
            new = output[label]["fingerprints"].get("os-cli")
            (unchanged if old == new else changed).append(label)
        good = good and not changed
        baseline = {
            "verdict": "pass" if not changed else "fail",
            "compared_unchanged": unchanged,
            "changed_subcommand_help": changed,
            "expected_change": "root help banner recommends oswarm",
        }
    report = {
        "phase": args.phase, "verdict": "pass" if good else "fail",
        "commands_checked": len(output), "checks": output,
        "baseline_comparison": baseline,
        "limitations": "Does not prove authenticated REST, TUI rendering, paid model calls, or stateful CLI workflows",
    }
    serialized = json.dumps(report, indent=2)
    if args.output:
        args.output.write_text(serialized + "\n", encoding="utf-8")
    print(serialized)
    return 0 if good else 1


if __name__ == "__main__":
    raise SystemExit(main())

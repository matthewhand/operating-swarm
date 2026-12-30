#!/usr/bin/env python3
"""Read-only Operating Swarm self-dogfood smoke for goal-doctor work.

Runs the installed oswarm CLI using the deterministic fake MoA panel, with
an isolated HOME/XDG environment and no model or repository writes. This
exercises CLI routing, reviewer-seat orchestration and structured receipts.
It does *not* establish real model review, hook enforcement or goal completion.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory


def anchor(heading: str) -> str:
    """GitHub-style simple heading slugs used by AGENTS.md."""
    heading = re.sub(r"<[^>]+>", "", heading).lower()
    heading = re.sub(r"[^\w\- ]", "", heading).strip().replace(" ", "-")
    return re.sub(r"-+", "-", heading)


def check_agents_file(path: Path) -> dict:
    text = path.read_text(encoding="utf-8")
    lines = text.splitlines()
    headings = [line.lstrip("# ").strip() for line in lines
                if re.match(r"^## [^#]", line)]
    needs_toc = len(lines) > 100
    toc_links: set[str] = set()
    if "## Contents" in lines:
        pos = lines.index("## Contents") + 1
        for line in lines[pos:]:
            if line.startswith("## "):
                break
            found = re.search(r"\]\(#([^)]*)\)", line)
            if found:
                toc_links.add(found.group(1))
    # GitHub appends -1, -2 to duplicate heading slugs. A set of the raw
    # text alone would miss an unlinked duplicate section.
    seen: dict[str, int] = {}
    required: set[str] = set()
    for heading in headings:
        if heading == "Contents":
            continue
        basic = anchor(heading)
        occurrence = seen.get(basic, 0)
        seen[basic] = occurrence + 1
        required.add(f"{basic}-{occurrence}" if occurrence else basic)
    missing = sorted(required - toc_links) if needs_toc else []
    return {
        "lines": len(lines),
        "toc_required": needs_toc,
        "toc_present": bool(toc_links),
        "missing_heading_anchors": missing,
        "verdict": "pass" if not missing and (not needs_toc or toc_links) else "fail",
    }


def local_executable(name: str, *, prefix: Path | None = None) -> Path | None:
    """Resolve only the current environment, never an unrelated PATH binary."""
    base = prefix or Path(sys.prefix)
    location = base / ("Scripts" if os.name == "nt" else "bin")
    path = location / (name + (".exe" if os.name == "nt" else ""))
    return path if path.is_file() else None


def verify_payload(payload: dict) -> list[str]:
    errors = []
    if payload.get("backend") != "fake":
        errors.append("backend")
    if payload.get("mode") != "consensus_only":
        errors.append("mode")
    if payload.get("panel_wrote") is not False or payload.get("writes") != []:
        errors.append("read-only")
    if payload.get("act") is not None or payload.get("specialists") != []:
        errors.append("side-effects")
    opinions = payload.get("opinions")
    if not isinstance(opinions, list) or {x.get("name") for x in opinions if isinstance(x, dict)} != {"reviewer", "skeptic"}:
        errors.append("reviewer-seats")
    elif not all(x.get("ok") is True for x in opinions):
        errors.append("reviewer-results")
    if not isinstance(payload.get("determination"), dict):
        errors.append("determination")
    return errors


def run_cli(executable: Path, root: Path) -> dict:
    passthrough = ("PATH", "SYSTEMROOT", "WINDIR", "PATHEXT", "TEMP",
                   "TMP", "TMPDIR", "LANG", "LC_ALL", "SSL_CERT_FILE")
    env = {key: os.environ[key] for key in passthrough if key in os.environ}
    env.update({
        "HOME": str(root / "home"),
        "XDG_CONFIG_HOME": str(root / "config"),
        "XDG_CACHE_HOME": str(root / "cache"),
        "XDG_DATA_HOME": str(root / "data"),
        "SWARM_TEST_MODE": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
    })
    for item in ("home", "config", "cache", "data"):
        (root / item).mkdir(exist_ok=True)
    checks = [
        ["--help"],
        ["moa", "Doctor only: check instruction accuracy without writing",
         "--backend", "fake", "--participants", "reviewer,skeptic",
         "--permission", "deny-all", "--json",
         "--fake-responses",
         '{"reviewer":"Check docs against source; report unknowns.","skeptic":"Reject unsupported runtime claims."}'],
    ]
    results = []
    for args in checks:
        try:
            completed = subprocess.run([str(executable), *args], cwd=root, env=env,
                                       stdin=subprocess.DEVNULL, capture_output=True,
                                       text=True, timeout=45, check=False)
        except (OSError, subprocess.TimeoutExpired):
            results.append({"command": args[0], "exit": None, "verdict": "error"})
            continue
        ok = completed.returncode == 0 and bool(completed.stdout.strip())
        errors: list[str] = []
        if args[0] == "moa" and ok:
            try:
                errors = verify_payload(json.loads(completed.stdout))
            except ValueError:
                errors = ["non-json-output"]
            ok = ok and not errors
        results.append({
            "command": args[0], "exit": completed.returncode,
            "verdict": "pass" if ok else "fail", "checks_failed": errors,
        })
    return {"verdict": "pass" if all(r["verdict"] == "pass" for r in results)
            else "fail", "checks": results}


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--agents-file", action="append", type=Path, default=[])
    p.add_argument("--executable", choices=("oswarm", "os-cli"), default="oswarm",
                   help="use os-cli only as an explicit legacy compatibility fallback")
    p.add_argument("--skip-cli", action="store_true",
                   help="AGENTS documentation inspection only; mark CLI not run")
    args = p.parse_args(argv)
    inspected = {}
    for index, path in enumerate(args.agents_file, start=1):
        # Preserve one receipt per file, including repeated AGENTS.md names,
        # without printing private absolute host paths in the JSON report.
        label = f"file-{index}:{path.name}"
        try:
            inspected[label] = check_agents_file(path)
        except (OSError, UnicodeError):
            inspected[label] = {"verdict": "fail", "reason": "unreadable"}
    if args.skip_cli:
        cli = {"verdict": "not_run", "reason": "explicitly skipped"}
    else:
        executable = local_executable(args.executable)
        if executable is None:
            cli = {"verdict": "not_run", "reason": "not installed in current interpreter environment"}
        else:
            with TemporaryDirectory(prefix="oswarm-goal-doctor-") as directory:
                cli = run_cli(executable, Path(directory))
    report = {
        "schema": 1, "goal": "goal-doctor", "cli_alias": args.executable,
        "cli": cli, "agents": inspected,
        "limits": ("Deterministic CLI fake-panel smoke only; no real model, "
                   "hook gate, write-agent, integration or live system proof."),
    }
    print(json.dumps(report, indent=2, sort_keys=True))
    docs_ok = all(item.get("verdict") == "pass" for item in inspected.values())
    return 0 if docs_ok and cli["verdict"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())

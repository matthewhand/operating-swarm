"""Re-measure the #2119 Paperclip instance: alive, still authenticated, no work done.

A runbook that quotes an old capture as if it were current is the same defect this
lane keeps fixing, so the instance claims in ``docs/proofs/paperclip-instance-installation-2119.md``
need a re-runnable check rather than a date. This is that check.

It answers four things, read-only:

1. is the serving process alive, and is it the instance's own PID (not a
   name-matched stranger)?
2. is the instance still in ``authenticated`` mode, and does it still **refuse**
   anonymous reads? Enforcement is measured, never read out of the config file: an
   instance configured authenticated and serving everything would still print
   ``authenticated`` here.
3. how many workers does it actually have, in what state?
4. is the credential OS would use able to read the company at all?

Nothing is submitted, no worker is woken, no service is started or stopped, and no
credential value is printed. The credential is read from the instance's own
``credentials/`` directory and used; only its *file name* and its length ever reach
stdout.

Note on which credential: ``/api/companies/<id>/agents`` is board-scoped, so the
board-integration token is the one that answers it. The OS reviewer credential
returns ``401`` against the same route. Both are tried, in that order, because a
script that picked the first token-shaped file would report a refusal as if it were
the fleet state.

Run: ``PC_ROOT=~/paperclip-2119 .venv/bin/python scripts/reverify_paperclip_instance_2119.py``

Exit 0 when the service is alive and the anonymous reads were refused. Exit 1 when
the instance is not running or the port cannot be learned -- in that case the claim
cannot be re-verified and the script says so instead of exiting clean.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(os.environ.get("PC_ROOT", "~/paperclip-2119")).expanduser()
CREDENTIALS = ROOT / "credentials"
PID_FILE = ROOT / "logs" / "paperclip.pid"


def _get(url: str, token: str | None = None) -> tuple[int, str]:
    request = urllib.request.Request(url, method="GET")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status, response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")
    except OSError as exc:
        return 0, f"transport failed: {exc}"


def _env_file_token(path: Path) -> str | None:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return None
    for line in text.splitlines():
        if line.startswith("#") or "=" not in line:
            continue
        name, _, value = line.partition("=")
        if "token" in name.lower() or "key" in name.lower():
            return value.strip().strip("\"'")
    return None


def _port() -> tuple[int | None, Path | None, str]:
    """The port and mode come from the instance's own config, never from memory.

    Returns the mode alongside the port on purpose: they are read from the same
    file, so the printed configuration cannot describe a different instance than
    the one being probed.
    """
    candidates = sorted((ROOT / "state-backups").glob("*/config.json"))
    live = ROOT / "home" / ".paperclip" / "instances" / "default" / "config.json"
    if live.is_file():
        candidates.append(live)
    for path in candidates:
        try:
            config = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        server = config.get("server") or {}
        port = server.get("port")
        if port:
            return int(port), path, str(server.get("deploymentMode") or "(unset)")
    return None, None, "(unknown)"


def _pid_status(pid: str) -> tuple[bool, str]:
    """Return ``(alive, cmdline)`` across POSIX (``/proc``) and Windows."""
    try:
        pid_int = int(pid)
    except ValueError:
        return False, ""
    if pid_int <= 0:
        return False, ""
    proc_dir = Path(f"/proc/{pid_int}")
    if proc_dir.is_dir():
        try:
            cmdline = (
                (proc_dir / "cmdline")
                .read_bytes()
                .decode("utf-8", "replace")
                .replace("\0", " ")
                .strip()
            )
        except OSError:
            cmdline = ""
        return True, cmdline
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid_int)
        if not handle:
            return False, ""
        try:
            exit_code = wintypes.DWORD(0)
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return False, ""
            if exit_code.value != STILL_ACTIVE:
                return False, ""
            size = wintypes.DWORD(1024)
            buf = ctypes.create_unicode_buffer(size.value)
            if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
                return True, buf.value
            return True, ""
        finally:
            kernel32.CloseHandle(handle)
    return False, ""


def main() -> int:
    if not ROOT.is_dir():
        print(f"no instance root at {ROOT} (set PC_ROOT)")
        return 1

    print("== service ==")
    if not PID_FILE.is_file():
        print(f"no pid file at {PID_FILE}")
        return 1
    pid = PID_FILE.read_text(encoding="utf-8").strip()
    alive, cmdline = _pid_status(pid)
    if not alive:
        print(f"pid {pid} is not running")
        return 1
    print(f"pid {pid} alive")
    print(f"cmd {cmdline[:140]}")
    # The instance's own process, not a name match: the pid file is the seam, and
    # `bin/stop.sh` refuses to signal a pid it does not own.
    if "paperclip" not in cmdline:
        print(f"  WARNING: pid {pid} does not look like the Paperclip server; treat the rest as unverified")

    port, config_path, mode = _port()
    if not port:
        print("no instance config found; refusing to guess a port")
        return 1
    base = f"http://127.0.0.1:{port}"
    print(f"config {(config_path.name if config_path else '(none)')}")
    print(f"port {port}")
    # The configured mode is printed so it can be read next to the measured
    # refusal count below. It is configuration, not evidence: a server can be
    # configured `authenticated` and serve everything, which is exactly the case
    # the count exists to catch.
    print(f"configured deploymentMode {mode} (configuration, not evidence -- see the refusals below)")

    print()
    print("== anonymous reads: health may answer, data must not ==")
    refused = 0
    for label, path in (
        ("health        ", "/api/health"),
        ("companies     ", "/api/companies"),
        ("company agents", "/api/companies/default/agents"),
    ):
        status, body = _get(f"{base}{path}")
        print(f"{label} {status}  {body[:120]}")
        if path != "/api/health" and status in {401, 403}:
            refused += 1
    print(f"anonymous data routes refused: {refused}/2")

    print()
    print("== the worker row, through the credential that owns it ==")
    company_file = CREDENTIALS / "demo-company-id.txt"
    company = company_file.read_text(encoding="utf-8").strip() if company_file.is_file() else None
    board = CREDENTIALS / "board-integration-token.txt"
    reviewer = CREDENTIALS / "os-integration-reviewer.env"

    attempts: list[tuple[str, str | None]] = []
    if board.is_file():
        attempts.append(("board-integration-token", board.read_text(encoding="utf-8").strip()))
    if reviewer.is_file():
        attempts.append(("os-integration-reviewer", _env_file_token(reviewer)))

    workers: list = []
    for label, token in attempts:
        if not token:
            continue
        for company_id in [company, "default"]:
            if not company_id:
                continue
            status, body = _get(f"{base}/api/companies/{company_id}/agents", token=token)
            print(f"{label:<26} company={company_id[:8]}… -> {status}")
            if status == 200:
                try:
                    parsed = json.loads(body)
                except json.JSONDecodeError:
                    parsed = None
                workers = parsed if isinstance(parsed, list) else (parsed or {}).get("data") or []
                break
        if workers:
            break

    if workers:
        print(f"  worker count: {len(workers)}")
        for agent in workers[:5]:
            if isinstance(agent, dict):
                chain = (agent.get("orgChainHealth") or {}).get("status")
                print(
                    f"  {agent.get('name')}  adapter={agent.get('adapterType')}  "
                    f"status={agent.get('status')}  orgChainHealth={chain}"
                )
    else:
        print("  no stored credential could read the worker list; this row is UNVERIFIED today")

    print()
    print("no task submitted, no worker woken, no service touched, no credential printed")
    return 0 if refused == 2 else 1


if __name__ == "__main__":
    sys.exit(main())

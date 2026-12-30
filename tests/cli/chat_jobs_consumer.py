"""A real automation consumer of ``os-cli chat-jobs``, run as its own process.

It exists because interface-parity §4 asks for a consumer that *decides* from a
command's fields, not for another transcript: this reads the exit class, the
stdout stream and the diagnostic line, and prints one JSON decision. No TTY,
stdin closed, no credentials of its own beyond the environment it inherits.

It never prints a credential: the decision it emits quotes the exit class and a
short reason, and the caller's own assertion checks that the token value is
absent from this process's stdout.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys

EXIT_NAMES = {
    0: "ok",
    2: "usage",
    3: "auth",
    4: "rejected",
    5: "unavailable",
    6: "not_succeeded",
}


def main(argv: list[str]) -> int:
    origin = argv[1]
    command = [
        sys.executable, "-m", "swarm.core.swarm_cli", "chat-jobs", "list",
        "--conversation-id", "fixture-thread", "--json",
        "--base-url", origin, "--no-input",
    ]
    result = subprocess.run(
        command, stdin=subprocess.DEVNULL, capture_output=True, text=True,
        env=dict(os.environ), timeout=90,
    )
    code = result.returncode
    stdout = result.stdout
    stderr = result.stderr
    # A consumer's own rule, stated here rather than left implicit: a durable
    # submission is only worth making when the caller can read its receipt back.
    verdict = "submit" if code == 0 else "do_not_submit"
    reason = ""
    if code != 0:
        # First diagnostic line, minus the trailing "(exit N: …)" the CLI adds.
        reason = stderr.strip().splitlines()[0] if stderr.strip() else "no diagnostic"
        reason = reason.split(" (exit ")[0]
    decision = {
        "command": "chat-jobs list --json",
        "exit_code": code,
        "exit_class": EXIT_NAMES.get(code, "unknown"),
        "verdict": verdict,
        "reason": reason,
        "stdout_was_empty": stdout == "",
        "stderr_had_no_control_bytes": "\x1b" not in stderr,
        "stdout_decoded_as_json": _decodes(stdout),
    }
    print(json.dumps(decision))
    return 0


def _decodes(text: str) -> bool:
    if not text.strip():
        return False
    try:
        json.loads(text)
    except ValueError:
        return False
    return True


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
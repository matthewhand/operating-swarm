"""Synthetic-only Windows worker for PR #2368 native launch tests.

This file intentionally imports no Operating Swarm runtime or model code.
It must only be launched by the run-scoped native test harness.
"""
from __future__ import annotations

import argparse
import subprocess
import sys
import time
from pathlib import Path


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--mode", choices=("wait", "spawn", "emit", "flood"), required=True)
    p.add_argument("--ready", type=Path, required=True)
    p.add_argument("--late", type=Path, required=True)
    p.add_argument("--depth", type=int, default=0)
    p.add_argument("--delay", type=float, default=2.0)
    p.add_argument("--quiet-child", action="store_true")
    p.add_argument("--gate", type=Path)
    args = p.parse_args()

    # The optional gate is used for the nested W12 worker: no synthetic
    # side effects before its parent establishes Job Object membership.
    if args.gate is not None:
        cutoff = time.monotonic() + 1
        while not args.gate.is_file() and time.monotonic() < cutoff:
            time.sleep(0.02)
        if not args.gate.is_file():
            raise RuntimeError("synthetic worker never received owned-job gate")

    # Only paths supplied by the isolated test harness are writable.
    args.ready.touch()
    if args.mode == "emit":
        print("synthetic-stdout-marker-2368", flush=True)
        print("synthetic-stderr-marker-2368", file=sys.stderr, flush=True)
        return
    if args.mode == "flood":
        sys.stdout.buffer.write(b"x" * 300000)
        sys.stderr.buffer.write(b"y" * 300000)
        sys.stdout.flush()
        sys.stderr.flush()
        return
    if args.mode == "spawn" and args.depth > 0:
        child = [
            sys.executable, "-u", __file__, "--mode", "spawn",
            "--ready", str(args.ready.with_name(args.ready.name + ".child")),
            "--late", str(args.late), "--depth", str(args.depth - 1),
            "--delay", str(args.delay),
        ]
        if args.quiet_child:
            child += ["--quiet-child"]
        child_ready = args.ready.with_name(args.ready.name + ".child")
        subprocess.Popen(
            child,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL if args.quiet_child else None,
            stderr=subprocess.DEVNULL if args.quiet_child else None,
            close_fds=True,
        )
        # Required positive readiness: no false PASS if a grandchild never ran.
        cutoff = time.monotonic() + 0.75
        while not child_ready.is_file() and time.monotonic() < cutoff:
            time.sleep(0.01)
        if not child_ready.is_file():
            raise RuntimeError("synthetic descendant never reported readiness")
        return  # Parent exits only after its child has started.
    time.sleep(args.delay)
    args.late.touch()


if __name__ == "__main__":
    main()

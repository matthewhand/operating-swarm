#!/usr/bin/env python3
"""Opt-in Engineer and Skeptic seats (#1771).

Writes two designed CLI seats through ``swarm.core.router_designs.upsert_design``,
the same store as ``POST /v1/agents/design/``. The run validates the role and
the CLI model, then persists. It does not call a model provider and it does
not start a CLI.

Chief of Staff is not seeded. ``demo-opencode-dogfood`` stays out of
``DEMO_ROSTER_IDS``; that example is applied only when an operator asks.

    uv run python scripts/seed_opencode_dogfood_seats.py --dry-run
    uv run python scripts/seed_opencode_dogfood_seats.py

Cap: three concurrent runs of the pinned model. The Skeptic verdict workflow
id is ``submit_skeptic_verdict``.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Any

SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

PINNED_MODEL = "opencode/space-bunny-free"
# Retired or opt-in roles this seed must never write. ``chief_of_staff`` is
# retired; a seed that grew one would force a seat the programme leaves opt-in.
REFUSED_ROLES = frozenset({"chief_of_staff", "cos", "chief", "support"})

SEAT_SPECS: tuple[dict[str, Any], ...] = (
    {
        "agent_id": "dogfood-eng",
        "name": "Engineer",
        "kind": "cli",
        "cli": "opencode",
        "role": "engineer",
        "model": PINNED_MODEL,
        "specialty": "Implements the leaf the BA assigned",
    },
    {
        "agent_id": "dogfood-skeptic",
        "name": "Skeptic",
        "kind": "cli",
        "cli": "opencode",
        "role": "skeptic",
        "model": PINNED_MODEL,
        "specialty": "Reviews the engineer diff and posts PASS or FAIL",
        "description": "Verdict workflow id: submit_skeptic_verdict",
    },
)


def _refuse_forced_roles(specs: tuple[dict[str, Any], ...] | list[dict[str, Any]]) -> None:
    for raw in specs:
        role = str(raw.get("role") or "").strip().lower()
        if role in REFUSED_ROLES:
            raise ValueError(f"refusing to seed role {role}")


def apply_seed(
    specs: tuple[dict[str, Any], ...] | list[dict[str, Any]] | None = None,
    *,
    dry_run: bool = False,
) -> list[dict[str, Any]]:
    """Validate, and unless *dry_run*, upsert each seat. No provider call."""
    from swarm.core.router_designs import upsert_design, validate_design

    chosen = SEAT_SPECS if specs is None else tuple(specs)
    _refuse_forced_roles(chosen)
    written: list[dict[str, Any]] = []
    for raw in chosen:
        spec = validate_design(dict(raw))
        if dry_run:
            written.append(spec)
            continue
        written.append(upsert_design(dict(raw)))
    return written


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate the seats and print them. Do not write the design store.",
    )
    args = parser.parse_args(argv)
    try:
        written = apply_seed(dry_run=args.dry_run)
    except ValueError as exc:
        print(f"refused: {exc}", file=sys.stderr)
        return 1
    mode = "dry-run" if args.dry_run else "wrote"
    print(f"{mode}: {len(written)} seat(s); provider calls: 0; CoS: not seeded")
    for spec in written:
        print(
            f"{spec['agent_id']} role={spec.get('role', '')} "
            f"cli={spec.get('cli', '')} model={spec.get('model', '')}"
        )
    print("cap: 3 concurrent runs of the pinned model")
    print("verdict workflow id: submit_skeptic_verdict")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

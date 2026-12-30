"""Import the measured-layout gate registry and hand it back as data.

Why this exists
---------------
``webui/frontend/scripts/measureGates.mjs`` is the one place that says which
``measure-*.mjs`` harness ``npm run measure:ci`` runs. A test that wants to know
whether a harness is gated used to answer that by grepping ``measure-ci.mjs`` for
the harness's filename, and the grep was wrong in a way that shipped: a
registration parked in a comment contains the string, so the test passed, the gate
never ran, and nothing in the tree could tell the difference.

So this reads the registry the way the runner reads it — by importing it through
Node and asking it to print itself. A comment cannot be an element of an imported
array, and that is the whole reason the answer here is worth more than a match.

Two callers, one reader: ``tests/unit/test_measure_gate_registry.py`` asserts the accounting for every
harness at once, and the per-harness tests assert that their own subject is registered. They do not shell
out on their own, because two copies of this would be two places to forget to parse.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND = REPO_ROOT / "webui" / "frontend"
REGISTRY = FRONTEND / "scripts" / "measureGates.mjs"

NODE = shutil.which("node")


def load_registry() -> dict[str, list[dict[str, str]]]:
    """Return ``{"gates": [...], "manual": [...]}`` from the real module.

    Raises ``RuntimeError`` when Node is missing, rather than returning an empty
    list: a caller that got an empty list would report "nothing is registered",
    which is a claim about the tree dressed up as a skip.
    """
    if NODE is None:
        raise RuntimeError("node is required to import the measured-layout gate registry")
    completed = subprocess.run(
        [NODE, str(REGISTRY)],
        capture_output=True,
        text=True,
        check=True,
        cwd=FRONTEND,
        timeout=120,
    )
    payload = json.loads(completed.stdout)
    if set(payload) != {"gates", "manual"}:
        raise RuntimeError(f"unexpected registry shape: {sorted(payload)}")
    return payload

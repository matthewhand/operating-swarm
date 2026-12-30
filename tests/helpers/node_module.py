"""Import a Node ES module from ``webui/frontend/scripts`` and hand it back as data.

Why this exists
---------------
Two facts about this tree make "just import it" unavailable from pytest, and both
of them have already bitten a check here:

- **The vitest ``include`` glob is ``src/**``.** A harness lives in
  ``webui/frontend/scripts``, outside it. ``test_measure_gate_registry.py``
  documents that widening the glob to reach a script runner is a bigger change
  than driving it from here, and copying a module's logic into TypeScript is
  worse: the bug being guarded is a divergence, and a second copy drifts from the
  moment it is written.

- **Some of those modules run work on import.** ``measureGates.mjs`` is safe —
  it prints itself behind an ``import.meta.url`` guard — but
  ``measure-chat-chrome.mjs`` builds a probe page and drives Chromium from its
  last line. A test that imported it to reach one exported function would measure
  real layout as a side effect of collecting assertions.

So a module that wants to be testable has to be *side-effect free*, and this is
how a pytest reaches one. It runs a tiny ESM driver with ``node -e`` from the
``scripts/`` directory — so the relative import specifier resolves against the
real tree — and parses what the driver prints. Nothing is imported into Python,
nothing is re-implemented, and the value under test is the one that ships.

One reader for every caller: a harness rule with its own ``subprocess.run`` here
would be a second place to forget that the module runs nothing on import.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND = REPO_ROOT / "webui" / "frontend"
SCRIPTS = FRONTEND / "scripts"

NODE = shutil.which("node")

#: The body a driver must have: something that prints JSON and nothing else.
#: Callers get this as ``make_driver`` rather than a bare string so the required
#: shape is written down once.
_DRIVER_TEMPLATE = """\
import * as target from {specifier}

const answer = await Promise.resolve({body})
process.stdout.write(JSON.stringify(answer))
"""


def call_module(body: str, *, module: str) -> Any:
    """Run ``body`` with ``module``'s exports bound to ``target``; return its JSON.

    ``body`` is JavaScript that must resolve to a JSON-serialisable value. It is
    evaluated with Node, so it can be an arbitrary expression over real exports —
    which is the point: the assertion runs against the shipped code rather than a
    reimplementation of it.

    Raises ``RuntimeError`` when Node is missing, for the same reason
    ``measure_registry.load_registry`` does: an empty answer here would read as
    "nothing violates this", which is a claim about the tree dressed as a skip.
    """
    if NODE is None:
        raise RuntimeError(f"node is required to import {module}")
    # Quoted, because an unquoted `./chatChromeIconBox.mjs` is a syntax error in
    # an import specifier — `node -e` reports it against the eval'd source rather
    # than resolving it as a path.
    specifier = f"'./{module}'"
    driver = _DRIVER_TEMPLATE.format(specifier=specifier, body=body)
    # `cwd` is the scripts directory, so the relative specifier resolves and a
    # driver that itself imports a sibling module finds it.
    completed = subprocess.run(
        [NODE, "--input-type=module", "-e", driver],
        capture_output=True,
        text=True,
        cwd=SCRIPTS,
        timeout=120,
    )
    if completed.returncode != 0:
        raise RuntimeError(f"node driver for {module} failed: {completed.stderr.strip()}")
    try:
        return json.loads(completed.stdout)
    except json.JSONDecodeError as exc:  # pragma: no cover - defensive
        raise RuntimeError(f"node driver for {module} printed non-JSON: {completed.stdout[:400]!r}") from exc

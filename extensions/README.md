# `extensions/` — agent-harness extension catalog

Packages that plug Operating Swarm into a third-party agent harness by running
inside *that* harness, rather than as a seat in this product. One package is
here: [`pi-operating-swarm/`](./pi-operating-swarm/).

These are separate npm packages with their own `package.json`. They are not part
of the `webui/frontend` build, and nothing under `webui/frontend/src` imports
them.

| Package | Manifest | What it is |
|---|---|---|
| [`pi-operating-swarm`](./pi-operating-swarm/) | [`package.json`](./pi-operating-swarm/package.json) | Extension for the Pi agent harness. Registers Swarm-side tools and lifecycle hooks into Pi's extension host so a Pi child can act as a seat's engine, with a fail-closed approval barrier on tool calls. |

## `pi-operating-swarm/` contents

| Path | Role |
|---|---|
| [`src/index.ts`](./pi-operating-swarm/src/index.ts) | The extension: Swarm context, a delegation seam, and the tool-call gate, over locally declared structural types. |
| [`src/index.test.ts`](./pi-operating-swarm/src/index.test.ts) | Gate contract tests, including the deny paths. |
| [`tsconfig.json`](./pi-operating-swarm/tsconfig.json) | `strict`, `noEmit`, includes `src/**/*.ts`. |
| [`vitest.config.ts`](./pi-operating-swarm/vitest.config.ts) | Node environment, includes `src/**/*.test.ts`. |
| [`README.md`](./pi-operating-swarm/README.md) | The in-package document. Read it before treating the barrier as load-bearing: it records which two parts of the seam are assumed rather than verified. |

The manifest is deliberately small: `private: true`, one `typecheck` script, and
`@earendil-works/pi-agent-core` as a peer dependency rather than a pinned one.

## Where the Python side lives

Two modules in the product name this extension and carry the other half of the
seam: `src/swarm/core/pi_rpc_driver.py` (reads the child's request) and
`src/swarm/core/pi_belay_gate.py` (answers through REQ-55 `belay_tool_gate`).
`docs/adr/pi-harness-evaluation.md` records the phasing.

Nothing routes a live seat through this extension yet, which is why the type gap
documented in the package README is inert today and load-bearing the moment one
does.

## Verification status

This directory is outside the gates in [Contributing guide](../CONTRIBUTING.md) §2. The
frontend's `vite.config.ts` collects `src/**/*.{test,spec}.{ts,tsx}` relative to
`webui/frontend`, so these files are not collected there, and the package's own
`package.json` defines only `typecheck` — there is no in-tree script that runs
`src/index.test.ts`. Treat "the gates passed" as saying nothing about this
package: run its commands from this directory and say in the change which ones
you ran.

## Adding an extension

One directory per harness, with its own manifest and its own README. State
plainly which parts of the harness surface are verified and which are assumed —
a prototype that looks finished is worse than one that admits the gap. Do not
add an npm dependency to `webui/frontend` to share code with it; the two
packages version independently.
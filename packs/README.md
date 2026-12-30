# `packs/` — vendored team-pack catalog

Third-party template material that is copied into Operating Swarm seats rather
than executed by them. One pack is vendored: [`teamai/`](./teamai/).

Nothing here is Python that the product imports. `src/swarm/` reads these files
through one module, and only as text.

| Pack | What it is | Read by |
|---|---|---|
| [`teamai/`](./teamai/) | A TeamAI template checkout: reviewer agent prompts, shared rule files, a roster document, and the MIT notices that travel with them. | `bundled_pack_root()` in `src/swarm/core/teamai_import.py` |

## `teamai/` contents

| Path | Role |
|---|---|
| [`team-pack.json`](./teamai/team-pack.json) | Roster document. Three members, each `kind: api` with a `source: blueprint:<id>` and a role (`skeptic`, `gate`, `engineer`); `wires.handoff` and `wires.as_tool` are both `true`. |
| [`agents/`](./teamai/agents/) | Three reviewer prompts: `code-reviewer.md`, `database-reviewer.md`, `security-reviewer.md`. |
| [`rules/common/`](./teamai/rules/common/) | Ten rule files — `agents`, `code-review`, `coding-style`, `development-workflow`, `git-workflow`, `hooks`, `patterns`, `performance`, `security`, `testing`. |
| [`ATTRIBUTION.md`](./teamai/ATTRIBUTION.md) | Copyright notices and the upstream → Operating Swarm mapping. |
| [`UPSTREAM_ATTRIBUTION.md`](./teamai/UPSTREAM_ATTRIBUTION.md) | Per-file mapping to upstream paths, with the fetch date. |
| [`LICENSE`](./teamai/LICENSE) | MIT text for the ECC-derived content. |
| [`LICENSE-mattpocock`](./teamai/LICENSE-mattpocock) | MIT text for the Matt Pocock content. |

## How it is consumed

`translate_teamai_repo(bundled_pack_root())` reads the pack and emits a plan;
`swarm-cli teamai-import` prints that plan and, with `--write`, copies
`SKILL.md` trees into a skills directory. The module docstring in
`src/swarm/core/teamai_import.py` states the contract, and it is narrower than
the layout suggests:

- `rules/` becomes one shared baseline skill, `skills/teamai-baseline/SKILL.md`.
  Its generated body carries the attribution lines pointing back here.
- Reviewer prompts are stored as reviewer specs on the three existing roles.
  They are ordinary `api` blueprints; `teamai-cli` is not a seat kind.
- Files are copied, never executed. Hooks are skipped, MCP servers are listed
  rather than installed, model pins outside the API namespace are dropped, and
  `.env` files are not read.

The pack is a fixture and a template source, not an installed seat roster.

## What asserts on it

`tests/core/test_teamai_import_1366.py` reads `bundled_pack_root()` directly and
asserts on the roster, the baseline skill, the licence files, and the written
plan. Treat a rename here as a test change, not a documentation change.

## Licence files are load-bearing

`packs/teamai/LICENSE` and `skills/mattpocock/LICENSE` are both asserted to
exist. If vendored content moves or is refreshed from upstream, the notice files
move with it in the same change; keeping the code and dropping the notices
breaks a gate and loses the attribution the content is licensed under.

## Bundled packs are not marketplace packs

Community team packs are fetched at runtime by
`src/swarm/core/marketplace_catalog.py` and share the `team-pack.json` filename,
but they arrive from outside the repository and are not stored here. See
[`docs/MARKETPLACE.md`](../docs/MARKETPLACE.md).

## Adding a pack

One directory per upstream template. Keep the upstream layout inside it, keep
its licence text and an `ATTRIBUTION.md` with the upstream URLs and the fetch
date, and add the test that covers the new pack before the code that reads it.
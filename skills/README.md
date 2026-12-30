# `skills/` — Agent Skills catalog

A **skill** is a directory holding a `SKILL.md`: YAML frontmatter (`name`,
`description`) plus a markdown body of instructions, with any helper files
bundled beside it. The format follows Anthropic's Agent Skills open standard,
which is why a skill authored here also loads in Claude Code and the Skills API
unchanged. [`docs/SKILLS.md`](../docs/SKILLS.md) documents the HTTP and composer
surfaces; this file is the catalog.

This README is not a skill — the walker collects `SKILL.md` only.

## Discovery

`swarm.core.skills.discover_skills()` (`src/swarm/core/skills.py`) is the one
walker:

1. `skills_root()` → `<project_root>/skills`, then the user data dir's `skills`
   directory as an overlay, so an installed copy wins over the bundled one.
2. `rglob("SKILL.md")`, sorted, first-wins on name.
3. Frontmatter is validated; a malformed skill is skipped and never raises.
4. `swarm-cli skills --dir <path>` overrides the roots; `--show <name>` prints
   one skill, `--json` emits the catalog.

Validation is enforced by the parser, not by convention: `name` is 1–64
characters of lowercase letters, digits and hyphens and may not contain
`anthropic` or `claude`; `description` is required and capped at 1024
characters; an empty body is an error.

## Inventory

| Directory | Contents | Provenance |
|---|---|---|
| [`conventional-commit/`](./conventional-commit/) | One Conventional Commits message from a description or a diff. | In-tree. |
| [`counting-lines/`](./counting-lines/) | Exact non-blank line count, via bundled `count.py`. | In-tree. |
| [`ddg-search/`](./ddg-search/) | Keyless web search, via bundled `search.py`. | In-tree. |
| [`orca-cli/`](./orca-cli/) | Drives a running Orca ADE through its JSON CLI, via bundled `drive.py`. | In-tree. |
| [`reviewing-code/`](./reviewing-code/) | Review a diff or file and return prioritised findings. | In-tree. |
| [`self-update-pr/`](./self-update-pr/) | Opens a real GitHub pull request from an in-app coding CLI seat — the self-update path. | In-tree. |
| [`support-session-ownership/`](./support-session-ownership/) | First-run journey plus when the product owns a thread versus a CLI or remote session. | In-tree. |
| [`writing-changelog/`](./writing-changelog/) | A Keep a Changelog entry from a description or a git log. | In-tree. |
| [`ecc/`](./ecc/) | Six skills — `api-design`, `backend-patterns`, `database-migrations`, `error-handling`, `security-review`, `tdd-workflow` — carrying `metadata.origin: ECC`. | Adapted from [affaan-m/everything-claude-code](https://github.com/affaan-m/everything-claude-code) (MIT); notices in [`packs/teamai/ATTRIBUTION.md`](../packs/teamai/ATTRIBUTION.md). |
| [`mattpocock/`](./mattpocock/) | Five skills — `domain-modeling`, `grill-me`, `grilling`, `research`, `tdd` — plus its own [`LICENSE`](./mattpocock/LICENSE). | Adapted from [mattpocock/skills](https://github.com/mattpocock/skills) (MIT); per-file mapping in [`packs/teamai/UPSTREAM_ATTRIBUTION.md`](../packs/teamai/UPSTREAM_ATTRIBUTION.md). |
| [`teamai-baseline/`](./teamai-baseline/) | Shared rules baseline assembled from [`packs/teamai/rules/common/`](../packs/teamai/rules/common/); its body carries the upstream copyright lines. | Generated from the vendored pack by `src/swarm/core/teamai_import.py`. |

Upstream names are kept intact inside `ecc/` and `mattpocock/` so the mapping
back to their sources stays readable; the attribution files are the authority
on which file came from where.

## Tests that read this directory by path

Discovery is dynamic, but a directory move is not invisible to the suite. These
assert on skill names, bodies or paths:

- `tests/core/test_skills.py` — the six in-tree skills named above must be
  discoverable and standard-compliant, including `"use when"` in the
  description.
- `tests/core/test_skill_ddg_search.py`, `tests/core/test_skill_orca_cli.py` —
  each loads its own bundled script and asserts it appears in `assets`.
- `tests/core/test_teamai_import_1366.py` — the generated baseline skill and
  `skills/mattpocock/LICENSE`.
- `tests/blueprints/test_support.py`, `tests/unit/test_req169_composer_slash_catalog.py`,
  `tests/api/test_skills_api.py`, `tests/cli/test_skills_command.py` — the
  support fixture, the composer slash catalog, the HTTP list/detail responses,
  and the CLI's list and `--show` output.

A rename is a behaviour change: update the catalogue surfaces and the tests
together, in one change.

## Adding a skill

Put it in its own directory named for the skill, with `SKILL.md` at the top
level and any helper script beside it. Write the description to say what the
skill does *and* when to reach for it — `tests/core/test_skills.py` holds the
in-tree set to that, and a description nobody can match against is a skill
nobody attaches.

Keep credentials, host addresses and operator-specific values out of a skill:
it is copied onto seats and onto other people's machines.

Cover the new skill per [Contributing guide](../CONTRIBUTING.md) §4, and if it is vendored
rather than authored here, ship its licence text in the same change.
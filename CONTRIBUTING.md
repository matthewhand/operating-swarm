# Contributing to Operating Swarm

Thank you for your interest in contributing to Operating Swarm.

Operating Swarm is developed on the private repository (`matthewhand/open-swarm-private`). All issues, pull requests, and commits go to the private repository; never upstream.

Canonical engineering rules, architectural invariants, and mandatory verification gates are defined in [Contributing guide](CONTRIBUTING.md). All contributors must review [Contributing guide](CONTRIBUTING.md) before submitting changes.

## Development Setup

### Private Worktrees and Isolated Virtual Environments

Development is conducted in isolated git worktrees branched from `origin/main`.

Each worktree **must maintain its own independent virtual environment**:

```bash
git clone https://github.com/matthewhand/open-swarm-private.git
cd open-swarm-private
uv sync --all-extras
```

`uv sync --all-extras` installs the project and all extras into `.venv/`. Reusing another worktree's virtual environment inherits its editable-install `.pth` file, causing tests to silently import code from another checkout. `tests/unit/test_gate_measures_this_tree.py` enforces this isolation.

Backend development requires **Python >= 3.12** and [uv](https://docs.astral.sh/uv/).

### Frontend Dependencies

The web UI lives in `webui/frontend/` and requires **Node >= 24**:

```bash
cd webui/frontend
npm ci
npm run build
```

ESLint 8.57.1 uses a development-only override for `file-entry-cache` 8.0.0.
This pin exceeds ESLint’s declared range but keeps the same `cache.js` implementation
as 6.0.1. It brings in `flat-cache` 4, removing the `rimraf` 3 and `glob` 7 dependency
chain. Recheck the override when upgrading ESLint.

Docker builds bake the frontend distribution into the image. For local backend-only development, Django provides template-based fallback views when `webui/frontend/dist/` is absent.

## Mandatory Verification Gates

Verification policy is strictly defined in [Contributing guide](CONTRIBUTING.md). Running a test subset or type-checking alone is never a substitute for the full test suites and build gates. Never claim hosted checks executed when they did not.

Before submitting a pull request, run all applicable verification gates:

```bash
uv run --no-sync pytest          # 1. Whole backend test tree, no -x, no subset
cd webui/frontend
npm test                         # 2. Vitest frontend test suite
npm run type-check               # 3. TypeScript type check (tsc --noEmit)
npm run build                    # 4. Vite build + bundle budget check
npm run measure:ci               # 5. Measured layout (required if rail, composer, chat chrome, or CSS changed)
```

Linting files you touch:

```bash
uv run ruff check src tests
```

Ensure files you modify are ruff-clean and introduce no new warnings.

## Pull Requests and Commit Standards

- **Conventional Commits**: Write clear, conventional commit messages matching repository history (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`).
- **Small and focused**: One logical change per pull request, accompanied by a concise description of what changed and the evidence verifying it.
- **Documentation integrity**: Feature descriptions and status claims must reflect landed code rather than unverified plans.
- **Rebase-or-close window** ([#247](https://github.com/matthewhand/open-swarm-private/issues/247)): Branches age out rapidly. Under the **rebase-or-close window**, a pull request that stays **conflicting** with `main` for **>48h** receives a nudge comment. After **>72h** still conflicting, it is closed as superseded. Before reviewing a stale branch, grep `main` for the fix (check-if-fixed first). Before closing, salvage unique regression tests or file a successor issue with a port inventory. Stacked PRs must name their **base PR** in the body. Triage notes: internal reference omitted from source export.
- **CI failure triage**: If Actions reports a failure with no executed steps, inspect the run annotations and account settings. Billing or spending limits are possible causes; empty steps alone do not establish the cause or a test result. Run the required local gates and report hosted checks as unexecuted when appropriate.

## Canonical Documentation Links

- User Guide: [docs/guides/user-guide.md](docs/guides/user-guide.md)
- Configuration Reference: [docs/reference/configuration.md](docs/reference/configuration.md)
- Developer Documentation: [docs/developer/README.md](docs/developer/README.md)
- Documentation Index: [docs/README.md](docs/README.md)
- Architecture Invariants & Verification Gates: [Contributing guide](CONTRIBUTING.md)
- Feature Status & Evidence: [Feature status](FEATURE_STATUS.md) and [FEATURE_STATUS.md](FEATURE_STATUS.md)
- Strategic Roadmap: internal reference omitted from source export and [ROADMAP.md](ROADMAP.md)

## License

By contributing, you agree that your contributions are licensed under the MIT license (see [LICENSE](LICENSE)).

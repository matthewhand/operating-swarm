# Operating Swarm quickstart

Compatibility page. The full CLI reference is the
[user guide](guides/user-guide.md). Configuration schema is the
[configuration reference](reference/configuration.md). Container install is
[DEPLOYMENT.md](DEPLOYMENT.md). Auth is [AUTH.md](AUTH.md).

In-product Support quotes the four sections below by heading
(`src/swarm/core/support_context.py`). Keep those headings. Do not grow a
second guide here.

Day-to-day operator UI is Django trailing-slash routes
(`/teams/launch/`, `/blueprint-library/`, `/settings/`). The React SPA keeps
`/` and `/chat`. REST `/v1/*` uses Bearer or a session. Websocket chat needs
a Django session cookie. Bearer does not authenticate websockets (close
**4401**).

Requirements: Python >= 3.12. Node >= 24 only when building the frontend.
In this checkout, `uv sync --all-extras` in **this** worktree. Do not reuse
another worktree's `.venv`. Console scripts are `oswarm` (preferred), `os-cli` and `os` (legacy compatibility aliases), and `os-api`.
There is no `swarm-cli` script.

Blueprints are **CLI/API only**. They do not ship a webpage.

## 2. Install a Blueprint

`compile` builds a local executable with PyInstaller. `install` and
`install-executable` are the same command.

```bash
oswarm list
oswarm compile codey
```

The executable is placed in `~/.local/share/swarm/bin/`. Add that directory
to `PATH` to run it by name. With `SWARM_TEST_MODE=1`, `compile` writes a
shell shim instead of a PyInstaller binary.

## 2b. Create Your Own Team (Wizard)

`oswarm wizard` scaffolds an `ApiKindBase` blueprint file. It does not create
a `/v1/teams` profile alias and it does not create a `TeamKindBase` seat.

```bash
oswarm wizard
oswarm wizard --non-interactive \
  --name my_team \
  --role "planner:Break work into steps" \
  --role "implementer:Apply changes" \
  --output-dir ./my_blueprints
```

Flags (`oswarm wizard --help`): `--name` / `-n`, `--role` / `-r` (repeatable),
`--no-shortcut`, `--output-dir`, `--non-interactive`.

Output: `<output-dir>/<slug>/blueprint_<slug>.py`, and a CLI shortcut unless
`--no-shortcut` is set.

## 4. Configure Your LLM Provider

Set credentials in the environment or a gitignored `.env`. Do not commit
keys or vendor model ids.

```bash
oswarm config init
oswarm config list --section llm
oswarm config add --section llm --name default --json \
  '{"provider":"openai","model":"${LLM_MODEL}","api_key":"${OPENAI_API_KEY}","base_url":"${LLM_BASE_URL}"}'
```

`config init` refuses to overwrite an existing file unless `--force` is set.
Profile **names** are keys in `swarm_config.json`. The provider's model id
belongs in `model`. Copy [`swarm_config.example.json`](../swarm_config.example.json)
or edit the JSON by hand.

In the SPA, Settings → LLM profiles is `/chat?settings=llm-profiles`.
Full schema and environment variables:
[configuration reference](reference/configuration.md).

## 5. Run a Blueprint

```bash
oswarm launch codey --message "Say hello"
```

`launch` runs the compiled executable when one exists, otherwise the user
source, otherwise the bundled source. `SWARM_TEST_MODE=1` makes blueprint
output deterministic without a provider key.

Choose a profile with `DEFAULT_LLM` (default profile name `default`).
See the [user guide](guides/user-guide.md) for hooks, the TUI (`oswarm` with no
subcommand), skills, and Mixture of Agents.

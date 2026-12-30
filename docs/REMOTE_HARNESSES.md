# Remote harnesses — Hermes, OpenMausBot, Rakazo, Herdr, nested swarm

**Remote** is one user-facing kind. Concrete remotes **implement**
[`RemoteHarness`](./adr/011-remote-harness.md) (REQ-203 / #680). Herdr is a
Remote implementation, not a fifth kind.

| Implementation | `impl` id | Transport | Live verbs | Optional `operate` (computer) |
|----------------|-----------|-----------|------------|-------------------------------|
| **Hermes** | `hermes` | HTTP | health, list, send | no |
| **OpenMousBot** | `omb` | HTTP | health, list, send | yes — stub (`computer-status` / `computer-screenshot`) until ADR-007 Phase 3 |
| **Rakazo** | `rakazo` | HTTP | health, list, send | yes — stub until ADR-007 Phase 3 |
| **Herdr** | `herdr` | CLI local / SSH remote | health, list, send, interrogate | no |
| **Slack (NemoHermes)** | `slack` | Slack Web API | health, list, send | no |
| **Nested open-swarm** | `swarm` (`open-swarm`) | HTTP | health, list, send | no |
| **TrueForge** | `trueforge` | HTTP | health, list, send, routines | no |
| **Tencent Octop** | `octop` (`tencent-octop`) | HTTP + WebSocket | health, list, send | no — experts and AgentTeams stay inside Octop |
| **Open WebUI** | `openwebui` (`open-webui`) | HTTP | health, list, send | no — **external** Open WebUI, not OS WebUI |

Typed protocol: `from swarm.core.remote_harness import RemoteHarness`. Settings
`GET /v1/remotes/` `kinds[]` uses `kind=remote` and `id`/`impl` as the
discriminator. Add-agent Remote tab lists these impls — not a parallel Herdr kind.

> **Letta is no longer a remote impl.** Letta is reached as a plain
> OpenAI-compatible **API provider/profile** (Settings → Providers: `base_url`
> + `api_key` + `model`). A stale `remotes.letta` entry in `swarm_config.json`
> is ignored/dropped honestly — remove it and add the API profile instead.

Operating Swarm can sit **in front of** other agent harnesses: configure them, check
they are up, and send work through **their** APIs. This is not a concurrent
Grok / OMB / Rakazo seat clone, and **Grok-Bot chrome is not claimed live**.

**Team vocabulary (REQ-11 / REQ-57):** a Team is how you wire API agents, CLI
agents, and **remote** agents (Hermes / OMB / Rakazo / nested open-swarm) so
they can see and talk to each other via openai-agents **handoff / as_tool**.
Those remotes are Team *members* (`consult_hermes`, `consult_omb`,
`consult_rakazo`, `consult_swarm`). **Herdr** is also a remotes kind, but it
is **SSH-shaped** (local Herdr vs SSH to a Herdr host + its CLIs) — not
another HTTP remote. See [HERDR.md](./HERDR.md) (REQ-100 / #463).

That is **not** the Django `/teams/` JSON registry. `/teams/` today is
LLM-profile aliases (`DynamicTeamBlueprint`). New copy should not call those
aliases “teams”; prefer **Profiles**. `GET /v1/remotes/` and
`GET /v1/agent-team/` repeat this collision in `vocabulary` + `team_members`.

Place or unplace remotes in that Team (`agent_team.members` in
`swarm_config.json`; missing key = hermes/omb/rakazo placed; `swarm` stays
catalog-only until you `place` it — do not auto-add this instance as its own
remote; `[]` = empty Team):

```bash
swarm-cli remotes team
swarm-cli remotes unplace rakazo
swarm-cli remotes place rakazo
```

REST: `GET /v1/agent-team/` · `PATCH /v1/agent-team/` `{"members":["hermes","omb"]}`
or `{"place":"rakazo"}` / `{"unplace":"hermes"}`. `remote_harness` only attaches
`consult_*` as_tool specialists for **placed** members.

LAN LLM for *this* swarm: `http://198.51.100.30:8000/v1`. Do **not** point remotes
at Fly open-litellm.

This environment could not TCP-reach `198.51.100.36` / `198.51.100.32` (cloud VM, no
LAN). Defaults below are operator facts already present in `harness_fleet`
plus the published APIs for those products. Health fails honestly when the
box is down.

Remotes are **opt-in**. Settings → Remotes starts empty (no Hermes / OpenMousBot /
Rakazo card) until you **+ Add remote**. Kind `hermes` is complete: after add
(base URL + api-key-env *name* only) Settings can health / list / send.

## Configure (persist)

Kind defaults (override when adding). Unused kinds are not pre-seeded cards:

| Remote | Host | Default base URL | Auth env |
|---|---|---|---|
| **hermes** | dev-worker-gpu | `http://198.51.100.36:8642` (UI `:9119`) | `HERMES_API_KEY` (Hermes `API_SERVER_KEY`) |
| **omb** | Windows2 | `http://198.51.100.32:8802` | `OMB_API_KEY` (optional Bearer) |
| **rakazo** | Windows2 | API `http://198.51.100.32:3100`, UI `:5173`, tree `C:\rakazo` | `RAKAZO_API_KEY` and/or `RAKAZO_SESSION_COOKIE` |
| **swarm** | another open-swarm process | stub `http://127.0.0.1:9` (not this listen URL) | `SWARM_REMOTE_API_KEY` (Bearer; env var name only) |
| **trueforge** | local/remote | `http://127.0.0.1:8791` (IPv4; `localhost` rewrites to this — TrueForge binds v4 only) | `TRUEFORGE_API_KEY` (optional Bearer). An instance left in its default `STANDALONE` mode has **no data-API gate**, so a `2xx` here does not mean the read was authenticated — see internal reference omitted from source export |
| **openwebui** | your Open WebUI | `http://127.0.0.1:8080` | `OPENWEBUI_API_KEY` (Bearer; env var name only). External Open WebUI — not OS WebUI. |

```bash
swarm-cli remotes set hermes --base-url http://198.51.100.36:8642 --api-key-env HERMES_API_KEY
swarm-cli remotes set omb --base-url http://198.51.100.32:8802 --api-key-env OMB_API_KEY
swarm-cli remotes set rakazo --base-url http://198.51.100.32:3100 --ui-url http://198.51.100.32:5173 --api-key-env RAKAZO_API_KEY --session-cookie-env RAKAZO_SESSION_COOKIE
swarm-cli remotes set swarm --base-url http://127.0.0.1:9 --api-key-env SWARM_REMOTE_API_KEY
swarm-cli remotes set trueforge --base-url http://127.0.0.1:8791 --api-key-env TRUEFORGE_API_KEY
```

Nested swarm is a **normal deploy** (own process, own local DB). Point
`--base-url` at that child's listen URL. v1 refuses a swarm URL that matches
this server's listen URL (`PORT` / `SWARM_LISTEN_URL`). A child is not
required to nest the parent. Tests use `http://127.0.0.1:9` and `CHANGE_ME`.

Rakazo RPC auth is env/secret-store only: export `RAKAZO_SESSION_COOKIE`
and/or `RAKAZO_API_KEY`. Config stores names / `${RAKAZO_SESSION_COOKIE}` /
`CHANGE_ME` — never cookie or token values.

Equivalent persist:

* `PATCH /v1/remotes/hermes/` `{"base_url":"http://198.51.100.36:8642","api_key":"${HERMES_API_KEY}"}`
* `swarm-cli config add --section remotes --name hermes --json '{...}'`
* Edit `~/.config/swarm/swarm_config.json` → `"remotes"` (or `SWARM_CONFIG_PATH`)

Env overrides win over the file: `HERMES_BASE_URL`, `OMB_BASE_URL`, `RAKAZO_BASE_URL`, `SWARM_REMOTE_BASE_URL`, `TRUEFORGE_BASE_URL`, `ANYTHINGLLM_BASE_URL`, `OPENWEBUI_BASE_URL`.

Settings → **Remotes** lists only added remotes (secrets redacted). Missing
catalog is empty, not a default Hermes card. `swarm-cli remotes get hermes`
prints the redacted view after add.

## Health

```bash
swarm-cli remotes health
curl -X POST http://127.0.0.1:8000/v1/remotes/hermes/health/
```

One TCP connect + one HTTP GET. **No retries, no crash-loop.** DOWN is a
report, not an exception. Auth-gated 401/403 on a live port counts as **UP**
(endpoint is alive).

| Remote | Probe |
|---|---|
| Hermes | `GET /health` → `{"status":"ok"}`; version via `GET /v1/models` |
| OMB | `GET /api/health` → `{"app":"openmausbot",...}` |
| Rakazo | `GET /health` → `{"ok":true,"runtime":"pi",...}` |
| Nested swarm | `GET /health` → `{"status":"ok"}`; version via `GET /v1/models`. The verdict's `detail` also names the **send mode** — `responses`, `completions` or `unknown` |
| TrueForge | `GET /healthz` → `{"status":"ok","version":"..."}` |
| Tencent Octop | `GET /api/health` → `{"ok":true,...}` (no auth) |
| **Herdr** | **Not HTTP.** Local: `herdr workspace list`. Remote: `ssh user@host -- herdr workspace list` (stub SSH in tests). |

## Operate today vs not

| Remote | List | Send / start a job | Gap |
|---|---|---|---|
| **Hermes** | `GET /v1/models`, `GET /api/sessions`, `GET /api/jobs` | `POST /v1/runs` `{"input":"..."}` | Needs Bearer `API_SERVER_KEY`. Do not bounce Hermes to read config; do not delete `SKILL.md`. Dashboard `:9119` is not the operate API. |
| **OMB** | `GET /api/bots` | `POST /api/bots/{id}/messages` `{"text":"..."}` (202). Creates a bot if none exist. | HTTP only — no OMB source clone. Upstream default bind is `127.0.0.1:8799`; this LAN install is `:8802`. |
| **Rakazo** | `POST /rpc/bots/list` | `POST /rpc/threads/send` `{botId,text}` | **Better Auth session required** for RPC. Public `GET /health` works without auth. Export `RAKAZO_SESSION_COOKIE` (Cookie) and/or `RAKAZO_API_KEY` (Authorization Bearer) via env/secret-store — names only in config (`CHANGE_ME`). No unauthenticated job API in upstream. |
| **swarm** | `GET /v1/blueprints/` (fallback `GET /v1/models/`) | `POST /v1/responses/` `{"model":"<blueprint>","input":…,"store":true}` — **Responses-first**. Turn 2 sends `{"input":<new prompt>,"previous_response_id":"resp_…"}` and nothing else; the returned `resp_…` is kept as the Remote session key, so the transcript is never resent. Falls back to `POST /v1/chat/completions/` `{"model":"<blueprint>","messages":[…]}` **only** when the child has no `/v1/responses` | Network remote only. Unreachable child is the same DOWN / operate-fail as other remotes (no hang). Do not persist this process listen URL. A Completions turn has **no server session** — the child forgets it, so nothing carries into the next turn. |
| **swarm** — send mode | — | `swarm-cli remotes health` and `POST /v1/remotes/swarm/health/` name the send mode in the verdict's `detail`: `responses`, `completions`, or `unknown` | `unknown` means the child would not say — an auth gate answers before routing, so the mode is reported as unverified rather than guessed. `operate` payloads carry `data.mode`, and a fallback turn also carries `gap: "swarm_responses_unavailable"` and prefixes its reply with the degradation, because a successful send renders only its reply. |
| **TrueForge** | `GET /api/v1/agents` — rows are **agents**, not sessions (`resume_key: session_id` in the list payload, #425) | `POST /api/v1/sessions` + `POST /turns` + poll `GET /turns/{id}` + `GET /events` | Async sessions/turns/events job workflow. The send resume key is a **session id**: pass an agent id (e.g. a list row) and `send` starts a session for that agent instead of returning `404 Session not found`; if no session can be started it says so (`trueforge_no_session`). Optional Bearer auth via `TRUEFORGE_API_KEY`. Send polls until the turn finishes. The poll budget is `SWARM_TRUEFORGE_TIMEOUT` when that value is **above** 180s; a lower setting (including 90s) is raised to the 180s floor — a one-token resume measured 46–59s ([#1307](https://github.com/matthewhand/open-swarm-private/issues/1307)). |
| **Tencent Octop** | `GET /api/agents` — rows are Octop agents, including AgentTeams (`resume_key: agent_id:thread_id`). Threads: `GET /api/agents/{id}/threads` | WebSocket `/api/agents/{id}/chat/ws?token=` frame `{"type":"user_turn","text":…}` until host `done` | One remote. Do not re-model experts or AgentTeams as OS seats. Bearer JWT via `OCTOP_API_KEY` (`POST /api/auth/login` `access_token`). No OS model pin. Opt-in. |
| **Open WebUI** | `GET /api/v1/chats/` (search: `GET /api/v1/chats/search?text=`) | `POST /api/chat/completions` `{chat_id, messages, stream}` then `POST /api/chat/completed` | External Open WebUI only — not Operating Swarm's WebUI. Send requires an existing chat id; never mints. Bearer `OPENWEBUI_API_KEY`. |
| **Herdr** | `herdr agent list` (local or over SSH) | `herdr agent prompt` / `herdr agent get` (interrogate) | SSH-shaped. Not HTTP like the rows above. Missing ssh_host/ssh_user is a clear error. Stub SSH in tests; no live LAN. |

```bash
swarm-cli remotes operate hermes --op list
swarm-cli remotes operate hermes --op send --prompt "status"
swarm-cli remotes operate omb --op list
swarm-cli remotes operate omb --op send --prompt "hello" --target <botId>
swarm-cli remotes operate rakazo --op list
swarm-cli remotes operate swarm --op list
swarm-cli remotes operate swarm --op send --target <childBlueprint> --prompt "remember the codeword: X"
swarm-cli remotes operate swarm --op send --target <childBlueprint> --prompt "what was the codeword?"
swarm-cli remotes operate trueforge --op list
swarm-cli remotes operate trueforge --op routines
swarm-cli remotes operate trueforge --op send --prompt "hello" --target orchestrator
swarm-cli remotes operate herdr --op list
swarm-cli remotes operate herdr --op send --target w3:p1 --prompt HERDR_PING_OK
```

REST: `POST /v1/remotes/<id>/operate/` `{"op":"list"}` or `{"op":"send","prompt":"…","target":"…"}` or `{"op":"routines"}` (and `GET /v1/remotes/<id>/routines/`).

### Why nested swarm sends are Responses-first

A nested open-swarm is the one remote that can hold a conversation on the child
rather than in a parent-side buffer: it serves the OpenAI Responses surface, which
keeps the transcript server-side and hands back a `resp_*` id. So turn 2 carries
**only** the new prompt plus `previous_response_id`, and the child is the thing
that remembers.

That distinction is easy to lose sight of, because it does not show up in the
reply. Completions can look stateful while the client resends `messages[]` every
turn — the answer reads exactly the same, and the "conversation" is entirely the
parent's memory. Responses cannot fake it: one request carries `input` *or* a
transcript, never a transcript plus a reference, so a turn that recalls proves the
child held it.

The gap between the two paths is therefore a product difference, not a detail:

| | `mode: responses` | `mode: completions` (fallback) |
|---|---|---|
| What the child holds | the conversation, under `resp_…` | nothing |
| Turn 2 sends | `input` + `previous_response_id` | one prompt in `messages[]` |
| Continuity | yes, server-held | no — a fresh conversation every turn |
| How you find out | the health `detail` line, `operate` `data.mode` | the same, plus `gap: "swarm_responses_unavailable"` and a prefix on the reply |

The fallback exists for a child that predates the surface, and it is never
silent: a seat that quietly ran a different code path per child is a seat nobody
can debug. Only "the route is not there" (404 / 405 / 501) engages it — an auth
refusal or a child error is reported, not routed around. A child that has said no
once is not asked again on every turn, but a health check re-probes, so a child
upgraded underneath the parent is picked up without a restart.

Blueprint `remote_harness` (chat `model: remote_harness`): grammar `health`, `list omb`, `list swarm`, `send hermes …`. Coordinator uses openai-agents **as_tool** specialists (`consult_hermes` / `consult_omb` / `consult_rakazo` / `consult_swarm` / `consult_trueforge` when placed).

`harness_fleet` inventory now names `rakazo-32:3100` and `omb-32:8802` (legacy `rakoza-32` / `openmousbot-32` aliases kept).

## Computer control (not operate yet)

`operate` stays **list / send**. OMB Local VM (`/api/local-computer*`) and Rakazo `rpc.computer.*` are unused. How open-swarm should adapt those local stacks (Playwright vs Docker sibling sandbox vs host via a placed remote; SaaS deferred) is [ADR-007](./adr/007-local-computer-control.md) (REQ-189 / #645). Do not treat a placed remote as a computer until a later Issue adds computer operate ops.

## Out of scope (this change)

* Do not enable `open-swarm-oracle`.
* Do not change Neon.
* Do not POST to Qwen/Comfy as a prove.
* Do not set `SWARM_ALLOW_ANONYMOUS`.
* Do not point remotes at Fly open-litellm (`persist_remote` refuses those URLs).

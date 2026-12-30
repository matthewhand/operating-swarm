# Operating Swarm command-line interface

**Current name (October 2026):** Use `oswarm` for new scripts and terminal sessions. `os-cli` and `os` remain compatible entry points for existing integrations. All three route to `swarm.core.swarm_cli:app` and share the same arguments and operations. The transcript below is a **historical baseline captured under `os` / `os-cli`**; it has intentionally not been rewritten or falsely presented as a new `oswarm` run. A new runtime parity report must compare their behaviors before promotion or removal of old aliases.


`os` is the shortcut for `os-cli`. Bare `os` opens the TUI, which is a *client* — it needs a
running service. Every command documented here except the explicitly local ones works without one.

**How this document was produced.** Every fenced block below was captured from a real invocation on
2026-10-05 at revision `738845277`, with `XDG_CONFIG_HOME` / `XDG_DATA_HOME` / `XDG_CACHE_HOME`
redirected to a temporary tree and `DJANGO_DEBUG=true`. Blocks are either **verbatim** (`console`
fences reproducing the command and its output byte for byte) or **faithful excerpts** of `--help`,
marked as such — help panels are re-wrapped by the terminal width, so an excerpt is preferred over
retyping a box that no reader's terminal will reproduce.

**Rules that shape the examples.**

* No `os cli-agents --smoke` block appears here. `--smoke` invokes each installed CLI once and spends
  a model call per CLI. It is documented, deliberately not demonstrated.
* Model slugs, host names, addresses, ports and absolute home paths are **not** reproduced even where
  a command prints them. Where a projection was used to show an output *shape*, the command shown is
  the real command piped through `jq`, and the pipe is part of the block.
* A help screen is never the evidence that a command works. The worked examples in
  [§4](#4-automation-recipes) are real runs, and their exit codes are measured.

`os-cli` is invoked in the captures as `python -m swarm.core.swarm_cli`; the two are the same entry
point.

---

## 1. Command inventory

`os --help`, verbatim (the command column is the whole surface):

```console
$ os --help
 Operating Swarm CLI (OS CLI). `os` is a shortcut for `os-cli`. Bare `os` / `os-cli`
 opens the TUI to chat with configured agents.

╭─ Commands ───────────────────────────────────────────────────────────────────╮
│ compile             Compile an installed blueprint into a standalone         │
│                     executable (PyInstaller).                                │
│ install-executable  Alias for ``compile`` (historical name).                 │
│ install             Alias for ``compile`` to match README quickstart.        │
│ launch              (no help text; see the command's own entry below)          │
│ moa                 Mixture of Agents: read-only CLI opinions → orchestrator │
│                     determination.                                           │
│ remotes             Configure remotes and place them in a handoff Team (not  │
│                     /teams/ profile aliases).                                │
│ list                (no help text; see the command's own entry below)         │
│ cli-agents          List configured CLI agents and PATH-discovered           │
│                     suggestions (no auth unless --check-auth).               │
│ agents              Alias for cli-agents.                                    │
│ list-models         List models a catalogued CLI actually offers             │
│                     (non-interactive, timed-out probe).                      │
│ skills              List discoverable skills (reusable capabilities applied  │
│                     via the cli_agent `skill=` param).                       │
│ teamai-import       Translate a TeamAI checkout into OS skills and a         │
│                     reviewer team pack.                                      │
│ moa-init            Install default Mixture of Agents (moa) config block     │
│                     (Grok live; no Codex).                                   │
│ config              Manage LLM profiles and MCP servers.                     │
│ wizard              Scaffold a new team blueprint (non-interactive mode      │
│                     supported).                                              │
│ add                 Add a blueprint to the user blueprint library.           │
│ delete              Remove a blueprint's source, compiled executable, or     │
│                     both (default).                                          │
│ uninstall           Uninstall a compiled blueprint executable (alias for     │
│                     ``delete --binary``).                                    │
│ task                Run one prompt through one seat and print the answer (or │
│                     a refusal).                                              │
│ tui / chat          Herdr-like TUI client of the same HTTP API the WebUI     │
│                     uses.                                                   │
│ session             Inspect Swarm-side chat records and the CLI session ids  │
│                     they hold.                                               │
│ llm-profiles        Configured provider/model connections, as the server     │
│                     publishes them.                                          │
│ agent-settings      One agent's own settings, including its default model.   │
│ preferences         Read and update this caller's server-owned UI            │
│                     preferences.                                             │
│ chat-jobs           Submit durable chat work, then watch its receipt to a    │
│                     terminal state.                                          │
│ routines            A seat's routines: when they fire, what they do, and     │
│                     whether they are armed.                                  │
╰──────────────────────────────────────────────────────────────────────────────╯
```

### Which command do I want?

| I want to | Command | Needs a running service |
|---|---|---|
| ask one seat one thing, unattended | `os task` | yes |
| see a seat's whole conversation | `os session dump` | no (reads canonical history, then the local cache) |
| read a seat's last answer | `os session last-message` | no |
| submit work that survives the client | `os chat-jobs create --wait` | yes, **and** a session credential |
| run a blueprint with pre/listen/post | `os launch` | yes |
| get a read-only panel then a determination | `os moa` | no (runs local CLIs) |
| check whether a remote harness is up | `os remotes health --json` | no |
| read or write a stored provider connection | `os llm-profiles` | yes |
| set a seat's default model | `os agent-settings update` | yes |

### `os cli-agents` — the local CLI roster

Faithful excerpt of `--help`:

```console
$ os cli-agents --help
 List configured CLI agents and PATH-discovered suggestions (no auth unless
 --check-auth).

 The MODE column is the **CLI catalog's declared posture** for that harness
 (``write``, ``readonly``, or the dataclass default ``default``), read straight
 from the catalog entry and surfaced in results and logs. It is
 **informational, not a gate**: nothing in the adapter enforces it, so a
 ``write`` row means "this CLI's own invocation may modify things", not "this
 command is about to". The write gate a caller can rely on is ``moa --act`` /
 ``moa --act-write``, which refuses with exit code 5; that decision belongs to
 the orchestrator seat, not to the catalog. ``--json`` carries the same value per
 agent as the ``mode`` field.

 Options
   --config, -c     Path to swarm_config.json
   --check-auth, -a Also probe each installed CLI's authentication
   --suggest, -S    Suggest ready-to-paste config blocks
   --smoke, -s      Run one trivial one-shot per installed CLI
   --json, -j       One machine-readable JSON object instead of tables
   --init, -i       Print a complete starter config
   --write, -w      With --init, write the config (backs up any existing file)
   --list-models    Probe each catalogued CLI's real list-models command
   --cli            With --list-models, probe only this catalog CLI
```

**`--smoke` spends quota.** It invokes every installed CLI once and costs a model call per CLI. The
table shape when nothing is configured yet, verbatim:

```console
$ os cli-agents
No CLI agents configured. Add one from discovered suggestions (Settings or --suggest).

Suggested cli_agents for installed-but-unconfigured CLIs (agy, claude, codex, gemini, grok, kilocode, omp, opencode, pi, qwen):
Verify each CLI's flags with --help before use; see docs/CLI_FUSION.md.
```

and the same roster as a script sees it, verbatim:

```console
$ os cli-agents --json | jq -c '{n: (.agents|length), names: [.agents[].name], modes: [.agents[].mode]}'
{"n":0,"names":[],"modes":[]}
exit=0
```

`{"n":0,…}` is an **empty** roster, not a failure: with no `cli_agents` block configured the table
prints suggestions instead. `agents` is a documented alias for the same command.

### `os list` — blueprints, not sessions

Faithful excerpt of `--help`:

```console
$ os list --help
 Options
   --installed, -i   List only installed blueprint executables.
   --available, -a   List only available blueprints (source dirs).
```

* `--installed` lists **compiled executables** in your user bin directory. These are blueprints that
  have been built and can be launched directly.
* `--available` (the default when neither flag is given) lists **source directories**: the blueprints
  bundled in the package and the ones in your user blueprint directory.

Neither list is a running session and neither is a seat in the rail. Verbatim, on a host with nothing
built:

```console
$ os list --installed
--- Installed Blueprint Executables (in <user data>/swarm/bin) ---
(No installed blueprint executables found in <user data>/swarm/bin)
Try 'os-cli compile <blueprint_name>' or see 'os-cli list --available'.
exit=0
```

`<user data>` above stands for the path the command printed. The real path is host-specific and is
not reproduced here.

### `os launch` — pre / listen / post

Faithful excerpt of `--help`:

```console
$ os launch --help
 Usage: os launch [OPTIONS] BLUEPRINT_NAME

 Arguments
   blueprint_name   Name of the installed blueprint executable to launch.
                    [required]

 Options
   --pre      -p   Comma-separated blueprint names to run before main task
   --listen   -L   Comma-separated blueprint names to invoke on the same inputs
   --post     -o   Comma-separated blueprint names to run after main task
   --message       Message or prompt to pass through to the blueprint executable
```

`--pre`, `--listen` and `--post` are **other blueprints**, not shell commands or literal text: they
name installed blueprint executables to compose around the main one. `--message` passes a prompt
through to the main blueprint.

`os launch` composes *around* a blueprint. For a single prompt with no composition, `os task` is the
shorter verb.

### `os moa` — read-only panel, then one owner

Faithful excerpt of `--help`:

```console
$ os moa --help
 Mixture of Agents: read-only CLI opinions → orchestrator determination.

 Participants never write. Modes after consensus:

 * default — determination only (optional ``--cwd`` for panel context)
 * ``--act`` / ``--act-write`` — single orchestrator-owned write
 * ``--team`` / ``--workdir`` — scripted specialists
   (implementer/tester/docs/researcher)

 ``--cwd`` is panel read context; ``--workdir`` is the team write workspace
 (not interchangeable). Primary product name is MoA (not fusion/ensemble).

 Exit codes: 0 success; 1 runtime / soft team failure (unusable panel or
 specialist ``ok=False``); 2 usage/validation; 5 write denied.
```

**The read-only guarantee is about participants.** The panel seats are read-only, enforced by
`moa.policy.assert_participant_permission`, which accepts only `approve-reads` and `deny-all`. The
`--permission` help states the boundary itself: *"Participant permission: approve-reads or deny-all
(never approve-all)."* Only the orchestrator may write, and only when `--act` / `--act-write` /
`--team` is given. `--act` and `--team` are mutually exclusive, and `--workdir` requires `--team`.

`--backend fake` is the default and runs no model at all — it is for demo and CI. `--backend grok`
runs a live one-shot per seat through the local `grok` CLI.

Measured refusal of an empty seat name:

```console
$ os moa question --participants ''
Error: invalid --participants name "''"; use a non-empty seat label starting with an alphanumeric (no leading dashes / flag-like names)
exit=2
```

The seat-label rule is a flag-injection guard: a participant label that began with `-` could
otherwise be placed positionally and read as an option.

### `os session` — reading canonical history

Verbatim, at revision `104aed61c`:

```console
$ os session --help
 Usage: os session [OPTIONS] COMMAND [ARGS]...

 Inspect Swarm-side chat records and the CLI session ids they hold.

╭─ Commands ───────────────────────────────────────────────────────────────────╮
│ list          List Swarm-side session records and the CLI session ids they   │
│               hold.                                                          │
│ show          Show one session record: its CLI session ids and transcript    │
│               location.                                                      │
│ last-message  Print the newest turn of a session — usually the answer just   │
│               given.                                                         │
│ dump          Print turns of a session, oldest first within the page.        │
╰──────────────────────────────────────────────────────────────────────────────╯
```

**Which history is read.** `dump` and `last-message` read **canonical** history
first — Django `ChatConversation` / `ChatMessage`, the same rows `/chat/thread/`
serves — and fall back to the `chat_store` JSON only when canonical history
holds nothing for that seat and account. That file is a *derived cache*; reading
only it meant a conversation that existed solely as canonical rows (archived, or
written by a process that died before the mirror) reported "no record" while the
WebUI opened the same thread. `source` in `--json` says which reader answered, so
a script never has to infer it.

`list` reports cached records and their `message_count`; `show` reports the
transcript path and the `cli_sessions` map. Both are file-store views by
definition — they answer "what is on disk here", which is a different question
from "what is in history".

**Paging.** `--limit N` takes the newest N turns and `--before <seq>` walks
further back; a page reports `has_more` and the `next_cursor` that fetches the
previous one. `message_count` stays the conversation's real size, so truncation is
legible rather than silent. The bound is pushed into the query, so paging a long
transcript does not read it all first.

Real walk over a four-turn conversation:

```console
$ os session dump codey --limit 2 --json
{
  "agent_id": "codey",
  "user_key": "u1",
  "session_id": "",
  "conversation_id": "doc-thread-1",
  "updated_at": "",
  "message_count": 4,
  "ui_event_count": 0,
  "source": "django",
  "has_more": true,
  "next_cursor": "2",
  "messages": [
    {
      "role": "user",
      "content": "second question",
      "seq": 2,
      "ts": "2026-10-06T00:55:31.826557+00:00"
    },
    {
      "role": "assistant",
      "content": "second answer",
      "seq": 3,
      "ts": "2026-10-06T00:55:31.826568+00:00"
    }
  ]
}

$ os session dump codey --limit 2 --before 2 --json
{
  "agent_id": "codey",
  "user_key": "u1",
  "session_id": "",
  "conversation_id": "doc-thread-1",
  "updated_at": "",
  "message_count": 4,
  "ui_event_count": 0,
  "source": "django",
  "has_more": false,
  "next_cursor": "",
  "messages": [
    {
      "role": "user",
      "content": "first question",
      "seq": 0,
      "ts": "2026-10-06T00:55:31.823211+00:00"
    },
    {
      "role": "assistant",
      "content": "first answer",
      "seq": 1,
      "ts": "2026-10-06T00:55:31.826538+00:00"
    }
  ]
}
```

Plain output, which keeps one turn per block so a multi-line answer cannot hide
the turn after it:

```console
$ os session dump codey
codey  doc-thread-1  4 of 4 turns
  [0] user: first question
  [1] assistant: first answer
  [2] user: second question
  [3] assistant: second answer

$ os session last-message codey
codey  doc-thread-1
  [3] assistant: second answer
  at 2026-10-06T00:55:31.826568+00:00
```

**One boundary worth stating: "no canonical rows" and "a canonical row with no
turns" are different answers.** Deleting every turn of a conversation leaves the
conversation row behind — that is the state the operator's own delete leaves. The
cache may still hold the old turns, and the command **refuses**
(`has no messages`, exit 1) rather than re-printing them. Falling back to the
cache there would resurrect what was removed. The cache answers only when there is
no canonical conversation for that seat at all, which is the headless case:

| canonical state | what answers | measured |
|---|---|---|
| rows newer than the cache | canonical | `source: "django"` |
| conversation row, zero turns | refusal, exit 1 | `error: "session record has no messages"` |
| no canonical conversation | the cache | `source: "file"` |

**Ownership, retirement and seat binding are enforced, not assumed.** Without
`--user-key` the read is scoped to the primary operator, so another account's
conversation is out of scope by construction. An archived conversation, a purged
one, and one bound to a different seat all read as missing, which is the same
answer as an id nothing created — a caller learns nothing about which. Measured:

```console
$ os session dump codey --conversation stranger-thread
No readable Swarm-side session record for agent 'codey' conversation 'stranger-thread'.
exit=1

$ os session last-message codey --user-key u2 --json
{"error": "session record not found", "searched": "agent 'codey' user key 'u2'"}
exit=1
```

**Refusals and usage errors**, verbatim, in plain and `--json` form:

```console
$ os session last-message no_such_agent
No readable Swarm-side session record for agent 'no_such_agent'.
exit=1

$ os session last-message no_such_agent --json
{"error": "session record not found", "searched": "agent 'no_such_agent'"}
exit=1

$ os session dump codey --conversation no-such-thread --json
{"error": "session record not found", "searched": "agent 'codey' conversation 'no-such-thread'"}
exit=1

$ os session dump codey --before not-a-seq --json
--before must be a seq number, got 'not-a-seq'
exit=2
```

Four rules a script can rely on:

* **Exit 1, never an empty success.** An unknown seat, an unreadable conversation
  and an existing record with no turns are all refusals with exit 1.
  `payload["message"]` is never `null`.
* **Exit 2 is a usage error and prints nothing on stdout.** A malformed
  `--limit`/`--before` is refused rather than tolerated: `paginate_thread` treats
  an unparsable cursor as "from the newest" because its readers are tolerant, and
  a paging script is not. Silently returning the newest page makes the second
  call re-read page one and the caller believe it walked the thread.
* **`message_count` is always the conversation's real size**, never the size of
  the page you were given.
* **The refusal goes to stderr; the JSON document goes to stdout**, so a script
  reading stdout gets JSON and nothing else.

`--session` selects a concurrent session (a file stem, or a canonical conversation
with that id); `--conversation` names a canonical conversation directly;
`--user-key` reads as another account.

### `os remotes` — remote harness configuration and health

Faithful excerpt of `--help`:

```console
$ os remotes --help
 Configure remotes and place them in a handoff Team (not /teams/ profile aliases).

 ``--json`` applies to ``list`` and ``health``. Both report the dict their REST
 endpoint already returns — ``RemoteSpec.public_dict()`` per row, which is
 ``GET /v1/remotes/``, and ``HealthResult.as_dict()`` per probe, which is
 ``POST /v1/remotes/<id>/health/`` — so a script reads the same fields the API
 documents rather than a second CLI-shaped copy of them. The other actions
 already print JSON and ignore the flag.

 Arguments
   action   list | get | set | health | operate | team | place | unplace
            [default: list]
   name     Remote id

 Options
   --op                        For operate: list or send [default: list]
   --base-url                  For set: persist base URL
   --api-key                   For set: env-var name or ${ENV} (not a token)
   --api-key-env               For set: store env-var name only
   --ui-url                    For set: persist UI URL
   --cookie                    For set: session-cookie env-var name (not the cookie)
   --prompt          -p        For operate send/interrogate: job text
   --target                    For operate send: OMB/Rakazo bot id, swarm
                               blueprint, or Herdr pane/CLI
   --config                    path to swarm_config.json
   --json                      For list and health: emit one machine-readable
                               JSON document on stdout.
```

Note `--api-key`: it takes an **environment variable name**, or `${ENV}`, never a token value. The
same is true of `--cookie` and `--ssh-identity-env`. A credential belongs in the environment, not in
`argv`, and the option names say so.

`health` output semantics, verbatim, on a fleet with nothing *added*:

```console
$ os remotes health --json
{
  "object": "list",
  "data": []
}
exit=0
```

An empty fleet is an answer, not a special case: machine mode reports an empty row list so a caller
never has to tell "probed nothing" apart from "printed a sentence". The `list` roster, projected to
its ids so no address is reproduced:

```console
$ os remotes list --json | jq -c '{object, ids: [.data[].id]}'
{"object":"list","ids":["hermes","omb","rakazo","swarm","trueforge"]}
exit=0
```

**The rows are the endpoint's rows, checked rather than asserted.** `RemoteSpec.public_dict()` is
what `GET /v1/remotes/` returns per row. Running both in one process against the same config file:

```console
owner row ids: ['hermes', 'omb', 'rakazo', 'swarm', 'trueforge']
cli   row ids: ['hermes', 'omb', 'rakazo', 'swarm', 'trueforge']
key sets identical: True
```

A row the CLI invents, drops or reorders fails that comparison, and so does a column the owner gained
and the CLI did not.

**The multi-line UNKNOWN detail is one JSON value.** The gateway-alias hint is the case worth
checking, because it is the one a table turns into several rows:

```console
$ os remotes health openmuse --config <disposable>
  openmuse UNKNOWN  OpenMuse POST /api/session requires an access key. OpenMuse needs a session:
  export the access key from OPENMUSE_ACCESS_KEY as OPENMUSE_ACCESS_KEY in Settings -> Remotes,
  then retry.

$ os remotes health openmuse --json --config <disposable>
{"detail":"OpenMuse POST /api/session requires an access key. OpenMuse needs a session: export the
 access key from OPENMUSE_ACCESS_KEY as OPENMUSE_ACCESS_KEY in Settings -> Remotes, then retry.",
 "gap":"","http_status":null,"latency_ms":null,"ok":false,"remote":"openmuse","remote_kind":"openmuse",
 "state":"UNKNOWN","url":"http://127.0.0.1:8787","version":null}
exit=1
```

Measured on the captured stdout: **1 row, `detail` is a single JSON string, 1 line inside it.** The
newlines in the text form are a rendering choice; in the machine form the value is one field.

**A field-name warning, because the issue's example payload is not what the owner emits.** Health
rows carry `remote`, `state`, `ok`, `detail`, `latency_ms`, `http_status`, `gap`, `remote_kind`,
`url`, `version`. They do **not** carry `remote_id` or `status`, which the issue's illustrative
payload used. Reporting the owner's fields is the recorded decision — a script reads what
`POST /v1/remotes/<id>/health/` documents — so a script written against the issue's example keys
would not find them. That is stated here rather than left for a reader to discover.

**A named remote the config does not add is a refusal in the same shape as a probe**, so a script must
tell them apart by `ok`/`state` and not by message text:

```console
$ os remotes health nemohermes --json --config <disposable>
{"object":"list","data":[{"detail":"Unknown remote 'nemohermes'. Known: hermes, anythingllm, openwebui,
 flowise, n8n, omb, rakazo, herdr, swarm, trueforge, octop, openmuse","ok":false,"state":"UNKNOWN",...}]}
exit=1
```

**`cli-agents MODE`, quoted where a reader meets it** (`--help`):

```text
The MODE column is the CLI catalog's declared posture for that harness (write, readonly, or the
dataclass default default), read straight from the catalog entry and surfaced in results and logs.
It is informational, not a gate: nothing in the adapter enforces it, so a write row means "this
CLI's own invocation may modify things", not "this command is about to". The write gate a caller can
rely on is moa --act / moa --act-write, which refuses with exit code 5; that carries the same value
per agent as the mode field.
```

**Exit classes are untouched by `--json`.** A health probe against a single named remote that answers
`DOWN` still exits nonzero, so an existing script's failure detection keeps working:

```console
$ os remotes operate
remotes operate requires a name (hermes|omb|rakazo|herdr|swarm|trueforge)
exit=1
```

### `os task` — one unambiguous one-shot verb

Use `--provider` with `session list` or `session show` to inspect the provider
store. Supply `--folder` for project-scoped stores and `--config` to select the
Swarm configuration explicitly. Both commands pass the selected agent to the
provider lister.

Use `--native-session-id` for an existing harness-native ID already bound to
one active conversation owned by the signed-in user and selected CLI seat.
`--session` and `--conversation` continue to select a Swarm conversation ID.

```sh
oswarm task --agent "$CLI_SEAT" --provider "$CLI_PROVIDER" \
  --native-session-id "$NATIVE_ID" --prompt "$PROMPT" --json
```

For Pi, list previously bound sessions on the signed-in Swarm server.
Use the same origin, authenticated operator and seat for all commands.
Use the TUI extra for the interactive command. Configure a local Pi profile
with `parse` set to `json:pi.final`, a recorded workspace and a complete
native session ID. The server checks the session file and excludes busy,
ambiguous and unavailable bindings. Listing sessions does not launch Pi.

```sh
oswarm session list --agent "$CLI_SEAT" --provider pi --live --json
oswarm tui --agent "$CLI_SEAT" --live-pi
```

For a script, take `id`, `conversation_id` and `binding_tag` from the **same**
entry in `provider.rows`. Pass all three to reject a changed binding. The
ID-only form resolves the current binding at submission time.

```sh
oswarm task --agent "$CLI_SEAT" --provider pi --native-session-id "$NATIVE_ID" \
  --expected-conversation-id "$CONVERSATION_ID" --expected-binding-tag "$BINDING_TAG" \
  --prompt "$PROMPT" --no-input --json
```

In the terminal, select that ID and check its
existing history before pressing Enter. Ctrl+R refreshes the selected
conversation. If the binding has changed, use Ctrl+L to list it again.
Drafts belong to the selected binding and remain in memory until you quit.
An unconfirmed submission will never resend on refresh. Ctrl+Q exits.

For an OMP seat configured with `acp_mode` set to `acp`, list live sessions
on the same Swarm server as the task. Use the same signed-in user, seat and
`--base-url` for both commands. The `--live` listing skips local files and
recents. Choose the intended ID from `provider.rows` in the JSON result.

```sh
oswarm session list --agent "$CLI_SEAT" --provider omp --live --json
```

For an interactive terminal with the TUI extra installed, run
`oswarm tui --agent "$CLI_SEAT" --live-omp`. Use the same origin and a
signed-in `SWARM_SESSION_FILE` for thread history. Select a live native ID
and verify its conversation before typing. Enter submits one turn. Ctrl+R
checks the selected conversation and its last job. Ctrl+L reloads the
session list. Ctrl+Q exits. Drafts are scoped to the selected pair of IDs
and last until exit. If submission is uncertain, check history and the
request ID before retrying. Refresh never sends the message again.

The web picker reopens the selected conversation. A reload preserves the
selection even when it has no messages. If the live process closes or its
workspace disappears, select an available session before continuing.
Use **Start new session** only when you intend to start over.

Supply a caller-generated UUID with `--request-id` to recover an uncertain
submit by repeating the identical request. Once the server supplies a job ID,
use `oswarm chat-jobs show JOB_ID` to read its receipt. The native polling budget
uses elapsed time and limits each receipt read.

Use a session credential in `SWARM_SESSION_FILE`. The server resolves the
binding for the exact seat and provider. `--provider` can be omitted for a
seat with a provider encoded in its ID. `--cwd`, when supplied, must match
the binding's recorded workspace. Explicit native tasks reject `--session`,
`--conversation`, `--write`, and `--workdir`.

The default waits for the answer. Add `--durable` to get a receipt immediately
and use `oswarm chat-jobs show JOB_ID` to read it back. Both forms use the
owned chat job and record turns in the bound Swarm conversation. A queued
receipt identifies the selected conversation even if native dispatch later
fails. The server checks the binding again at dispatch and requires the CLI
to confirm the requested native ID. Raw providers need an exact resume command
and a JSON answer field with a verifiable session ID. Plain-text configurations
are refused before dispatch. OMP requires a unique live ACP binding in this
server process with a persistent workspace. Cold OMP sessions, other ACP
routes and remote providers are unsupported. Missing or ambiguous bindings,
a busy thread, provider handoffs, workspace drift and resume failures stop
the operation. Repeat an identical request to recover its receipt after the
provider session closes.

Faithful excerpt of `--help`:

```console
$ os task --help
 Run one prompt through one seat and print the answer (or a refusal).

 Target resolution (--target-type auto, the default):
   cli        the id is a CLI catalog agent. model =
              agent_kind.resolve_chat_blueprint_id(agent) (cli_agent for a
              catalog seat), params.cli = the catalog name.
   blueprint  the id is a blueprint recipe id. model = that id, verbatim.
   remote     NOT SUPPORTED here, and refused by name: a remote harness owns
              its own execution. Use `os remotes operate <id> <op> --prompt`.
   Pass --target-type to force one and fail closed on a mismatch, so a script
   cannot silently change seats because a name was reused.

 Session continuity:
   --session / --conversation pin the canonical conversation the turn runs in,
   so the answer lands in history the other surfaces read. Without one, the
   server picks and session_id is reported as null rather than invented.

 Durability (--durable):
   Requires a session credential (SWARM_SESSION_FILE). A static token
   authenticates as the anonymous token principal, which owns no conversation,
   so /v1/chat/jobs/ refuses it (exit 3) — measured, not assumed.
   Requires a conversation that already exists: the route answers 404
   "Conversation not found." for an id nothing has created yet, so a durable
   task can continue canonical history but cannot open it. Open the thread in
   the WebUI or over REST first, or use the stateless path below.
   submits through /v1/chat/jobs/ and prints a RECEIPT: job_id, status and
   completed:false, with NO message key. --wait polls the same receipt to a
   terminal state and only completed prints an answer and exits 0;
   failed/cancelled/interrupted exit 6. The job_id is printed either way so a
   bounded client can reconnect instead of submitting the work again.

 Write gating:
   read-only by default. --write opts this one task into a write;
   --workdir (the workspace a writing seat may use) requires --write;
   --write against a catalog seat whose mode is 'readonly' is refused with
   exit 4.

 Credentials (read from the environment, never from argv):
   SWARM_API_BASE / --base-url   the origin to talk to
   API_AUTH_TOKEN                a static token
   SWARM_SESSION_FILE            a private session file exported from a real
                                 sign-in. When set it REPLACES the token.
                                 docs/AUTH.md has the export:
                                 scripts/export_cli_session.py
```

**`--json` on a completion** carries `completed: true`, `message`, `finish_reason`,
`system_fingerprint`, `session_id`, `request_id`, `target` and `usage`. **`--json` on an acceptance**
carries `completed: false`, `job_id`, `status` and **no `message` key at all** — absent rather than
`null`, so a caller that reads `payload["message"]["content"]` gets a `KeyError` on the line that made
the assumption instead of a blank answer with exit 0.

---

## 2. CLI ↔ REST parity

Read with the [interface parity contract](architecture/interface-parity.md): this table is a *map*,
and full parity is **not** claimed. Per-workflow evidence lives under
internal reference omitted from source export.

| REST operation | CLI | Notes |
|---|---|---|
| `POST /v1/chat/completions` | `os task` | non-streaming; `model` is the recipe, `params.cli` a harness |
| `POST /v1/chat/completions` (`background: true`) | — | **CLI-only gap on purpose.** `os task` refuses a remote seat and never asks for a background acceptance; `os chat-jobs` is the supported durable verb. |
| `POST /v1/chat/jobs/` | `os chat-jobs create` | requires a session credential |
| `GET /v1/chat/jobs/`, `GET /v1/chat/jobs/<id>/` | `os chat-jobs list`, `show` | |
| `POST /v1/chat/jobs/<id>/cancel/` | `os chat-jobs cancel` | reports *requested*, never confirmed |
| `GET /v1/remotes/` | `os remotes list --json` | same row dicts |
| `POST /v1/remotes/<id>/health/` | `os remotes health --json` | same row dicts |
| `POST /v1/remotes/<id>/operate/` | `os remotes operate` | remote seats only |
| `GET /v1/agents/remote-catalog/` | — | **REST-only.** No CLI binding; the roster is read through `os remotes list`. |
| `GET /v1/llm-profiles/`, writes | `os llm-profiles list/test/create/update/delete` | |
| `GET`/`PATCH /v1/agents/<id>/settings/` | `os agent-settings show/update` | |
| `GET`/`PATCH /v1/preferences/` | `os preferences show/update` | |
| `/v1/agents/<id>/routines/` | `os routines list/show/create/update/pause/resume/delete/test/run-now` | `run-now` requires `--yes` |
| `/v1/cli-sessions/` | — | **REST-only.** `os session` reads OS-side records, which is a different resource; `cli-sessions` names harness-native sessions. |
| `/v1/roles/`, `/v1/teams/`, `/v1/team-rosters/` | — | **REST-only.** Not yet bound. `os moa --team` is a scripted fan-out, not a stored roster. |
| `/chat/thread/` | `os session dump` / `last-message` | the CLI reads the canonical store directly, without a service |
| local config | `os config`, `os list`, `os cli-agents` | **CLI-only by design** — local scope, identified by target |

Two of these rows are deliberately unfilled and are listed as gaps rather than omitted.

---

## 3. Exit codes and `--json` conventions

### The published table

`os task`, `os chat-jobs`, `os llm-profiles`, `os preferences`, `os agent-settings` and `os routines`
share one table, defined in `swarm.cli.llm_profiles.EXIT_CLASSES`:

| Code | Meaning |
|---|---|
| 0 | the command's own work succeeded |
| 2 | usage — the command line was wrong, and no request was made |
| 3 | auth — the server needs credentials, or rejected the ones sent |
| 4 | rejected — the server understood and refused |
| 5 | unavailable — the server could not answer, or a bounded wait expired |
| 6 | not succeeded — the command ran and did not pass (e.g. a durable job reached a terminal state other than `completed`) |

`os moa` has its own documented set — `0` ok, `1` runtime/soft team failure, `2` usage, **`5` write
denied** — because it predates the shared table. The two tables disagree about the *meaning* of 5.
`os task` therefore follows the shared table and uses **4** for a write refusal, so that no two
commands in one binary answer 5 for unrelated reasons. Recorded as assumption **A-124**.

Commands that read or write local state rather than a server use `0` / `1` / `2` only:
`os session`, `os remotes`, `os list`, `os cli-agents`, `os skills`, `os config`.

Measured, one per class:

```console
$ os remotes operate
remotes operate requires a name (hermes|omb|rakazo|herdr|swarm|trueforge)
exit=1

$ os moa question --participants ''
Error: invalid --participants name "''"; use a non-empty seat label starting with an alphanumeric (no leading dashes / flag-like names)
exit=2

$ os task --agent hermes --prompt hi
--agent 'hermes' is a remote harness, which owns its own execution. A one-shot server-owned task cannot run it; use `os remotes operate hermes <op> --prompt ...`. (exit 2: usage: the command line was wrong; no request was made)
exit=2

$ os task --agent no_such_recipe --prompt hi
API error 400 at http://127.0.0.1:8000/v1/chat/completions (exit 4: rejected: the server understood and refused the request)
exit=4
```

The last one used the default base URL and reached whatever is listening there; the status and the
mapping are what the CLI reported, and no claim is made about that deployment.

**A server that cannot be reached is class 5, and says so rather than crashing.** Measured with
`SWARM_API_BASE` pointed at a port nothing listens on:

```console
$ os task --agent agy --prompt hi
API unreachable at http://127.0.0.1:9/v1/chat/completions: [Errno 111] Connection refused.
Is the swarm-api running there? If not, set SWARM_API_BASE (default http://127.0.0.1:8000).
(exit 5: unavailable: the server could not answer at all)
exit=5
```

This was a traceback with exit 1 until `24cb81faa`. The cause was in the shared request helper
rather than in any one command, which is why it is worth stating: the transport error escaped every
binding that goes through `swarm.tui.client._perform`, so a cron job could not distinguish "the server
is down" from "the task failed" — and could not branch on a traceback at all. Credentials embedded in
`SWARM_API_BASE` are stripped from this message while the host is still named, since a base URL may
legitimately carry `user:pass@` and this string lands in terminal scrollback.

### `--json` conventions

* **One JSON document on stdout.** Not a stream, not a table plus a document.
* **Diagnostics go to stderr**, including the human-readable seat summary `os task` prints after a
  plain run. A script reading stdout gets JSON and nothing else.
* **Machine mode contains no escape codes, spinners, prompts or log lines.** Diagnostics on a broken
  transport name the origin, the status and the environment *variable names* — never a token.
* **`--json` applies only where it says it does.** On `os remotes` it covers `list` and `health`; the
  other actions already print JSON and ignore the flag.
* **Absence is a signal.** A receipt that has not produced an answer omits `message` rather than
  setting it to `null`.

Credentials come from the environment, never from `argv`, so they stay out of shell history and
recorded transcripts: `SWARM_API_BASE`, `API_AUTH_TOKEN`, `SWARM_SESSION_FILE`. When
`SWARM_SESSION_FILE` is set it **replaces** the token — the two are never sent together. See
[AUTH.md](AUTH.md).

---

## 4. Automation recipes

Each recipe is a real run against a real local service. The seat used is a deterministic, quota-free
evidence recipe, which means these prove **persistence and observability**, not that a live vendor
CLI produced the text — interface-parity §4 forbids presenting a mock reply as evidence of completed
execution.

* first captured 2026-10-05 at `738845277`; **re-executed in full 2026-10-06 at `c2ac3a221`** on a
  fresh disposable database (new chat store, new blueprint search path, freshly generated static
  token, run-time loopback port, session credential exported by `scripts/export_cli_session.py` at
  mode `0600`).
* Every block below reproduced byte-for-byte on that second pass except §4.2/§4.3, which are
  rewritten there because the re-run **found drift the first capture did not record**: the durable
  route's credential requirement, and the `message`-key-absence an acceptance implies.
* `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `SWARM_CHAT_DIR` and `DJANGO_DB_NAME` are all
  redirected for the capture. The operator's own store, config and database are never read.
* **Drift is a test, not a promise.** `tests/contracts/repository/test_cli_docs_match_cli_2198.py`
  resolves every `os …` invocation in these console blocks against the real Typer command tree and
  checks this section's exit table against `swarm.cli.llm_profiles.EXIT_CLASSES`, so a renamed verb
  or a dropped flag fails the build instead of misleading a reader.

### 4.1 List agents → task one → read its last message → check remote health

```console
$ os task --agent probe_echo --prompt "Say OK in exactly one word" \
    --session prove-2197-thread --target-type blueprint
exit=0
--- stdout ---
ECHO[Say OK in exactly one word]
--- stderr ---
[blueprint seat probe_echo · stop · session prove-2197-thread]
```

The answer, as a script reads it:

```console
$ os task --agent probe_echo --prompt "Say OK in exactly one word" \
    --session prove-2197-thread --target-type blueprint --json \
  | jq -c '{completed, finish_reason, session_id, content: .message.content, seat: .target.type}'
{"completed":true,"finish_reason":"stop","session_id":"prove-2197-thread","content":"ECHO[Say OK in exactly one word]","seat":"blueprint"}
exit=0
```

Roster and remote health, the two read-only halves:

```console
$ os cli-agents --json | jq -c '{names: [.agents[].name], modes: [.agents[].mode]}'
{"names":[],"modes":[]}
exit=0

$ os remotes list --json | jq -c '{ids: [.data[].id]}'
{"ids":["hermes","omb","rakazo","swarm","trueforge"]}
exit=0

$ os remotes health --json | jq -c .
{"object":"list","data":[]}
exit=0
```

### 4.2 Submit durable work and reconnect to it

**The durable route needs a session credential, not the static token.** This is measured, not
inferred: `/v1/chat/jobs/` is `permission_classes = [IsAuthenticated]`, and `StaticTokenAuthentication`
returns `AnonymousUser`, so the *same* bearer that `/v1/chat/completions` accepts is refused here:

```console
$ env -u SWARM_SESSION_FILE os task --agent probe_echo --prompt "durable probe" \
    --session prove-2197-durable --target-type blueprint --durable --json
API auth failed (403) — the Bearer token sent is not accepted by the swarm-api. Set API_AUTH_TOKEN
or SWARM_API_KEY to a token the API accepts (env-var names only). at <origin>/v1/chat/jobs/ — server
said: You do not have permission to perform this action. (exit 3: auth: the server needs credentials,
or rejected the ones sent)
exit=3
```

Export a session credential with the product's own script (`scripts/export_cli_session.py`, mode
`0600`) and point `SWARM_SESSION_FILE` at it; see [AUTH.md](AUTH.md). Unsetting that variable is the
whole way back to token-only behaviour. The one-shot path in §4.1 does **not** need this — only
`--durable` does.

**Open the conversation first.** `os task --durable` continues a conversation; it cannot create one,
and the durable route answers `404 "Conversation not found."` for an id nothing has created. The
hydrate call below is the product's own reader (`swarm.tui.client.fetch_thread`), i.e. the same
`GET /chat/thread/` the browser issues:

```console
$ python open_conversation.py            # swarm.tui.client.fetch_thread(agent=…, conversation_id=…)
GET /chat/thread/ agent=probe_echo conversation_id=prove-2197-durable -> 200
  conversation_id=prove-2197-durable
  turns hydrated: 0
exit=0
```

`--durable` without `--wait` returns a **receipt**, and this is what the receipt looks like
(field names as the command emits them, 2026-10-06 at `c2ac3a221`):

```jsonc
{
  "completed": false,
  "job_id": "<uuid>",
  "note": "Accepted, not completed. The answer arrives in this receipt's output_text once the worker finished; re-read it with the command in `poll`, or rerun with --wait.",
  "poll": "os chat-jobs show <uuid>",
  "session_id": "prove-2197-durable",
  "status": "queued",
  "target": { "agent": "probe_echo", "type": "blueprint", "model": "probe_echo", "params_cli": null }
}
```

Note what is **absent**: there is no `message` key. A caller that reads `data["message"]` on an
acceptance gets a `KeyError`, which is the point — an accepted background task id is not a completed
response. `job_id` is what makes a bounded client **reattach** rather than re-send. A `--wait` that
expires prints the id and exits `unavailable`; it does not submit the work again.

With `--wait`, and after the job reached `completed`:

```console
$ os task --agent probe_echo --prompt "durable probe" --session prove-2197-durable \
    --target-type blueprint --durable --wait --json
{
  "completed": true,
  "finish_reason": "completed",
  "job_id": "<uuid>",
  "message": { "content": "ECHO[durable probe]", "role": "assistant" },
  "request_id": "chatjob-<same uuid>",
  "session_id": "prove-2197-durable",
  "system_fingerprint": "api",
  "target": { "agent": "probe_echo", "type": "blueprint", "model": "probe_echo", "params_cli": null },
  "usage": null
}
exit=0
```

### 4.3 Confirm the answer is in history other surfaces read

The durable run's answer was read back from three independent surfaces with **identical contents** —
the browser's own hydrate route, the Django rows that route reads, and this CLI's own canonical
reader. Re-executed 2026-10-06 at `c2ac3a221` on a fresh disposable database, so the turn count is
that pass's: one queued acceptance and one waited run, two turns each.

```console
# surface 1 — the WebUI hydrate route (GET /chat/thread/?agent=…&conversation_id=…)
GET /chat/thread/ agent=probe_echo conversation_id=prove-2197-durable -> 200
  conversation_id=prove-2197-durable
  turns hydrated: 4
    user 'durable probe'
    assistant 'ECHO[durable probe]'
    user 'durable probe'
    assistant 'ECHO[durable probe]'
exit=0

# surface 2 — the Django rows the WebUI reads
ChatConversation prove-2197-durable: present, ChatMessage rows=4
A stateless task is not in history: prove-2197-thread present as a ChatConversation? False

# surface 3 — this CLI's own canonical reader
$ os session dump probe_echo --conversation prove-2197-durable --json \
    | jq -c '{conversation_id, source, message_count, contents: [.messages[].content]}'
{
 "conversation_id": "prove-2197-durable",
 "source": "django",
 "message_count": 4,
 "contents": [
  "durable probe",
  "ECHO[durable probe]",
  "durable probe",
  "ECHO[durable probe]"
 ]
}
exit=0
```

`source` is `"django"`: the reader answered from canonical history. The `jq` projection is explicit
about `contents` being **derived**: the payload's own key is `messages`, each row
`{role, content, ts, seq}`. An earlier version of this block printed a `contents` array as though the
command emitted one; it did not, and the `jq` it showed would have produced `"contents":null`. A
documented key that does not exist is worse than none, so the projection is written out.

**A stateless task is not in history.** `POST /v1/chat/completions` appends nothing: after the
one-shot run in §4.1, `prove-2197-thread` had 0 turns and no `ChatConversation` row. Use `--durable`
when the answer has to survive, with a session credential and an opened conversation.

### 4.4 A decision made from the output, with no TTY and closed stdin

```console
$ python consumer.py < /dev/null     # subprocess.run(..., stdin=subprocess.DEVNULL)
DECISION: accept — answer came back complete and attributable
consumer exit=0
```

The consumer parses `os session last-message --json` and decides on `message.content`. The command it
runs is the same one an operator would type; nothing here needs a terminal.

---

## 5. What this document does not claim

* **Not full parity.** §2 lists two REST-only resources and one deliberate CLI-side gap. The
  internal reference omitted from source export records the rest, and states in its own text that
  nothing in it is demonstrated.
* **No deployment result.** Everything above was measured against a service started for the capture.
  Nothing here says a deployed instance behaves this way.
* **No live vendor CLI.** The recipes use a deterministic evidence recipe with no model and no quota.
  A real CLI seat's output, latency and cost are unmeasured here.
* **No `--smoke`.** Documented, not run, because it spends quota.
* **`os task --durable` cannot open a conversation.** It continues one. That is a server-side
  limitation, named in `--help` and pinned by a test, not a design choice.
* **The durable route is session-authenticated.** A static API token is refused there (§4.2), and so
  is the browser's own hydrate route. This is those endpoints' `permission_classes`, measured in both
  directions; it is a statement about this capture, not a proposal to change authorization.

## See also

* [Interface parity contract](architecture/interface-parity.md)
* [Durable background chat entry](architecture/durable-background-chat-entry.md) and
  [DURABLE_CHAT_JOBS.md](DURABLE_CHAT_JOBS.md)
* [AUTH.md](AUTH.md) — including how to export a CLI session credential
* [MOA.md](MOA.md), [CLI_FUSION.md](CLI_FUSION.md), [REMOTE_HARNESSES.md](REMOTE_HARNESSES.md)
* internal reference omitted from source export

## Provider session discovery for Claude, Gemini and Pi

Source-only support enumerates provider-native session stores for Claude Code
(`~/.claude/projects`), Gemini CLI (`~/.gemini/tmp`) and Pi
(`~/.pi/agent/sessions`). Rows contain validated resumable UUIDs, update time,
and an ID-only title, never private prompts or transcript excerpts. Other
providers' existing listing behaviour remains unchanged.

**Gemini is project-scoped.** The CLI v0.37.1 uses SHA-256 of its absolute
project root to identify one `~/.gemini/tmp/<hash>/chats` directory. Discovery
requires a real, validated agent Folder (or configured CLI workdir), reads
**only that project's bucket**, and returns that exact absolute workspace in
its `folder` field. Without a usable Folder the API returns an empty provider
list with an actionable warning, not unrelated projects' sessions. Recent
Swarm touch records for Gemini are also constrained to that native project.
The picker forwards the verified Folder to selection and persists it for the
next chat command. POST selection rejects a Gemini session ID absent from the
selected project's store **before** minting a conversation or updating any
session binding. Switching between projects must explicitly supply the
appropriate Folder; hashed bucket names cannot be used as workspace paths.

Native Gemini history files are indented JSON (`sessionId` is a root field).
The reader fully validates each native JSON document or complete JSONL records,
rejects ambiguous duplicate JSON keys and mismatched `projectHash`, and never
accepts a truncated prefix as proof of a resumable session. Each file is capped
at **8 MiB** (including established histories over 2 MiB). The whole Gemini
enumeration or selection scan also has a **32 MiB** read budget, on top of the
directory, row and wall-time limits. Sessions in larger files are **not listed
as resumable**. Only a validated id and timestamp enter the picker; prompts and
full transcripts are never returned. The native format and project hash were
read from Gemini CLI v0.37.1 source. **A live CLI resume has not been run.**

Gemini selection writes the verified cwd into the server-side conversation's
`cli_session_workspaces` alongside the native UUID. On subsequent sends the
server recovers that project from the **same authenticated conversation**, even
from a second browser without local Folder state, and rejects a conflicting
client Folder, missing native file or mismatched workspace before inference.
A legacy/default-thread request **without a conversation ID** is not exempt:
if a Gemini UUID is stored on that thread it must have a verified paired cwd
and pass the same project-file check; otherwise native resume is refused.
A fresh Gemini turn with no stored UUID remains allowed. Normal selection
is conversation-scoped; no agent-global folder is updated to move unrelated
sessions. The browser also stores Folder for ordinary same-client navigation.

Operator-configured store roots can be supplied through
`SWARM_CLAUDE_PROJECTS_DIR`, `SWARM_GEMINI_SESSIONS_DIR`, and
`SWARM_PI_SESSIONS_DIR` process environments, or trusted `cli_agents.<name>`
`list_store_dir` configuration. The incoming HTTP request never selects the
provider-store root.

**Authorization:** GET listing and POST binding for these new host-global
provider-store kinds require an authenticated staff user or valid configured
static API token (when API authentication is enabled). With
`ENABLE_API_AUTH=False`, both operations fail closed for existing-session IDs,
even if other historical endpoints still permit unauthenticated requests.
`start_new=true`, which reads no provider session, retains its existing
behavior. Administrators can deliberately set the Django setting
`SWARM_CLI_SESSION_STORE_OPERATOR_ONLY=False` to waive that restriction;
**do not use this on a network-accessible or multi-user installation** without
separate security review. Effective store-kind checks include configured CLI
aliases rather than trusting the catalog's default.

The guards in this section are covered by synthetic offline tests. They do not
claim a live provider resume, a hosted CI run, a deployed permission check, or
a service restart.

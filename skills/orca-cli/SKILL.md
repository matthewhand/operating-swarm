---
name: orca-cli
description: Drive a running Orca ADE (stablyai/orca) through the documented orca JSON CLI for worktrees and agent terminals. Use when the operator asks to create an Orca worktree or to send, wait, and read an Orca terminal. Refuses orca serve pairing and orca account.
---

# Orca CLI (Orca ADE)

This skill drives **Orca ADE** by Stably (`stablyai/orca`, onorca.dev): a
desktop agent environment that runs coding CLIs in git worktrees. It is not
Orca Security, StreamNative Orca, or maritime Orca AI.

Orca ships the `orca` binary with the desktop app. It must already be on
`PATH` (Settings → General → Orca CLI). This skill does not install Orca,
does not sign into provider accounts, and does not speak `orca serve`.

## Read-only runtime metadata

Use `metadata.py` for an aggregate status snapshot, independently of the
legacy driver below:

```bash
python3 metadata.py --binary ./orca-server/bin/orca-ide
```

Without `--binary`, only `orca-ide` is resolved on PATH. An explicit binary
must be an executable file path. This entrypoint never falls back to the
ambiguous bare `orca` command. Run it as the existing runtime owner with the
existing profile; it does not install, pair, start a service or configure a
remote connection. The schema is based on the Orca v1.4.299 CLI contract.

It runs only `status --environment local --json`, followed when reachable by
`worktree ps --environment local --limit 100 --json`. Both calls share one
15-second deadline and a 256-KiB combined stdout/stderr cap. It removes ambient
terminal caller identity and remote selectors, and refuses inherited session
spawn tokens or tool/token context. No prompt, read, send, launch or worktree
creation occurs.

Schema version 1 reports `status`, `readiness`, an observed `checked_at`
(epoch milliseconds), validated runtime identity/version, `scope: "local"`
and aggregate `agents` counts. Online requires an explicit reachable runtime;
an exit code or `ok: true` alone does not establish it. An observed offline
runtime is distinct from an unknown transport, authorization or schema failure.

Counts cover this runtime's local workspace agents only. `total` counts
canonical listed rows, including completed outcomes; it is not a live-process
count. Only canonical idle activity is idle; waiting, blocked and permission
states require attention. Done, failed and interrupted outcomes do not become
idle. Missing headless activity, uncertain scope, truncation, malformed rows,
duplicate identities or a runtime change produce null counts and
`complete: false`, with a stable reason code. A complete empty inventory is
zero. Workspace/session identities and all conversation/tool text are omitted.

Metadata errors are redacted codes; never substitute the raw-output behavior
of `drive.py`. A valid health observation remains available if inventory
fails. This collector keeps no history: a consumer must retain prior successful
`checked_at` values and state how long that history persists before showing
“last seen.” It does not add an application route, provider seat or dispatch.

## Drive the JSON CLI

Prefer the bundled `drive.py`. It allowlists the phase-1 commands, always
passes `--json`, and prints JSON on failure instead of inventing a result.

```bash
python3 drive.py status
python3 drive.py worktree ps
python3 drive.py worktree create --repo id:<repoId> --name my-task
python3 drive.py terminal list
python3 drive.py terminal read
python3 drive.py terminal send --text "continue" --enter
python3 drive.py terminal wait --for tui-idle --timeout-ms 30000
python3 drive.py terminal read
```

Equivalent raw commands, when you are already inside an Orca-managed
worktree and `drive.py` is not staged:

```bash
orca status --json
orca worktree create --repo id:<repoId> --name my-task --json
orca terminal send --text "continue" --enter --json
orca terminal wait --for tui-idle --timeout-ms 30000 --json
orca terminal read --json
```

Read the terminal before sending input unless the next input is obvious.
Terminal handles go stale after an Orca restart: run `terminal list` again
and use the new handle. Pass `--terminal <handle>` when more than one
terminal is open. Use `--worktree active` (or `id:`, `path:`, `branch:`)
when the shell is not inside the target worktree.

`terminal wait --for tui-idle` blocks until the agent TUI is idle. Pass
`--timeout-ms` so a stuck agent cannot wait forever. After it returns, read
the terminal again and report that output.

## Honesty (legacy driver)

- If `drive.py` prints `orca binary not found on PATH`, say so. Do not
  invent worktree ids, terminal transcripts, or a claim that Orca ran.
- If `orca` exits non-zero or returns non-JSON, quote the error payload.
  Do not paraphrase it into a success.
- Do not run `orca serve`, `orca account`, or `orca environment`. Pairing
  and account login are not part of this skill.
- Do not publish artifacts (`orca artifacts`) unless the operator asked
  in this turn, and even then call `orca` directly only after they confirm
  publishing is enabled. `drive.py` will refuse that command.

## Out of scope

`orca serve` remote pairing, managed provider logins, browser computer-use,
and the mobile emulator. Those stay undocumented or out of this allowlist
until Orca publishes a stable third-party API.

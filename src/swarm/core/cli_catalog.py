"""Built-in catalog of known-good CLI adapter configs.

Starting-point ``cli_agents`` configs for popular agentic CLIs. Lets
``swarm-cli cli-agents --suggest`` propose a ready-to-paste config block for any
supported CLI that is installed on the host but not yet in the user's swarm
config. ``LIST_MODELS`` documents each CLI's real non-interactive list-models
argv (see :mod:`swarm.core.cli_models` and ``swarm-cli list-models``).

REQ-157: the **configured** ``cli_agents`` list stays empty until the
user adds (Settings one-click or ``swarm-cli cli-agents --init --write``).
Startup / ``GET /v1/cli-agents/`` **discovers** binaries on PATH (and known
user-local dirs) and prepopulates the **suggested / addable** set. Discovery
is ``which`` / ``stat`` only — never ``auth_check``, never a login probe,
never a network call.

CLI-first product modes: shipped defaults turn **CLI on** and
**API / Blueprint / Team / Remote off** until Settings enables them. The rail
and agent picker start from **discovered host CLIs only** — a known catalog
name that is not on PATH (pi absent) stays absent. ``known`` is the full
catalog; ``discovered`` / ``installed`` is the PATH seed; ``configured`` is
opt-in.

Known catalog names (agy is the antigravity CLI): grok, agy, claude, gemini,
codex, opencode, kilocode, pi, omp, qwen, ocr. ``ocr`` is a reviewer CLI
, not a chat agent: it is absent from ``SIDEBAR_CLIS``.

Remote/headless serving: opencode and kilocode can attach to a
``serve`` endpoint on another box. See :mod:`swarm.core.cli_remote`.

Each entry runs the CLI **one-shot, non-interactive, auto-approve** (full
capability) — the flag that matters is the auto-approve one, without which the
CLI blocks on a permission prompt and is killed on timeout (see
``docs/CLI_FUSION.md``). That is how Operating Swarm **simulates always-approve**;
Agent Router Shift+Tab therefore cycles only plan / auto-edit / default.
Exact flags and JSON shapes drift by CLI version, so these are suggestions
to verify with each CLI's ``--help``, not guarantees.

Known per-CLI gotchas are encoded here so the defaults *just run* (verified live
2026-06-16):

* **gemini** refuses to run in an "untrusted" directory — ``--skip-trust`` (or
  ``GEMINI_CLI_TRUST_WORKSPACE=true``) is required for non-interactive use.
* **opencode** has no usable default model in ``run`` mode (its built-in default
  errors as "not supported"), so an explicit ``--model`` is required. The value
  below is account/version-specific — run ``opencode models`` to pick one.
* **omp** (Oh My Pi) needs a durable ``~/.omp/agent/models.yml`` overlay to map
  ``litellm/orchestration`` to the host LiteLLM OpenAI-compatible base (often
  ``http://127.0.0.1:4010/v1``). Env ``OPENAI_BASE_URL`` alone is insufficient.
  Stdin must stay closed in print mode (``CliAdapter`` uses ``DEVNULL``).
* **agy** treats ``-p`` / ``--print`` as a flag that *consumes the next argv
  token as the prompt*. ``agy -p --output-format json 'hi'`` errors with
  ``-p took "--output-format" as its prompt``. Attach the prompt to the flag
  (``-p={prompt}``) and keep ``--output-format`` as a sibling flag.
* **pi never takes a positional prompt, and ``--approve`` is a trap.** On the 0.74.2
  build this entry was derived from, the hand-rolled parser rejects ``--``
  (``Unknown option: --``) and the core ships no permission popups, so there was
  no ``--approve`` to pass either. On the 0.85.1 build Swarm actually resolves
  (see the ``pi`` entry), ``--`` exists but ``--approve`` now means *project
  trust* — load the repo's settings and extensions unasked — which pi's own
  security.md says is not a safety property. The prompt therefore rides on
  **stdin** via ``prompt_mode: "stdin"``; pi's docs document merging piped stdin
  into the print-mode prompt, on both builds. A positional prompt cannot be made
  safe here: ``@`` starts a file argument and ``-`` starts an option. Do not
  "fix" this by re-adding ``--`` or ``--approve``.

The gemini default uses the fast flash tier (no ``-m``). To select the pro tier
use ``with_model("gemini", "gemini-3-pro-preview", timeout=600)`` — but note
that on the free ``oauth-personal`` login the pro model is heavily throttled and
can take minutes (or stall) even on a one-word prompt; it is far more usable on a
paid ``GEMINI_API_KEY``. Flash answers in a few seconds.
"""

from __future__ import annotations

import os
import sys
from typing import Any

from swarm.core.kind_bases import CliSlashCommand
from swarm.utils.cli_path import extra_cli_path_dirs, host_cli_path

# REQ-910: per-CLI **native slash commands**, declared by the provider
# (ADR-005 ``CliKindBase`` capability) and published verbatim in
# ``GET /v1/cli-agents/`` as ``slash_commands`` so the webui composer derives
# its popup from data — never a hardcoded list in JSX.
#
# Blocking finding: **omp print mode does not dispatch
# slash commands.** oh-my-pi's own docs (``slash-command-internals.md`` §2)
# dispatch built-ins only in *TUI and ACP/RPC modes*; ``cli-reference.md``
# shows no ``--compress``/compaction launch flag; and the ``omp compress``
# *subcommand* is an unrelated file-to-prompt-register tool. omp therefore
# declares ``/compress`` with ``available=False``: the popup greys it with the
# reason and it is never sent as chat text (the server-side compact flow is
# surface).
CLI_SLASH_COMMANDS: dict[str, tuple[CliSlashCommand, ...]] = {
    "omp": (
        CliSlashCommand(
            name="compress",
            description="Compact this omp session's context",
            available=False,
            unavailable_reason="omp cannot compress in non-interactive (print) mode",
        ),
    ),
}


def cli_slash_commands_payload() -> dict[str, list[dict[str, Any]]]:
    """JSON-safe ``slash_commands`` rows for ``GET /v1/cli-agents/``."""
    return {
        cli: [
            {
                "name": cmd.name,
                "description": cmd.description,
                "available": cmd.available,
                "unavailable_reason": cmd.unavailable_reason,
            }
            for cmd in commands
        ]
        for cli, commands in CLI_SLASH_COMMANDS.items()
    }


# per-CLI provider-native compact hooks, populated as providers verify
# their CLI's real compact command on a CliKindBase subclass. Ships empty —
# an unverified argv template would be the dishonest surface walked back.
CLI_COMPACT_HOOKS: dict[str, str] = {}


def cli_compact_payload() -> dict[str, str]:
    """JSON-safe ``cli_compact`` rows for ``GET /v1/cli-agents/``."""
    return dict(CLI_COMPACT_HOOKS)


def seat_capabilities_payload(extra_bases: list[type] | None = None) -> dict[str, dict]:
    """JSON-safe per-kind seat capabilities for ``GET /v1/cli-agents/``.

    The published channel: the frontend derives attach/compact/plugins gates
    from this data instead of comparing kind strings. ``extra_bases`` lets a
    test (or a plugin host) prove a subclass override flows through unchanged.
    """
    from swarm.core.kind_bases import (
        ApiKindBase,
        CliKindBase,
        RemoteKindBase,
        TeamKindBase,
        seat_capabilities,
    )

    bases: dict[str, type] = {
        "api": ApiKindBase,
        "cli": CliKindBase,
        "remote": RemoteKindBase,
        "team": TeamKindBase,
    }
    for extra in extra_bases or []:
        kind = str(getattr(extra, "kind", "") or "").strip().lower()
        if kind in bases and extra is not bases[kind]:
            # A subclass overriding axes still publishes under its kind — the
            # payload reflects what a seat of this kind may declare.
            merged = seat_capabilities(bases[kind])
            merged.update(seat_capabilities(extra))
            bases[kind] = extra
    return {
        kind: {
            name: {"enabled": bool(cap["enabled"]), "reason": str(cap["reason"])}
            for name, cap in seat_capabilities(base).items()
        }
        for kind, base in bases.items()
    }

def _windows_pathext_list() -> list[str]:
    pathext = os.environ.get("PATHEXT", ".COM;.EXE;.BAT;.CMD")
    return [e.lower() for e in pathext.split(";") if e]


def _has_pathext_suffix(name: str, exts: list[str]) -> bool:
    lower = name.lower()
    return any(lower.endswith(ext) for ext in exts)


def which_cli(exe: str) -> str | None:
    """Resolve ``exe`` on the same PATH runs use (``host_cli_path``).

    Walks ``host_cli_path`` in order (same doctrine as ``find_cli_candidates``)
    so ``SWARM_CLI_PATH_DIRS`` / in-image bins win over later PATHEXT hits.
    On Windows, within each directory checks ``PATHEXT`` extensions before the
    bare extensionless npm shim so ``CreateProcess`` does not hit WinError 193.
    Skips Windows PE binaries on Linux (Docker Desktop host mounts).
    """
    from swarm.utils.cli_path import is_runnable_cli_binary

    if not exe:
        return None
    if os.path.sep in exe or (os.altsep and os.altsep in exe):
        if sys.platform == "win32":
            pathext = _windows_pathext_list()
            if not _has_pathext_suffix(exe, pathext):
                for ext in pathext:
                    sibling = exe + ext
                    if is_runnable_cli_binary(sibling):
                        return sibling
        return exe if is_runnable_cli_binary(exe) else None
    path = host_cli_path()
    exts = [""]
    if sys.platform == "win32":
        pathext = _windows_pathext_list()
        # Directory precedence still wins over later PATH entries, while within
        # a single directory PATHEXT (.cmd/.exe) beats the extensionless POSIX
        # npm shim that Windows cannot execute directly (WinError 193).
        exts = pathext + [""] if not _has_pathext_suffix(exe, pathext) else [""] + pathext
    for directory in path.split(os.pathsep):
        if not directory:
            continue
        for ext in exts:
            candidate = os.path.join(directory, exe + ext)
            if is_runnable_cli_binary(candidate):
                return candidate
    return None


def locate_cli_file(exe: str) -> str | None:
    """First matching file on the host CLI path, including non-runnable files.

    ``which_cli`` only returns a file this OS can exec. A present but
    non-executable file, or a Windows PE shim, is still an installation.
    """
    if not exe:
        return None
    if os.path.sep in exe or (os.altsep and os.altsep in exe):
        return exe if os.path.isfile(exe) else None
    path = host_cli_path()
    exts = [""]
    if sys.platform == "win32":
        pathext = os.environ.get("PATHEXT", ".COM;.EXE;.BAT;.CMD")
        exts = [""] + [e.lower() for e in pathext.split(";") if e]
    for directory in path.split(os.pathsep):
        if not directory:
            continue
        for ext in exts:
            candidate = os.path.join(directory, exe + ext)
            if os.path.isfile(candidate):
                return candidate
    return None


def cli_readiness(exe: str) -> dict[str, Any]:
    """Filesystem readiness for one executable. Does not probe auth or run it."""
    from swarm.utils.cli_path import classify_cli_binary

    located = locate_cli_file(exe)
    kind = classify_cli_binary(located)
    return {
        "installation": kind["installation"],
        "executable": kind["executable"],
        "authentication": "not_probed",
        "execution": "not_run",
        "path": located if kind["executable"] != "missing" else None,
    }


# name -> adapter config dict (same shape as one `cli_agents` entry).
CATALOG: dict[str, dict[str, Any]] = {
    "grok": {
        # xAI's grok CLI (also installed as `agent`). -p/--single is the
        # non-interactive print mode; --always-approve auto-approves tool use.
        # Attach the prompt (-p={prompt}) so user text cannot become a sibling
        # flag. Inherits the full env (auth is file-based, not a single known var).
        "cmd": ["grok", "--output-format", "json", "--always-approve", "-p={prompt}"],
        "parse": "json:.text",
        "mode": "write",
        "timeout": 240,
    },
    "agy": {
        # Agy print-mode: -p/--print consumes the next argv token as the
        # prompt, so the prompt MUST be attached (-p={prompt}), not a
        # following positional. JSON shape is {response, status, ...}.
        "cmd": [
            "agy",
            "--output-format",
            "json",
            "--dangerously-skip-permissions",
            "-p={prompt}",
        ],
        "parse": "json:.response",
        "mode": "write",
        "timeout": 240,
    },
    "claude": {
        # claude 2.x: -p/--print is a BOOLEAN print flag (takes no value); the
        # prompt is positional. Attaching it (-p={prompt}) makes commander read
        # "-p=<text>" as a short-flag cluster -> "unknown option '-=<text>'".
        # Keep the prompt last, after `--`. Verified live on claude 2.1.141.
        "cmd": ["claude", "-p", "--output-format", "json",
                "--dangerously-skip-permissions", "--", "{prompt}"],
        "parse": "json:.result",
        "mode": "write",
        "timeout": 240,
        # Claude Code reaches a third-party Anthropic-compatible gateway through
        # these vars (this operator routes to api.deepseek.com/anthropic).
        # Allowlisting only ANTHROPIC_API_KEY stripped the gateway config, so the
        # CLI fell back to an expired OAuth token -> 401. Verified live 2026-09-26.
        "env_allowlist": [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_MODEL",
        ],
    },
    "gemini": {
        # --skip-trust: gemini refuses to run in an untrusted dir without it.
        "cmd": ["gemini", "-p={prompt}", "-o", "json", "--yolo", "--skip-trust"],
        "parse": "json:.response",
        "mode": "write",
        "timeout": 240,
        "env_allowlist": ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    },
    "codex": {
        # Flags before `--` so a positional prompt cannot swallow them.
        # Pin the operator LiteLLM gateway explicitly: the host default
        # (~/.codex/config.toml model_provider=lmstudio) can point at a dead
        # local model server, which makes `codex exec` loop on
        # "Reconnecting... waiting for network" until timeout. `-c key=value`
        # is the documented --config override; provider `litellm` is the
        # operator's own gateway (its base_url is pinned in that same
        # config.toml — see the env note below) and `codex exec resume` also
        # accepts -c, so resume still works. Model `delegation` is the fast
        # routing tier (codex `orchestration` cold-start occasionally needs >60s;
        # `tiny` stalls). Verified live 2026-09-26: exit 0 in ~9s.
        #
        # Timeout floor: a real agentic turn measured **95s** on this host
        # (2026-09-28), so anything at or below ~90 is an intermittent hard
        # timeout. The catalog default is 240s (2.5x the worst observed turn);
        # do not lower it. The 90s seen in the wild is the *operator config*
        # override in the operator config (see core/paths.py for its location),
        # not this catalog — a
        # configured `cli_agents.timeout` wins over the catalog, so raise it
        # there (or drop the key to inherit 240).
        #
        # env_allowlist, reconciled against reality 2026-09-28: the seat does
        # **not** run on the LITELLM_* gateway vars. `_build_env` keeps only
        # _ESSENTIAL_ENV + this allowlist, so LITELLM_BASE_URL / LITELLM_API_KEY
        # never reach the child process even though both are set in the unit's
        # .env. What actually carries the route is static config: the
        # `litellm` provider in ~/.codex/config.toml pins the gateway's
        # `base_url` alongside `env_key = "OPENAI_API_KEY"`. The address is the
        # operator's own LAN endpoint, so it is deliberately NOT copied here —
        # tracked-files sanitisation gate rejects private RFC1918
        # literals, and a hardcoded copy would be one edit away from a real
        # internal host leaking into the repo. The unit does not export
        # OPENAI_API_KEY (it is absent from both EnvironmentFiles), so codex
        # logs "Missing environment variable: OPENAI_API_KEY" on every run —
        # that line is the provider's *auth* bootstrap complaining, not a
        # transport failure, and it is benign precisely because the base URL is
        # hardcoded. OPENAI_API_KEY is kept in the allowlist so the seat
        # starts working the moment the operator exports it; until then this
        # entry is "reachable via config.toml, unauthenticated".
        "cmd": [
            "codex", "exec",
            "-c", "model_provider=litellm",
            "-c", "model=delegation",
            "--dangerously-bypass-approvals-and-sandbox",
            "--", "{prompt}",
        ],
        "parse": "text",
        "mode": "write",
        "timeout": 240,
        "env_allowlist": ["OPENAI_API_KEY"],
        # Opt-in probe only (`discover_auth` / `--check-auth`). Discovery stays
        # PATH/stat and does not run this argv.
        "auth_check": ["codex", "login", "status"],
        # ``codex login status`` exits non-zero for two very different reasons:
        # "Not logged in" (exit 1) and a rejected argv (exit 2). Only the first
        # is evidence about credentials, so only it counts as a denial.
        "auth_denials": ["not logged in"],
    },
    "opencode": {
        # --model: opencode's built-in default errors as "not supported"; an
        # explicit model is required. OpenRig dogfood default is Space Bunny
        # free (`opencode/space-bunny-free`) with `--auto` so CLI seats keep
        # working when Grok Bot quota is exhausted. Override via
        # seat model / `opencode models` (e.g. litellm/orchestration,
        # opencode-go/*). --model and --auto before `--`.
        "cmd": [
            "opencode",
            "run",
            "--model",
            "opencode/space-bunny-free",
            "--auto",
            "--",
            "{prompt}",
        ],
        "parse": "text",
        "mode": "write",
        "timeout": 240,
    },
    "kilocode": {
        # Kilo Code CLI (opencode fork). Binary is ``kilo``.
        #
        # Verified against kilo 1.0.0 on this host: there is NO ``run``
        # subcommand — ``kilo run --help`` prints the top-level help, i.e.
        # ``run`` is being swallowed as the positional prompt. The old
        # `kilo run -- {prompt}` therefore dropped the prompt and died on a
        # non-tty stdin ("Piped input requires --ci flag to be enabled").
        # One-shot non-interactive form is `kilo --auto -t <secs> "<prompt>"`
        # (`--auto` is the long form of `-ci`; `-t` requires it).
        "cmd": ["kilo", "--auto", "-t", "240", "{prompt}"],
        "parse": "text",
        "mode": "write",
        "timeout": 300,
    },
    "omp": {
        # Oh My Pi non-interactive print mode. -p/--print does not consume the
        # prompt; the message is positional after `--`. Pin LiteLLM
        # orchestration via ~/.omp/agent/models.yml (provider litellm ->
        # OpenAI-compatible base, often :4010/v1). --auto-approve skips tool
        # prompts. CliAdapter closes stdin (DEVNULL) — required to avoid
        # readPipedInput hang.
        "cmd": [
            "omp",
            "-p",
            "--model",
            "litellm/orchestration",
            "--auto-approve",
            "--",
            "{prompt}",
        ],
        "parse": "text",
        "mode": "write",
        "timeout": 240,
    },
    "pi": {
        # **Which pi this runs against.** NOT the one on your ambient PATH.
        # `which_cli("pi")` walks `host_cli_path()`, and
        # `swarm.utils.cli_path.extra_cli_path_dirs()` scans the newest nvm
        # node bin *before* the static user bins on purpose (see
        # `tests/core/test_cli_path_discovery.py`), so a `pi` installed twice
        # resolves to the newer one. On the reference host that is three
        # installs: bare `which pi` finds the stale user-bin copy at 0.74.2,
        # while Swarm runs 0.85.1 from the newest nvm prefix. Derive this argv
        # from `which_cli("pi") --help`, never from `pi --help`.
        #
        # The argv below was re-derived from 0.74.2's help and re-verified
        # live against it on 2026-09-28. It was re-read against 0.85.1's help
        # on 2026-10-01 and every flag it uses still exists there, unchanged;
        # two of the three facts below have since stopped being true of the
        # running build; the conclusions they support survive regardless.
        #
        # 1. **Never pass `--approve`. On 0.74.2 there was no such flag at all**
        #    ("Error: Unknown options: --approve"). On 0.85.1 it exists and
        #    means something else: `usage.md` — "Trust project-local files for
        #    this run", i.e. project *trust*, an input-loading guard. pi's own
        #    security.md says so outright: project trust "does not make
        #    untrusted code, untrusted prompts, or untrusted model output
        #    safe". So the flag whose name promises to approve tool execution
        #    silently means "load this repo's settings and extensions without
        #    asking". Neither build has a tool-approval flag, and neither ever
        #    will under this name — dropped, do not re-add it or any synonym.
        # 2. **Do not let _protect_prompt_argv insert a `--` terminator.** On
        #    0.74.2 that was mandatory: its hand-rolled parser
        #    (dist/cli/args.js) has no separator branch, so `--` parses as an
        #    unknown long flag and `pi -p --mode text -- hi` exits `Error:
        #    Unknown option: --`; unknown long flags are fatal too, a
        #    positional starting with `-` is `Unknown option: -x`, and one
        #    starting with `@` is silently eaten as an @file argument, so a
        #    positional prompt could not be made safe. 0.85.1 added a real
        #    `--` ("End option parsing"), so the hazard is gone — but fact 3
        #    still rules the escape hatch out, and argv is not where a prompt
        #    belongs.
        # 3. **-p reads piped stdin.** `pi --help` documents `--print, -p
        #    Non-interactive mode: process prompt and exit`, and usage.md on
        #    0.85.1 still says "In print mode, pi also reads piped stdin and
        #    merges it into the initial prompt" (`cat README.md | pi -p
        #    "Summarize this text"`). Feeding the prompt on stdin is therefore
        #    a documented pi feature, not a workaround — and it is the only
        #    channel that is immune to both mangling hazards above.
        #    prompt_mode "stdin" also keeps the prompt out of argv, so the user
        #    can never inject a pi option.
        #
        # --no-session is smoke/verify only (see SMOKE_FLAGS) so production
        # runs can resume with --session.
        # Inherit the native profile's current provider/model; a historic
        # litellm-fly/orchestration generated pin must not override the user's
        # later native local default. The runtime checks exact availability.
        #
        # NOT fixed here: `pi-subagents` and `pi-mcp-adapter` (installed under
        # the nvm node-22 prefix) import
        # @earendil-works/pi-ai/dist/index.js/compat, which pi-ai 0.74.2 no
        # longer ships, so every pi run aborts with
        # "Cannot find module .../pi-ai/dist/index.js/compat". That is a host
        # install skew, not an argv defect — this entry is correct without it.
        "cmd": ["pi", "-p", "--mode", "text"],
        "model_source": "provider_default",
        "parse": "text",
        "mode": "write",
        "prompt_mode": "stdin",
        "timeout": 240,
    },
    "qwen": {
        # Qwen Code (gemini-cli fork) one-shot. The positional `query` after
        # `--` does NOT reach the CLI (it reports "No input provided"); use
        # the protected -p=<prompt> form (matches gemini; -p is deprecated
        # but functional). --yolo auto-approves all tools. JSON output is an
        # ARRAY of claude-style events whose FINAL element is the result —
        # parsed via the -1 list index supported by _extract_json_path.
        # timeout None: interactive ws turns run unbounded (stop button kills
        # the process group); set a number in cli_agents to re-arm a limit.
        "cmd": ["qwen", "--output-format", "json", "--yolo", "-p={prompt}"],
        "parse": "json:.-1.result",
        "mode": "write",
        "timeout": None,
    },
    "ocr": {
        # Alibaba Open Code Review. `ocr review` is cobra.NoArgs — the
        # seat instruction is NOT a positional prompt. prompt_mode "none" keeps
        # stdin closed and lets augment_ocr_argv add --from/--to/--commit/--path,
        # --audience agent, and --background=<prose>. JSON goes to stdout via
        # --format json. The default --output is already stdout (`-` also means
        # stdout); leaving the flag off avoids creating a file.
        # Auth is the operator's own OpenAI- or Anthropic-compatible endpoint
        # (`ocr config provider`). No Alibaba-hosted credential. Not a sidebar
        # chat CLI — the code_reviewer blueprint is the skeptic/gate seat.
        "cmd": ["ocr", "review", "--format", "json"],
        "parse": "ocr",
        "prompt_mode": "none",
        "mode": "readonly",
        "timeout": 600,
    },
}


# CLIs with a BUILT-IN "run N candidates and pick the best" mode (native
# consensus) — the CLI fans out internally in one call, distinct from the
# framework running it N times. Maps cli name -> argv to APPEND, with "{n}"
# substituted for the candidate count.
NATIVE_CONSENSUS: dict[str, list[str]] = {
    "grok": ["--best-of-n", "{n}"],  # verified live: grok runs an N-candidate tournament
}


# How each catalogued CLI names and resumes a session. First-turn ``cmd`` stays
# one-shot; Swarm inserts ``resume_argv`` only when a stored id exists.
# ``{session_id}`` is replaced with the stored id. Distinct from Django/API
# conversation ids and from OS ``start_new_session`` (process-group kill).
#
# List capability: ``works`` = a real provider list (CLI argv or the
# CLI's own session store); ``paste-only`` = resume by id, no verified list;
# ``unsupported`` = no list and no resume. Never invent picker rows.
# Provider list is the SoT for CLI resume — Django Select/New is not.
#
# antigravity is **not** in CATALOG (not wired). Agy is the catalog name;
# headless resume is ``agy -p --conversation <id>``.
LIST_CAPABILITY_WORKS = "works"
LIST_CAPABILITY_PASTE_ONLY = "paste-only"
LIST_CAPABILITY_UNSUPPORTED = "unsupported"
LIST_CAPABILITIES = frozenset(
    {LIST_CAPABILITY_WORKS, LIST_CAPABILITY_PASTE_ONLY, LIST_CAPABILITY_UNSUPPORTED}
)
# Native transcript export for a quota hop. Catalog CLIs are summary
# inject only until a non-interactive export argv is verified. Fixtures may
# set ``export_argv`` to exercise the transcript path. Never invent export.
EXPORT_CAPABILITY_TRANSCRIPT = "transcript"
EXPORT_CAPABILITY_SUMMARY = "summary"
EXPORT_CAPABILITY_NONE = "none"
EXPORT_CAPABILITIES = frozenset(
    {
        EXPORT_CAPABILITY_TRANSCRIPT,
        EXPORT_CAPABILITY_SUMMARY,
        EXPORT_CAPABILITY_NONE,
    }
)
DEFAULT_EXPORT_NOTES = (
    "No verified non-interactive transcript export. A CLI/API switch starts "
    "a new session and seeds it from the swarm thread (summary inject). "
    "Do not resume the earlier native session — including when switching back."
)
# Agy conversations live as ``<uuid>.db`` under this directory (filename stem
# is the ``--conversation`` id). No official ``agy conversations list`` yet
# (google-antigravity/antigravity-cli#602).
AGY_CONVERSATIONS_STORE = "agy_conversations"
DEFAULT_AGY_CONVERSATIONS_DIR = "~/.gemini/antigravity-cli/conversations"
# Qwen Code persists each session as ``<projects>/<escaped-cwd>/chats/<sid>.jsonl``
# (claude-style JSONL; every event carries sessionId + cwd). The escaped dir
# name is the session's cwd, non-alphanumerics → ``-``.
QWEN_SESSIONS_STORE = "qwen_sessions"
DEFAULT_QWEN_PROJECTS_DIR = "~/.qwen/projects"
# omp (Oh My Pi) persists every session as JSONL under its agent dir; the
# visible `-p` output is plain text, so ids are read from the store.
OMP_SESSIONS_STORE = "omp_sessions"
DEFAULT_OMP_SESSIONS_DIR = "~/.omp/agent/sessions"
# Codex native home: state_*.sqlite threads, thread_history_*.sqlite items,
# and legacy rollout JSONL under sessions/. Not a Swarm-owned session DB.
CODEX_SESSIONS_STORE = "codex_sessions"
DEFAULT_CODEX_HOME = "~/.codex"
# Claude Code persists each session as ``<projects>/<escaped-cwd>/<uuid>.jsonl``,
# one level below the project folder; the stem is the id ``claude --resume``
# takes. Subagent side-files (``agent-<hex>.jsonl``) share the folder and are
# NOT resumable ids, so the lister demands a canonical UUID stem.
CLAUDE_PROJECTS_STORE = "claude_projects"
DEFAULT_CLAUDE_PROJECTS_DIR = "~/.claude/projects"
# Gemini CLI writes ``<tmp>/<hash>/chats/session-<ts>-<hex>.json[l]``. The
# filename suffix is a short checksum, not a resumable id, so the lister reads
# the whole bounded file and emits a row only when a canonical UUID survives
# complete JSON or complete JSONL validation. A truncated prefix is not a row.
GEMINI_SESSIONS_STORE = "gemini_sessions"
DEFAULT_GEMINI_SESSIONS_DIR = "~/.gemini/tmp"
# Pi (0.74.2 ``--help``: ``--session <path|id>``, partial UUID accepted)
# persists ``<sessions>/<encoded-cwd>/<timestamp>_<uuid>.jsonl`` — the id is
# the last underscore token and is uuid-derived.
PI_SESSIONS_STORE = "pi_sessions"
DEFAULT_PI_SESSIONS_DIR = "~/.pi/agent/sessions"
# Store kinds whose CLI holds a writer lock on a thread while it is live. Only
# these take part in the observe/resume/fork/join contract; a store without a
# lock has no second writer to refuse.
LOCKED_SESSION_STORES = frozenset({CODEX_SESSIONS_STORE})

# ``session_workspace_scoped`` declares whether a harness's session survives
# the directory it was minted in, which decides whether Swarm checks that
# directory before replaying a stored id.
#
# **A CLI that has not declared it is not claimed either way**, so the guard
# stays off for it. That is not leniency — it is the only direction that is
# recoverable, because the two mistakes are not symmetric:
#
# * Guard a harness that actually keeps its sessions outside the workspace and
#   Swarm destroys a live session on **every** turn, for good. The workspace
#   recorded next to an auto-minted per-run id is gone by the next turn by
#   construction, so the seat stops resuming altogether and every turn opens a
#   fresh session and says so.
# * Leave the guard off a harness that is in fact workspace-scoped and the cost
#   is one extra spawn, which :func:`swarm.core.cli_sessions.is_resume_failure_text`
#   recovers from inside the same turn — and that classifier is *structural*, so
#   it does not need to know which harness it is looking at.
#
# So silence must not be read as "verified independent of its workspace". An
# operator who has verified one sets ``session_workspace_scoped`` on
# ``cli_agents.<name>``; ``CliAdapter.session_policy`` prefers the config value
# over this table for every name, declared or not.
#
# Only the four entries below declare, and each is backed by a layout
# Operating Swarm reads itself in :mod:`swarm.core.cli_session_stores` — the
# store is read from a path that either contains the cwd or provably does not:
#
#   grok   ``~/.grok/sessions/<url-encoded-cwd>/<sid>/chat_history.jsonl``
#          → cwd is in the path (``_grok_session_file``)
#   qwen   ``~/.qwen/projects/<escaped-cwd>/chats/<sid>.jsonl``
#          → cwd is in the path (``_qwen_session_file``)
#   omp    ``~/.omp/agent/sessions/<encoded-cwd>/<ts>_<sid>.jsonl``
#          → cwd is in the path (``list_omp_sessions``)
#   agy    ``~/.gemini/antigravity-cli/conversations/<uuid>.db``
#          → flat and id-keyed, no cwd anywhere in the path
#          (``list_agy_conversations``)
#
# Claude, Gemini and Pi now have listing layouts this module reads. That is
# not a ``session_workspace_scoped`` declaration: Gemini's project binding is
# the CLI agent's resume guard, and Claude and Pi stay undeclared here.
# Codex, opencode, kilocode and ocr still have no store layout this flag
# could honestly describe, so they inherit the do-not-claim default.
# Opencode's store, for instance, is a single flat sqlite file *to us* and
# says nothing about how opencode keys a session internally. Declaring any
# of those four workspace-scoped would be guessing.

SESSION: dict[str, dict[str, Any]] = {
    "grok": {
        "resume_argv": ["--resume", "{session_id}"],
        "resume_insert": 1,
        "session_id_paths": [".sessionId", ".session_id"],
        "session_workspace_scoped": True,
        "list_argv": ["grok", "sessions", "list", "--limit", "50"],
        "list_capability": LIST_CAPABILITY_WORKS,
        "notes": (
            "grok -p --resume <uuid> (also -r). --session-id / -s names a NEW "
            "session; do not use it to resume. JSON often includes sessionId. "
            "List: ``grok sessions list`` (text table: id, dates, status, "
            "summary; cwd + sibling worktrees). JSON/JSONL also accepted."
        ),
    },
    "claude": {
        "resume_argv": ["--resume", "{session_id}"],
        "resume_insert": 1,
        "session_id_paths": [".session_id"],
        "list_store": CLAUDE_PROJECTS_STORE,
        "list_store_dir": DEFAULT_CLAUDE_PROJECTS_DIR,
        "list_capability": LIST_CAPABILITY_WORKS,
        "notes": (
            "claude -p --resume <uuid> (also -r). JSON result includes session_id "
            "even when parse is json:.result. A resume may mint a new session_id; "
            "store the latest. --session-id names a new session, not a resume. "
            "List reads the provider store instead of the TUI picker: "
            "~/.claude/projects/<escaped-cwd>/<uuid>.jsonl (uuid stem + mtime). "
            "Subagent side-files (agent-<hex>.jsonl) are not resumable and are "
            "excluded."
        ),
    },
    "gemini": {
        "resume_argv": ["--resume", "{session_id}"],
        "resume_insert": 1,
        "session_id_paths": [".session_id", ".sessionId"],
        "list_store": GEMINI_SESSIONS_STORE,
        "list_store_dir": DEFAULT_GEMINI_SESSIONS_DIR,
        "list_capability": LIST_CAPABILITY_WORKS,
        "notes": (
            "gemini -p --resume <uuid> (also -r). --session-id starts a NEW "
            "session and conflicts with --resume. Capture id from JSON when present. "
            "List reads the provider store: ~/.gemini/tmp/<hash>/chats/session-*.json[l]. "
            "The filename suffix is a short checksum, not an id — the lister reads a "
            "complete bounded JSON/JSONL for sessionId and emits a row only when a "
            "canonical UUID is validated, so an unrecognised file yields no row."
        ),
    },
    "codex": {
        "resume_argv": ["resume", "{session_id}"],
        "fork_argv": ["fork", "{session_id}"],
        "resume_insert": 2,  # after `codex exec` → `codex exec resume <id> …`
        "session_id_paths": [".thread_id", ".session_id"],
        "list_store": CODEX_SESSIONS_STORE,
        "list_store_dir": DEFAULT_CODEX_HOME,
        "list_capability": LIST_CAPABILITY_WORKS,
        "notes": (
            "codex exec resume <SESSION_ID> resumes an unlocked thread. "
            "codex exec fork <SESSION_ID> starts a new thread and is the "
            "continuation when a native writer lock is held. "
            "Interactive `codex resume` is a TUI — do not use it here. "
            "List reads the configured Codex home (state sqlite threads, "
            "paginated thread_history items, and legacy sessions JSONL). "
            "A locked thread is observe-only until the operator forks."
        ),
    },
    "opencode": {
        "resume_argv": ["--session", "{session_id}"],
        "resume_insert": 2,  # after `opencode run` → `opencode run --session <id> …`
        "resume_strip": ["--continue", "-c"],
        "session_id_paths": [".session", ".sessionID", ".id"],
        "list_argv": ["opencode", "session", "list", "--format", "json"],
        "list_capability": LIST_CAPABILITY_WORKS,
        "notes": (
            "opencode run --session <id> (also -s). --continue/-c is last-session "
            "in the cwd, not thread-scoped — do not use it. Capture id when the "
            "CLI emits JSON; the default catalog parse is text. "
            "List: ``opencode session list --format json`` ({id, title, updated})."
        ),
    },
    # kilo 1.0.0 has no `--session`/`-s` flag (verified from `kilo --help`,
    # which lists only -V/-m/-w/-ci(--auto)/-t), and no `run` subcommand either.
    # Resuming is therefore impossible, and a fabricated flag would make every
    # resumed turn fail on an unknown option. `resume_argv: None` plus a
    # reason is the supported way to say "this CLI cannot resume, and here is
    # the evidence" — a missing resume_argv with NO reason is still a defect.
    "kilocode": {
        "resume_argv": None,
        "resume_unsupported_reason": (
            "kilo 1.0.0 exposes no session/resume flag (kilo --help lists "
            "only -V, -m, -w, -ci/--auto, -t) and no run subcommand"
        ),
        "resume_strip": ["--continue", "-c"],
        "list_capability": LIST_CAPABILITY_PASTE_ONLY,
        "notes": (
            "Non-resumable: kilo 1.0.0 has no session flag, so each turn "
            "starts a fresh run. --continue/-c is last-session in the cwd, "
            "not thread-scoped — do not use it. Headless: ``kilo serve``; "
            "attach with `--attach http://host:port`. List is paste-only "
            "until a non-interactive list argv is verified."
        ),
    },
    "omp": {
        "resume_argv": ["--resume", "{session_id}"],
        "resume_insert": 2,  # after `omp -p` → `omp -p --resume <id> …`
        "resume_strip": ["--no-session", "--continue", "-c"],
        "session_id_paths": [".session", ".id"],
        "list_store": OMP_SESSIONS_STORE,
        "session_workspace_scoped": True,
        "list_store_dir": DEFAULT_OMP_SESSIONS_DIR,
        "list_capability": LIST_CAPABILITY_WORKS,
        "notes": (
            "omp -p --resume <id|path> (also -r). --continue/-c is last session — "
            "do not use it here. `-p` prints text, so the session id is read from "
            "omp's own store ~/.omp/agent/sessions/<cwd>/<timestamp>_<id>.jsonl "
            "(newest after each successful turn). Smoke/verify injects --no-session "
            "(ephemeral) and is never stamped."
        ),
    },
    "agy": {
        "resume_argv": ["--conversation", "{session_id}"],
        "resume_insert": 1,
        "session_id_paths": [".conversation_id", ".conversationId"],
        "list_store": AGY_CONVERSATIONS_STORE,
        "session_workspace_scoped": False,
        "list_capability": LIST_CAPABILITY_WORKS,
        "notes": (
            "agy -p --conversation <id>. --continue is most-recent, not "
            "thread-scoped — do not use it here. "
            "No official list argv (antigravity-cli#602). List reads the CLI's "
            "own store ``~/.gemini/antigravity-cli/conversations/<uuid>.db`` "
            "(stem = id, mtime = updated_at; never opens the sqlite)."
        ),
    },
    "pi": {
        # VERIFIED against `pi --help` on 0.74.2: "--session <path|id>  Use
        # specific session file or partial UUID" (usage.md, Session Options
        # table, agrees). So pi IS resumable and keeps a real resume_argv —
        # the explicit opt-out used for kilocode does NOT apply here.
        "resume_argv": ["--session", "{session_id}"],
        "resume_insert": 2,  # after `pi -p` → `pi -p --session <id> …`
        "resume_strip": ["--no-session", "--continue", "-c"],
        "session_id_paths": [".session", ".id"],
        "list_store": PI_SESSIONS_STORE,
        "list_store_dir": DEFAULT_PI_SESSIONS_DIR,
        "list_capability": LIST_CAPABILITY_WORKS,
        "notes": (
            "pi -p --session <path|id> (VERIFIED in pi 0.74.2 --help). "
            "--resume/-r is a session *picker*; --continue/-c is the last "
            "session — neither is thread-scoped, so do not use them here. "
            "pi's arg parser is order-independent, so --session may sit at "
            "resume_insert 2 ahead of the rest of the flags. "
            "Smoke/verify injects --no-session (ephemeral); production cmd does not. "
            "List reads the provider store: "
            "~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl."
        ),
    },
    "ocr": {
        # After `ocr review` / `ocr scan` (index 2). JSON stdout carries
        # session_id. `ocr session list` is not a verified non-interactive
        # JSON list, so listing stays paste-only.
        "resume_argv": ["--resume", "{session_id}"],
        "resume_insert": 2,
        "session_id_paths": [".session_id"],
        "list_capability": LIST_CAPABILITY_PASTE_ONLY,
        "notes": (
            "ocr review --resume <session-id> (also ocr scan --resume). "
            "The command takes no positional prompt. JSON stdout includes "
            "session_id. List is paste-only — `ocr session list` is not a "
            "verified non-interactive JSON list."
        ),
    },
    "qwen": {
        "resume_argv": ["--resume", "{session_id}"],
        "resume_insert": 1,
        "resume_strip": ["--continue", "-c"],
        "session_id_paths": [".session_id"],
        "list_store": QWEN_SESSIONS_STORE,
        "session_workspace_scoped": True,
        "list_store_dir": DEFAULT_QWEN_PROJECTS_DIR,
        "list_capability": LIST_CAPABILITY_WORKS,
        "notes": (
            "qwen --resume <uuid> (also -r). -c/--continue is most-recent and "
            "--session-id names a NEW session — do not use either to resume. "
            "JSON output is an event array; every event carries session_id and "
            "the final result event is authoritative (last match wins). "
            "List works via the provider store: ~/.qwen/projects/<escaped-cwd>/"
            "chats/<sid>.jsonl (id + mtime + first user text + cwd)."
        ),
    },
}

# Flags injected only on smoke/verify probes. Production catalog cmds must
# stay resumable (Pi --no-session would cancel --session).
SMOKE_FLAGS: dict[str, list[str]] = {
    "pi": ["--no-session"],
    "omp": ["--no-session"],
}

for _policy in SESSION.values():
    _policy.setdefault("export_capability", EXPORT_CAPABILITY_SUMMARY)
    _policy.setdefault("export_notes", DEFAULT_EXPORT_NOTES)

# Non-interactive session-list argv / provider store. Never invent rows.
LIST_SESSIONS_TIMEOUT = 15.0
RECENT_SESSION_LIMIT = 10



# slice D — session-cluster helpers moved verbatim to swarm.core.cli.sessions (patch-safe: bodies resolve catalog references through a late-bound handle; names are rebound here so the import surface is unchanged).
from swarm.core.cli import sessions as _cli_sessions  # noqa: E402

_cli_agent_entry = _cli_sessions._cli_agent_entry
list_sessions_argv = _cli_sessions.list_sessions_argv
list_sessions_store = _cli_sessions.list_sessions_store
list_sessions_store_dir = _cli_sessions.list_sessions_store_dir
list_capability = _cli_sessions.list_capability
can_list_sessions = _cli_sessions.can_list_sessions
export_sessions_argv = _cli_sessions.export_sessions_argv
export_capability = _cli_sessions.export_capability
can_export_transcript = _cli_sessions.can_export_transcript
list_sessions_catalog = _cli_sessions.list_sessions_catalog

# Default capability traits (0..1) per known CLI for inference-profile matching
# (see swarm.core.inference_profile). These are sensible starting points the
# USER is expected to tune for their own plans/models via a per-agent ``traits``
# block in config — e.g. someone on a top grok plan may rate it 1.0 intelligence.
# cost = cheapness (1.0 = cheapest). gemini defaults to its fast/cheap flash tier.
CLI_TRAITS: dict[str, dict[str, float]] = {
    "grok":     {"intelligence": 0.90, "speed": 0.60, "cost": 0.55},
    "agy":      {"intelligence": 0.85, "speed": 0.65, "cost": 0.50},
    "claude":   {"intelligence": 0.95, "speed": 0.55, "cost": 0.35},
    "gemini":   {"intelligence": 0.60, "speed": 0.92, "cost": 0.90},
    "codex":    {"intelligence": 0.75, "speed": 0.60, "cost": 0.50},
    "opencode": {"intelligence": 0.55, "speed": 0.65, "cost": 0.75},
    "kilocode": {"intelligence": 0.55, "speed": 0.65, "cost": 0.75},
    "omp":      {"intelligence": 0.60, "speed": 0.70, "cost": 0.80},
    "pi":       {"intelligence": 0.70, "speed": 0.70, "cost": 0.70},
    "qwen":     {"intelligence": 0.62, "speed": 0.85, "cost": 0.85},
}

# First-class sidebar CLIs — always listed like remote FRAMEWORKS (OpenMausBot),
# even when the designer has not created a `kind=cli` record. Other catalog
# CLIs stay available in the backend picker / designer.
# Grok rail verify rows use ``{name}_agent`` ids (grok_agent, agy_agent, …).
SIDEBAR_CLIS: tuple[str, ...] = ("grok", "agy", "opencode", "omp", "pi", "qwen")

CLI_SIDEBAR: dict[str, dict[str, str]] = {
    "grok": {
        "name": "Grok",
        "specialty": "xAI Grok CLI",
        "description": "Host grok CLI in one-shot print mode (--always-approve).",
        "color": "#22c55e",
        "icon": "⚡",
    },
    "agy": {
        "name": "Agy",
        "specialty": "Agy CLI",
        "description": "Host agy CLI in one-shot print mode (auto-approve tools).",
        "color": "#38bdf8",
        "icon": "🛠️",
    },
    "opencode": {
        "name": "OpenCode",
        "specialty": "OpenCode CLI",
        "description": "Host opencode CLI one-shot (run + explicit --model).",
        "color": "#a78bfa",
        "icon": "⌨️",
    },
    "omp": {
        "name": "OhMyPi",
        "specialty": "Oh My Pi CLI",
        "description": "Host omp CLI one-shot (-p + litellm/orchestration).",
        "color": "#f472b6",
        "icon": "◈",
    },
    "pi": {
        "name": "Pi",
        "specialty": "Pi CLI",
        "description": "Host pi CLI in non-interactive print mode (-p).",
        "color": "#fb923c",
        "icon": "π",
    },
    "qwen": {
        "name": "Qwen",
        "specialty": "Qwen Code CLI",
        "description": "Host qwen CLI one-shot (JSON event array, --yolo auto-approve).",
        "color": "#14b8a6",
        "icon": "◈",
    },
}



# slice D — model-cluster helpers moved verbatim to swarm.core.cli.models (patch-safe: bodies resolve catalog references through a late-bound handle; names are rebound here so the import surface is unchanged).
from swarm.core.cli import models as _cli_models  # noqa: E402

cli_traits = _cli_models.cli_traits
has_native_consensus = _cli_models.has_native_consensus
native_consensus_flags = _cli_models.native_consensus_flags
with_native_consensus = _cli_models.with_native_consensus
list_models_argv = _cli_models.list_models_argv
has_list_models = _cli_models.has_list_models
model_traits = _cli_models.model_traits
_model_flag_insert_at = _cli_models._model_flag_insert_at
apply_model = _cli_models.apply_model
with_model = _cli_models.with_model
LIST_MODELS = _cli_models.LIST_MODELS
LIST_MODELS_TIMEOUT = _cli_models.LIST_MODELS_TIMEOUT
MODEL_FLAG = _cli_models.MODEL_FLAG
CLI_MODELS = _cli_models.CLI_MODELS
MODEL_TRAITS = _cli_models.MODEL_TRAITS

def listed_cli_specs() -> list[dict[str, Any]]:
    """Host grok/agy as Agent Router sidebar specs (OpenMausBot-style).

    Always returned so the sidebar does not require a designer POST. A later
    ``kind=cli`` design with the same ``agent_id`` may overlay these.
    """
    specs: list[dict[str, Any]] = []
    for name in SIDEBAR_CLIS:
        if name not in CATALOG:
            continue
        meta = CLI_SIDEBAR.get(name) or {}
        specs.append({
            "agent_id": name,
            "name": meta.get("name") or name.title(),
            "kind": "cli",
            "agent_type": "cli",
            "cli": name,
            "specialty": meta.get("specialty") or f"{name} CLI",
            "description": meta.get("description") or f"Host {name} CLI, one-shot print mode.",
            "color": meta.get("color") or "#6366f1",
            "icon": meta.get("icon") or "⌨️",
            "group": "tools",
            "type": "specialist",
        })
    return specs


def rail_cli_agent_id(cli_name: str) -> str:
    """Grok-rail id: grok → grok_agent."""
    return f"{cli_name}_agent"


def cli_from_rail_id(agent_id: str | None) -> str | None:
    """Map grok_agent / grok / litellm-pi / <prefix>-<cli> → catalog CLI name, or None."""
    raw = str(agent_id or "").strip().lower()
    if not raw:
        return None
    from swarm.core.cli_remote import CLI_ALIASES

    if raw.endswith("_agent"):
        candidate = raw[: -len("_agent")]
        if candidate in CATALOG:
            return candidate
        mapped = CLI_ALIASES.get(candidate)
        if mapped and mapped in CATALOG:
            return mapped
    if raw in CATALOG:
        return raw

    aliased = CLI_ALIASES.get(raw)
    if aliased and aliased in CATALOG:
        return aliased
    for delim in ("-", "_"):
        if delim in raw:
            suffix = raw.rsplit(delim, 1)[-1]
            if suffix in CATALOG:
                return suffix
            mapped = CLI_ALIASES.get(suffix)
            if mapped and mapped in CATALOG:
                return mapped
    return None


# CLI-first product modes — RETIRED: surfaces are **always on
# if configured**. The Settings toggle was unreliable and the
# synthetic gating only produced "hidden by product modes" noise. Nothing is
# advertised or filtered any more; legacy configs carrying
# ``settings.product_modes`` still parse (the key is advisory and ignored).
# Full contract archived in docs/archive/product-modes.md.
def _discovered_default_cli(discovered: list[str]) -> str:
    """First discovered catalog CLI; never invent a missing executable."""
    found = [name for name in discovered if name in CATALOG and name not in {"grok", "xai"}]
    for name in SIDEBAR_CLIS:
        if name in found:
            return name
    return found[0] if found else ""


def _fusion_default_cli(
    config: dict[str, Any] | None,
    configured: list[str],
    discovered: list[str],
) -> str:
    """``cli_fusion.default_cli`` when it names a present catalog CLI, else "".

    The config's explicit default wins over the alphabetical configured-first /
    discovered fallback (precedence) — but only when the named CLI is
    genuinely present (configured or discovered on PATH). A name that is absent
    is ignored so the payload never advertises an executable we cannot run.
    """
    fusion = (config or {}).get("cli_fusion") or {}
    if not isinstance(fusion, dict):
        return ""
    name = str(fusion.get("default_cli") or "").strip()
    if name in CATALOG and (name in configured or name in discovered):
        return name
    return ""


def rail_cli_rows(
    config: dict[str, Any] | None = None,
    *,
    discovered: list[str] | None = None,
) -> list[dict[str, Any]]:
    """Named kind rows for the conversation rail.

    ``cli`` is a PATH-discovered catalog name or empty — never a fake grok/pi
    that is not installed. Host CLIs are picked from the chat CLI dropdown,
    not as four separate rail ids. ``grok_agent``-style ids still map via
    :func:`cli_from_rail_id` for old bookmarks. Both seats always ship
    (always-on-if-configured).
    """
    if discovered is None:
        discovered = discover_host_clis()
    default_cli = resolve_default_cli(config, discovered=discovered)
    # always-on-if-configured — the former ``modes["cli"]`` /
    # ``modes["api"]`` gates are gone; both rows always ship.
    rows: list[dict[str, Any]] = [
        {
            "id": "cli_agent",
            "object": "cli.agent",
            "name": "cli_agent",
            "cli": default_cli,
            "kind": "cli",
            "description": "Host CLI — pick a discovered catalog CLI in the header.",
            "installed": bool(default_cli and default_cli in discovered),
        },
        {
            "id": "api_agent",
            "object": "cli.agent",
            "name": "api_agent",
            "cli": "",
            "kind": "api",
            "description": "LiteLLM — pick a profile (orchestration, auxiliary, …).",
            "installed": True,
        },
    ]
    return rows


def session_policy(name: str) -> dict[str, Any] | None:
    """How ``name`` names and resumes a CLI session, or None if undocumented."""
    entry = SESSION.get(name)
    return _deepcopy(entry) if entry is not None else None


#: What an entry that says nothing about workspace scoping is assumed to be.
#: **Not** claimed, on purpose — see the ``session_workspace_scoped`` note above
#: the :data:`SESSION` table for the asymmetry that decides it. A CLI absent
#: from the catalog entirely shares it, so an unknown harness is resumed exactly
#: as it was before the guard existed.
SESSION_WORKSPACE_SCOPED_DEFAULT = False


def session_workspace_scoped(name: str) -> bool:
    """True when ``name``'s sessions die with the directory they ran in.

    The per-harness half of the workspace guard, and the reason it lives here
    rather than in the shared classifier: only a harness that has *said* its
    sessions are workspace-scoped may be asked about its workspace, because
    skipping a resume that would have worked costs the operator the session —
    repeatedly. Callers consult this before
    :func:`swarm.core.cli_sessions.session_workspace_missing`, which is only
    meaningful for a harness whose sessions are in fact tied to their
    workspace; asking it about agy (a flat, id-keyed store) would throw away a
    perfectly resumable session every time its workspace was cleaned up.
    """
    entry = SESSION.get(str(name or "").strip()) or {}
    declared = entry.get("session_workspace_scoped")
    if isinstance(declared, bool):
        return declared
    return SESSION_WORKSPACE_SCOPED_DEFAULT


def smoke_flags(name: str) -> list[str]:
    """Argv injected only on smoke/verify — never on the production catalog cmd."""
    flags = SMOKE_FLAGS.get(name) or []
    return list(flags) if all(isinstance(p, str) for p in flags) else []


def apply_smoke_flags(name: str, cmd: list[str]) -> list[str]:
    """Copy ``cmd`` and insert smoke-only flags before ``--`` when present."""
    extra = [flag for flag in smoke_flags(name) if flag and flag not in cmd]
    if not extra:
        return list(cmd)
    if "--" in cmd:
        index = cmd.index("--")
        return [*cmd[:index], *extra, *cmd[index:]]
    return [*cmd, *extra]


def catalog_names() -> list[str]:
    """Names of every CLI the catalog knows about (sorted)."""
    return sorted(CATALOG)


KNOWN_CLIS: tuple[str, ...] = tuple(catalog_names())


def configured_cli_names(config: dict[str, Any] | None = None) -> list[str]:
    """Names the user (or ``--init --write``) added to ``cli_agents``.

    Empty until add. PATH-discovered binaries are **not** listed here.
    """
    raw = (config or {}).get("cli_agents") or {}
    if not isinstance(raw, dict):
        return []
    return sorted({str(name).strip() for name in raw if str(name).strip()})


def discover_host_clis() -> list[str]:
    """Catalog CLIs whose executable is on PATH or a known user-local dir.

    PATH / ``stat`` only. Does not run the binary, does not probe auth, and
    does not touch the network. Unauthenticated installs still appear.
    """
    return installed_catalog_clis()


def suggested_cli_agents(config: dict[str, Any] | None = None) -> dict[str, dict[str, Any]]:
    """Discovered catalog CLIs that are not yet in ``cli_agents`` (one-click add)."""
    return suggest_unconfigured(configured_cli_names(config), installed_only=True)


def resolve_default_cli(
    config: dict[str, Any] | None = None,
    *,
    configured: list[str] | None = None,
    discovered: list[str] | None = None,
) -> str:
    """Resolve the default CLI name without triggering ACP or model probes."""
    cfg_names = configured if configured is not None else configured_cli_names(config)
    disc_names = discovered if discovered is not None else discover_host_clis()
    from swarm.blueprints.common.cli_fusion_support import (
        inherited_cli_choice,
    )
    from swarm.core.cli_adapter import CliAdapterRegistry

    registry = CliAdapterRegistry.from_config(config)
    requested_default = str(((config or {}).get("cli_fusion") or {}).get("default_cli") or "").strip()
    if requested_default:
        # A saved custom name is deliberate policy, but an old generated
        # Grok default or unavailable provider is not permission to substitute.
        if requested_default in registry.names():
            return inherited_cli_choice(requested_default, registry, config) or ""
        # Discovery advertises installation, not authority to dispatch from
        # an unconfigured catalogue row. Keep the stored choice untouched.
        return ""
    return ""  # Discovery/configuration is not a default routing policy.


def cli_agents_catalog_payload(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Public ``GET /v1/cli-agents/`` body: configured vs discovered candidates.

    ``known`` / ``clis`` is the full catalog (documentation, not the start set).
    ``configured`` is opt-in (empty until add). ``discovered`` / ``installed``
    are the PATH seed and the CLI-first starting set. ``suggestions`` is
    discovered-minus-configured with a ready catalog entry for one-click add.
    ``modes`` is the always-on advertisement: legacy consumers reading
    the key see every surface enabled.
    Never includes secrets. Never invents a missing executable.
    """
    configured = configured_cli_names(config)
    discovered = discover_host_clis()
    suggestions = suggested_cli_agents(config)
    default_cli = resolve_default_cli(config, configured=configured, discovered=discovered)
    return {
        "clis": catalog_names(),
        "known": list(KNOWN_CLIS),
        "configured": configured,
        "discovered": discovered,
        "installed": discovered,
        # Absolute path per discovered CLI (name -> path) so the Add-agent /
        # Settings UI can show where a binary was found and default to it.
        "paths": discovered_cli_paths(),
        "suggestions": suggestions,
        "default_cli": default_cli,
        # no ``modes`` advertisement — surfaces are always on if
        # configured; the retired key is not sent (legacy clients treat a
        # missing key as all-on).
        "native_consensus": dict(NATIVE_CONSENSUS),
        "catalog": {name: catalog_entry(name) for name in catalog_names()},
        "rail": rail_cli_rows(config, discovered=discovered),
        "list_models": {
            name: list_models_argv(name)
            for name in catalog_names()
            if has_list_models(name)
        },
        "list_sessions": list_sessions_catalog(),
        "slash_commands": cli_slash_commands_payload(),
        "cli_compact": cli_compact_payload(),
        "seat_capabilities": seat_capabilities_payload(),
        "readiness": {
            name: cli_readiness(CATALOG[name]["cmd"][0]) for name in catalog_names()
        },
        "remote": _remote_catalog_payload(),
        "remote_boxes": _remote_boxes_payload(config),
        "acp": _acp_catalog_payload(),
        "acpx": _acpx_catalog_payload(),
    }


def _remote_catalog_payload() -> dict[str, dict[str, Any]]:
    from swarm.core.cli_remote import remote_catalog

    return remote_catalog()


def _acp_catalog_payload() -> dict[str, dict[str, Any]]:
    """Per-CLI ACP probe plus a cached ``initialize`` handshake when the binary exists."""
    from swarm.core.acp_capability import probe_installed_handshakes
    from swarm.core.acp_launch import acp_probe_payload

    names = list(catalog_names())
    handshakes = probe_installed_handshakes(names, timeout=4.0)
    return acp_probe_payload(names, handshakes=handshakes)


def _acpx_catalog_payload() -> dict[str, Any]:
    from swarm.core.acp_launch import PINNED_ACPX_VERSION
    from swarm.core.acp_mode import acpx_is_available

    return {
        "installed": acpx_is_available(),
        "version": PINNED_ACPX_VERSION,
        "install": f"npm install -g acpx@{PINNED_ACPX_VERSION}",
    }


def _remote_boxes_payload(config: dict[str, Any] | None) -> list[dict[str, Any]]:
    from swarm.core.cli_remote import list_remote_boxes, public_remote_endpoint

    boxes = list_remote_boxes(config)
    rows: list[dict[str, Any]] = []
    for box_id, spec in sorted(boxes.items()):
        public = public_remote_endpoint(spec) or {}
        public["id"] = box_id
        rows.append(public)
    return rows


def installed_catalog_clis() -> list[str]:
    """Catalog CLIs whose executable resolves on this host (sorted)."""
    return [n for n in catalog_names() if which_cli(CATALOG[n]["cmd"][0])]


def discovered_cli_paths() -> dict[str, str]:
    """Absolute executable path per discovered catalog CLI (name -> path).

    The same PATH/``stat`` resolution :func:`which_cli` already performs for
    :func:`installed_catalog_clis`, kept instead of discarded so the UI can
    show *where* a binary was found and offer a path override. Missing
    executables are omitted — a path is never invented.
    """
    out: dict[str, str] = {}
    for name in catalog_names():
        resolved = which_cli(CATALOG[name]["cmd"][0])
        if resolved:
            out[name] = resolved
    return out


def _executable_on_path(exe: str) -> bool:
    """True when ``exe`` is an existing path or resolves on PATH."""
    if not exe:
        return False
    if os.path.sep in exe:
        return os.path.isfile(exe) and os.access(exe, os.X_OK)
    return which_cli(exe) is not None


def installed_host_clis(config: dict[str, Any] | None = None) -> list[str]:
    """CLIs available on this host: catalog-on-PATH plus configured-on-PATH.

    The static catalog is only grok/claude/gemini/codex/opencode. A custom
    ``cli_agents`` entry (for example ``antigravity``) is included when its
    ``cmd[0]`` or configured name resolves on PATH.
    """
    found: set[str] = set(installed_catalog_clis())
    raw_agents = (config or {}).get("cli_agents") or {}
    if isinstance(raw_agents, dict):
        for name, entry in raw_agents.items():
            key = str(name).strip()
            if not key:
                continue
            exe = key
            if isinstance(entry, dict):
                cmd = entry.get("cmd") or []
                if isinstance(cmd, (list, tuple)) and cmd:
                    exe = str(cmd[0])
            if _executable_on_path(exe) or (exe != key and _executable_on_path(key)):
                found.add(key)
    return sorted(found)


def build_starter_config(installed: list[str] | None = None) -> dict[str, Any]:
    """A complete, ready-to-run swarm_config for the installed catalog CLIs.

    Wires every composition mode (cli_fusion / cli_orchestrator / cli_map) over
    whatever catalog CLIs are present. The single-agent default and the
    judge/router/reducer/planner roles prefer ``grok`` (then ``claude``, then the
    first available); the panels include *every* installed CLI, so the other
    agents are only engaged for the multi-agent paths. Includes a default ``llm``
    block so the config passes validation. Historically it also carried
    CLI-first ``settings.product_modes``; that gating is retired
    so starter configs no longer advertise the key. When nothing is installed,
    returns just the llm + empty ``cli_agents`` — never invents absent CLIs.
    """
    if installed is None:
        installed = installed_catalog_clis()
    agents = {n: catalog_entry(n) for n in installed if n in CATALOG}
    # Keep Grok discoverable for explicit selection, never generate it as a default.
    names = sorted(n for n in agents if n not in {"grok", "xai"})
    cfg: dict[str, Any] = {
        "llm": {
            "default": {
                "provider": "openai",
                "model": "gpt-4o",
                "base_url": "https://api.openai.com/v1",
                "api_key": "${OPENAI_API_KEY}",
            }
        },
        "cli_agents": agents,
    }
    if names:
        primary = next((c for c in ("claude",) if c in names), names[0])
        cfg["cli_fusion"] = {
            "default_cli": primary,
            "default_preset": "all",
            "show_analysis": True,
            "presets": {"all": {"panel": names, "judge": primary}},
        }
        cfg["cli_orchestrator"] = {"router": primary, "panel": names, "judge": primary}
        cfg["cli_map"] = {"planner": primary, "workers": names, "reducer": primary}
    return cfg


def catalog_entry(name: str) -> dict[str, Any] | None:
    """A copy of the catalog config for ``name`` (None if unknown)."""
    entry = CATALOG.get(name)
    return _deepcopy(entry) if entry is not None else None


def executable_for(name: str) -> str | None:
    """The executable (``cmd[0]``) a catalog entry runs, or None if unknown."""
    entry = CATALOG.get(name)
    return entry["cmd"][0] if entry else None


def suggest_unconfigured(
    configured_names: list[str] | None,
    *,
    installed_only: bool = True,
) -> dict[str, dict[str, Any]]:
    """Return ``{name: config}`` for catalog CLIs not already configured.

    Skips any name already present in ``configured_names``. When
    ``installed_only`` (default), also skips CLIs whose executable does not
    resolve on PATH — so suggestions are actionable on *this* host.
    """
    configured = set(configured_names or ())
    out: dict[str, dict[str, Any]] = {}
    for name, cfg in CATALOG.items():
        if name in configured:
            continue
        if installed_only and which_cli(cfg["cmd"][0]) is None:
            continue
        out[name] = _deepcopy(cfg)
    return out


def _deepcopy(cfg: dict[str, Any]) -> dict[str, Any]:
    """Shallow structure with copied list/dict values (configs are 1 level deep)."""
    return {
        k: (list(v) if isinstance(v, list) else dict(v) if isinstance(v, dict) else v)
        for k, v in cfg.items()
    }

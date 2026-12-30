import importlib.resources as pkg_resources
import math
import os
import subprocess
import sys
import time
from pathlib import Path

import typer

import swarm
from swarm.core import paths
from swarm.tui.cli import register_tui

paths.ensure_swarm_directories_exist()
# Importing this module must not copy the operator's real config during pytest.
if paths.startup_should_migrate_config():
    paths.migrate_legacy_config_root()

# Workaround for Click/Typer signature mismatch in Parameter.make_metavar
try:
    import click
    _orig_mm = click.core.Parameter.make_metavar
    def _mm_shim(self, *args, **kwargs):
        """Compat shim: supports both (self) and (self, ctx)."""
        try:
            return _orig_mm(self, *args, **kwargs)
        except TypeError:
            try:
                return _orig_mm(self)
            except Exception:
                # Fallback: derive from name/metavar
                mv = getattr(self, 'metavar', None)
                if mv:
                    return mv
                name = getattr(self, 'name', None)
                return (name or 'VALUE').upper()
    click.core.Parameter.make_metavar = _mm_shim  # type: ignore[assignment]
except Exception:
    pass

app = typer.Typer(
    help=(
        "Operating Swarm CLI (OS CLI). Use `oswarm` as the preferred command. "
        "`os-cli` and `os` remain compatible legacy aliases. "
        "Bare `oswarm` opens the TUI to chat with configured agents."
    ),
    add_completion=False,
    invoke_without_command=True,
    no_args_is_help=False,
)


@app.callback()
def _cli_root(ctx: typer.Context) -> None:
    """Operating Swarm CLI. Bare invocation opens the TUI."""
    if ctx.invoked_subcommand is None:
        from swarm.tui.cli import tui_cmd

        tui_cmd()


@app.command(name="compile")
def compile_cmd(
    blueprint_name: str = typer.Argument(..., help="Name of the blueprint to compile into a standalone executable."),
):
    """Compile an installed blueprint into a standalone executable (PyInstaller)."""
    _compile_blueprint_executable(blueprint_name)


@app.command(name="install-executable")
def install_executable(
    blueprint_name: str = typer.Argument(..., help="Alias for 'compile'."),
):
    """Alias for ``compile`` (historical name)."""
    _compile_blueprint_executable(blueprint_name)


@app.command(name="install")
def install(
    blueprint_name: str = typer.Argument(..., help="Alias for 'compile' (README quickstart)."),
):
    """Alias for ``compile`` to match README quickstart."""
    _compile_blueprint_executable(blueprint_name)


@app.command()
def launch(
    blueprint_name: str = typer.Argument(..., help="Name of the installed blueprint executable to launch."),
    pre: str = typer.Option(None, "--pre", "-p", help="Comma-separated blueprint names to run before main task"),
    listen: str = typer.Option(None, "--listen", "-L", help="Comma-separated blueprint names to invoke on the same inputs"),
    post: str = typer.Option(None, "--post", "-o", help="Comma-separated blueprint names to run after main task"),
    message: str = typer.Option(None, "--message", help="Message or prompt to pass through to the blueprint executable"),
    strict_hooks: bool = typer.Option(
        False, "--strict-hooks",
        help="Fail closed for missing/failing pre/listen/post hooks, and propagate main task failure.",
    ),
    hook_timeout: float = typer.Option(
        None, "--hook-timeout", help="Optional positive seconds per hook; default unbounded.",
    ),
    main_timeout: float = typer.Option(
        None, "--main-timeout", help="Optional positive seconds for main; default unbounded.",
    ),
    total_timeout: float = typer.Option(
        None, "--total-timeout", help="Optional positive seconds across all stages; default unbounded.",
    ),
    show_bounded_output: bool = typer.Option(
        False, "--show-bounded-output",
        help="Explicitly print raw capped stdout/stderr from bounded stages; may reveal secrets.",
    ),
):
    # Policy B: no explicit timeout flags means the original code path runs.
    for label, value in (
        ("--hook-timeout", hook_timeout),
        ("--main-timeout", main_timeout),
        ("--total-timeout", total_timeout),
    ):
        if value is not None and (not math.isfinite(value) or value <= 0):
            raise typer.BadParameter("must be a positive finite number of seconds", param_hint=label)
    if show_bounded_output and all(t is None for t in (hook_timeout, main_timeout, total_timeout)):
        raise typer.BadParameter("requires an explicit timeout flag", param_hint="--show-bounded-output")
    total_deadline = time.monotonic() + total_timeout if total_timeout is not None else None
    main_timed_out = False

    def _check_budget():
        if total_deadline is not None and time.monotonic() >= total_deadline:
            raise typer.Exit(code=124)

    def _bounded_stage(argv: list[str], seconds: float | None):
        from swarm.core.launch_deadlines import LaunchContainmentError, run_bounded

        remaining = None if total_deadline is None else total_deadline - time.monotonic()
        if remaining is not None and remaining <= 0:
            raise TimeoutError("total execution budget exhausted")
        timeout = min(seconds, remaining) if seconds is not None and remaining is not None else (
            seconds if remaining is None else remaining
        )
        if timeout is None:
            raise AssertionError("bounded stage called without any deadline")
        try:
            result = run_bounded(argv, timeout=timeout, capture_output=show_bounded_output)
        except LaunchContainmentError:
            typer.echo("Cannot guarantee bounded subprocess containment.", err=True)
            raise typer.Exit(code=125) from None
        if show_bounded_output:
            if result.stdout:
                typer.echo(result.stdout, nl=False)
            if result.stderr:
                typer.echo(result.stderr, err=True, nl=False)
            if result.truncated:
                typer.echo("Subprocess output truncated at the bounded capture limit.", err=True)
        if not result.cleanup_confirmed:
            typer.echo("Cannot confirm timed-out subprocess cleanup.", err=True)
            raise typer.Exit(code=125)
        if result.timed_out:
            raise TimeoutError("subprocess exceeded configured execution deadline")
        return result

    blueprint_name = _require_safe_blueprint_segment(blueprint_name)
    user_bin_dir = paths.get_user_bin_dir()
    executable_path = user_bin_dir / blueprint_name
    binary_ready = (
        _path_is_under_root(executable_path, user_bin_dir)
        and executable_path.is_file()
        and os.access(executable_path, os.X_OK)
    )
    if binary_ready:
        launch_base = [str(executable_path)]
    else:
        # No compiled binary: run the source instead. Never prompt — the
        # --pre/--listen/--post hooks below shell out and cannot answer one.
        fallback = _source_launch_target(blueprint_name)
        if fallback is None:
            typer.echo(f"Error: Blueprint executable not found or not executable: {executable_path}")
            typer.echo(
                f"Ensure '{blueprint_name}' is compiled using 'os-cli compile {blueprint_name}'."
            )
            raise typer.Exit(code=1)
        entry_path, tier = fallback
        typer.echo(
            f"No compiled executable at {executable_path}; using {tier}: {entry_path}"
        )
        launch_base = [sys.executable, str(entry_path)]

    def _safe_hook_exe(hook_name: str) -> Path | None:
        safe = _safe_blueprint_segment(hook_name)
        if safe is None:
            typer.echo(f"Skipping unsafe hook name {hook_name!r}.", err=True)
            return None
        hook_path = user_bin_dir / safe
        if not _path_is_under_root(hook_path, user_bin_dir):
            typer.echo(f"Skipping hook path escape {hook_name!r}.", err=True)
            return None
        return hook_path

    def _invoke_hook(stage: str, raw_name: str) -> bool:
        _check_budget()
        executable = _safe_hook_exe(raw_name)
        if executable is None or not executable.is_file() or not os.access(executable, os.X_OK):
            typer.echo(f"{stage} hook '{raw_name}' is missing, invalid, or not executable.", err=True)
            if strict_hooks:
                raise typer.Exit(code=124 if main_timed_out else 1)
            return False
        typer.echo(f"Invoking {stage} hook '{raw_name}'.")
        try:
            if hook_timeout is None and total_deadline is None:
                result = subprocess.run([str(executable)], check=False)
            else:
                result = _bounded_stage([str(executable)], hook_timeout)
        except TimeoutError:
            typer.echo(f"{stage} hook '{raw_name}' timed out.", err=True)
            if strict_hooks or (total_deadline is not None and time.monotonic() >= total_deadline):
                raise typer.Exit(code=124) from None
            return False
        except OSError:
            typer.echo(f"{stage} hook '{raw_name}' could not start.", err=True)
            if strict_hooks:
                raise typer.Exit(code=124 if main_timed_out else 1) from None
            return False
        if result.returncode != 0:
            typer.echo(
                f"{stage} hook '{raw_name}' failed (return code {result.returncode}).",
                err=True,
            )
            if strict_hooks:
                raise typer.Exit(code=124 if main_timed_out else 1)
            return False
        return True

    for hook_name in [name.strip() for name in (pre or "").split(",") if name.strip()]:
        _invoke_hook("pre", hook_name)

    cmd = list(launch_base)
    if message is not None:
        cmd.extend(["--message", message])
    # Preserve the historical no-message diagnostic for compatibility tests,
    # but never echo an explicit prompt or its full argv into CLI logs.
    if message is None:
        typer.echo(f"Launching '{blueprint_name}' with: {' '.join(cmd)}")
    else:
        typer.echo(f"Launching '{blueprint_name}' (message contents hidden).")
    try:
        _check_budget()
        if main_timeout is None and total_deadline is None:
            result = subprocess.run(cmd, capture_output=True, text=True, check=False)
            typer.echo(f"--- {blueprint_name} Output ---")
            typer.echo(result.stdout)
            if result.stderr:
                typer.echo("--- Errors/Warnings ---")
                typer.echo(result.stderr)
        else:
            result = _bounded_stage(cmd, main_timeout)
        typer.echo(f"--- '{blueprint_name}' finished (Return Code: {result.returncode}) ---")
    except TimeoutError:
        typer.echo(f"Main blueprint '{blueprint_name}' timed out.", err=True)
        main_timed_out = True
    except OSError:
        typer.echo("Error launching blueprint executable.", err=True)
        raise typer.Exit(code=1) from None

    if not main_timed_out:
        for hook_name in [name.strip() for name in (listen or "").split(",") if name.strip()]:
            _invoke_hook("listen", hook_name)
    for hook_name in [name.strip() for name in (post or "").split(",") if name.strip()]:
        _invoke_hook("post", hook_name)

    if main_timed_out:
        raise typer.Exit(code=124)
    _check_budget()
    if strict_hooks and result.returncode != 0:
        typer.echo(f"Blueprint '{blueprint_name}' did not succeed.", err=True)
        raise typer.Exit(code=1)


@app.command(name="moa")
def moa(
    question: str = typer.Argument(..., help="Question for the Mixture of Agents panel."),
    participants: str = typer.Option(
        "analyst,critic",
        "--participants",
        "-p",
        help=(
            "Comma-separated read-only seat names. With --backend grok each seat "
            "is a separate grok -p one-shot. Codex is not required."
        ),
    ),
    backend: str = typer.Option(
        "fake",
        "--backend",
        "-b",
        help=(
            "Participant backend: fake (demo/CI, default), grok (live consensus via "
            "local grok CLI), or acpx (optional multi-vendor; Codex not required)."
        ),
    ),
    fake_responses: str = typer.Option(
        None,
        "--fake-responses",
        help="For --backend fake: JSON object or name=text||name=text pairs.",
    ),
    cwd: str = typer.Option(
        None,
        "--cwd",
        help=(
            "Read-only working directory for panel participants (repo under review). "
            "Not a write workspace — use --workdir with --team for specialist writes."
        ),
    ),
    permission: str = typer.Option(
        "approve-reads",
        "--permission",
        help="Participant permission: approve-reads or deny-all (never approve-all).",
    ),
    timeout: float = typer.Option(300.0, "--timeout", help="Per-participant timeout seconds."),
    act: bool = typer.Option(
        False,
        "--act",
        help="After determination, let the orchestrator perform a write (never participants).",
    ),
    action: str = typer.Option(None, "--action", help="Description of orchestrator act."),
    act_write: str = typer.Option(
        None,
        "--act-write",
        help="If --act, path to write the determination markdown (orchestrator only).",
    ),
    team: bool = typer.Option(
        False,
        "--team",
        help=(
            "After consensus, run a scripted R/W team (no openai-agents). "
            "Requires --workdir (write workspace). Mutually exclusive with --act. "
            "Optional --cwd sets panel read context (defaults to --workdir)."
        ),
    ),
    team_tasks: str = typer.Option(
        "implementer:Apply decision|tester:Verify|docs:Write ADR",
        "--team-tasks",
        help=(
            "With --team: pipe-separated specialist tasks. "
            "Form: purpose[:instruction][@rel/path]. "
            "Purposes: implementer, tester, docs, researcher. "
            "Default paths: decision.md | test_notes.md | docs/ADR.md | research_notes.md. "
            "Default tasks: implementer + tester + docs."
        ),
    ),
    workdir: str = typer.Option(
        None,
        "--workdir",
        help=(
            "Write workspace for --team specialists (created if missing). "
            "Only valid with --team; for panel-only runs use --cwd instead."
        ),
    ),
    verbose: bool = typer.Option(
        False,
        "--verbose",
        "-v",
        help="Log moa.collect / moa.team steps to stderr (INFO).",
    ),
    as_json: bool = typer.Option(False, "--json", help="Emit machine-readable JSON."),
    trace: str = typer.Option(
        None,
        "--trace",
        help="Write full MoA telemetry JSON (opinions, scores, determination) to this path.",
    ),
):
    """Mixture of Agents: read-only CLI opinions → orchestrator determination.

    Participants never write. Modes after consensus:

    * default — determination only (optional ``--cwd`` for panel context)
    * ``--act`` / ``--act-write`` — single orchestrator-owned write
    * ``--team`` / ``--workdir`` — scripted specialists (implementer/tester/docs/researcher)

    ``--cwd`` is panel read context; ``--workdir`` is the team write workspace
    (not interchangeable). Primary product name is MoA (not fusion/ensemble).

    Exit codes: 0 success; 1 runtime / soft team failure (unusable panel or
    specialist ``ok=False``); 2 usage/validation; 5 write denied.
    """
    import asyncio
    import json

    from swarm.core.moa.cli import format_moa_text, parse_fake_responses, run_moa_cli
    from swarm.core.moa.policy import WriteDeniedError

    if verbose:
        configure_moa_verbose_logging()

    from swarm.core.moa.policy import assert_participant_name

    try:
        names = [
            assert_participant_name(n)
            for n in (p.strip() for p in participants.split(","))
            if n
        ]
    except ValueError as e:
        typer.echo(f"Error: {e}", err=True)
        raise typer.Exit(code=2) from e
    if not names:
        typer.echo(
            "Error: --participants must list at least one seat name "
            "(comma-separated, e.g. analyst,critic).",
            err=True,
        )
        raise typer.Exit(code=2)

    if team and act:
        typer.echo(
            "Error: --team and --act are mutually exclusive; "
            "use --team for scripted specialists or --act for a single "
            "orchestrator write, not both.",
            err=True,
        )
        raise typer.Exit(code=2)

    if workdir and not team:
        typer.echo(
            "Error: --workdir is the team write workspace and requires --team. "
            "For panel-only participant context use --cwd instead "
            '(e.g. os-cli moa "…" --cwd .).',
            err=True,
        )
        raise typer.Exit(code=2)

    if team and not (workdir or "").strip():
        typer.echo(
            "Error: --team requires --workdir PATH (specialist write workspace; "
            "created if missing). --cwd is only the optional panel read context, "
            "not a substitute for --workdir.",
            err=True,
        )
        raise typer.Exit(code=2)

    # Soft --team failures still print payload, then exit 1.
    team_exit_code = 0
    team_soft_fail_msg: str | None = None

    try:
        from swarm.core.workdir import WorkdirEscapeError, resolve_confined_workdir

        # Confine client/CLI paths under SWARM_WORKSPACES_DIR (or allow escape).
        try:
            if workdir and str(workdir).strip():
                workdir = str(resolve_confined_workdir(workdir, create=True))
            if cwd and str(cwd).strip():
                cwd = str(resolve_confined_workdir(cwd, create=True))
        except WorkdirEscapeError as e:
            typer.echo(f"Error: {e}", err=True)
            raise typer.Exit(code=2) from e

        fakes = parse_fake_responses(fake_responses) if fake_responses else None
        if backend == "fake" and not fakes:
            # Sensible demo defaults so `swarm-cli moa "…"` works out of the box.
            default_texts = [
                "Prefer a simple, well-tested approach with clear rollback.",
                "Prefer explicit validation and structured logging at the boundary.",
                "Prefer least privilege and deny-by-default for side effects.",
            ]
            fakes = {
                name: default_texts[i % len(default_texts)]
                for i, name in enumerate(names)
            }

        if team:
            from swarm.core.moa.team import (
                parse_team_tasks,
                run_moa_then_team,
                team_cli_failed,
                team_result_to_payload,
            )

            tasks = parse_team_tasks(team_tasks)
            if not tasks:
                typer.echo(
                    "Error: --team-tasks is empty or invalid after parsing. "
                    "Use purpose[:instruction][@path] segments separated by | "
                    "(e.g. implementer:Apply|tester:Verify|docs:Write ADR).",
                    err=True,
                )
                raise typer.Exit(code=2)
            # Seed notes.txt from the question only when absent (do not clobber).
            seed_files: dict[str, str] | None = None
            notes_path = Path(workdir) / "notes.txt"
            if not notes_path.is_file():
                seed_files = {"notes.txt": question[:2000]}
            result = asyncio.run(
                run_moa_then_team(
                    workdir,
                    question,
                    specialist_tasks=tasks,
                    seed_files=seed_files,
                    moa_backend=backend,
                    moa_participants=names,
                    moa_fake_responses=fakes,
                    # Same participant policy as non-team path; never approve-all.
                    permission=permission,
                    # Panel read context: optional --cwd; else team workspace.
                    cwd=cwd,
                    timeout=timeout,
                )
            )
            payload = team_result_to_payload(result, question=question)
            payload["backend"] = backend
            payload["participants"] = names
            # Prefer the validated mode recorded on the MoA panel payload.
            payload["permission"] = (
                (result.moa_payload or {}).get("permission") or permission
            )
            payload["workdir"] = workdir
            if cwd:
                payload["cwd"] = cwd
            if trace:
                payload["trace_path"] = trace
                write_moa_trace(trace, payload)
            if team_cli_failed(result):
                team_exit_code = 1
                # Reason string is echoed after the payload (see below).
                if not result.specialist_results:
                    team_soft_fail_msg = (
                        "MoA team soft-fail: panel unusable; specialists skipped "
                        "(payload printed; exit 1)."
                    )
                else:
                    failed = [
                        s.persona for s in result.specialist_results if not s.ok
                    ]
                    team_soft_fail_msg = (
                        "MoA team soft-fail: specialist ok=False "
                        f"({', '.join(failed)}) (payload printed; exit 1)."
                    )
        elif act:
            # Orchestrator-owned single write still uses run_moa_cli.
            payload = asyncio.run(
                run_moa_cli(
                    question,
                    names,
                    backend=backend,
                    fake_responses=fakes,
                    cwd=cwd,
                    permission=permission,
                    timeout=timeout,
                    act=True,
                    action=action,
                    act_write_path=act_write,
                    trace_path=trace,
                )
            )
        else:
            # Path A: consensus_only via the same serializer as --team.
            from swarm.core.moa.team import (
                run_moa_consensus,
                team_result_to_payload,
            )

            result = asyncio.run(
                run_moa_consensus(
                    question,
                    moa_backend=backend,
                    moa_participants=names,
                    moa_fake_responses=fakes,
                    cwd=cwd,
                    permission=permission,
                    timeout=timeout,
                )
            )
            payload = team_result_to_payload(result, question=question)
            payload["backend"] = backend
            payload["participants"] = names
            payload["permission"] = (
                (result.moa_payload or {}).get("permission") or permission
            )
            if cwd:
                payload["cwd"] = cwd
            if trace:
                payload["trace_path"] = trace
                write_moa_trace(trace, payload)
    except WriteDeniedError as e:
        typer.echo(f"Error: {e}", err=True)
        raise typer.Exit(code=5) from e
    except ValueError as e:
        typer.echo(f"Error: {e}", err=True)
        raise typer.Exit(code=2) from e
    except typer.Exit:
        # Usage validation inside the try (e.g. empty --team-tasks) must keep its code.
        raise
    except Exception as e:
        typer.echo(f"MoA failed: {e}", err=True)
        raise typer.Exit(code=1) from e

    if as_json:
        typer.echo(json.dumps(payload, indent=2))
    elif (
        payload.get("act")
        or payload.get("mode") == "consensus_then_act"
        or act
    ):
        # Orchestrator --act: opinions + determination + ## Act (not team text).
        typer.echo(format_moa_text(payload))
    elif team or payload.get("mode") in ("consensus_only", "consensus_then_team"):
        from swarm.core.moa.team import format_team_text

        typer.echo(format_team_text(payload))
    else:
        typer.echo(format_moa_text(payload))

    if team_exit_code:
        # Logger warnings may be invisible without -v; always explain soft-fail.
        if team_soft_fail_msg:
            typer.echo(team_soft_fail_msg, err=True)
        raise typer.Exit(code=team_exit_code)


@app.command(name="remotes")
def remotes_cmd(
    action: str = typer.Argument(
        "list",
        help="list | get | set | health | operate | team | place | unplace",
    ),
    name: str = typer.Argument("", help="Remote id: hermes | omb | rakazo | herdr | swarm"),
    op: str = typer.Option(
        "list",
        "--op",
        help="For operate: list, send, or -- for a task harness (paperclip) task / cancel-task",
    ),
    base_url: str = typer.Option("", "--base-url", help="For set: persist base URL"),
    api_key: str = typer.Option("", "--api-key", help="For set: env-var name or ${ENV} (not a token)"),
    api_key_env: str = typer.Option("", "--api-key-env", help="For set: store env-var name only"),
    ui_url: str = typer.Option("", "--ui-url", help="For set: persist UI URL (Rakazo/Hermes dashboard)"),
    cookie: str = typer.Option("", "--cookie", help="For set: session-cookie env-var name (not the cookie)"),
    session_cookie_env: str = typer.Option(
        "",
        "--session-cookie-env",
        help="For set: store Rakazo session-cookie env-var name only",
    ),
    herdr_mode: str = typer.Option(
        "",
        "--herdr-mode",
        help="For set herdr: local (this host, no SSH) or ssh (Herdr host)",
    ),
    ssh_host: str = typer.Option("", "--ssh-host", help="For set herdr SSH: Herdr host (no guessed hosts)"),
    ssh_user: str = typer.Option("", "--ssh-user", help="For set herdr SSH: user"),
    ssh_port: int = typer.Option(0, "--ssh-port", help="For set herdr SSH: port (default 22)"),
    ssh_identity_env: str = typer.Option(
        "",
        "--ssh-identity-env",
        help="For set herdr SSH: env-var *name* whose value is a key path (never a private key)",
    ),
    ssh_agent: bool = typer.Option(
        True,
        "--ssh-agent/--no-ssh-agent",
        help="For set herdr SSH: use the SSH agent (default true)",
    ),
    prompt: str = typer.Option("", "--prompt", "-p", help="For operate send/interrogate: job text"),
    target: str = typer.Option(
        "",
        "--target",
        help=(
            "For operate send: OMB/Rakazo bot id, swarm blueprint, or Herdr pane/CLI. "
            "For --op task / cancel-task: a Paperclip task id or paperclip:issue:<id>"
        ),
    ),
    config: str = typer.Option(None, "--config", help="path to swarm_config.json"),
    output_json: bool = typer.Option(
        False,
        "--json",
        help="For list and health: emit one machine-readable JSON document on stdout.",
    ),
):
    """Configure remotes and place them in a handoff Team (not /teams/ profile aliases).

    ``--json`` applies to ``list`` and ``health``. Both report the dict their
    REST endpoint already returns — ``RemoteSpec.public_dict()`` per row, which
    is ``GET /v1/remotes/``, and ``HealthResult.as_dict()`` per probe, which is
    ``POST /v1/remotes/<id>/health/`` — so a script reads the same fields the
    API documents rather than a second CLI-shaped copy of them. The other
    actions already print JSON and ignore the flag.
    """
    import json as _json

    from swarm.core import remotes as _remotes

    act = (action or "list").strip().lower()
    rid = (name or "").strip()
    cfg = _remotes.load_raw_config(config)[0]

    if act == "list":
        specs = _remotes.load_all_remotes(cfg)
        if output_json:
            # public_dict(cfg) is passed the config already in hand: the
            # dataclass reads the config file itself when it is not, so
            # omitting it would re-read the file once per row.
            typer.echo(
                _json.dumps(
                    {"object": "list", "data": [spec.public_dict(cfg) for spec in specs.values()]},
                    indent=2,
                )
            )
            return
        typer.echo("Remote harnesses:")
        for spec in specs.values():
            pub = spec.public_dict()
            key = pub.get("api_key_env") or ("set" if pub["api_key_set"] else "unset")
            typer.echo(f"  {spec.id:<8} {spec.base_url}  auth={key}  ({spec.host_label})")
        return

    if act == "get":
        try:
            spec = _remotes.load_remote(rid, cfg)
        except _remotes.RemoteError as exc:
            typer.echo(str(exc), err=True)
            raise typer.Exit(code=1)
        typer.echo(_json.dumps(spec.public_dict(), indent=2))
        return

    if act == "set":
        if not rid:
            typer.echo("remotes set requires a name (hermes|omb|rakazo|herdr|swarm|trueforge|octop|openmuse|paperclip)", err=True)
            raise typer.Exit(code=1)
        kwargs: dict = {}
        if base_url:
            kwargs["base_url"] = base_url
        if api_key_env:
            kwargs["api_key_env"] = api_key_env
        elif api_key:
            kwargs["api_key"] = api_key
        if ui_url:
            kwargs["ui_url"] = ui_url
        if session_cookie_env:
            kwargs["session_cookie_env"] = session_cookie_env
        elif cookie:
            kwargs["cookie"] = cookie
        if herdr_mode:
            kwargs["herdr_mode"] = herdr_mode
        if ssh_host:
            kwargs["ssh_host"] = ssh_host
        if ssh_user:
            kwargs["ssh_user"] = ssh_user
        if ssh_port:
            kwargs["ssh_port"] = ssh_port
        if ssh_identity_env:
            kwargs["ssh_identity_env"] = ssh_identity_env
        if herdr_mode == "ssh" or ssh_host or ssh_user:
            kwargs["ssh_agent"] = ssh_agent
        if not kwargs:
            typer.echo(
                "Nothing to persist. Pass --base-url and/or --api-key-env / "
                "--session-cookie-env, or for Herdr --herdr-mode local|ssh "
                "with --ssh-host / --ssh-user.",
                err=True,
            )
            raise typer.Exit(code=1)
        try:
            spec, path = _remotes.persist_remote(rid, config_path=config, **kwargs)
        except _remotes.RemoteError as exc:
            typer.echo(str(exc), err=True)
            raise typer.Exit(code=1)
        typer.echo(f"Persisted remotes.{spec.id} to {path}")
        typer.echo(_json.dumps(spec.public_dict(), indent=2))
        return

    if act == "health":
        targets = [rid] if rid else list(_remotes.added_remote_ids(cfg))
        if not targets:
            # An empty fleet is an answer, not a special case: machine mode
            # reports it as an empty row list so a caller never has to tell
            # "probed nothing" apart from "printed a sentence".
            if output_json:
                typer.echo(_json.dumps({"object": "list", "data": []}, indent=2))
            else:
                typer.echo("No remotes added.")
            raise typer.Exit(code=0)
        any_down = False
        rows: list[dict] = []
        for target_id in targets:
            try:
                result = _remotes.check_health(target_id, config=cfg)
            except _remotes.RemoteError as exc:
                typer.echo(str(exc), err=True)
                raise typer.Exit(code=1)
            rows.append(result.as_dict())
            mark = "OK" if result.ok else result.state
            if not output_json:
                typer.echo(f"  {result.remote:<8} {mark:<8} {result.detail}")
            if not result.ok:
                any_down = True
        if output_json:
            typer.echo(_json.dumps({"object": "list", "data": rows}, indent=2))
        raise typer.Exit(code=1 if any_down and rid else 0)

    if act == "operate":
        if not rid:
            typer.echo("remotes operate requires a name (hermes|omb|rakazo|herdr|swarm|trueforge|octop|openmuse|paperclip)", err=True)
            raise typer.Exit(code=1)
        result = _remotes.operate(rid, op, prompt=prompt, target=target, config=cfg)
        typer.echo(_json.dumps(result.as_dict(), indent=2, default=str))
        raise typer.Exit(code=0 if result.ok else 1)

    if act == "team":
        payload = _remotes.agent_team_public(config_path=config)
        typer.echo(_json.dumps(payload, indent=2))
        return

    if act in ("place", "unplace"):
        if not rid:
            typer.echo(f"remotes {act} requires a name (hermes|omb|rakazo|herdr|swarm|trueforge|octop|openmuse|paperclip)", err=True)
            raise typer.Exit(code=1)
        try:
            if act == "place":
                members, path = _remotes.place_team_member(rid, config_path=config)
            else:
                members, path = _remotes.unplace_team_member(rid, config_path=config)
        except _remotes.RemoteError as exc:
            typer.echo(str(exc), err=True)
            raise typer.Exit(code=1)
        typer.echo(f"Persisted agent_team.members={members} to {path}")
        typer.echo(_json.dumps(_remotes.agent_team_public(config_path=path), indent=2))
        return

    typer.echo(
        f"Unknown action '{action}'. Use: list, get, set, health, operate, team, place, unplace",
        err=True,
    )
    raise typer.Exit(code=1)


@app.command(name="list")
def list_blueprints(
    installed: bool = typer.Option(False, "--installed", "-i", help="List only installed blueprint executables."),
    available: bool = typer.Option(False, "--available", "-a", help="List only available blueprints (source dirs)."),
):
    list_installed = not available or installed
    list_available = not installed or available

    user_bin_dir = paths.get_user_bin_dir()
    user_blueprints_src_dir = paths.get_user_blueprints_dir()

    if list_installed:
        typer.echo(f"--- Installed Blueprint Executables (in {user_bin_dir}) ---")
        found_installed = False
        if user_bin_dir.exists():
            try:
                for item in user_bin_dir.iterdir():
                    if item.is_file() and os.access(item, os.X_OK):
                        typer.echo(f"- {item.name} ({_launcher_kind(item)})")
                        found_installed = True
            except OSError as e:
                typer.echo(f"(Warning: Could not read installed directory: {e})")
        if not found_installed:
            typer.echo(f"(No installed blueprint executables found in {user_bin_dir})")
            typer.echo(
                "Try 'os-cli compile <blueprint_name>' or see 'os-cli list --available'."
            )
        typer.echo("")

    if list_available:
        typer.echo("--- Bundled Blueprints (available from package) ---")
        bundled_found = False
        try:
            bundled_blueprints_path = pkg_resources.files(swarm) / "blueprints"
            if bundled_blueprints_path.is_dir():
                for item in bundled_blueprints_path.iterdir():
                    if item.is_dir() and not item.name.startswith("__"):
                        entry_point = find_entry_point(item)
                        if entry_point:
                            typer.echo(f"- {item.name} (entry: {entry_point})")
                            bundled_found = True
        except Exception as e:
            typer.echo(f"(Error accessing bundled blueprints: {e})")

        if not bundled_found:
            typer.echo("(No bundled blueprints found or accessible)")
        typer.echo("")

        typer.echo(f"--- User Blueprint Sources (in {user_blueprints_src_dir}) ---")
        user_found = False
        if user_blueprints_src_dir.is_dir():
            try:
                for item in user_blueprints_src_dir.iterdir():
                    if item.is_dir():
                        entry_point = find_entry_point(item)
                        if entry_point:
                            typer.echo(f"- {item.name} (entry: {entry_point})")
                            user_found = True
            except OSError as e:
                typer.echo(f"(Warning: Could not read user blueprints directory: {e})")

        if not user_found:
            typer.echo(f"(No user blueprint sources found in {user_blueprints_src_dir})")
            typer.echo("You can add blueprints by copying their source folders to this directory.")
        typer.echo("")


@app.command(name="cli-agents")
def cli_agents(
    config_path: str = typer.Option(None, "--config", "-c", help="Path to swarm_config.json (defaults to the usual search)."),
    check_auth: bool = typer.Option(False, "--check-auth", "-a", help="Also probe each installed CLI's authentication (runs its configured auth_check)."),
    suggest: bool = typer.Option(False, "--suggest", "-S", help="Suggest ready-to-paste config blocks for supported CLIs that are installed but not yet configured."),
    smoke: bool = typer.Option(False, "--smoke", "-s", help="Run one trivial one-shot per installed CLI to confirm it returns in non-interactive mode. NOTE: invokes each CLI's model once (small quota cost)."),
    output_json: bool = typer.Option(False, "--json", "-j", help="Emit a single machine-readable JSON object instead of tables (honors --check-auth/--smoke/--suggest)."),
    init: bool = typer.Option(False, "--init", "-i", help="Print a complete, ready-to-run swarm_config wiring every mode (cli_fusion/cli_orchestrator/cli_map) over the CLIs installed on this host."),
    write: bool = typer.Option(False, "--write", "-w", help="With --init, write the config to your swarm config path (backs up any existing file)."),
    list_models: bool = typer.Option(False, "--list-models", help="Probe each catalogued CLI's real list-models command and print {cli, models: [...]} (JSON). Missing/failed probes are empty lists + warning, never a crash."),
    cli: str = typer.Option(None, "--cli", help="With --list-models, probe only this catalog CLI."),
):
    """List configured CLI agents and PATH-discovered suggestions (no auth unless --check-auth).

    The MODE column is the **CLI catalog's declared posture** for that harness
    (``write``, ``readonly``, or the dataclass default ``default``), read
    straight from the catalog entry and surfaced in results and logs. It is
    **informational, not a gate**: nothing in the adapter enforces it, so a
    ``write`` row means "this CLI's own invocation may modify things", not
    "this command is about to". The write gate a caller can rely on is
    ``moa --act`` / ``moa --act-write``, which refuses with exit code 5; that
    decision belongs to the orchestrator seat, not to the catalog. ``--json``
    carries the same value per agent as the ``mode`` field.
    """
    import asyncio
    import json

    from swarm.core import cli_catalog
    from swarm.core.cli_adapter import CliAdapterRegistry
    from swarm.core.config_loader import find_config_file, load_config

    if list_models:
        _emit_list_models(cli)
        raise typer.Exit(code=0)

    if init:
        installed = cli_catalog.installed_catalog_clis()
        blob = json.dumps(cli_catalog.build_starter_config(installed), indent=2)
        if write:
            from swarm.core import paths
            dest = Path(config_path) if config_path else (paths.get_user_config_dir_for_swarm() / "swarm_config.json")
            dest.parent.mkdir(parents=True, exist_ok=True)
            if dest.exists():
                backup = dest.with_suffix(dest.suffix + ".bak")
                dest.replace(backup)
                typer.echo(f"Backed up existing config to {backup}")
            dest.write_text(blob)
            typer.echo(f"Wrote starter config for {len(installed)} CLI(s) [{', '.join(installed) or 'none'}] to {dest}")
            typer.echo("Next: export OPENAI_API_KEY, then `os-cli cli-agents` to verify.")
        else:
            if not installed:
                typer.echo("# No catalog CLIs (claude/gemini/codex/opencode) found on this host.")
            typer.echo(blob)
        raise typer.Exit(code=0)

    cfg_file = find_config_file(specific_path=config_path)
    config = load_config(cfg_file) if cfg_file else {}
    registry = CliAdapterRegistry.from_config(config)
    # Auth is opt-in. Default discovery is PATH/stat only (REQ-157).
    rows = asyncio.run(registry.discover_auth()) if check_auth else registry.discover()
    discovered = cli_catalog.discover_host_clis()
    suggestions = cli_catalog.suggested_cli_agents(config)

    if output_json:
        payload: dict = {"agents": [d.as_dict() for d in rows]}
        # Native (built-in) consensus capability per configured CLI, so a UI can
        # offer a "use this CLI's own consensus mode" toggle only where available.
        payload["native_consensus"] = {
            d.name: cli_catalog.NATIVE_CONSENSUS[d.name]
            for d in rows
            if cli_catalog.has_native_consensus(d.name)
        }
        payload["configured"] = cli_catalog.configured_cli_names(config)
        payload["discovered"] = discovered
        payload["suggestions"] = suggestions
        if smoke:
            smoke_names = [d.name for d in rows if d.installed]
            payload["smoke"] = [
                s.as_dict() for s in asyncio.run(registry.smoke_check_all(names=smoke_names))
            ]
        typer.echo(json.dumps(payload, indent=2))
        raise typer.Exit(code=0)

    if not rows:
        typer.echo("No CLI agents configured. Add one from discovered suggestions (Settings or --suggest).")
    elif check_auth:
        typer.echo(f"{'AGENT':16} {'STATUS':10} {'AUTH':16} {'MODE':10} EXECUTABLE")
        for d in rows:
            status = "installed" if d.installed else "missing"
            typer.echo(f"{d.name:16} {status:10} {d.authenticated:16} {d.mode:10} {d.executable or '-'}")
    else:
        typer.echo(f"{'AGENT':16} {'STATUS':10} {'MODE':10} EXECUTABLE")
        for d in rows:
            status = "installed" if d.installed else "missing"
            typer.echo(f"{d.name:16} {status:10} {d.mode:10} {d.executable or '-'}")
    if rows:
        installed = sum(1 for d in rows if d.installed)
        typer.echo(f"\n{installed}/{len(rows)} configured CLI agents installed on this host.")

    if smoke:
        installed = [d.name for d in rows if d.installed]
        typer.echo("")
        if not installed:
            typer.echo("No installed CLI agents to smoke-test.")
        else:
            typer.echo(f"Smoke-testing {len(installed)} installed CLI(s) (one trivial one-shot each)…")
            results = asyncio.run(registry.smoke_check_all(names=installed))
            typer.echo(f"\n{'AGENT':16} {'SMOKE':6} {'TIME':>7}  DETAIL")
            for s in results:
                typer.echo(f"{s.name:16} {s.status:6} {s.duration:6.1f}s  {s.detail}")

    if suggest or suggestions:
        typer.echo("")
        if not suggestions:
            if suggest:
                typer.echo("No suggestions: every supported CLI installed on this host is already configured.")
        else:
            names = ", ".join(sorted(suggestions))
            typer.echo(f"Suggested cli_agents for installed-but-unconfigured CLIs ({names}):")
            typer.echo("Verify each CLI's flags with --help before use; see docs/CLI_FUSION.md.\n")
            typer.echo(json.dumps({"cli_agents": suggestions}, indent=2))


# Laconic alias: `swarm-cli agents` == `swarm-cli cli-agents`.
app.command(name="agents", help="Alias for cli-agents.")(cli_agents)


@app.command(name="list-models")
def list_models_command(
    cli: str = typer.Argument(
        None,
        help="Catalog CLI to probe (grok/claude/gemini/codex/opencode). Omit to probe every catalogued CLI.",
    ),
):
    """List models a catalogued CLI actually offers (non-interactive, timed-out probe)."""
    _emit_list_models(cli)


def _emit_list_models(cli: str | None) -> None:
    """Print ``{cli, models: [...]}`` (one CLI) or a JSON list of those objects."""
    import json

    from swarm.core.cli_models import list_models, list_models_all

    name = (cli or "").strip() or None
    if name:
        typer.echo(json.dumps(list_models(name).as_dict(), indent=2))
        return
    payload = [row.as_dict() for row in list_models_all()]
    typer.echo(json.dumps(payload, indent=2))


@app.command(name="skills")
def skills_command(
    show: str = typer.Option(None, "--show", "-s", help="Print the full SKILL.md instructions for one skill."),
    skills_dir: str = typer.Option(None, "--dir", "-d", help="Skills directory to scan (defaults to <project>/skills)."),
    output_json: bool = typer.Option(False, "--json", "-j", help="Emit a machine-readable JSON object instead of a table."),
):
    """List discoverable skills (reusable capabilities applied via the cli_agent `skill=` param)."""
    import json

    from swarm.core import skills as skills_mod

    catalog = skills_mod.discover_skills(skills_dir)

    if show:
        skill = catalog.get(show)
        if skill is None:
            typer.echo(f"No skill named '{show}'. Available: {', '.join(sorted(catalog)) or 'none'}")
            raise typer.Exit(code=1)
        if output_json:
            typer.echo(json.dumps(
                {"name": skill.name, "description": skill.description,
                 "assets": skill.assets, "instructions": skill.instructions}, indent=2))
        else:
            typer.echo(f"# {skill.name}\n{skill.description}\n")
            if skill.assets:
                typer.echo(f"Bundled assets: {', '.join(skill.assets)}\n")
            typer.echo(skill.instructions)
        raise typer.Exit(code=0)

    if output_json:
        typer.echo(json.dumps(
            {"skills": [{"name": s.name, "description": s.description, "assets": s.assets}
                        for s in catalog.values()]}, indent=2))
        raise typer.Exit(code=0)

    if not catalog:
        typer.echo("No skills found. Add a SKILL.md under the skills/ directory (see docs/CLI_FUSION.md).")
        raise typer.Exit(code=0)
    typer.echo(f"{'SKILL':22} {'ASSETS':>6}  DESCRIPTION")
    for s in sorted(catalog.values(), key=lambda x: x.name):
        typer.echo(f"{s.name:22} {len(s.assets):>6}  {s.description[:70]}")
    typer.echo(
        f"\n{len(catalog)} skill(s). Apply via `skill=<name>` or `skills=[...]` "
        "on cli_agent or a Blueprint-backed API seat. See docs/SKILLS.md."
    )


@app.command(name="teamai-import")
def teamai_import_command(
    path: str = typer.Argument(..., help="TeamAI repo (skills/, rules/, and/or agents/)."),
    skills_dir: str = typer.Option(
        None,
        "--skills-dir",
        help="Destination for copied skills. Used with --write.",
    ),
    write: bool = typer.Option(
        False,
        "--write",
        help="Copy skills into the destination. Does not execute them or install MCP.",
    ),
    seed_personalities: bool = typer.Option(
        False,
        "--seed-personalities",
        help="Store non-bundled reviewers as personality designs (instructions only).",
    ),
):
    """Translate a TeamAI checkout into OS skills and a reviewer team pack.

    Dry-run prints the plan. ``--write`` copies SKILL.md trees only.
    Hooks are skipped. MCP servers are listed, not installed. Model pins
    outside the API namespace are dropped.
    """
    import json

    from swarm.core.skills import user_skills_root
    from swarm.core.teamai_import import (
        TeamAiImportError,
        apply_teamai_plan,
        translate_teamai_repo,
    )

    try:
        plan = translate_teamai_repo(path)
    except TeamAiImportError as exc:
        typer.echo(str(exc))
        raise typer.Exit(code=1) from exc
    if not write:
        typer.echo(json.dumps(plan.as_dict(), indent=2))
        raise typer.Exit(code=0)
    dest = skills_dir or str(user_skills_root())
    result = apply_teamai_plan(
        plan,
        source=path,
        skills_dest=dest,
        seed_personalities=seed_personalities,
    )
    typer.echo(json.dumps({"wrote": dest, **result}, indent=2))


import json as _json
import shutil as _shutil
from pathlib import Path as _Path


@app.command(name="moa-init")
def moa_init(
    config: str = typer.Option(
        None,
        "--config",
        help="Path to swarm_config.json (default: XDG user config or find_config_file).",
    ),
    write: bool = typer.Option(
        False,
        "--write",
        help="Write merged MoA block to the config file (otherwise dry-run print).",
    ),
    overwrite: bool = typer.Option(
        False,
        "--overwrite",
        help="Replace existing moa block entirely (default merges missing keys only).",
    ),
    backend: str = typer.Option(
        None,
        "--backend",
        help="Override moa.backend (fake|grok|acpx). Default template requires explicit selection.",
    ),
    participants: str = typer.Option(
        None,
        "--participants",
        "-p",
        help="Comma-separated seat names for moa.participants.",
    ),
    show_openwebui: bool = typer.Option(
        False,
        "--show-openwebui",
        help="Print Open WebUI / OpenAI client connection JSON and exit.",
    ),
):
    """Install default Mixture of Agents (moa) config block (Grok live; no Codex).

    Writes panel/consensus defaults and named presets (default, ci, single-grok).
    Presets are backend/participants/fake_responses only — team mode is not a
    preset key. Use ``os-cli moa --team --workdir …`` or models hybrid_moa /
    moa_orchestrator for consensus-then-team. See docs/MOA.md.
    """
    import json as _json
    from pathlib import Path as _Path

    from swarm.core import paths as _paths
    from swarm.core.config_loader import find_config_file
    from swarm.core.moa.config import (
        DEFAULT_MOA_BLOCK,
        OPENWEBUI_MOA_CONNECTION,
        merge_moa_config,
        write_moa_config,
    )

    if show_openwebui:
        typer.echo(_json.dumps(OPENWEBUI_MOA_CONNECTION, indent=2))
        raise typer.Exit(code=0)

    if config:
        cfg_path = _Path(config)
    else:
        found = find_config_file()
        cfg_path = found if found else (
            _paths.get_user_config_dir_for_swarm() / "swarm_config.json"
        )

    seats = None
    if participants:
        seats = [s.strip() for s in participants.split(",") if s.strip()]

    existing = {}
    if cfg_path.is_file():
        try:
            existing = _json.loads(cfg_path.read_text(encoding="utf-8"))
        except Exception:
            existing = {}

    merged = merge_moa_config(
        existing if isinstance(existing, dict) else {},
        overwrite=overwrite,
        backend=backend,
        participants=seats,
    )

    if not write:
        typer.echo(f"# Dry-run — would write moa block to {cfg_path}")
        typer.echo(_json.dumps({"moa": merged.get("moa", DEFAULT_MOA_BLOCK)}, indent=2))
        typer.echo(
            "\n# Presets are panel-only (backend/participants/fake_responses). "
            "Team mode: os-cli moa --team --workdir …  (not a preset key)."
        )
        typer.echo("\nRe-run with --write to persist. See docs/OPENWEBUI_MOA.md and docs/MOA.md")
        raise typer.Exit(code=0)

    path = write_moa_config(
        cfg_path,
        overwrite=overwrite,
        backend=backend,
        participants=seats,
    )
    typer.echo(f"Wrote MoA config to {path}")
    typer.echo(f"  backend={merged['moa'].get('backend')} participants={merged['moa'].get('participants')}")
    typer.echo(
        "Models: moa | hybrid_moa | moa_orchestrator | mixture_of_agents "
        "(legacy: cli_fusion, cli_ensemble)"
    )
    typer.echo(
        "Team mode is not in moa.presets — use os-cli moa --team --workdir … "
        "or hybrid_moa / moa_orchestrator (params.tasks)."
    )


@app.command(name="config")
def config_cmd(
    action: str = typer.Argument(..., help="list | add | remove | init"),
    section: str = typer.Option(None, "--section", help="llm, mcpServers, or remotes"),
    name: str = typer.Option(None, "--name", help="profile or server name"),
    json_str: str = typer.Option(None, "--json", help="JSON string for add"),
    config: str = typer.Option(None, "--config", help="path to swarm_config.json"),
    force: bool = typer.Option(False, "--force", help="Overwrite existing config on init"),
):
    """Manage LLM profiles and MCP servers."""
    from swarm.core import paths as _paths
    from swarm.core.config_loader import create_default_config, find_config_file
    if config:
        cfg_path = _Path(config)
    else:
        found = find_config_file()
        cfg_path = found if found else (_paths.get_user_config_dir_for_swarm() / "swarm_config.json")

    if action == "init":
        if cfg_path.is_file() and not force:
            typer.echo(
                f"Config already exists at {cfg_path}. Pass --force to overwrite, "
                "or use `os-cli config add` to edit profiles.",
                err=True,
            )
            raise typer.Exit(code=1)
        create_default_config(cfg_path)
        typer.echo(f"Wrote default config to {cfg_path}")
        return

    try:
        cfg = _json.loads(cfg_path.read_text()) if cfg_path.is_file() else {"llm": {}, "mcpServers": {}}
    except Exception:
        cfg = {"llm": {}, "mcpServers": {}}

    if action == "list":
        if section in ("llm", None):
            typer.echo("LLM profiles:")
            for k, v in cfg.get("llm", {}).items():
                typer.echo(f"  {k}: {v.get('model', '?')}")
        if section in ("mcpServers", None):
            typer.echo("MCP Servers:")
            for k in cfg.get("mcpServers", {}):
                typer.echo(f"  {k}")
        if section in ("remotes", None):
            typer.echo("Remote harnesses:")
            remotes_block = cfg.get("remotes") or {}
            if remotes_block:
                for k, v in remotes_block.items():
                    if isinstance(v, dict):
                        typer.echo(f"  {k}: {v.get('base_url', '?')}")
                    else:
                        typer.echo(f"  {k}")
            else:
                typer.echo("  (none added)")
    elif action == "add":
        if not section or not name or not json_str:
            typer.echo("--section, --name, and --json are required for add", err=True)
            raise typer.Exit(code=1)
        try:
            val = _json.loads(json_str)
        except _json.JSONDecodeError as e:
            typer.echo(f"Invalid JSON: {e}", err=True)
            raise typer.Exit(code=1)
        cfg.setdefault(section, {})[name] = val
        cfg_path.parent.mkdir(parents=True, exist_ok=True)
        cfg_path.write_text(_json.dumps(cfg, indent=2))
        typer.echo(f"Added '{name}' to {section} in {cfg_path}")
    elif action == "remove":
        if not section or not name:
            typer.echo("--section and --name are required for remove", err=True)
            raise typer.Exit(code=1)
        removed = cfg.get(section, {}).pop(name, None)
        if removed is None:
            # Match delete/uninstall: missing target must fail the process.
            typer.echo(f"'{name}' not found in {section}", err=True)
            raise typer.Exit(code=1)
        cfg_path.write_text(_json.dumps(cfg, indent=2))
        typer.echo(f"Removed '{name}' from {section}")
    else:
        typer.echo(f"Unknown action '{action}'. Use: list, add, remove, init", err=True)
        raise typer.Exit(code=1)


@app.command(name="wizard")
def wizard_cmd(
    non_interactive: bool = typer.Option(False, "--non-interactive", help="Skip prompts, use provided options"),
    team_name: str = typer.Option(None, "-n", "--name", help="Team/blueprint name"),
    roles: list[str] = typer.Option([], "-r", "--role", help="Role:description pairs (repeatable)"),
    no_shortcut: bool = typer.Option(False, "--no-shortcut", help="Don't create a CLI shortcut"),
    output_dir: str = typer.Option(None, "--output-dir", help="Where to write the blueprint"),
):
    """Scaffold a new team blueprint (non-interactive mode supported)."""
    import re
    if not team_name:
        typer.echo("--name is required", err=True)
        raise typer.Exit(code=1)
    slug = re.sub(r"[^a-z0-9_]", "", team_name.lower().replace(" ", "_"))
    out = _Path(output_dir) / slug if output_dir else _Path.cwd() / slug
    out.mkdir(parents=True, exist_ok=True)
    agents_code = ""
    for role_spec in roles:
        parts = role_spec.split(":", 1)
        rname, rdesc = (parts[0], parts[1]) if len(parts) == 2 else (parts[0], parts[0])
        agents_code += f"        Agent(name='{rname}', instructions='{rdesc}'),\n"
    # ADR-005 §4: emit a kind base by default (no wizard --kind flag yet;
    # the scaffolded Agent-graph body is API-kind, so pass "api" explicitly
    # to stay honest rather than falling through to BlueprintBase).
    from swarm.core.kind_bases import base_class_for_kind

    base_class = base_class_for_kind("api")
    bp_file = out / f"blueprint_{slug}.py"
    bp_file.write_text(f'''"""Auto-generated blueprint: {team_name}"""
from agents import Agent
from swarm.core.kind_bases import {base_class}

class {slug.title().replace("_","")}Blueprint({base_class}):
    metadata = {{"name": "{slug}", "description": "Team blueprint: {team_name}"}}
    async def run(self, messages, **kwargs):
        yield {{"messages": [{{"role": "assistant", "content": "Team {team_name} ready."}}]}}
''')
    typer.echo(f"Team blueprint created: {bp_file}")


@app.command(name="add")
def add_cmd(
    source: str = typer.Argument(..., help="Path to blueprint directory to add"),
    name: str = typer.Option(None, "--name", help="Override blueprint name"),
):
    """Add a blueprint to the user blueprint library."""
    src = _Path(source).resolve()
    if not src.is_dir():
        typer.echo(f"Source directory not found: {src}", err=True)
        raise typer.Exit(code=1)
    bp_name = _require_safe_blueprint_segment(name or src.name)
    dest_root = paths.get_user_blueprints_dir()
    dest = dest_root / bp_name
    if not _path_is_under_root(dest, dest_root):
        typer.echo(f"Error: Destination escapes blueprints directory: {dest}", err=True)
        raise typer.Exit(code=1)
    dest_root.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        _shutil.rmtree(dest)
    _shutil.copytree(src, dest)
    typer.echo(f"Added blueprint '{bp_name}' to {dest}")


@app.command(name="delete")
def delete_cmd(
    blueprint_name: str = typer.Argument(..., help="Blueprint name to delete"),
    source: bool = typer.Option(False, "--source", help="Remove only the user blueprint source."),
    binary: bool = typer.Option(False, "--binary", help="Remove only the compiled executable."),
    all_: bool = typer.Option(False, "--all", help="Remove source and executable (the default)."),
):
    """Remove a blueprint's source, compiled executable, or both (default).

    Reports each artefact separately; exits 0 when anything was removed and 1
    when nothing was found, so scripts can rely on the exit code.
    """
    blueprint_name = _require_safe_blueprint_segment(blueprint_name)
    if all_ or not (source or binary):
        source = binary = True
    removed_any = False
    for wanted, remove in (
        (source, _remove_blueprint_source),
        (binary, _remove_blueprint_binary),
    ):
        if not wanted:
            continue
        removed, message = remove(blueprint_name)
        removed_any = removed_any or removed
        typer.echo(message)
    if not removed_any:
        typer.echo(f"Nothing to remove for '{blueprint_name}'.", err=True)
        raise typer.Exit(code=1)


@app.command(name="uninstall")
def uninstall_cmd(
    blueprint_name: str = typer.Argument(..., help="Blueprint executable to uninstall"),
):
    """Uninstall a compiled blueprint executable (alias for ``delete --binary``)."""
    blueprint_name = _require_safe_blueprint_segment(blueprint_name)
    removed, _message = _remove_blueprint_binary(blueprint_name)
    bin_dir = paths.get_user_bin_dir()
    if not removed:
        typer.echo(f"Executable '{blueprint_name}' not found in {bin_dir}", err=True)
        raise typer.Exit(code=1)
    typer.echo(f"Uninstalled '{blueprint_name}' from {bin_dir}")


# --- Session inspection (REQ-871 workstream D) -------------------------------
# Swarm-side session ids live in the chat store (core/chat_store.py); a CLI's own
# sessions live in that CLI's store (core/cli_session_stores.py). These commands
# read those two. They never invent a parallel session DB and never write one.

session_app = typer.Typer(
    help="Inspect Swarm-side chat records and the CLI session ids they hold.",
    add_completion=False,
)


def _inspect_provider_sessions(provider: str, *, agent: str | None, folder: str | None,
                               config_path: str | None) -> tuple[bool, list[dict], str | None]:
    from swarm.core.agent_folder import AgentFolderError, resolve_agent_folder
    from swarm.core.cli_session_select import list_provider_sessions
    from swarm.core.llm_task_routing import load_swarm_config

    try:
        if folder is not None and not (folder := resolve_agent_folder(folder)):
            raise AgentFolderError("Provide a valid project Folder.")
        return list_provider_sessions(
            provider, config=load_swarm_config(config_path), folder=folder, agent_id=agent,
        )
    except AgentFolderError as exc:
        raise typer.BadParameter(str(exc), param_hint="--folder") from exc


@session_app.command("list")
def session_list_cmd(
    agent: str = typer.Option(None, "--agent", help="Only show records for this agent id."),
    provider: str = typer.Option(
        None,
        "--provider",
        help="Also list this CLI's own sessions (read-only passthrough).",
    ),
    folder: str = typer.Option(None, "--folder", help="Project Folder for the provider listing."),
    config: str = typer.Option(None, "--config", "-c", help="Swarm config for the provider listing."),
    as_json: bool = typer.Option(False, "--json", help="Emit machine-readable JSON."),
    live: bool = typer.Option(False, "--live", help="List available OMP or bound Pi sessions on the server."),
    base_url: str = typer.Option(None, "--base-url", help="Swarm server for --live."),
):
    """List Swarm-side records, or query the server for exact native sessions."""
    import json

    from swarm.core import chat_store

    if live:
        from swarm.tui.client import SwarmApiError, list_bound_sessions

        if provider not in {"omp", "pi"} or not agent or not agent.strip() or folder or config:
            raise typer.BadParameter("--live needs --provider omp or pi and --agent, without --folder or --config.")
        try:
            sessions = list_bound_sessions(agent, provider, base_url=base_url)
        except SwarmApiError as exc:
            typer.echo(str(exc), err=True)
            raise typer.Exit(1) from exc
        if as_json:
            typer.echo(json.dumps({
                "sessions": [], "provider": {"name": provider, "rows": sessions,
                    **({"bound_pi": True} if provider == "pi" else {"live_acp": True})},
            }))
        elif sessions:
            for session in sessions:
                typer.echo(session["id"])
        else:
            typer.echo(f"No available {provider.upper()} sessions for this seat.")
        return
    if base_url:
        raise typer.BadParameter("--base-url requires --live.")
    rows = _iter_chat_session_rows()
    if agent:
        rows = [row for row in rows if row["agent_id"] == agent]

    provider_rows: list[dict] | None = None
    provider_note: str | None = None
    if provider:
        can_list, provider_rows, warning = _inspect_provider_sessions(
            provider, agent=agent, folder=folder, config_path=config,
        )
        if not can_list:
            provider_rows = []
            provider_note = f"{provider}: this CLI can't list sessions"
        elif warning:
            provider_note = warning

    if as_json:
        payload: dict = {"sessions": rows}
        if provider:
            payload["provider"] = {"name": provider, "note": provider_note, "rows": provider_rows or []}
        typer.echo(json.dumps(payload, indent=2))
        return

    if not rows:
        typer.echo(f"No Swarm-side session records found in {chat_store.store_dir() / 'active'}")
    for row in rows:
        typer.echo(
            f"- {row['agent_id']}"
            f"  session={row['session_id'] or '(default)'}"
            f"  updated={row['updated_at'] or '?'}"
            f"  messages={row['message_count']}"
        )
        typer.echo(f"    cli_sessions: {_format_cli_sessions(row['cli_sessions'])}")
        typer.echo(f"    transcript:   {row['path']}")

    if provider:
        typer.echo(f"--- {provider} provider sessions ---")
        if provider_note:
            typer.echo(f"({provider_note})")
        if not provider_rows:
            typer.echo("(no provider sessions reported)")
        for row in provider_rows or []:
            typer.echo(
                f"- {row.get('id', '?')}  updated={row.get('updated_at') or '?'}  {row.get('title', '')}"
            )


@session_app.command("show")
def session_show_cmd(
    agent: str = typer.Argument(..., help="Agent id (chat-store record stem)."),
    session: str = typer.Option(
        "",
        "--session",
        help="Concurrent session id (the part of the file stem after '__').",
    ),
    user_key: str = typer.Option(None, "--user-key", help="Only consider this user key (e.g. u1)."),
    provider: str = typer.Option(
        None,
        "--provider",
        help="Check whether this CLI still reports its stored session id.",
    ),
    folder: str = typer.Option(None, "--folder", help="Project Folder for the provider listing."),
    config: str = typer.Option(None, "--config", "-c", help="Swarm config for the provider listing."),
):
    """Show one session record: its CLI session ids and transcript location."""
    rows = [
        row
        for row in _iter_chat_session_rows()
        if row["agent_id"] == agent
        and (not session or row["session_id"] == session)
        and (not user_key or row["user_key"] == user_key)
    ]
    if not rows:
        typer.echo(f"No Swarm-side session record for agent '{agent}'.", err=True)
        raise typer.Exit(code=1)
    if len(rows) > 1 and not session:
        typer.echo(
            f"Agent '{agent}' has {len(rows)} records; showing the most recent. "
            "Pass --session to pick one."
        )
    row = rows[0]
    typer.echo(f"agent_id        : {row['agent_id']}")
    typer.echo(f"user_key        : {row['user_key']}")
    typer.echo(f"session_id      : {row['session_id'] or '(default)'}")
    typer.echo(f"conversation_id : {row['conversation_id'] or '(none)'}")
    typer.echo(f"updated_at      : {row['updated_at'] or '(unknown)'}")
    typer.echo(f"messages        : {row['message_count']}")
    typer.echo(f"cli_sessions    : {_format_cli_sessions(row['cli_sessions'])}")
    typer.echo(f"transcript      : {row['path']}")

    if provider:
        stored = row["cli_sessions"].get(provider)
        if not stored:
            typer.echo(f"{provider}: no stored session id on this record.")
            return
        can_list, provider_rows, warning = _inspect_provider_sessions(
            provider, agent=agent, folder=folder, config_path=config,
        )
        if not can_list:
            typer.echo(f"{provider}: this CLI can't list sessions; stored id {stored} (unverified).")
        elif warning:
            typer.echo(f"{provider}: {warning}; stored id {stored} (unverified).")
        else:
            found = next((item for item in provider_rows if item.get("id") == stored), None)
            if found:
                typer.echo(
                    f"{provider}: stored id {stored} is still reported ({found.get('title', '')})."
                )
            else:
                typer.echo(f"{provider}: stored id {stored} is NOT in the provider's current list.")


# --- #2195: the turns a session's canonical history already holds -------------
# `session list` reports a message_count and `session show` its transcript path,
# so a script could learn that turns exist and not read one. These two commands
# read the turns and nothing else — no second store, no new file format.
#
# Which history is read is the whole point. `chat_store`'s own docstring calls its
# JSON a *derived cache/export* and Django `ChatConversation`/`ChatMessage`
# canonical, so a cache-only read answers a question about canonical history from
# the wrong source. `swarm.cli.session_transcript` therefore resolves canonical
# rows first and falls back to the cache only when canonical history holds
# nothing, and it goes through `chat_db`'s own resolver — which already refuses
# another account's conversation, a retired tombstone, and a conversation bound to
# another seat — so this CLI is not a second, weaker ownership check.
#
# Both default to the most recent conversation for the agent, because the common
# case is "what did it just say" and requiring --session for that would be correct
# and useless for automation.
def _newest_session_record(
    agent: str,
    session: str = "",
    user_key: str | None = None,
    conversation: str = "",
):
    """The one record both #2195 commands read, resolved the one way.

    One resolver, so the two commands cannot disagree about which conversation is
    current or whether it is readable at all. See
    :mod:`swarm.cli.session_transcript` for why canonical history is preferred.
    """
    from swarm.cli import session_transcript

    return session_transcript.resolve(
        agent, session=session or "", conversation=conversation or "", user_key=user_key
    )


def _paged_record(
    agent: str,
    session: str,
    user_key: str | None,
    as_json: bool,
    conversation: str,
    limit: int,
    before: str,
):
    """Resolve one record and return its requested page.

    The page is a *usage* question, so a malformed `--limit` or `--before` is exit
    2 with no stdout — not a refusal (1) and never a silent full read. Silently
    treating an unparsable cursor as "from the newest" would make a paging script
    re-read page one and believe it had walked the thread.
    """
    from swarm.cli import session_transcript

    try:
        record = _newest_session_record(agent, session, user_key, conversation)
    except session_transcript.UsageError as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(code=2) from None
    if record is None:
        _no_session_record(agent, session, user_key, as_json, conversation)
    try:
        page = record.bounded(limit, before)
    except session_transcript.UsageError as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(code=2) from None
    if page is None:
        # The conversation resolved by listing but reads as missing through the
        # owner: retired, bound to another seat, or somebody else's. Same
        # refusal as an unknown id — a caller learns nothing about why.
        _no_session_record(agent, session, user_key, as_json, conversation)
    if not page.messages:
        _no_messages(page, as_json)
    return page


def _no_session_record(
    agent: str,
    session: str = "",
    user_key: str | None = None,
    as_json: bool = False,
    conversation: str = "",
) -> None:
    """One refusal sentence for both commands, naming what was searched for."""
    import json

    wanted = f"agent '{agent}'"
    if conversation:
        wanted += f" conversation '{conversation}'"
    if session:
        wanted += f" session '{session}'"
    if user_key:
        wanted += f" user key '{user_key}'"
    if as_json:
        typer.echo(json.dumps({"error": "session record not found", "searched": wanted}))
    typer.echo(f"No readable Swarm-side session record for {wanted}.", err=True)
    raise typer.Exit(code=1)


def _no_messages(row, as_json: bool) -> None:
    """A record with no turns is a refusal, not an empty success.

    Exit 0 with a null message would let a script send an empty turn, so the
    distinction has to survive into the exit status.
    """
    import json

    located = f"{row.agent_id}"
    if row.conversation_id:
        located += f" conversation '{row.conversation_id}'"
    if row.session_id:
        located += f" session '{row.session_id}'"
    if as_json:
        typer.echo(json.dumps({"error": "session record has no messages", "record": located}))
    typer.echo(f"Session record for {located} has no messages.", err=True)
    raise typer.Exit(code=1)


def _plain_turn(message: dict) -> str:
    """One turn as a block, so a multi-line answer cannot hide the next turn.

    A stored turn is one record and can hold many lines — a counted list is the
    common case. Printing ``f"[{seq}] {role}: {content}"`` raw interleaves the
    answer's own lines with the transcript's, and the reader cannot tell where
    one turn ends and the next begins. The prefix goes on the first line and the
    continuation lines are indented under it, so the block boundary survives.
    """
    content = message.get("content")
    body = "" if content is None else str(content)
    head = f"  [{message.get('seq')}] {message.get('role')}: "
    if "\n" not in body:
        return head + body
    lines = body.split("\n")
    first = head + lines[0]
    rest = [("    " + line) if line else "" for line in lines[1:]]
    return "\n".join([first, *rest])


@session_app.command("last-message")
def session_last_message_cmd(
    agent: str = typer.Argument(..., help="Seat id. Its most recent readable conversation."),
    session: str = typer.Option(
        "",
        "--session",
        help="Concurrent session id. Defaults to that seat's most recent conversation.",
    ),
    conversation: str = typer.Option(
        "",
        "--conversation",
        help="Canonical conversation id. Read it only if it belongs to this seat and account.",
    ),
    user_key: str = typer.Option(
        None, "--user-key", help="Account to read as (e.g. u1). Defaults to the primary operator."
    ),
    as_json: bool = typer.Option(False, "--json", help="Emit machine-readable JSON."),
):
    """Print the newest turn of a session — usually the answer just given.

    Reads canonical history first (Django `ChatMessage`) and falls back to the
    JSON cache only when canonical history holds nothing for this seat, so
    `source` in `--json` says which one answered. A conversation belonging to
    another account, archived, or bound to another seat reads as not found.
    """
    import json

    page = _paged_record(agent, session, user_key, as_json, conversation, 0, "")
    newest = page.messages[-1]
    if as_json:
        payload = page.payload()
        payload["message"] = newest
        typer.echo(json.dumps(payload, indent=2))
        return
    typer.echo(f"{page.agent_id}  {page.conversation_id or '(no conversation)'}")
    typer.echo(_plain_turn(newest))
    typer.echo(f"  at {newest.get('ts')}")


@session_app.command("dump")
def session_dump_cmd(
    agent: str = typer.Argument(..., help="Seat id. Its most recent readable conversation."),
    session: str = typer.Option(
        "",
        "--session",
        help="Concurrent session id. Defaults to that seat's most recent conversation.",
    ),
    conversation: str = typer.Option(
        "",
        "--conversation",
        help="Canonical conversation id. Read it only if it belongs to this seat and account.",
    ),
    user_key: str = typer.Option(
        None, "--user-key", help="Account to read as (e.g. u1). Defaults to the primary operator."
    ),
    limit: int = typer.Option(
        0,
        "--limit",
        help="Show only the newest N turns. 0 (the default) shows every turn.",
    ),
    before: str = typer.Option(
        "",
        "--before",
        help="Exclusive seq cursor: read the page of turns older than this seq.",
    ),
    as_json: bool = typer.Option(False, "--json", help="Emit machine-readable JSON."),
):
    """Print turns of a session, oldest first within the page.

    `--limit` takes the newest N turns — a transcript that grew past the limit is
    interesting at its end — and `message_count` stays the conversation's real
    size so truncation is legible. `--before` walks further back; a page reports
    `has_more` and the `next_cursor` that fetches the previous one. A malformed
    limit or cursor is a usage error (exit 2), never a silent full read.
    """
    import json

    page = _paged_record(agent, session, user_key, as_json, conversation, limit, before)
    if as_json:
        payload = page.payload()
        payload["has_more"] = page.has_more
        payload["next_cursor"] = page.next_cursor
        payload["messages"] = page.messages
        typer.echo(json.dumps(payload, indent=2))
        return
    suffix = f"  (more before: {page.next_cursor})" if page.has_more else ""
    typer.echo(
        f"{page.agent_id}  {page.conversation_id or '(no conversation)'}  "
        f"{len(page.messages)} of {page.message_count} turns{suffix}"
    )
    for message in page.messages:
        typer.echo(_plain_turn(message))


app.add_typer(session_app, name="session")

# Provider/model connections. `llm-profiles list` reads GET /v1/llm-profiles/ —
# the endpoint the Settings pane reads — so a stored connection's persisted
# last-check verdict is reachable without a browser. One registration line, and
# the command body lives in its own module next to the other resource bindings.
from swarm.cli import llm_profiles as _llm_profiles_cli  # noqa: E402

app.add_typer(_llm_profiles_cli.app, name="llm-profiles")


# An agent's own settings, including the per-agent default model. `agent-settings
# show/update` reads and writes GET/PATCH /v1/agents/<id>/settings/ — the same
# endpoint and the same server-side validation the Edit Agent surface uses — so
# the value has a non-interactive surface without a second store or a second
# resolver. `agents` itself is already an alias for `cli-agents` (a PATH-derived
# listing of local harnesses), so the nested resource takes the singular
# `agent-settings` spelling; interface-parity §2 joins nested path segments with
# a hyphen and `chat-jobs` is the same choice for `/v1/chat/jobs/`.
from swarm.cli import agent_settings as _agent_settings_cli  # noqa: E402

app.add_typer(_agent_settings_cli.app, name="agent-settings")

from swarm.cli import preferences as _preferences_cli  # noqa: E402

app.add_typer(_preferences_cli.app, name="preferences")

from swarm.cli import sections as _sections_cli  # noqa: E402

app.add_typer(_sections_cli.app, name="sections")


# Durable background work. `chat-jobs create/show/list/cancel` read and write
# `/v1/chat/jobs/` — the receipts the WebUI's background panel and the durable
# API already produce — so the same server-owned turn can be submitted and then
# *observed* without a browser. interface-parity §2 joins the nested path with a
# hyphen, and §3 asks for a bounded wait that reattaches rather than re-sends, so
# `--wait` keeps the job id rather than retrying the submission.
from swarm.cli import chat_jobs as _chat_jobs_cli  # noqa: E402

app.add_typer(_chat_jobs_cli.app, name="chat-jobs")


# A seat's routines. `routines list/show/create/update/pause/resume/delete/test`
# read and write `/v1/agents/<id>/routines/` — the endpoints the Routines editor
# and its per-routine operations already use, over the same `core.routines` store
# — so the operations #2129 made reachable in the product also have a
# non-interactive surface, with no second store, validator or authorization path.
# `routines run` is the one live fire and requires `--yes`. `routines` is the
# resource's own name: `os-cli skills` is a local directory scan, a different
# catalog from `GET /v1/skills/`, so it never named this one.
from swarm.cli import routines as _routines_cli  # noqa: E402

app.add_typer(_routines_cli.app, name="routines")


# One unambiguous one-shot tasking verb. `os task --agent <seat> --prompt <text>`
# resolves the seat kind through the existing owners (`agent_kind` for the
# recipe, `cli_catalog` for a harness name, `chat_jobs` for a durable receipt)
# and then does nothing new: it posts the request the WebUI already posts.
# Registering one command rather than a Typer group is deliberate — a one-shot
# verb must be `os task --agent …`, not `os task run --agent …`.
from swarm.cli import task as _task_cli  # noqa: E402

_task_cli.register(app)


# REQ-111 Wave 0: Herdr-like TUI client of the same HTTP API as WebUI.
register_tui(app)


# slice 2 — launcher/session helpers moved verbatim to swarm.cli.launcher
# (patch-safe: the moved bodies resolve sibling helpers, paths, _shutil, and
# __file__ through a late-bound swarm.core.swarm_cli handle, so monkeypatch
# targets on this module keep landing; the binding defers to first use,
# avoiding a circular import).
# NOTE: bound *before* the __main__ entry point — in-process
# ``python -m swarm.core.swarm_cli`` runs command bodies at module import, so
# the moved helpers must already be names on this module.
from swarm.cli import launcher as _cli_launcher  # noqa: E402

_compile_blueprint_executable = _cli_launcher._compile_blueprint_executable
find_entry_point = _cli_launcher.find_entry_point
_format_cli_sessions = _cli_launcher._format_cli_sessions
_iter_chat_session_rows = _cli_launcher._iter_chat_session_rows
_launcher_kind = _cli_launcher._launcher_kind
_path_is_under_root = _cli_launcher._path_is_under_root
_remove_blueprint_binary = _cli_launcher._remove_blueprint_binary
_remove_blueprint_source = _cli_launcher._remove_blueprint_source
_require_safe_blueprint_segment = _cli_launcher._require_safe_blueprint_segment
_safe_blueprint_segment = _cli_launcher._safe_blueprint_segment
_source_launch_target = _cli_launcher._source_launch_target
configure_moa_verbose_logging = _cli_launcher.configure_moa_verbose_logging
write_moa_trace = _cli_launcher.write_moa_trace


if __name__ == "__main__":
    app()

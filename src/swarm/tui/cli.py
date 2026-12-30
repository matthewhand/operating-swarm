"""``os-cli tui`` — REQ-111: Textual chrome with a --once CI dump."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Annotated

import typer

from swarm.tui.client import (
    DEFAULT_BASE_URL,
    RailSeat,
    SwarmApiError,
    list_rail_agents,
    resolve_base_url,
    resolve_token,
    sectioned_seats,
)
from swarm.tui.layout import render_scaffold


def tui_cmd(
    once: Annotated[
        bool,
        typer.Option(
            "--once/--interactive",
            help="Interactive Textual chrome (default, needs a terminal). "
            "--once dumps the ASCII rail + placeholder pane for CI.",
        ),
    ] = False,
    base_url: Annotated[
        str | None,
        typer.Option(
            "--base-url",
            help="swarm-api origin. Default: SWARM_API_BASE or http://127.0.0.1:8000.",
        ),
    ] = None,
    agent: Annotated[
        str | None,
        typer.Option(
            "--agent",
            help="Rail seat id to mark selected (must exist in the API list).",
        ),
    ] = None,
    live_pi: Annotated[
        bool,
        typer.Option("--live-pi", help="Choose an idle, previously bound Pi session on the specified --agent seat."),
    ] = False,
    live_omp: Annotated[
        bool,
        typer.Option("--live-omp", help="Choose an active OMP session on the specified --agent seat."),
    ] = False,
    as_json: Annotated[
        bool,
        typer.Option(
            "--json",
            help="Print the rail list as JSON instead of the ASCII chrome.",
        ),
    ] = False,
    acpx_session: Annotated[
        str | None,
        typer.Option("--acpx-session", help="Existing named local ACPX session."),
    ] = None,
    acpx_cwd: Annotated[
        Path | None,
        typer.Option("--acpx-cwd", help="Absolute owner working directory."),
    ] = None,
    acpx_record_id: Annotated[
        str | None,
        typer.Option("--acpx-record-id", help="Full existing ACPX record UUID."),
    ] = None,
    acpx_agent: Annotated[
        str | None, typer.Option("--acpx-agent", help="Existing ACPX adapter name.")
    ] = None,
    acpx_agent_command: Annotated[
        str | None,
        typer.Option(
            "--acpx-agent-command",
            help="Exact existing agent scope, e.g. an absolute executable followed by acp.",
        ),
    ] = None,
    acpx_bin: Annotated[
        Path | None,
        typer.Option("--acpx-bin", help="Trusted absolute ACPX executable."),
    ] = None,
    acpx_read_only: Annotated[
        bool,
        typer.Option("--acpx-read-only", help="Watch ACPX with the composer disabled."),
    ] = False,
    acpx_cursor: Annotated[
        str | None,
        typer.Option(
            "--acpx-cursor", help="Resume a read-only watch after this cursor."
        ),
    ] = None,
) -> None:
    """Herdr-like TUI client of the same HTTP API the WebUI uses (REQ-111).

    To follow a local ACPX session, provide --acpx-session, --acpx-cwd,
    --acpx-record-id and exactly one of --acpx-agent or --acpx-agent-command.
    Use --acpx-read-only for observation. An unconfirmed send blocks another
    submission in this viewer. Verify the transcript before retrying after exit.

    Auth/base contract (env-var **names** only): SWARM_API_BASE for the origin,
    API_AUTH_TOKEN or SWARM_API_KEY for the Bearer token. 401/403 and API-down
    failures are named; no agents are invented when the API is down or empty.
    """
    # The root CLI also calls tui_cmd() directly without Typer parsing.
    if acpx_read_only or any(
        value is not None
        for value in (
            acpx_session,
            acpx_cwd,
            acpx_record_id,
            acpx_agent,
            acpx_agent_command,
            acpx_bin,
            acpx_cursor,
        )
    ):
        if not (acpx_session and acpx_cwd and acpx_record_id) or any(
            (once, as_json, live_omp, live_pi, agent is not None, base_url is not None)
        ):
            raise typer.BadParameter(
                "ACPX mode requires --acpx-session, --acpx-cwd and --acpx-record-id in an interactive terminal."
            )
        _require_terminal()
        from swarm.tui.acpx_seat import AcpxSeat
        from swarm.tui.app import run_tui_app

        try:
            seat = AcpxSeat.attach(
                acpx_cwd,
                acpx_session,
                acpx_record_id,
                acpx_bin,
                acpx_agent,
                acpx_agent_command,
                acpx_read_only,
                acpx_cursor,
            )
        except ValueError as exc:
            typer.echo(str(exc), err=True)
            raise typer.Exit(code=2) from None
        run_tui_app([RailSeat(seat.record_id, seat.agent, "cli", "acpx")], acpx=seat)
        return
    if live_omp or live_pi:
        if live_omp and live_pi:
            raise typer.BadParameter("Choose either --live-pi or --live-omp.")
        if once or as_json or not agent or not agent.strip():
            raise typer.BadParameter("Session selection requires an interactive terminal and an explicit --agent.")
        _require_terminal()
        from swarm.tui.omp_app import LiveOmpApp

        LiveOmpApp(agent, resolve_base_url(base_url), provider="pi" if live_pi else "omp").run()
        return
    if once or as_json:
        _non_interactive(as_json=as_json, base_url=base_url, agent=agent)
        return
    _interactive(base_url=base_url, agent=agent)


def _fetch_seats(base_url: str) -> list[RailSeat]:
    try:
        return list_rail_agents(base_url=base_url)
    except SwarmApiError as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(code=1) from exc


def _selected_seat_id(seats: list[RailSeat], agent: str | None) -> str | None:
    """Resolve ``--agent`` to a rail id. Unknown ids are an error, not a fallback."""
    if agent is None:
        return seats[0].id if seats else None
    for seat in seats:
        if seat.id == agent:
            return seat.id
    typer.echo(f"Unknown --agent {agent!r}: not in the rail.", err=True)
    raise typer.Exit(code=1)


def _require_terminal() -> None:
    if not sys.stdout.isatty():
        typer.echo(
            "Interactive TUI needs a terminal. Use --once for the ASCII dump (CI).",
            err=True,
        )
        raise typer.Exit(code=2)
    # Guard only the optional dependency so a genuine bug inside swarm.tui.app
    # (bad import, missing symbol) still surfaces instead of masquerading as an
    # install hint.
    try:
        import textual  # noqa: F401
    except ImportError:
        typer.echo(
            "Interactive TUI needs the optional [tui] extra: "
            "install with `pip install -e '.[tui]'` or `uv sync --all-extras`.",
            err=True,
        )
        raise typer.Exit(code=2) from None


def _interactive(*, base_url: str | None, agent: str | None) -> None:
    _require_terminal()
    from swarm.tui.app import run_tui_app

    resolved = resolve_base_url(base_url)
    seats = _fetch_seats(resolved)
    run_tui_app(seats, base_url=resolved, selected_id=_selected_seat_id(seats, agent))


def _non_interactive(
    *,
    as_json: bool,
    base_url: str | None,
    agent: str | None,
) -> None:
    resolved = resolve_base_url(base_url)
    seats = _fetch_seats(resolved)
    selected = _selected_seat_id(seats, agent)

    if as_json:
        payload = {
            "object": "tui.rail",
            "base_url": resolved,
            # Bearer is attached for /v1/* listing. GET /chat/thread/ is
            # login-gated; TUI v1 has no cookie jar (Wave 3b skipped).
            "auth": {
                "bearer": resolve_token() is not None,
                "chat": False,
            },
            "selected": selected,
            "data": [
                {
                    "id": seat.id,
                    "name": seat.name,
                    "kind": seat.kind,
                    "source": seat.source,
                }
                for seat in seats
            ],
            # Wave 1b: kind sections CLI / API / Blueprint / Remote (empty omitted).
            "sections": {
                label: [s.id for s in group] for label, group in sectioned_seats(seats)
            },
        }
        typer.echo(json.dumps(payload, indent=2))
        return

    typer.echo(
        render_scaffold(seats, selected_id=selected, base_url=resolved), nl=False
    )


def register_tui(app: typer.Typer) -> None:
    app.command(name="tui")(tui_cmd)
    app.command(name="chat")(tui_cmd)


# Re-export default for tests that assert we never bake :8001.
__all__ = ["DEFAULT_BASE_URL", "register_tui", "tui_cmd"]

"""Non-interactive bindings for the WebUI's existing preferences endpoint."""
from __future__ import annotations

import json

import typer

from swarm.cli.agent_settings import _call, _read_body, _usage
from swarm.tui.client import request_preferences

app = typer.Typer(help="Read and update this caller's server-owned UI preferences.", add_completion=False)


@app.command("show")
def show_preferences(
    base_url: str = typer.Option("", "--base-url", help="Server origin; otherwise SWARM_API_BASE."),
    timeout: float = typer.Option(15.0, "--timeout", min=0.001),
    as_json: bool = typer.Option(False, "--json", help="Emit the complete server JSON (also the default)."),
    no_input: bool = typer.Option(False, "--no-input", help="Never prompt or read stdin."),
) -> None:
    """Read GET /v1/preferences/ with the configured API identity."""
    del as_json, no_input
    payload = _call(request_preferences, base_url=base_url or None, timeout=timeout)
    typer.echo(json.dumps(payload, indent=2))


@app.command("update")
def update_preferences(
    file_source: str = typer.Option(..., "--file", help="JSON PATCH body; '-' reads stdin unless --no-input."),
    base_url: str = typer.Option("", "--base-url", help="Server origin; otherwise SWARM_API_BASE."),
    timeout: float = typer.Option(15.0, "--timeout", min=0.001),
    as_json: bool = typer.Option(False, "--json", help="Emit the complete stored server JSON (also the default)."),
    no_input: bool = typer.Option(False, "--no-input", help="Never prompt or read stdin."),
) -> None:
    """PATCH /v1/preferences/ from a JSON object; preserve unrelated keys."""
    del as_json
    try:
        body = _read_body(file_source, no_input=no_input)
    except (OSError, UnicodeError):
        _usage("--file must be a readable UTF-8 JSON document.")
    if not body:
        _usage("nothing to change: the JSON PATCH body is empty.")
    payload = _call(request_preferences, body, base_url=base_url or None, timeout=timeout)
    typer.echo(json.dumps(payload, indent=2))

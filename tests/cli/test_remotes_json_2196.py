"""`remotes list --json` and `remotes health --json` (#2196).

`remotes list` and `remotes health` printed a fixed-width table with no
machine-readable form, so a script had to regex the columns. These tests pin
the machine form against the **owner** of the payload rather than against the
CLI's own text: `RemoteSpec.public_dict()` is what `GET /v1/remotes/` returns
per row and `HealthResult.as_dict()` is what `POST /v1/remotes/<id>/health/`
returns, so asserting the CLI emits those same key sets is a parity claim, not
a snapshot of the implementation.

Assertions are structural — key sets, row ids, exit codes, the absence of
escape codes — never on source text.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from unittest.mock import patch

import pytest
from helpers.private_net import assert_no_private_ip

from swarm.core.remotes import HealthResult, load_all_remotes, load_raw_config
from tests.xdg_isolation import run_swarm_cli

ANSI = re.compile(r"\x1b\[")


def _config(tmp_path: Path) -> Path:
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {}}), encoding="utf-8")
    return cfg


def _expected_list_rows(cfg: Path) -> list[tuple[str, set[str]]]:
    """The rows the CLI must report, and each row's key set, from the owner."""
    parsed, _ = load_raw_config(str(cfg))
    specs = load_all_remotes(parsed)
    return [(spec.id, set(spec.public_dict())) for spec in specs.values()]


def test_remotes_list_json_rows_are_the_owners_own_rows(tmp_path: Path):
    """Every row carries the key set `public_dict()` produces, in the same order.

    The row set is computed in-process from the same config file the
    subprocess is pointed at, so a row the CLI invents, drops or reorders
    fails here — and so does a column the owner gained and the CLI did not.
    """
    cfg = _config(tmp_path)
    proc = run_swarm_cli(
        "remotes",
        "list",
        "--json",
        "--config",
        str(cfg),
        xdg_root=tmp_path / "xdg",
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr + proc.stdout
    payload = json.loads(proc.stdout)
    assert payload["object"] == "list"

    expected = _expected_list_rows(cfg)
    assert expected, "the fixture config resolved no remotes at all"
    assert [row["id"] for row in payload["data"]] == [rid for rid, _ in expected]

    for row, (_, keys) in zip(payload["data"], expected, strict=True):
        assert set(row) == keys, (
            f"row {row['id']} does not carry the owner's key set; "
            f"missing={sorted(keys - set(row))} extra={sorted(set(row) - keys)}"
        )
    assert_no_private_ip(proc.stdout)


def test_remotes_list_json_is_one_document_with_no_table_leftovers(tmp_path: Path):
    """stdout is exactly one JSON value — no header line, no column padding.

    A table row printed before the document is what makes `--json` unusable
    even though the JSON itself is correct, so the whole stream is parsed
    rather than a slice of it.
    """
    cfg = _config(tmp_path)
    proc = run_swarm_cli(
        "remotes",
        "list",
        "--json",
        "--config",
        str(cfg),
        xdg_root=tmp_path / "xdg",
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr + proc.stdout
    assert "Remote harnesses:" not in proc.stdout
    assert not ANSI.search(proc.stdout), "machine output carries terminal escapes"
    assert json.loads(proc.stdout)["object"] == "list"


def test_remotes_list_without_json_is_unchanged(tmp_path: Path):
    """`--json` is additive: the human form still renders its header."""
    cfg = _config(tmp_path)
    proc = run_swarm_cli(
        "remotes",
        "list",
        "--config",
        str(cfg),
        xdg_root=tmp_path / "xdg",
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr + proc.stdout
    assert "Remote harnesses:" in proc.stdout


def _health_json(tmp_path: Path, ok: bool) -> tuple[object, str, str]:
    """Run `remotes health hermes --json` against a patched `check_health`."""
    from typer.testing import CliRunner

    from swarm.core.swarm_cli import app

    fake = HealthResult(
        remote="hermes",
        ok=ok,
        state="OK" if ok else "DOWN",
        detail="tcp 8ms · http 200 on /health" if ok else "tcp timeout",
        http_status=200 if ok else None,
        latency_ms=8 if ok else None,
        url="http://198.51.100.36:8642",
        remote_kind="hermes",
    )
    runner = CliRunner()
    with patch("swarm.core.remotes.check_health", return_value=fake):
        result = runner.invoke(app, ["remotes", "health", "hermes", "--json"])
    return result, fake.as_dict(), str(tmp_path)


def test_remotes_health_json_reports_the_health_result_dict(tmp_path: Path):
    """The row is exactly `HealthResult.as_dict()` — the REST health body.

    Cross-checked against the dataclass, so a field the probe learns (an
    http status, a latency, the `gap` that says "never probed") cannot be
    dropped on the CLI side without this failing.
    """
    result, expected_row, _ = _health_json(tmp_path, ok=True)
    assert result.exit_code == 0, result.output
    payload = json.loads(result.stdout)
    assert payload["object"] == "list"
    assert len(payload["data"]) == 1
    assert set(payload["data"][0]) == set(expected_row)
    assert payload["data"][0] == expected_row
    assert "Remote harnesses:" not in result.stdout


def test_remotes_health_json_keeps_the_down_exit_status(tmp_path: Path):
    """A DOWN verdict stays nonzero even in machine mode.

    Machine mode that swallows the failure would let a cron loop report a
    healthy fleet, so the exit class is part of the contract, not a display
    detail.
    """
    down, _, _ = _health_json(tmp_path, ok=False)
    assert down.exit_code == 1, down.output
    down_payload = json.loads(down.stdout)
    assert down_payload["data"][0]["ok"] is False
    assert down_payload["data"][0]["state"] == "DOWN"

    up, _, _ = _health_json(tmp_path, ok=True)
    assert up.exit_code == 0, up.output


def test_remotes_health_json_reports_every_probed_target(tmp_path: Path):
    """No `name` probes every added remote, and each verdict is its own row."""
    from typer.testing import CliRunner

    from swarm.core.swarm_cli import app

    cfg = _config(tmp_path)
    payload_text = json.dumps(
        {
            "remotes": {
                "hermes": {"base_url": "http://198.51.100.36:8642"},
                "omb": {"base_url": "http://198.51.100.32:8802"},
            }
        }
    )
    cfg.write_text(payload_text, encoding="utf-8")

    by_id = {
        "hermes": HealthResult(
            remote="hermes", ok=True, state="OK", detail="http 200", http_status=200
        ),
        "omb": HealthResult(remote="omb", ok=False, state="DOWN", detail="refused"),
    }
    runner = CliRunner()
    with patch("swarm.core.remotes.check_health", side_effect=lambda rid, **_: by_id[rid]):
        result = runner.invoke(
            app, ["remotes", "health", "--json", "--config", str(cfg)]
        )
    assert result.exit_code == 0, result.output
    payload = json.loads(result.stdout)
    assert [row["remote"] for row in payload["data"]] == ["hermes", "omb"]
    assert [row["ok"] for row in payload["data"]] == [True, False]
    assert_no_private_ip(result.stdout)


def test_remotes_health_json_on_an_empty_fleet_is_an_empty_row_list(tmp_path: Path):
    """No configured remotes is an answer the caller can parse, not a sentence.

    `remotes health` with nothing added exits 0 in both forms. In machine mode
    the document still has to be there: a caller that special-cases the word
    "No remotes added." is scraping again, and the empty list is what
    distinguishes "probed nothing" from "probed and all answered".
    """
    cfg = _config(tmp_path)
    proc = run_swarm_cli(
        "remotes",
        "health",
        "--json",
        "--config",
        str(cfg),
        xdg_root=tmp_path / "xdg",
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr + proc.stdout
    assert json.loads(proc.stdout) == {"object": "list", "data": []}

    human = run_swarm_cli(
        "remotes",
        "health",
        "--config",
        str(cfg),
        xdg_root=tmp_path / "xdg",
        timeout=30,
    )
    assert human.returncode == 0, human.stderr + human.stdout
    assert "No remotes added." in human.stdout


def test_remotes_health_without_json_still_renders_the_table():
    """The human health form is untouched by the new flag.

    The parse attempt is the load-bearing part: if `--json` ever became the
    default, or the table gained a trailing document, this fails instead of
    quietly changing every existing caller's output.
    """
    from typer.testing import CliRunner

    from swarm.core.swarm_cli import app

    fake = HealthResult(remote="hermes", ok=False, state="DOWN", detail="tcp timeout")
    runner = CliRunner()
    with patch("swarm.core.remotes.check_health", return_value=fake):
        result = runner.invoke(app, ["remotes", "health", "hermes"])
    assert result.exit_code == 1
    assert "DOWN" in result.stdout
    with pytest.raises(json.JSONDecodeError):
        json.loads(result.stdout)


def test_cli_agents_help_says_what_mode_means_and_is_not_a_gate():
    """#2196 part 2: the MODE column is documented where the table is rendered.

    `mode` comes from the CLI catalog and is informational — the adapter
    documents it as "not enforced here", and the actual write gate is
    `moa --act` / `--act-write` (exit 5). An operator reading the table cannot
    tell that, so the help text has to say it.
    """
    from typer.testing import CliRunner

    from swarm.core.swarm_cli import app

    result = CliRunner().invoke(app, ["cli-agents", "--help"])
    assert result.exit_code == 0, result.output
    text = " ".join(result.output.split())
    assert "MODE" in text
    lowered = text.lower()
    assert "catalog" in lowered, "MODE is not attributed to the catalog that sets it"
    assert "--act" in text, "the real write gate (moa --act) is not named"

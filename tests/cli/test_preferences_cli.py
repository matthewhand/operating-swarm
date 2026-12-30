"""Real CLI subprocesses against the disposable Django server and database."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from rest_framework.test import APIClient

from swarm.models import UserPreference


@pytest.fixture
def cli_env(tmp_path, settings):
    settings.ENABLE_API_AUTH = False
    env = os.environ.copy()
    for key in ("API_AUTH_TOKEN", "SWARM_API_KEY"):
        env.pop(key, None)
    env["XDG_CONFIG_HOME"] = str(tmp_path / "config")
    return env


def invoke(server, env, *args):
    return subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", "preferences", *args,
         "--base-url", server.url, "--json", "--no-input"],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, env=env, timeout=20,
    )


@pytest.mark.django_db(transaction=True)
def test_cli_updates_real_preferences_and_both_reads_match(live_server, cli_env, tmp_path):
    browser = APIClient()
    seeded = browser.patch("/v1/preferences/", {"values": {"unrelated_presentation": "kept"}}, format="json")
    assert seeded.status_code == 200
    path = tmp_path / "width.json"
    path.write_text(json.dumps({"values": {"chat_width": {"uncapped": True, "percent": 75}}}))
    updated = invoke(live_server, cli_env, "update", "--file", str(path))
    assert updated.returncode == 0, updated.stderr
    written = json.loads(updated.stdout)
    assert written["values"]["chat_width"] == {"uncapped": True, "percent": 75}
    assert written["values"]["unrelated_presentation"] == "kept"
    shown = invoke(live_server, cli_env, "show")
    assert shown.returncode == 0, shown.stderr
    assert json.loads(shown.stdout) == browser.get("/v1/preferences/").json() == written
    assert UserPreference.objects.get().values["chat_width"] == {"uncapped": True, "percent": 75}
    assert "\x1b" not in shown.stdout
    if destination := os.environ.get("OS_CHAT_WIDTH_RECEIPTS"):
        receipt = Path(destination)
        receipt.mkdir(parents=True, exist_ok=True)
        (receipt / "update.stdout.json").write_text(updated.stdout)
        (receipt / "show.stdout.json").write_text(shown.stdout)
        (receipt / "exit-status.txt").write_text(f"update={updated.returncode}\nshow={shown.returncode}\n")


@pytest.mark.django_db(transaction=True)
def test_rejected_patch_is_nonzero_and_does_not_create_a_row(live_server, cli_env, tmp_path):
    path = tmp_path / "bad.json"
    path.write_text('{"values": []}')
    result = invoke(live_server, cli_env, "update", "--file", str(path))
    assert result.returncode == 4
    assert result.stdout == ""
    assert "values must be an object" in result.stderr
    assert not UserPreference.objects.exists()


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("body", ["[]", "{bad", "{}"])
def test_invalid_input_is_usage_error_without_writing(live_server, cli_env, tmp_path, body):
    path = tmp_path / "invalid.json"
    path.write_text(body)
    result = invoke(live_server, cli_env, "update", "--file", str(path))
    assert result.returncode == 2
    assert result.stdout == ""
    assert not UserPreference.objects.exists()


@pytest.mark.django_db(transaction=True)
def test_no_input_refuses_stdin_without_waiting(live_server, cli_env):
    result = invoke(live_server, cli_env, "update", "--file", "-")
    assert result.returncode == 2
    assert "--no-input forbids" in result.stderr
    assert not UserPreference.objects.exists()

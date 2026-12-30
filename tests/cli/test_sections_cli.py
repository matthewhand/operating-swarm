"""Real CLI subprocesses: section folders through the shared preferences row."""
from __future__ import annotations

import json
import os
import subprocess
import sys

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
        [sys.executable, "-m", "swarm.core.swarm_cli", "sections", *args, "--base-url", server.url],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, env=env, timeout=30,
    )


def _seed():
    browser = APIClient()
    layout = {
        "sections": [{"id": "sec_a", "name": "Dev", "internalOnly": True}],
        "membership": {"coder": "sec_a"},
    }
    assert browser.patch("/v1/preferences/", {"rail_sections": layout}, format="json").status_code == 200
    return browser


@pytest.mark.django_db(transaction=True)
def test_set_then_clear_folder_round_trips_and_keeps_other_fields(live_server, cli_env):
    browser = _seed()
    done = invoke(live_server, cli_env, "set-folder", "sec_a", " /work/tree ")
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout)["folder"] == "/work/tree"
    stored = browser.get("/v1/preferences/").json()["rail_sections"]["sections"][0]
    assert stored["folder"] == "/work/tree" and stored["internalOnly"] is True

    listed = invoke(live_server, cli_env, "list", "--json")
    row = json.loads(listed.stdout)["data"][0]
    assert row == {"id": "sec_a", "name": "Dev", "folder": "/work/tree", "members": ["coder"]}

    cleared = invoke(live_server, cli_env, "clear-folder", "sec_a")
    assert cleared.returncode == 0, cleared.stderr
    stored = browser.get("/v1/preferences/").json()["rail_sections"]["sections"][0]
    assert stored["folder"] == "" and stored["internalOnly"] is True


@pytest.mark.django_db(transaction=True)
def test_unknown_section_and_bad_path_are_nonzero_and_write_nothing(live_server, cli_env):
    browser = _seed()
    before = UserPreference.objects.get().values
    unknown = invoke(live_server, cli_env, "set-folder", "sec_missing", "/x")
    bad = invoke(live_server, cli_env, "set-folder", "sec_a", "/bad/*/path")
    blank = invoke(live_server, cli_env, "set-folder", "sec_a", "  ")
    assert unknown.returncode != 0 and bad.returncode != 0 and blank.returncode != 0
    assert "unknown section" in unknown.stderr
    assert UserPreference.objects.get().values == before
    assert browser.get("/v1/preferences/").json()["rail_sections"]["sections"][0]["folder"] == ""


@pytest.mark.django_db(transaction=True)
def test_section_id_with_whitespace_matches_and_empty_id_is_usage_error(live_server, cli_env):
    browser = _seed()
    done = invoke(live_server, cli_env, "set-folder", "  sec_a  ", "/work/trimmed")
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout)["folder"] == "/work/trimmed"

    blank_id = invoke(live_server, cli_env, "set-folder", "   ", "/work/path")
    assert blank_id.returncode != 0
    assert "SECTION_ID is required" in blank_id.stderr


@pytest.mark.django_db(transaction=True)
def test_unassigned_section_folder_refusal_is_usage_error(live_server, cli_env):
    _seed()
    res = invoke(live_server, cli_env, "set-folder", "unassigned", "/work/path")
    assert res.returncode != 0
    assert "Unassigned cannot have an assigned folder" in res.stderr


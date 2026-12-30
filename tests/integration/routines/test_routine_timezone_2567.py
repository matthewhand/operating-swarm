"""#2567 — /v1/agents/<id>/routines/ accepts and returns schedule timezone."""

from datetime import datetime

import pytest
from django.conf import settings
from rest_framework.test import APIClient

from swarm.core import routines as store


@pytest.fixture
def api_client():
    client = APIClient()
    if getattr(settings, "SWARM_API_KEY", None):
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {settings.SWARM_API_KEY}")
    return client


@pytest.fixture(autouse=True)
def _isolate_routines(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_ROUTINES_PATH", str(tmp_path / "agent_routines.json"))
    store.reset_routines_cache()
    store.set_instruction_runner(None)
    yield
    store.reset_routines_cache()
    store.set_instruction_runner(None)


def _monthly_sydney():
    return {
        "name": "Monthly standup",
        "instruction": "Draft the standup notes.",
        "trigger": {
            "kind": "cron",
            "expression": "0 9 1 * *",
            "timezone": "Australia/Sydney",
        },
    }


def test_create_get_patch_return_timezone_and_offset_next_run(api_client, monkeypatch):
    monkeypatch.setattr(
        "swarm.core.schedule_triggers.utcnow",
        lambda: datetime.fromisoformat("2026-10-15T00:00:00+00:00"),
    )
    created = api_client.post("/v1/agents/codey/routines/", _monthly_sydney(), format="json")
    assert created.status_code == 201
    row = created.json()
    assert row["timezone"] == "Australia/Sydney"
    assert row["trigger"]["timezone"] == "Australia/Sydney"
    assert row["next_run"] == "2026-11-01T09:00:00+11:00"

    fetched = api_client.get(f"/v1/agents/codey/routines/{row['id']}/")
    assert fetched.status_code == 200
    assert fetched.json()["timezone"] == "Australia/Sydney"
    assert fetched.json()["next_run"] == "2026-11-01T09:00:00+11:00"

    patched = api_client.patch(
        f"/v1/agents/codey/routines/{row['id']}/",
        {"timezone": "UTC"},
        format="json",
    )
    assert patched.status_code == 200
    body = patched.json()
    assert body["timezone"] == "UTC"
    assert body["trigger"]["timezone"] == "UTC"
    assert body["next_run"].endswith("+00:00")


def test_invalid_timezone_is_400(api_client):
    response = api_client.post(
        "/v1/agents/codey/routines/",
        {
            "name": "Bad zone",
            "instruction": "Should not save.",
            "trigger": {
                "kind": "cron",
                "expression": "0 9 1 * *",
                "timezone": "Not/AZone",
            },
        },
        format="json",
    )
    assert response.status_code == 400
    assert "timezone" in response.json()["error"].lower()


def test_legacy_routine_without_timezone_stays_utc(api_client, monkeypatch):
    monkeypatch.setattr(
        "swarm.core.schedule_triggers.utcnow",
        lambda: datetime.fromisoformat("2026-10-15T00:00:00+00:00"),
    )
    created = store.create_routine(
        "codey",
        {
            "name": "Legacy monthly",
            "instruction": "Keep UTC.",
            "trigger": {"kind": "cron", "expression": "0 9 1 * *"},
        },
    )
    store._persist_agent(
        "codey",
        [
            {
                **created,
                "trigger": {"kind": "cron", "expression": "0 9 1 * *"},
                "next_run": None,
            }
        ],
    )
    fetched = api_client.get(f"/v1/agents/codey/routines/{created['id']}/")
    assert fetched.status_code == 200
    body = fetched.json()
    assert "timezone" not in body["trigger"]
    assert datetime.fromisoformat(body["next_run"]).utcoffset().total_seconds() == 0

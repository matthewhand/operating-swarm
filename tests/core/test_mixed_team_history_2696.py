"""#2696 mixed-seat rehearsal: fake API and CLI adapters, real roster and history.
No real service, provider, account, saved operator state, or network is used.
"""

import asyncio
import json
import secrets
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from asgiref.sync import async_to_sync
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient
from typer.testing import CliRunner

from swarm.consumers import DjangoChatConsumer
from swarm.core import team_roster_executor as ex
from swarm.core import team_rosters as rosters
from swarm.core.cli_adapter import CliResult
from swarm.core.cli_run_registry import current_run_owner
from swarm.core.swarm_cli import app


@pytest.mark.django_db(transaction=True)
def test_mixed_team_roundtrip(monkeypatch, tmp_path):
    cfg = tmp_path / "config"
    cfg.mkdir()
    monkeypatch.setattr(rosters, "get_user_config_dir_for_swarm", lambda: cfg)
    monkeypatch.setattr(rosters, "ensure_swarm_directories_exist", lambda: None)
    monkeypatch.setattr(
        "swarm.core.agent_sessions.schedule_session_retitle",
        lambda *_args, **_kwargs: None,
    )
    monkeypatch.setattr(ex, "_load_config", lambda *_: {})
    rosters.reset_team_rosters()

    @asynccontextmanager
    async def no_workspace(_member):
        yield None

    monkeypatch.setattr(
        "swarm.blueprints.common.cli_fusion_support.async_cli_turn_workdir",
        no_workspace,
    )
    monkeypatch.setattr(ex, "_configured_cli_for_seat", lambda _: None)
    client = APIClient()
    password = secrets.token_hex(18)
    user = get_user_model().objects.create_user(
        username="operator-fixture", password=password
    )
    assert client.login(username=user.username, password=password)
    members = [
        {
            "id": "reader",
            "kind": "api",
            "name": "Reader",
            "role": "default",
            "source": "blueprint:reader",
        },
        {
            "id": "writer",
            "kind": "cli",
            "name": "Writer",
            "role": "default",
            "source": "cli:writer",
        },
    ]
    endpoint = "/v1/team-rosters/"
    created = client.post(endpoint, {"name": "Pair", "members": members}, format="json")
    assert created.status_code == 201, created.content[:200]
    cids = ["conv-pair-1", "conv-pair-2", "conv-pair-3", "conv-pair-4"]
    evidence = []

    def run_mode(i, mode):
        sequential = i == 1
        cid = cids[i]
        marker = f"question-{i}"
        lead = f"readable-result-{i}"
        tail = f"final-result-{i}"
        saved = client.put(
            endpoint + "pair/",
            {"name": "Pair", "members": members, "sequential": sequential},
            format="json",
        )
        assert saved.status_code == 200, saved.content[:200]
        listed = client.get(endpoint + "pair/").json()
        assert listed["sequential"] is sequential
        assert [(m["kind"], m["id"]) for m in listed["members"]] == [
            ("api", "reader"),
            ("cli", "writer"),
        ]
        calls = []
        frames = []
        lookups = []

        async def execute():
            first = asyncio.Event()
            second = asyncio.Event()

            async def read(name, prompt, **_kwargs):
                calls.append((name, prompt, dict(current_run_owner() or {})))
                first.set()
                if mode == "concurrent":
                    await asyncio.wait_for(second.wait(), 2)
                assert prompt == marker
                return lead

            async def write(prompt, **_kwargs):
                name = "writer"
                calls.append((name, prompt, dict(current_run_owner() or {})))
                second.set()
                await asyncio.wait_for(first.wait(), 2)
                if mode == "failure":
                    return CliResult(
                        name=name, ok=False, text="", error="fixture worker refused"
                    )
                return CliResult(name=name, ok=True, text=tail)

            def lookup(name):
                lookups.append(name)
                if mode == "unavailable":
                    raise KeyError(name)
                return SimpleNamespace(name=name, run=write)

            async def collect(text_data=None, **_kw):
                if text_data and text_data.strip().startswith("{"):
                    entry = json.loads(text_data)
                    if entry.get("type") == "fan_out_leg":
                        frames.append(entry)

            monkeypatch.setattr(ex, "_run_blueprint_member", read)
            monkeypatch.setattr(
                "swarm.blueprints.common.cli_fusion_support.build_registry",
                lambda _: SimpleNamespace(get=lookup),
            )
            c = DjangoChatConsumer()
            c.user = user
            c.scope = {"user": user, "url_route": {"kwargs": {"conversation_id": cid}}}
            c.conversation_id = cid
            c.messages, c.ui_events = [], []
            c.default_blueprint = c.active_agent = "pair"
            c.send = collect
            c._emit_suggestions_if_enabled = AsyncMock()
            c.respond_with_team_stub = AsyncMock(side_effect=AssertionError("No stub"))
            c.respond_with_blueprint = AsyncMock(
                side_effect=AssertionError("No fallback")
            )
            c.respond_with_default_model = AsyncMock(
                side_effect=AssertionError("No fallback")
            )
            await c.receive(
                json.dumps(
                    {
                        "message": marker,
                        "blueprint": "pair",
                        "params": {"team": "pair", "target": "all"},
                    }
                )
            )
            assert not c._fan_out_handles()
            c.respond_with_team_stub.assert_not_awaited()
            c.respond_with_blueprint.assert_not_awaited()
            c.respond_with_default_model.assert_not_awaited()

        async_to_sync(execute)()
        assert lookups == ["writer"]
        expected = ["reader"] if mode == "unavailable" else ["reader", "writer"]
        assert sorted(n for n, *_ in calls) == expected, (calls, frames)
        assert {o["conversation_id"] for n, p, o in calls} == {cid}
        assert {o["user_key"] for n, p, o in calls} == {f"u{user.pk}"}
        writer_prompt = next((p for n, p, _ in calls if n == "writer"), "")
        assert writer_prompt.count(lead) == int(sequential)
        if sequential:
            assert [n for n, p, o in calls] == ["reader", "writer"]
        assert len({event["batch_id"] for event in frames}) == 1
        statuses = {
            name: [f["status"] for f in frames if f["leg_id"] == name]
            for name in ("reader", "writer")
        }
        assert statuses["reader"] == ["queued", "running", "done"]
        assert statuses["writer"] == ["queued", "running", "done" if i < 2 else "error"]
        out = client.get(
            "/chat/thread/", {"agent": "pair", "conversation_id": cid, "flush": 1}
        )
        assert out.status_code == 200, out.content[:160]
        thread = out.json()
        assert thread["conversation_id"] == cid
        assert all("_roster_has_reply" not in row for row in thread["messages"])
        result = [
            (m["role"], m["content"])
            for m in thread["messages"]
            if m["role"] in ("user", "assistant")
        ]
        assert len(result) == 2 and result[0] == ("user", marker), result
        assert result[1][0] == "assistant"
        text = result[1][1]
        assert text.count(lead) == 1 and text.count(tail) == int(i < 2), text
        assert "Reader:" in text and "Writer:" in text, text
        if i >= 2:
            assert ("refused" if i == 2 else "not configured") in text
        receipt = {
            "batch_id": frames[0]["batch_id"],
            "roster_id": "pair",
            "legs": [
                {"id": name, "status": statuses[name][-1], "label": name.title()}
                for name in ("reader", "writer")
            ],
        }
        assert thread["messages"][-1].get("team_run") == receipt
        assert all("team_run" not in row for row in thread["messages"][:-1])
        evidence.append(
            {
                "mode": mode,
                "team_run": receipt,
                "roster": "pair",
                "conversation": cid,
                "batch": frames[0]["batch_id"],
                "per_leg": statuses,
                "calls": len(calls),
                "owner": calls[0][2]["user_key"],
                "relay_count": writer_prompt.count(lead),
                "readback": result,
            }
        )

    for i, mode in enumerate(["concurrent", "sequential", "failure", "unavailable"]):
        run_mode(i, mode)
    assert len({item["batch"] for item in evidence}) == len(evidence)
    assert client.login(username=user.username, password=password)
    for item in reversed(evidence):
        loaded = client.get(
            "/chat/thread/",
            {"agent": "pair", "conversation_id": item["conversation"], "flush": 1},
        ).json()
        rows = [
            (m["role"], m["content"])
            for m in loaded["messages"]
            if m["role"] in ("user", "assistant")
        ]
        assert rows == item["readback"]
        assert loaded["messages"][-1].get("team_run") == item["team_run"]
        result = CliRunner().invoke(
            app,
            [
                "session",
                "dump",
                "pair",
                "--conversation",
                item["conversation"],
                "--user-key",
                item["owner"],
                "--json",
            ],
        )
        assert result.exit_code == 0, (result.output[:250], str(result.exception))
        cli = json.loads(result.stdout)
        assert cli["conversation_id"] == item["conversation"]
        assert cli["agent_id"] == "pair"
        assert [(m["role"], m["content"]) for m in cli["messages"]] == rows
        assert cli["messages"][-1].get("team_run") == item["team_run"]
        item["cli_match"] = True
    print("RECEIPT", json.dumps(evidence))


def test_unanswered_or_explicitly_fatal_config_still_drops():
    from swarm.core.cli_session_error import is_uncontinued_fatal_init

    turn = {"role": "assistant", "content": "CLI adapter is not configured"}
    assert is_uncontinued_fatal_init([turn])
    assert is_uncontinued_fatal_init([{**turn, "_roster_has_reply": False}])
    assert is_uncontinued_fatal_init(
        [{**turn, "_roster_has_reply": True, "fatal_config_error": True}]
    )


def test_team_receipt_rejects_stale_or_unattributed_statuses():
    from swarm.core.team_run_receipt import team_run_receipt

    leg = {"id": "reader", "label": "Reader", "status": "done"}
    run = {"batch_id": "batch", "roster_id": "pair", "legs": [leg]}
    assert team_run_receipt({"role": "user", "team_run": run}) is None
    for legs in ([], [leg, leg], [None], [{**leg, "status": "running"}], [{**leg, "id": " "}]):
        assert team_run_receipt({"role": "assistant", "team_run": {**run, "legs": legs}}) is None
    assert team_run_receipt({
        "role": "assistant", "team_run": {**run, "legs": [{**leg, "prompt": "discard"}]},
    }) == run

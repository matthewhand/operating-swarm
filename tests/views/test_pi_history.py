"""Verify native picker -> select -> canonical reload without sending a prompt."""

import json
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.core import chat_store
from swarm.core.pi_print import session_directory
from swarm.models import ChatConversation, ChatMessage

pytestmark = pytest.mark.django_db


@pytest.fixture
def owner(settings, monkeypatch, tmp_path):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_CLI_SESSION_STORE_OPERATOR_ONLY = True
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chat"))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "settings.json"))
    root = tmp_path / "sessions"
    root.mkdir()
    cwd = tmp_path / "project"
    cwd.mkdir()
    config = {"cli_agents": {"pi": {"parse": "text", "list_store_dir": str(root)}}}
    monkeypatch.setattr("swarm.views.cli_sessions_api._swarm_config", lambda: config)
    client = APIClient()
    user = get_user_model().objects.create_user("pi-owner", is_staff=True)
    client.force_authenticate(user=user)
    return client, user, root, cwd, config


def seed(root, cwd, failed=False):
    sid = str(uuid4())
    directory, _ = session_directory(root, str(cwd))
    directory.mkdir(exist_ok=True)
    path = directory / f"entry_{sid}.jsonl"
    entries = [
        {"type": "session", "id": sid, "version": 3, "cwd": str(cwd)},
        {"id": "a", "parentId": None, "type": "custom", "data": "PRIVATE"},
        {
            "id": "b",
            "parentId": "a",
            "type": "message",
            "message": {"role": "user", "content": "PRIVATE"},
        },
        {
            "id": "c",
            "parentId": "a",
            "type": "message",
            "message": {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Plan the week"},
                    {"type": "image", "data": "PRIVATE"},
                ],
            },
        },
        {
            "id": "d",
            "parentId": "c",
            "type": "message",
            "message": {
                "role": "assistant",
                "stopReason": "error" if failed else "stop",
                "errorMessage": "PRIVATE",
                "content": [
                    {"type": "thinking", "thinking": "PRIVATE"},
                    {"type": "text", "text": "Monday"},
                ],
            },
        },
    ]
    path.write_text("".join(json.dumps(row) + "\n" for row in entries))
    return path, sid


def select(client, sid, folder=None):
    return client.post(
        "/v1/cli-sessions/select/",
        {
            "agent": "pi_agent",
            "cli": "pi",
            "session_id": sid,
            "folder": folder,
        },
        format="json",
    )


@pytest.mark.parametrize("exact", [True, False])
def test_owned_pi_import_once(owner, exact):
    client, user, root, cwd, config = owner
    if exact:
        config["cli_agents"]["pi"]["parse"] = "json:pi.final"
    path, sid = seed(root, cwd)
    original = path.read_bytes()
    url = "/v1/cli-sessions/?agent=pi_agent&cli=pi"
    data = client.get(url + "&folder=" + str(cwd)).json()
    (row,) = data["sessions"]
    assert row["title"] == "Plan the week" and row["folder"] == str(cwd)
    assert "PRIVATE" not in json.dumps(data)
    res = select(client, sid, str(cwd) if exact else None)
    assert res.status_code == 200, res.content
    selected = res.json()
    assert [r["content"] for r in selected["turns"]] == ["Plan the week", "Monday"]
    assert "PRIVATE" not in json.dumps(selected)
    cid = selected["conversation_id"]
    reopened = select(client, sid, str(cwd)).json()
    assert reopened["conversation_id"] == cid
    assert len(reopened["turns"]) == 2
    assert (
        ChatConversation.objects.filter(student=user, agent_id="pi_agent").count() == 1
    )
    assert ChatMessage.objects.filter(conversation_id=cid).count() == 2
    assert ChatConversation.objects.get(pk=cid).title == "Plan the week"
    assert path.read_bytes() == original
    other = get_user_model().objects.create_user("other")
    client.force_authenticate(user=other)
    assert (
        client.get(url).status_code == select(client, sid, str(cwd)).status_code == 403
    )


def test_empty_binding_repairs_in_place_and_failure_is_not_a_reply(owner):
    client, user, root, cwd, _ = owner
    path, sid = seed(root, cwd, failed=True)
    cid = "previously-selected"
    chat_store.save(
        chat_store.user_key_for(user),
        "pi_agent",
        [],
        conversation_id=cid,
        session_id=cid,
        cli_sessions={"pi": sid},
    )
    response = select(client, sid, str(cwd))
    assert response.status_code == 200, response.content
    result = response.json()
    assert result["conversation_id"] == cid
    assert [turn["role"] for turn in result["turns"]] == ["user"]
    assert "without a completed reply" in result["status"]
    assert "PRIVATE" not in json.dumps(result)
    assert select(client, sid, str(cwd)).json()["conversation_id"] == cid
    assert ChatMessage.objects.filter(conversation_id=cid).count() == 1


def test_no_corrupt_or_ambiguous_import(owner):
    client, user, root, cwd, _ = owner
    path, sid = seed(root, cwd)
    duplicate = path.with_name(f"dup_{sid}.jsonl")
    duplicate.write_bytes(path.read_bytes())
    assert select(client, sid, str(cwd)).status_code == 400
    duplicate.unlink()
    path.write_text(path.read_text() + "broken")
    assert select(client, sid, str(cwd)).status_code == 400
    assert not ChatConversation.objects.filter(student=user).exists()


def test_picker_verifies_displayable_sessions_and_redacts_the_title(owner):
    from swarm.core.cli_session_stores import list_pi_sessions

    _, _, root, cwd, _ = owner
    good, sid = seed(root, cwd)
    bad, _ = seed(root, cwd)
    bad.write_text(bad.read_text() + "broken")
    large, _ = seed(root, cwd)
    with large.open("r+b") as stream:
        stream.truncate(4 * 1024 * 1024 + 1)
    good.write_text(good.read_text().replace("Plan the week", "Plan the week api_key=synthetic-value"))
    matches = list_pi_sessions(root, project_cwd=str(cwd))
    assert [(row["id"], row["title"]) for row in matches] == [(sid, "Plan the week [redacted]")]

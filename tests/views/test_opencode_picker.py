"""A local catalogue and the selected transcript must agree on provider and ID."""

import json
import sqlite3
from contextlib import closing

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.core.chat_store import user_key_for
from swarm.core.cli_session_select import remember_recent_session
from swarm.core.opencode_picker import local_database
from swarm.models import ChatConversation

pytestmark = pytest.mark.django_db
URL = "/v1/cli-sessions/"
QUERY = {"cli": "opencode", "agent": "cli_agent"}


def test_catalogue_and_selection_share_one_source(settings, tmp_path, monkeypatch):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_CLI_SESSION_STORE_OPERATOR_ONLY = True
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chat"))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "settings.json"))
    monkeypatch.setenv("SWARM_OPENCODE_SHARE_DIR", str(tmp_path))
    monkeypatch.setattr("swarm.views.cli_sessions_api._swarm_config", lambda: {})
    client = APIClient()
    owner = get_user_model().objects.create_user("native-owner", is_staff=True)
    client.force_authenticate(user=owner)
    remember_recent_session(user_key_for(owner), "cli_agent", "opencode", "ses_stale")
    assert local_database("kilocode", {}) is None
    assert (
        local_database("opencode", {"cli_agents": {"opencode": {"cmd": ["kilo"]}}})
        is None
    )
    assert (
        local_database("opencode", {"cli_agents": {"opencode": {"list_argv": []}}})
        is None
    )
    with closing(sqlite3.connect(tmp_path / "opencode.db")) as db:
        db.execute(
            "CREATE TABLE session(id TEXT PRIMARY KEY,title TEXT,directory TEXT,time_updated INT,time_archived INT)"
        )
        db.execute(
            "CREATE TABLE message(id TEXT,session_id TEXT,time_created INT,data TEXT)"
        )
        db.execute("CREATE TABLE part(message_id TEXT,time_created INT,data TEXT)")
        db.executemany(
            "INSERT INTO session VALUES (?,?,?,?,NULL)",
            [
                (f"ses_{i}", f"Task {i}", str(tmp_path), 1700000000000 + i)
                for i in range(55)
            ],
        )
        db.execute(
            "INSERT INTO session VALUES('ses_archived','Archived','',1800000000000,1)"
        )
        db.execute(
            "INSERT INTO message VALUES ('m','ses_1',100,?)",
            (json.dumps({"role": "user"}),),
        )
        db.execute(
            "INSERT INTO part VALUES ('m',100,?)",
            (json.dumps({"type": "text", "text": "My question"}),),
        )
        db.commit()
    first = client.get(URL, QUERY).json()
    assert len(first["sessions"]) == 50 and first["next_offset"] == 50
    assert not first["recent"] and first["sessions"][0]["id"] == "ses_54"
    second = client.get(URL, {**QUERY, "offset": 50}).json()
    assert len(second["sessions"]) == 5 and second["next_offset"] is None
    assert second["sessions"][-2]["cwd"] == str(tmp_path)
    assert client.get(URL, {**QUERY, "limit": 50000}).status_code == 400
    for sid in ("ses_stale", "ses_archived", "ses_2"):
        assert (
            client.post(
                URL + "select/", {**QUERY, "session_id": sid}, format="json"
            ).status_code
            == 409
        )
    assert not ChatConversation.objects.filter(student=owner).exists()
    selected = client.post(
        URL + "select/", {**QUERY, "session_id": "ses_1"}, format="json"
    ).json()
    assert selected["turns"][0]["content"] == "My question"
    assert selected["cli_session_id"] == "ses_1"
    client.force_authenticate(user=get_user_model().objects.create_user("other-user"))
    assert client.get(URL, QUERY).status_code == 403
    assert (
        client.post(
            URL + "select/", {**QUERY, "session_id": "ses_1"}, format="json"
        ).status_code
        == 403
    )


def test_v2_owns_its_branch_and_does_not_fall_back_to_legacy(tmp_path):
    from swarm.core.cli_session_stores import read_opencode_transcript
    from swarm.core.opencode_picker import catalogue, selected_history

    db = tmp_path / "opencode.db"
    with closing(sqlite3.connect(db)) as con:
        con.executescript("""
            CREATE TABLE project(id TEXT, worktree TEXT);
            INSERT INTO project VALUES ('current','/work');
            CREATE TABLE session_v2(id TEXT, project_id TEXT, directory TEXT, title TEXT,
                                    time_updated INTEGER, time_archived INTEGER, parent_id TEXT);
            INSERT INTO session_v2 VALUES ('ses_a','current','/work',NULL,50,NULL,NULL),
                ('ses_b','current','/work','Named',40,NULL,NULL),
                ('ses_other','global','/work','Unrelated',60,NULL,NULL),
                ('ses_child','current','/work','Child',60,NULL,'ses_a'),
                ('ses_old','current','/work','Archived',60,1,NULL);
            CREATE TABLE session_message(session_id TEXT,type TEXT,seq INT,time_created INT,data TEXT);
            CREATE TABLE session(id TEXT, directory TEXT,title TEXT,time_updated INTEGER);
            INSERT INTO session VALUES ('ses_a','/other','Wrong',80),('ses_missing','/other','Legacy',60);
        """)
        con.executemany(
            "INSERT INTO session_message VALUES(?,?,?,0,?)",
            [
                ("ses_a", "user", 1, json.dumps({"text": "Real prompt api_key=synthetic-value"})),
                ("ses_a", "assistant", 3, None),
                (
                    "ses_a",
                    "assistant",
                    2,
                    json.dumps(
                        {
                            "content": [
                                {"type": "reasoning", "text": "PRIVATE"},
                                {"type": "text", "text": "Answer"},
                            ]
                        }
                    ),
                ),
                ("ses_b", "user", 1, json.dumps({"text": "Question"})),
                (
                    "ses_b",
                    "assistant",
                    2,
                    json.dumps({"error": {"message": "PRIVATE"}, "content": []}),
                ),
            ],
        )
        con.commit()
    rows, more = catalogue(db, folder="/work")
    assert [r["title"] for r in rows] == ["Real prompt [redacted]", "Named"] and not more
    assert [r["content"] for r in selected_history(db, "ses_a")["turns"]] == [
        "Real prompt api_key=synthetic-value",
        "Answer",
    ]
    failed = selected_history(db, "ses_b")
    assert failed["failed"] and [r["role"] for r in failed["turns"]] == ["user"]
    assert "PRIVATE" not in json.dumps(failed)
    assert read_opencode_transcript(tmp_path, "ses_missing") is None
    for sid in ("ses_child", "ses_old", "ses_other", "ses_missing"):
        with pytest.raises(ValueError):
            selected_history(db, sid, folder="/work")

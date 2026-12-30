"""Regression tests for Operating Swarm 4.5/5 release-readiness fixes."""

from __future__ import annotations

import asyncio
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.test import Client, RequestFactory, override_settings
from rest_framework.permissions import AllowAny
from rest_framework.test import APIClient

from swarm.core import chat_compact, context_cull_policy, desktop_rdp_mcp, remote_teams
from swarm.core.acp_adapter import AcpAdapter
from swarm.core.acp_mode import bind_runtime_adapter
from swarm.core.cli_adapter import CliAdapter
from swarm.models import ChatConversation, ChatMessage, ConversationSummary


@pytest.mark.django_db
def test_p0_2_foreign_conversation_summaries_and_context_are_not_leaked():
    User = get_user_model()
    alice = User.objects.create_user(username="alice_rr", password="pw")
    bob = User.objects.create_user(username="bob_rr", password="pw")
    cid = "cid-alice-private-rr"
    chat = ChatConversation.objects.create(
        conversation_id=cid, agent_id="chatbot", student=alice, title="Alice secret"
    )
    ChatMessage.objects.create(conversation=chat, sender="user", content="alice-private-turn")
    ConversationSummary.objects.create(
        conversation_id=cid,
        span={"start": 0, "end": 0},
        body="alice-secret-summary-body",
        include_in_context=True,
    )
    context_cull_policy.set_context_start_offset(cid, 3, user=alice, agent_id="chatbot")

    bob_client = Client()
    bob_client.force_login(bob)

    thread_resp = bob_client.get(f"/chat/thread/?agent=chatbot&conversation_id={cid}")
    assert thread_resp.status_code == 200
    thread_data = thread_resp.json()
    assert thread_data["summaries"] == []
    assert thread_data["turns"] == []
    assert thread_data["context_meta"]["start_offset"] == 0
    assert "alice-secret-summary-body" not in thread_resp.content.decode("utf-8")

    raw_resp = bob_client.get(f"/chat/raw-context/?agent=chatbot&conversation_id={cid}")
    assert raw_resp.status_code == 200
    raw_data = raw_resp.json()
    assert raw_data["context"] == []
    assert raw_data["summaries_included"] == []
    assert raw_data["summaries_excluded"] == []
    assert raw_data["cull_offset"] == 0
    assert "alice-secret-summary-body" not in raw_resp.content.decode("utf-8")

    # A foreign ID must have the same response as an unknown ID, apart from the echo.
    missing_cid = "cid-missing-rr"
    missing = bob_client.get(f"/chat/raw-context/?agent=chatbot&conversation_id={missing_cid}")
    assert missing.status_code == raw_resp.status_code
    assert raw_data["conversation_id"] == cid
    assert raw_data["raw_turn_count"] == 0
    assert missing.json() == {**raw_data, "conversation_id": missing_cid}
    assert not ChatConversation.objects.filter(conversation_id=missing_cid).exists()

    usage_resp = bob_client.get(f"/chat/context-usage/?agent=chatbot&conversation_id={cid}")
    assert usage_resp.status_code == 200
    assert "alice-secret-summary-body" not in usage_resp.content.decode("utf-8")

    # Sanity: Alice still reads her own summary.
    alice_client = Client()
    alice_client.force_login(alice)
    alice_thread = alice_client.get(f"/chat/thread/?agent=chatbot&conversation_id={cid}")
    assert alice_thread.status_code == 200
    assert any(
        s["body"] == "alice-secret-summary-body" for s in alice_thread.json()["summaries"]
    )
    assert chat_compact.list_summaries(cid)


@pytest.mark.django_db
def test_null_owner_conversation_is_not_readable_or_claimable():
    User = get_user_model()
    bob = User.objects.create_user(username="bob_null_owner", password="pw")
    cid = "cid-null-owner-rr"
    chat = ChatConversation.objects.create(
        conversation_id=cid, agent_id="chatbot", student=None, title="unowned"
    )
    ChatMessage.objects.create(conversation=chat, sender="user", content="unowned-private-turn")

    client = Client()
    client.force_login(bob)
    response = client.get(f"/chat/thread/?agent=chatbot&conversation_id={cid}")
    assert response.status_code == 200
    body = response.content.decode("utf-8")
    assert "unowned-private-turn" not in body
    assert response.json()["turns"] == []
    chat.refresh_from_db()
    assert chat.student_id is None


@pytest.mark.django_db
def test_p0_3_quiet_notes_rosters_json_and_team_launcher_require_auth(monkeypatch):
    from swarm.views import agent_settings_api, web_views

    monkeypatch.setenv("SWARM_WEB_REQUIRE_LOGIN", "1")
    monkeypatch.setenv("ENABLE_WEBUI", "true")
    monkeypatch.setattr(web_views, "get_api_auth_token", lambda: "secret-fixture-token")

    client = Client()
    rosters_resp = client.get("/team_rosters.json")
    assert rosters_resp.status_code == 401

    bearer_resp = client.get(
        "/team_rosters.json", HTTP_AUTHORIZATION="Bearer secret-fixture-token"
    )
    assert bearer_resp.status_code == 200

    launcher_resp = client.get("/teams/launch/")
    assert launcher_resp.status_code == 302
    assert "/login/" in launcher_resp["Location"]

    # The view resolves api_permission_classes() dynamically per request, so
    # toggling ENABLE_API_AUTH takes effect without reloading the module.
    with override_settings(ENABLE_API_AUTH=False):
        quiet_open = APIClient().get("/v1/agents/chatbot/quiet-notes/")
    assert quiet_open.status_code == 200

    with override_settings(ENABLE_API_AUTH=True):
        denied = APIClient().get("/v1/agents/chatbot/quiet-notes/")
    assert denied.status_code in (401, 403)


def test_p0_4_spa_multiplex_ignores_frames_after_auth_rejection():
    from swarm.spa_multiplex import SpaMultiplexConsumer

    async def _run():
        consumer = SpaMultiplexConsumer()
        sent: list[str] = []
        closed: list[int] = []
        consumer.scope = {"user": None, "client": ("127.0.0.1", 1234)}

        async def _accept():
            return None

        async def _close(code=None, reason=None):
            closed.append(code)

        async def _send(text_data=None, bytes_data=None):
            if text_data:
                sent.append(text_data)

        consumer.accept = _accept
        consumer.close = _close
        consumer.send = _send

        with patch("swarm.spa_multiplex.swarm_allow_anonymous", return_value=False):
            await consumer.connect()
        assert closed == [4401]
        assert consumer._auth_rejected is True

        await consumer.receive('{"kind": "subscribe", "conversationId": "conv-1"}')
        await consumer.receive('{"kind": "chat.send", "conversationId": "conv-1", "message": "hi"}')
        assert consumer.sessions == {}
        assert sent == []

    asyncio.run(_run())


def test_p1_1_bind_runtime_adapter_keeps_custom_cmd_in_auto_mode(monkeypatch):
    monkeypatch.setattr("swarm.core.acp_mode.acpx_is_available", lambda: True)
    monkeypatch.setattr("swarm.core.acp_mode.acp_launch_readiness", lambda *_a, **_k: {"ok": True})
    monkeypatch.setattr(
        "swarm.core.acp_capability.probe_acp_capability_sync",
        lambda *_a, **_k: type("Caps", (), {"ok": True, "error": ""})(),
    )

    custom_cli = CliAdapter.from_config("opencode", {"cmd": ["python3", "fake.py", "{prompt}"]})
    chosen_auto = bind_runtime_adapter(
        custom_cli,
        params={},
        config={"cli_agents": {"opencode": {"cmd": ["python3", "fake.py", "{prompt}"], "acp_mode": "auto"}}},
        conversation_id="c-1",
    )
    assert chosen_auto is custom_cli

    chosen_forced = bind_runtime_adapter(
        custom_cli,
        params={"acp_mode": "acp"},
        config={"cli_agents": {"opencode": {"cmd": ["python3", "fake.py", "{prompt}"]}}},
        conversation_id="c-1",
    )
    assert isinstance(chosen_forced, AcpAdapter)


def test_spawn_kwargs_omits_start_new_session_on_windows(monkeypatch):
    import swarm.core.proc as proc

    monkeypatch.setattr(proc.sys, "platform", "win32")
    kwargs = proc.spawn_kwargs()
    assert "start_new_session" not in kwargs
    assert kwargs["creationflags"] == proc.CREATE_NEW_PROCESS_GROUP


def test_p1_2_windows_portable_surface_and_spawn_kwargs(monkeypatch, tmp_path):
    monkeypatch.delenv("SWARM_RDP_SURFACE", raising=False)
    monkeypatch.setattr("os.uname", None, raising=False)
    surface = desktop_rdp_mcp.get_surface()
    assert surface.startswith("desktop-rdp@")

    captured: list[dict] = []

    def _fake_popen(*_args, **kwargs):
        captured.append(kwargs)
        return type("Proc", (), {"pid": 99999})()

    monkeypatch.setattr(remote_teams.subprocess, "Popen", _fake_popen)
    monkeypatch.setattr(remote_teams.tempfile, "gettempdir", lambda: str(tmp_path))
    remote_teams._spawn_detached(["echo", "hi"])
    assert captured
    assert "start_new_session" not in captured[0] or captured[0]["start_new_session"] is True
    # Ensure spawn_kwargs() is honored (on Windows creationflags is set and start_new_session absent).
    import sys

    if sys.platform == "win32":
        assert "start_new_session" not in captured[0]
        assert "creationflags" in captured[0]


@pytest.mark.django_db
def test_p1_3_trusted_login_materializes_preview_user_on_fresh_db(monkeypatch):
    from swarm import trusted_login
    from swarm.middleware import PREVIEW_USERNAME

    monkeypatch.setenv("SWARM_TRUSTED_LOGIN", "1")
    monkeypatch.setenv("SWARM_TRUSTED_LOGIN_NETWORKS", "127.0.0.1/32")
    monkeypatch.setenv("SWARM_TRUSTED_LOGIN_USERS", PREVIEW_USERNAME)
    trusted_login._networks.cache_clear()

    User = get_user_model()
    assert not User.objects.filter(username=PREVIEW_USERNAME).exists()

    req = RequestFactory().get("/login/", REMOTE_ADDR="127.0.0.1")
    from django.contrib.auth.models import AnonymousUser

    req.user = AnonymousUser()
    found = trusted_login.choices(req)
    assert [u.username for u in found] == [PREVIEW_USERNAME]


@pytest.mark.django_db
def test_trusted_login_choices_keep_an_existing_preview_password(monkeypatch):
    from swarm import trusted_login
    from swarm.middleware import PREVIEW_USERNAME

    monkeypatch.setenv("SWARM_TRUSTED_LOGIN", "1")
    monkeypatch.setenv("SWARM_TRUSTED_LOGIN_NETWORKS", "127.0.0.1/32")
    monkeypatch.setenv("SWARM_TRUSTED_LOGIN_USERS", PREVIEW_USERNAME)
    trusted_login._networks.cache_clear()

    User = get_user_model()
    user = User.objects.create_user(username=PREVIEW_USERNAME, password="keep-this")
    req = RequestFactory().get("/login/", REMOTE_ADDR="127.0.0.1")
    from django.contrib.auth.models import AnonymousUser

    req.user = AnonymousUser()
    assert trusted_login.choices(req) == []
    user.refresh_from_db()
    assert user.has_usable_password()
    assert user.check_password("keep-this")


@pytest.mark.django_db
def test_p1_4_chat_thread_clear_permission_error_returns_403(monkeypatch):
    User = get_user_model()
    alice = User.objects.create_user(username="alice_clear", password="pw")
    client = Client()
    client.force_login(alice)

    def _deny(*_args, **_kwargs):
        raise PermissionError("Cannot clear this room")

    monkeypatch.setattr("swarm.core.chat_repository.clear_thread", _deny)
    resp = client.post(
        "/chat/thread/",
        data='{"action": "clear", "agent": "chatbot", "conversation_id": "conv-deny"}',
        content_type="application/json",
    )
    assert resp.status_code == 403
    assert resp.json()["error"] == "Forbidden."
    assert "Cannot clear" not in resp.content.decode("utf-8")


@pytest.mark.django_db
@pytest.mark.parametrize("bad_timeout", ["nan", "inf", "-1", "0", "9999", True])
def test_p1_5_remotes_operate_rejects_invalid_timeouts(bad_timeout):
    client = APIClient()
    resp = client.post(
        "/v1/remotes/hermes/operate/",
        data={"op": "list", "timeout": bad_timeout},
        format="json",
    )
    assert resp.status_code == 400
    assert "timeout" in resp.json()["error"].lower()


@pytest.mark.django_db
def test_p1_6_replies_and_coordination_return_json_401_and_404():
    anon = Client()
    r1 = anon.get("/chat/replies/?conversation_id=x&agent_id=lead&message_id=m1")
    assert r1.status_code == 401
    assert "application/json" in r1["Content-Type"]

    r2 = anon.get("/chat/coordination/?team=demo&chief=lead&conversation_id=team-demo")
    assert r2.status_code == 401
    assert "application/json" in r2["Content-Type"]

    User = get_user_model()
    user = User.objects.create_user(username="coord_user", password="pw")
    authed = Client()
    authed.force_login(user)

    r3 = authed.get("/chat/coordination/?team=&chief=&conversation_id=bad")
    assert r3.status_code == 404
    assert "application/json" in r3["Content-Type"]


def test_windows_workspace_normalization_and_relative_rejection():
    from swarm.core import chat_store

    normalized = chat_store.normalize_cli_session_workspaces(
        {
            "codex": r"C:\work\proj",
            "opencode": "D:/work/other",
            "omp": "/home/user/proj",
            "grok": r"\\server\share\proj",
            "bad_rel": "relative/path",
            "bad_drive_rel": r"\drive-relative",
        }
    )
    assert normalized == {
        "codex": r"C:\work\proj",
        "opencode": "D:/work/other",
        "omp": "/home/user/proj",
        "grok": r"\\server\share\proj",
    }


def test_threaded_subprocess_communicate_handles_large_io_without_pipe_race():
    import subprocess
    import sys

    from swarm.core.proc import _ThreadedSubprocess

    payload = b"x" * (128 * 1024)
    script = (
        "import sys; "
        "data = sys.stdin.buffer.read(); "
        "sys.stdout.buffer.write(b'OUT:' + data); sys.stdout.buffer.flush(); "
        "sys.stderr.buffer.write(b'ERR:' + data); sys.stderr.buffer.flush()"
    )

    async def _run():
        loop = asyncio.get_running_loop()
        proc = _ThreadedSubprocess(
            [sys.executable, "-c", script],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            limit=65536,
            loop=loop,
        )
        out, err = await asyncio.wait_for(proc.communicate(input=payload), timeout=30)
        return out, err, proc.returncode

    out, err, rc = asyncio.run(_run())
    assert rc == 0
    assert out == b"OUT:" + payload
    assert err == b"ERR:" + payload


def test_threaded_subprocess_streams_small_interactive_line_before_stdin():
    import subprocess
    import sys

    from swarm.core.proc import _ThreadedSubprocess

    script = (
        "import sys; "
        "sys.stdout.buffer.write(b'READY\\n'); sys.stdout.buffer.flush(); "
        "line = sys.stdin.buffer.readline(); "
        "sys.stdout.buffer.write(b'ECHO:' + line); sys.stdout.buffer.flush()"
    )

    async def _run():
        loop = asyncio.get_running_loop()
        proc = _ThreadedSubprocess(
            [sys.executable, "-c", script],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            limit=65536,
            loop=loop,
        )
        first = await asyncio.wait_for(proc.stdout.readline(), timeout=5)
        proc.stdin.write(b"PING\n")
        await proc.stdin.drain()
        proc.stdin.close()
        second = await asyncio.wait_for(proc.stdout.readline(), timeout=5)
        await asyncio.wait_for(proc.wait(), timeout=5)
        return first, second, proc.returncode

    first, second, rc = asyncio.run(_run())
    assert first == b"READY\n"
    assert second == b"ECHO:PING\n"
    assert rc == 0

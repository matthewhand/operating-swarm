"""Regression tests for Batch 1 security, runtime, and portability hardening."""

from __future__ import annotations

import asyncio
import io
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import Client, override_settings
from rest_framework.test import APIClient

from swarm.core import (
    cli_driver,
    cli_scaffold,
    credential_probe_policy,
    music_provider,
    proc,
    room_collaboration,
)
from swarm.models import ChatConversation, ConversationSummary
from swarm.tui import session_auth
from swarm.utils import win32_fs


class _FakePipe(io.RawIOBase):
    """Yields *payload* via read1() in 64 KiB slices then EOF."""

    def __init__(self, payload: bytes) -> None:
        self._buf = memoryview(payload)
        self._pos = 0

    def readable(self) -> bool:
        return True

    def read1(self, size: int = -1) -> bytes:
        if self._pos >= len(self._buf):
            return b""
        take = 65536 if size < 0 else min(size, 65536)
        chunk = bytes(self._buf[self._pos : self._pos + take])
        self._pos += len(chunk)
        return chunk


def test_proc_reader_read_all_exceeding_8mib_does_not_deadlock():
    payload = b"A" * (9 * 1024 * 1024)
    pipe = _FakePipe(payload)
    loop = asyncio.new_event_loop()
    try:
        reader = proc._ThreadedStreamReader(pipe, loop, limit=65536)
        result = loop.run_until_complete(asyncio.wait_for(reader.read(-1), timeout=10.0))
        assert len(result) == len(payload)
        assert pipe.closed
    finally:
        loop.close()


def test_proc_reader_readline_exceeding_8mib_does_not_deadlock():
    payload = b"B" * (9 * 1024 * 1024) + b"\n"
    pipe = _FakePipe(payload)
    loop = asyncio.new_event_loop()
    try:
        reader = proc._ThreadedStreamReader(pipe, loop, limit=65536)
        line = loop.run_until_complete(asyncio.wait_for(reader.readline(), timeout=10.0))
        assert len(line) == len(payload)
        assert line.endswith(b"\n")
    finally:
        loop.close()


def test_proc_reader_close_releases_stream():
    class _BlockingPipe:
        def __init__(self) -> None:
            self.closed = False

        def read1(self, _n: int) -> bytes:
            return b""

        def close(self) -> None:
            self.closed = True

    pipe = _BlockingPipe()
    loop = asyncio.new_event_loop()
    try:
        reader = proc._ThreadedStreamReader(pipe, loop, limit=65536)
        reader.close()
        assert pipe.closed
    finally:
        loop.close()


def test_proc_terminate_subprocess_uses_to_thread_and_closes_readers():
    class _DummyReader:
        def __init__(self) -> None:
            self.closed = False

        def close(self) -> None:
            self.closed = True

    class _DummyProc:
        returncode = None
        pid = 42424

        def __init__(self) -> None:
            self.stdout = _DummyReader()
            self.stderr = _DummyReader()

        async def wait(self) -> int:
            return 0

    dummy = _DummyProc()
    calls: list[str] = []

    async def _fake_to_thread(fn, *_args, **_kwargs):
        calls.append(fn.__name__)
        return None

    with (
        patch.object(proc, "group_id", return_value=42424),
        patch.object(proc.asyncio, "to_thread", side_effect=_fake_to_thread),
    ):
        asyncio.run(proc.terminate_subprocess(dummy, grace=0.2))

    assert calls and calls[0] in ("kill_tree", "signal_group")
    assert dummy.stdout.closed and dummy.stderr.closed


def test_win32_fs_containment_is_case_aware_and_strips_prefix():
    assert win32_fs.strip_extended_length_prefix(r"\\?\C:\foo\bar.wav") == r"C:\foo\bar.wav"
    assert win32_fs.strip_extended_length_prefix(r"\\?\UNC\srv\share\a.wav") == r"\\srv\share\a.wav"
    if os.name == "nt":
        assert win32_fs.is_contained_in_dir(r"C:\Music\Out\clip.wav", r"c:\music\out")
        assert not win32_fs.is_contained_in_dir(r"C:\Music\Out\sub\clip.wav", r"C:\Music\Out")
    else:
        assert win32_fs.is_contained_in_dir("/tmp/out/clip.wav", "/tmp/out")
        assert not win32_fs.is_contained_in_dir("/tmp/out/sub/clip.wav", "/tmp/out")


def test_music_provider_rejects_hardlink_and_wraps_oserror(tmp_path: Path):
    wav_name = "hm_abcd1234.wav"
    wav_path = tmp_path / wav_name
    wav_path.write_bytes(b"RIFF" + b"\x00" * 64)
    link_path = tmp_path / "hm_hardlink.wav"
    os.link(wav_path, link_path)
    with pytest.raises(music_provider.MusicJobError, match="hardlink"):
        music_provider._read_bounded_wav(str(tmp_path), wav_name)

    with pytest.raises(music_provider.MusicJobError):
        music_provider._read_bounded_wav(str(tmp_path), "hm_missing1.wav")


def test_session_auth_size_cap_and_metadata_only_privacy(tmp_path: Path):
    big = tmp_path / "large.json"
    session_auth.write_private_file(big, b"x" * (session_auth._MAX_BYTES + 16), exclusive=True)
    with pytest.raises(session_auth.SessionFileError, match="too large"):
        session_auth.read_session_file(big)
    assert session_auth.is_private_to_owner(big) is True


def test_session_auth_overwrite_preserves_owner_only_and_rejects_bad_tokens(tmp_path: Path):
    target = tmp_path / "cred.json"
    target.write_bytes(b"initial")
    if sys.platform != "win32":
        target.chmod(0o644)
    session_auth.write_private_file(target, b'{"ok":true}', exclusive=False)
    assert session_auth.is_private_to_owner(target) is True

    non_ascii = tmp_path / "nonascii.json"
    session_auth.write_private_file(
        non_ascii,
        json.dumps(
            {"origin": "http://127.0.0.1:8000", "cookies": {"sessionid": "caf\u00e9"}}
        ).encode("utf-8"),
        exclusive=True,
    )
    with pytest.raises(session_auth.SessionFileError, match="cannot appear"):
        session_auth.read_session_file(non_ascii)

    cred = session_auth.SessionCredential(
        origin="http://127.0.0.1:8000",
        cookies={"sessionid": "abc"},
    )
    with pytest.raises(session_auth.SessionFileError):
        cred.with_csrf_token("bad;token")


def test_cli_probe_environment_scrubs_server_secrets(monkeypatch):
    monkeypatch.setenv("DJANGO_SECRET_KEY", "secret-django")
    monkeypatch.setenv("SWARM_API_KEY", "secret-swarm")
    monkeypatch.setenv("DATABASE_URL", "postgres://user:pass@host/db")
    monkeypatch.setenv("CUSTOM_PASSWORD", "pw")
    monkeypatch.setenv("CUSTOM_COOKIE", "ck")
    env = cli_driver.cli_probe_environment()
    for leaked in (
        "DJANGO_SECRET_KEY",
        "SWARM_API_KEY",
        "DATABASE_URL",
        "CUSTOM_PASSWORD",
        "CUSTOM_COOKIE",
    ):
        assert leaked not in env


def test_cli_test_binary_refuses_extra_args_and_scaffold_escapes(tmp_path: Path):
    res = cli_driver.test_cli_binary("python -c print(1)", allow_args=False)
    assert res["ok"] is False
    assert "Extra CLI arguments" in res["message"]

    dest = tmp_path / "custom"
    out = cli_scaffold.scaffold_cli_agent_driver(
        name="safe_bot",
        display_name='Bot "injected"\nraise RuntimeError("pwn")',
        default_binary="python3",
        json_path='key"); raise RuntimeError("pwn"); ("',
        output_parse_mode="json",
        destination_dir=str(dest),
        verify_probe=False,
    )
    assert out["ok"] is True
    source = Path(out["file_path"]).read_text(encoding="utf-8")
    compile(source, out["file_path"], "exec")


@pytest.mark.django_db
def test_unsaved_probe_blocks_server_env_exfiltration():
    for env_name in ("DJANGO_SECRET_KEY", "SWARM_API_KEY", "DATABASE_URL"):
        ok, _ = credential_probe_policy.validate_probe_env_name(env_name)
        assert not ok

    api = APIClient()
    with patch("swarm.core.llm_profile_probe.http_json") as mock_http:
        resp = api.post(
            "/v1/llm-profiles/test/",
            {"base_url": "https://example.invalid/v1", "api_key_env": "DJANGO_SECRET_KEY"},
            format="json",
        )
    assert resp.status_code == 400
    assert not mock_http.called

    with patch("swarm.core.remotes.http_json") as mock_remote:
        rresp = api.post(
            "/v1/remotes/test/",
            {"kind": "anythingllm", "base_url": "https://example.invalid", "api_key_env": "SWARM_API_KEY"},
            format="json",
        )
    assert rresp.status_code == 400
    assert not mock_remote.called


@pytest.mark.django_db
def test_chat_persist_idor_blocks_unowned_summary_foreign_patch_and_upload():
    User = get_user_model()
    alice = User.objects.create_user(username="alice_b1", password="pw")
    bob = User.objects.create_user(username="bob_b1", password="pw")

    unowned = ChatConversation.objects.create(
        conversation_id="cid-unowned-b1", agent_id="chatbot", student=None
    )
    summary = ConversationSummary.objects.create(
        conversation=unowned, span={"start": 0, "end": 0}, body="orphan summary"
    )
    alice_conv = ChatConversation.objects.create(
        conversation_id="cid-alice-b1", agent_id="chatbot", student=alice
    )

    c = Client()
    c.force_login(bob)

    toggle = c.post(
        "/chat/summary/toggle-context/",
        data=json.dumps({"summary_id": summary.pk, "include_in_context": False}),
        content_type="application/json",
    )
    assert toggle.status_code == 403

    patch_resp = c.patch(
        f"/chat/thread/?agent=chatbot&conversation_id={alice_conv.conversation_id}",
        data=json.dumps({"index": 0, "content": "hijack"}),
        content_type="application/json",
    )
    assert patch_resp.status_code == 403

    for cid in (alice_conv.conversation_id, unowned.conversation_id):
        upload = c.post(
            "/v1/chat/attachments/",
            {"file": SimpleUploadedFile("note.txt", b"hello", content_type="text/plain"), "conversation_id": cid},
        )
        assert upload.status_code == 403


def test_room_collaboration_rbac_and_revoked_has_more():
    mgr = room_collaboration.RoomCollaborationManager()
    mgr.register_room("room-1", owner_principal="owner")
    inv_op = mgr.create_invitation("room-1", "owner", "op", role="operator")
    mgr.accept_invitation(inv_op.invite_id, "op")
    inv_obs = mgr.create_invitation("room-1", "owner", "obs", role="observer")
    mgr.accept_invitation(inv_obs.invite_id, "obs")

    with pytest.raises(room_collaboration.RoomAuthorizationError):
        mgr.create_invitation("room-1", "op", "evil", role="owner")
    with pytest.raises(room_collaboration.RoomAuthorizationError):
        mgr.append_message_event("room-1", "obs", "nope")
    with pytest.raises(room_collaboration.RoomAuthorizationError):
        mgr.execute_task_control("room-1", "obs", "stop", task_id="t1")

    mgr.revoke_member("room-1", "owner", "op")
    mgr.append_message_event("room-1", "owner", "post-revoke-1")
    mgr.append_message_event("room-1", "owner", "post-revoke-2")
    events, has_more = mgr.get_replay_stream("room-1", "op", after_sequence=0, limit=100)
    assert not any(ev.payload.get("content", "").startswith("post-revoke") for ev in events)
    assert has_more is False
    _, exact_has_more = mgr.get_replay_stream("room-1", "op", after_sequence=0, limit=len(events))
    assert exact_has_more is False

    mgr.execute_task_control("room-1", "owner", "archive")
    with pytest.raises(room_collaboration.RoomConflictError):
        mgr.append_message_event("room-1", "owner", "after-archive")
    with pytest.raises(room_collaboration.RoomConflictError):
        mgr.execute_task_control("room-1", "owner", "stop", task_id="t1")


@pytest.mark.django_db
def test_team_rosters_api_respects_dynamic_enable_api_auth():
    api = APIClient()
    with override_settings(ENABLE_API_AUTH=True):
        denied = api.get("/v1/team-rosters/")
    assert denied.status_code in (401, 403)


def test_spa_multiplex_non_dict_json_and_urlencoded_blueprint():
    from swarm.spa_multiplex import SpaMultiplexConsumer, SpaSession

    mux = SpaMultiplexConsumer({})
    sent: list[dict] = []

    async def _fake_send(text_data: str) -> None:
        sent.append(json.loads(text_data))

    mux.send = _fake_send  # type: ignore[method-assign]
    mux.sessions = {}
    mux._auth_rejected = False
    mux.scope = {}

    asyncio.run(mux.receive(text_data="[]"))
    assert sent[-1]["kind"] == "spa.error"
    asyncio.run(mux.receive(text_data="null"))
    assert sent[-1]["kind"] == "spa.error"

    captured_scope: dict = {}

    class _FakeWorker:
        def __init__(self, _scope) -> None:
            self.scope = {}

        async def connect(self) -> None:
            captured_scope.update(self.scope)

    session = SpaSession(mux, "conv-1", blueprint="a&b=c", extra_query={"session": "s1", "target": "t 2"})
    with patch("swarm.spa_multiplex.DjangoChatConsumer", _FakeWorker):
        asyncio.run(session.ensure_worker())
    qs = captured_scope["query_string"].decode("ascii")
    assert "blueprint=a%26b%3Dc" in qs
    assert "session=s1" in qs
    assert "target=t+2" in qs

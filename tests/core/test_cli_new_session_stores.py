"""Synthetic metadata-only Claude/Gemini/Pi store isolation (#2425).

No real provider files, network, models, or host session content are touched.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from swarm.core.cli_catalog import (
    CLAUDE_PROJECTS_STORE,
    GEMINI_SESSIONS_STORE,
    PI_SESSIONS_STORE,
    list_sessions_store,
    list_sessions_store_dir,
)
from swarm.core.cli_session_stores import (
    canonical_uuid_session_id,
    gemini_project_bucket,
    gemini_session_file_for_project,
    list_claude_sessions,
    list_gemini_sessions,
    list_pi_sessions,
    list_store_sessions,
)

SID_A = "123e4567-e89b-42d3-a456-426614174000"
SID_B = "123e4567-e89b-42d3-a456-426614174001"


def _file(path: Path, data: str = "PRIVATE_PROMPT_SENTINEL") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data, encoding="utf-8")
    return path


def test_native_id_shapes_and_dispatch(tmp_path):
    claude = tmp_path / "claude"
    _file(claude / "-home-test-project" / f"{SID_A}.jsonl")
    _file(claude / "-home-test-project" / "agent-deadbeef.jsonl")
    gemini = tmp_path / "gemini"
    project = tmp_path / "gemini-project"
    project.mkdir()
    bucket = gemini_project_bucket(str(project))
    _file(gemini / bucket / "chats" / "session-2026-foo.jsonl", json.dumps({"sessionId": SID_B, "text": "PRIVATE_PROMPT_SENTINEL"}))
    pi = tmp_path / "pi"
    _file(pi / "--home-test-project--" / f"2026-01-01T12-12-12-123Z_{SID_A}.jsonl", json.dumps({
        "type": "session", "version": 3, "id": SID_A, "cwd": "/home/test/project", "name": "Fixture Pi",
    }) + "\n" + json.dumps({"type": "message", "id": "fixture-line", "parentId": None, "message": {"role": "assistant", "content": "PRIVATE_PROMPT_SENTINEL"}}))
    for kind, root, sid in [
        (CLAUDE_PROJECTS_STORE, claude, SID_A),
        (GEMINI_SESSIONS_STORE, gemini, SID_B),
        (PI_SESSIONS_STORE, pi, SID_A),
    ]:
        kwargs = {"project_cwd": str(project)} if kind == GEMINI_SESSIONS_STORE else {}
        rows = list_store_sessions(kind, root, **kwargs)
        assert [r["id"] for r in rows] == [sid]
        assert rows[0]["source"] == "provider"
        assert rows[0]["title"] == ("Fixture Pi" if kind == PI_SESSIONS_STORE else sid)
        assert rows[0]["snippet"] == ""
        assert rows[0]["updated_at"].endswith("Z")
        assert "PRIVATE_PROMPT_SENTINEL" not in json.dumps(rows)
        titles_off = list_store_sessions(kind, root, with_titles=False, **kwargs)
        if kind == PI_SESSIONS_STORE:
            assert rows[0]["folder"] == "/home/test/project"
            assert [row["id"] for row in titles_off] == [sid]
            assert titles_off[0]["title"] != "Fixture Pi"
        else:
            assert titles_off == rows


def test_malformed_and_nonresumable_files_safely_ignored(tmp_path):
    claude = tmp_path / "claude"
    _file(claude / "proj" / "agent-verysecret.jsonl")
    _file(claude / "proj" / "sk-live-secret.jsonl")
    _file(claude / "proj" / "../../oops.tmp")
    gemini = tmp_path / "gemini"
    gemini_project = tmp_path / "gemini-workspace"
    gemini_project.mkdir()
    native_chats = gemini / gemini_project_bucket(str(gemini_project)) / "chats"
    _file(native_chats / "session-bad.jsonl", "garbage\n{invalid-json}\n")
    _file(native_chats / "session-not-an-id.jsonl", json.dumps({"sessionId": "sk-danger"}))
    _file(native_chats / "session-large.jsonl", "x" * (70 * 1024) + json.dumps({"sessionId": SID_A}))
    pi = tmp_path / "pi"
    _file(pi / "--project--" / "2026-01-01T12-12-12-123Z_sk-secret.jsonl")
    _file(pi / "--project--" / "README.jsonl")
    assert list_claude_sessions(claude) == []
    assert list_gemini_sessions(gemini, project_cwd=str(gemini_project)) == []
    assert list_pi_sessions(pi) == []
    assert canonical_uuid_session_id("../etc/passwd") is None
    assert canonical_uuid_session_id("sk-secret") is None


@pytest.mark.skipif(os.name != "posix", reason="symlink semantics tested on POSIX")
def test_root_ancestor_and_session_symlinks_are_not_traversed(tmp_path):
    root = tmp_path / "real"
    inside = _file(root / "project" / f"{SID_A}.jsonl")
    outside = _file(tmp_path / "outside" / f"{SID_B}.jsonl")
    (tmp_path / "root-link").symlink_to(root, target_is_directory=True)
    (root / "project" / f"{SID_B}.jsonl").symlink_to(outside)
    (root / "linked-project").symlink_to(outside.parent, target_is_directory=True)
    assert list_claude_sessions(tmp_path / "root-link") == []
    assert list_claude_sessions(root) == [{
        "id": SID_A, "title": SID_A, "snippet": "", "updated_at": list_claude_sessions(root)[0]["updated_at"],
        "source": "provider", "folder": "project",
    }]
    assert inside.is_file()
    # A symlink inside the Gemini chats directory must not be opened.
    gemini = tmp_path / "gemini"
    gemini_project = tmp_path / "gemini-workspace"
    gemini_project.mkdir()
    chats = gemini / gemini_project_bucket(str(gemini_project)) / "chats"
    chats.mkdir(parents=True)
    target = _file(tmp_path / "outside-gemini.json", json.dumps({"sessionId": SID_B}))
    (chats / "session-link.json").symlink_to(target)
    # The target is a genuinely valid native session: this would return SID_B
    # unless the symlink guard is exercised in the correct project bucket.
    assert list_gemini_sessions(gemini, project_cwd=str(gemini_project)) == []
    (chats / "session-link.json").unlink()
    sibling = gemini / "native-chats"
    sibling.mkdir()
    _file(sibling / "session-plain.json", json.dumps({"sessionId": SID_A}))
    chats.rmdir()
    chats.symlink_to(sibling, target_is_directory=True)
    assert list_gemini_sessions(gemini, project_cwd=str(gemini_project)) == []


def test_missing_root_and_noncanonical_ids_are_not_invented(tmp_path):
    for func in (list_claude_sessions, list_gemini_sessions, list_pi_sessions):
        assert func(None) == []
        assert func(tmp_path / "absent") == []
    assert canonical_uuid_session_id("deadbeef") is None
    assert canonical_uuid_session_id(SID_A) == SID_A


def test_newest_first_and_bounded_rows(tmp_path):
    root = tmp_path / "claude" / "proj"
    a = _file(root / f"{SID_A}.jsonl")
    b = _file(root / f"{SID_B}.jsonl")
    os.utime(a, (1500000000, 1500000000))
    os.utime(b, (1600000000, 1600000000))
    assert [r["id"] for r in list_claude_sessions(tmp_path / "claude")] == [SID_B, SID_A]
    # Every file is synthetically named; do not enumerate any real provider home.
    for i in range(510):
        _file(root / f"11111111-2222-4333-8444-{i:012x}.jsonl", "")
    rows = list_claude_sessions(tmp_path / "claude")
    assert len(rows) <= 500
    assert all(r["snippet"] == "" for r in rows)


def test_config_store_override_and_env_roots(tmp_path, monkeypatch):
    for name, kind, env in (
        ("claude", CLAUDE_PROJECTS_STORE, "SWARM_CLAUDE_PROJECTS_DIR"),
        ("gemini", GEMINI_SESSIONS_STORE, "SWARM_GEMINI_SESSIONS_DIR"),
        ("pi", PI_SESSIONS_STORE, "SWARM_PI_SESSIONS_DIR"),
    ):
        path = tmp_path / name
        monkeypatch.setenv(env, str(path))
        assert list_sessions_store(name) == kind
        assert list_sessions_store_dir(name) == str(path)
        disabled = {"cli_agents": {name: {"list_store": ""}}}
        assert list_sessions_store(name, disabled) is None


def test_non_catalog_alias_to_host_store_still_needs_operator_auth():
    from swarm.views.cli_sessions_api import _lists_host_store

    assert _lists_host_store("kilocode") is False
    assert _lists_host_store("kilocode", {"cli_agents": {"kilocode": {"list_store": CLAUDE_PROJECTS_STORE}}}) is True


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="POSIX FIFOs only")
def test_gemini_file_reader_never_blocks_on_fifo(tmp_path):
    from swarm.core.cli_session_stores import _store_file_id

    fifo = tmp_path / "session-raced.jsonl"
    os.mkfifo(fifo)
    # A fifo swapped into a regular-file path between scandir and open must
    # fail immediately, not block a picker request waiting for a writer.
    assert _store_file_id(fifo) is None


def test_invalid_mtime_does_not_escape_metadata_parser():
    from swarm.core.cli_session_stores import _store_row

    assert _store_row(SID_A, float("nan")) is None
    assert _store_row(SID_A, float("inf")) is None


def test_custom_alias_to_host_store_denied_via_http_when_no_auth(monkeypatch, settings, tmp_path):
    from rest_framework.test import APIClient

    import swarm.views.cli_sessions_api as endpoint

    settings.ENABLE_API_AUTH = False
    monkeypatch.setattr(
        endpoint,
        "_swarm_config",
        lambda: {
            "cli_agents": {
                "kilocode": {
                    "list_store": CLAUDE_PROJECTS_STORE,
                    "list_store_dir": str(tmp_path),
                }
            }
        },
    )
    response = APIClient().get("/v1/cli-sessions/?agent=cli_agent&cli=kilocode")
    assert response.status_code == 403
    assert "sessions\":" not in response.content.decode()


def _gemini_fixture(tmp_path, sid=SID_A, *, large=False):
    project = tmp_path / 'workspace'
    project.mkdir()
    root = tmp_path / 'provider-store'
    bucket = gemini_project_bucket(str(project))
    payload = {'sessionId': sid, 'projectHash': bucket, 'kind': 'main',
               'messages': [{'type': 'user', 'content': 'SYNTHETIC_SECRET_SENTINEL'}]}
    if large:
        payload['messages'][0]['content'] += 'A' * (80 * 1024)
    session = _file(root / bucket / 'chats' / 'session-2026-10-16T00-00-12345678.json',
                    json.dumps(payload, indent=2))
    return project, root, session


def test_gemini_native_pretty_json_and_bounded_large_file(tmp_path):
    project, root, session = _gemini_fixture(tmp_path)
    rows = list_gemini_sessions(root, project_cwd=str(project))
    assert [r['id'] for r in rows] == [SID_A]
    assert rows[0]['folder'] == str(project)
    assert rows[0]['title'] == SID_A
    assert 'SYNTHETIC_SECRET_SENTINEL' not in json.dumps(rows)
    assert gemini_session_file_for_project(root, str(project), SID_A) == session
    session.write_text(json.dumps({
        'sessionId': SID_A, 'kind': 'main',
        'messages': [{'content': 'P' * (80 * 1024)}],
    }, indent=2), encoding='utf-8')
    assert [r['id'] for r in list_gemini_sessions(root, project_cwd=str(project))] == [SID_A]


def test_gemini_cross_project_isolation_and_missing_workspace(tmp_path):
    project, root, _ = _gemini_fixture(tmp_path)
    other = tmp_path / 'other'
    other.mkdir()
    other_bucket = gemini_project_bucket(str(other))
    _file(root / other_bucket / 'chats' / 'session-2026-foreign.json',
          json.dumps({'sessionId': SID_B, 'messages': []}, indent=2))
    assert list_gemini_sessions(root) == []
    assert [r['id'] for r in list_gemini_sessions(root, project_cwd=str(project))] == [SID_A]
    assert [r['id'] for r in list_gemini_sessions(root, project_cwd=str(other))] == [SID_B]
    assert gemini_session_file_for_project(root, str(project), SID_B) is None
    assert gemini_session_file_for_project(root, str(other), SID_A) is None
    assert list_gemini_sessions(root, project_cwd=str(tmp_path/'missing')) == []


def test_gemini_malformed_and_nested_spoof_are_rejected(tmp_path):
    project, root, session = _gemini_fixture(tmp_path)
    for payload in (
        '{"sessionId": "' + SID_A + '",',
        json.dumps({'metadata': {'sessionId': SID_A}, 'messages': []}, indent=2),
        json.dumps({'sessionId': 'sk-danger', 'messages': []}, indent=2),
        json.dumps({'sessionId': 5, 'messages': []}, indent=2),
    ):
        session.write_text(payload, encoding='utf-8')
        assert list_gemini_sessions(root, project_cwd=str(project)) == []


def test_gemini_picker_never_readds_foreign_project_from_swarm_recents(tmp_path, monkeypatch):
    from swarm.core.cli_session_select import list_cli_sessions, remember_recent_session

    project, root, _session = _gemini_fixture(tmp_path)
    monkeypatch.setenv('SWARM_GEMINI_SESSIONS_DIR', str(root))
    for sid in (SID_A, SID_B):
        remember_recent_session('synthetic-operator', 'cli_agent', 'gemini', sid,
                                base_dir=tmp_path, title='synthetic touch')
    result = list_cli_sessions(
        'synthetic-operator', 'cli_agent', 'gemini',
        base_dir=tmp_path, folder=str(project),
    )
    assert [row['id'] for row in result['sessions']] == [SID_A]
    assert [row['id'] for row in result['recent']] == [SID_A]
    assert 'SYNTHETIC_SECRET_SENTINEL' not in json.dumps(result)


def test_gemini_rejects_truncated_oversized_duplicate_and_foreign_hash(tmp_path):
    from swarm.core.cli_session_stores import _GEMINI_MAX_RECORD_BYTES

    project, root, session = _gemini_fixture(tmp_path)
    bucket = gemini_project_bucket(str(project))
    # A valid header cannot prove that a truncated, structurally-invalid native
    # recording is resumable (the previous implementation accepted this).
    session.write_text('{"sessionId":"' + SID_A + '", "messages": [ ' +
                       '"large"' * 20000, encoding='utf-8')
    assert list_gemini_sessions(root, project_cwd=str(project)) == []
    duplicate = '{"sessionId":"' + SID_A + '", "sessionId":"' + SID_B + '", "messages":[]}'
    session.write_text(duplicate, encoding='utf-8')
    assert list_gemini_sessions(root, project_cwd=str(project)) == []
    foreign = json.dumps({'sessionId': SID_A, 'projectHash': 'f' * 64, 'messages': []}, indent=2)
    session.write_text(foreign, encoding='utf-8')
    assert list_gemini_sessions(root, project_cwd=str(project)) == []
    valid = json.dumps({'sessionId': SID_A, 'projectHash': bucket, 'messages': []}, indent=2)
    session.write_text(valid, encoding='utf-8')
    assert [r['id'] for r in list_gemini_sessions(root, project_cwd=str(project))] == [SID_A]
    oversized = json.dumps({'sessionId': SID_A, 'projectHash': bucket,
                            'messages': ['Z' * _GEMINI_MAX_RECORD_BYTES]})
    session.write_text(oversized, encoding='utf-8')
    assert list_gemini_sessions(root, project_cwd=str(project)) == []
    assert gemini_session_file_for_project(root, str(project), SID_A) is None



def test_gemini_valid_history_over_two_mib_remains_resumable(tmp_path):
    """Read the whole native record, not a plausible header; 8 MiB remains bounded."""
    from swarm.core.cli_session_stores import _GEMINI_MAX_RECORD_BYTES

    project, root, session = _gemini_fixture(tmp_path)
    bucket = gemini_project_bucket(str(project))
    content = 'G' * (2 * 1024 * 1024 + 1024)
    session.write_text(json.dumps({
        'sessionId': SID_A, 'projectHash': bucket, 'messages': [{'content': content}],
    }), encoding='utf-8')
    assert 2 * 1024 * 1024 < session.stat().st_size < _GEMINI_MAX_RECORD_BYTES
    assert [r['id'] for r in list_gemini_sessions(root, project_cwd=str(project))] == [SID_A]
    assert gemini_session_file_for_project(root, str(project), SID_A) == session

    # A valid-looking header cannot mask an invalid trailing byte.
    with session.open('a', encoding='utf-8') as handle:
        handle.write('{')
    assert list_gemini_sessions(root, project_cwd=str(project)) == []
    assert gemini_session_file_for_project(root, str(project), SID_A) is None

    # Explicit limit remains fail-closed even with a canonical header.
    session.write_text(json.dumps({
        'sessionId': SID_A, 'projectHash': bucket,
        'messages': [{'content': 'H' * _GEMINI_MAX_RECORD_BYTES}],
    }), encoding='utf-8')
    assert session.stat().st_size > _GEMINI_MAX_RECORD_BYTES
    assert list_gemini_sessions(root, project_cwd=str(project)) == []
    assert gemini_session_file_for_project(root, str(project), SID_A) is None


def test_gemini_oversized_files_do_not_starve_smaller_valid_records(tmp_path, monkeypatch):
    """Skipped records must not use up the aggregate byte-read allowance."""
    import swarm.core.cli_session_stores as stores

    project, root, valid = _gemini_fixture(tmp_path)
    oversized = []
    for idx in range(4):
        path = valid.parent / f'session-oversized-{idx}.json'
        # Sparse files: only metadata is written, no 32 MiB allocations or reads.
        with path.open('wb') as handle:
            handle.truncate(stores._GEMINI_MAX_RECORD_BYTES + 1)
        oversized.append((path, 1.0))
    # Pin adversarial iteration order, independent of filesystem order.
    monkeypatch.setattr(stores, '_store_files', lambda _root, _deadline: [
        *oversized, (valid, 2.0),
    ])
    assert [r['id'] for r in list_gemini_sessions(root, project_cwd=str(project))] == [SID_A]
    assert gemini_session_file_for_project(root, str(project), SID_A) == valid

def test_gemini_complete_jsonl_and_invalid_second_row_are_not_confused(tmp_path):
    project, root, session = _gemini_fixture(tmp_path)
    one = json.dumps({'sessionId': SID_A, 'messages': []})
    session.write_text(one + '\n' + one + '\n', encoding='utf-8')
    assert [r['id'] for r in list_gemini_sessions(root, project_cwd=str(project))] == [SID_A]
    session.write_text(one + '\n{broken-json}\n', encoding='utf-8')
    assert list_gemini_sessions(root, project_cwd=str(project)) == []
    session.write_text(one + '\n' + json.dumps({'sessionId': SID_B}), encoding='utf-8')
    assert list_gemini_sessions(root, project_cwd=str(project)) == []

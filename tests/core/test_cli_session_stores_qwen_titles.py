"""qwen store listing: titles are an opt-in cost, not a per-entry one.

The rail's activity column reads one field off every listed row — the mtime.
Building a title for each of thousands of session files to serve that cost one
``open`` + 40 line reads + 40 ``json.loads`` per directory entry, on a mount
that fires once per CLI rail row. ``list_qwen_sessions`` therefore takes
``with_titles``: ``False`` returns the session id as the title — which is what
the sibling agy and omp listers already return — and skips the file read
entirely. The flag defaults to on, so the session picker keeps its prompts.
"""

from __future__ import annotations

import json
import os
from datetime import UTC, datetime
from pathlib import Path

import pytest
from rest_framework.test import APIClient

from swarm.core import cli_session_stores
from swarm.core.cli_catalog import (
    AGY_CONVERSATIONS_STORE,
    OMP_SESSIONS_STORE,
    QWEN_SESSIONS_STORE,
)
from swarm.core.cli_session_stores import (
    list_agy_conversations,
    list_omp_sessions,
    list_qwen_sessions,
    list_store_sessions,
)

# 40 is the reader's own scan bound, so a fixture that spends it entirely on
# tool events is what a real agentic session looks like.
TOOL_LINES_BEFORE_PROMPT = 39


def _tool_line(index: int) -> dict:
    return {
        "type": "assistant",
        "sessionId": "x",
        "message": {"role": "model", "parts": [{"text": f"tool chatter {index}"}]},
    }


def _user_line(sid: str, prompt: str) -> dict:
    return {
        "type": "user",
        "sessionId": sid,
        "cwd": "/home/x/project",
        "message": {"role": "user", "parts": [{"text": prompt}]},
    }


def _write_qwen_session(
    root: Path,
    project: str,
    sid: str,
    prompt: str = "fix the login bug",
    tool_lines: int = TOOL_LINES_BEFORE_PROMPT,
) -> Path:
    chats = root / project / "chats"
    chats.mkdir(parents=True, exist_ok=True)
    lines = [_tool_line(i) for i in range(tool_lines)]
    lines.append(_user_line(sid, prompt))
    lines.append(_tool_line(999))
    path = chats / f"{sid}.jsonl"
    path.write_text("\n".join(json.dumps(e) for e in lines) + "\n", encoding="utf-8")
    return path


def _seed(root: Path, count: int) -> dict[str, dict]:
    """``{sid: {"path": Path, "project": str, "mtime": float}}``, newest last."""
    seeded: dict[str, dict] = {}
    for index in range(count):
        sid = f"{index:08x}-1111-4222-8333-444444444444"
        project = f"-p{index}"
        path = _write_qwen_session(root, project, sid, prompt=f"prompt {index}")
        mtime = 1_700_000_000 + index
        os.utime(path, (mtime, mtime))
        seeded[sid] = {"path": path, "project": project, "mtime": mtime}
    return seeded


def _iso(mtime: float) -> str:
    return datetime.fromtimestamp(mtime, tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


@pytest.fixture
def counting_titles(monkeypatch):
    """Count title reads instead of doing them (so the count is the assertion)."""
    calls: list[Path] = []
    real = cli_session_stores._qwen_first_user_text

    def stub(path):
        calls.append(Path(path))
        return real(path)

    monkeypatch.setattr(cli_session_stores, "_qwen_first_user_text", stub)
    return calls


def test_mtime_only_listing_never_opens_a_session_file(tmp_path, counting_titles):
    """The N+1 assertion: 60 files, zero file reads, mtimes still exact."""
    seeded = _seed(tmp_path, 60)

    rows = list_qwen_sessions(tmp_path, with_titles=False)

    assert counting_titles == []
    assert {row["id"] for row in rows} == set(seeded)
    for row in rows:
        entry = seeded[row["id"]]
        assert row["updated_at"] == _iso(entry["mtime"])
        assert row["source"] == "provider"
        assert row["snippet"] == ""
        assert row["folder"] == entry["project"]


def test_mtime_only_listing_falls_back_to_the_session_id_as_title(
    tmp_path, counting_titles
):
    """Same shape as the agy and omp listers, which never open a file either."""
    sid = "db59c49d-827d-4785-a168-35e7b7b427e0"
    _write_qwen_session(tmp_path, "-home-x-my-proj", sid, prompt="is it up?")

    rows = list_qwen_sessions(tmp_path, with_titles=False)

    assert len(rows) == 1
    assert rows[0]["id"] == sid
    assert rows[0]["title"] == sid
    assert counting_titles == []


def test_titles_default_to_on_and_the_prompt_still_wins(tmp_path, counting_titles):
    """The picker must keep its prompts — a fix that guts them is not a fix."""
    sid = "db59c49d-827d-4785-a168-35e7b7b427e0"
    _write_qwen_session(tmp_path, "-home-x-my-proj", sid, prompt="is open-swarm up?")

    rows = list_qwen_sessions(tmp_path)

    assert len(counting_titles) == 1
    assert rows[0]["title"] == "is open-swarm up?"


def test_bounded_scan_still_finds_a_prompt_on_the_last_scanned_line(tmp_path):
    """Non-regression guard: the reader's 40-line window is unchanged.

    A fix that *narrows* the scan instead of *skipping* it loses this prompt.
    """
    sid = "11111111-2222-4333-8444-555555555555"
    path = _write_qwen_session(
        tmp_path, "-p", sid, prompt="the prompt on the fortieth line"
    )
    body = path.read_text(encoding="utf-8").splitlines()
    assert len(body) == TOOL_LINES_BEFORE_PROMPT + 2
    assert json.loads(body[TOOL_LINES_BEFORE_PROMPT])["type"] == "user"

    rows = list_qwen_sessions(tmp_path)

    assert rows[0]["title"] == "the prompt on the fortieth line"


def test_row_set_is_identical_with_and_without_titles(tmp_path, counting_titles):
    """No data loss: the flag changes a field, never which rows come back."""
    _seed(tmp_path, 12)

    with_titles = list_qwen_sessions(tmp_path, with_titles=True)
    without_titles = list_qwen_sessions(tmp_path, with_titles=False)

    assert [row["id"] for row in with_titles] == [row["id"] for row in without_titles]
    assert [row["updated_at"] for row in with_titles] == [
        row["updated_at"] for row in without_titles
    ]
    assert [row["folder"] for row in with_titles] == [
        row["folder"] for row in without_titles
    ]


def test_dispatch_forwards_the_flag_to_the_qwen_lister(tmp_path, monkeypatch):
    """``list_store_sessions`` must reach the qwen lister with the flag intact."""
    seen: list[bool] = []

    def spy(store_dir, *, with_titles=True):
        seen.append(with_titles)
        return []

    monkeypatch.setattr(cli_session_stores, "list_qwen_sessions", spy)

    list_store_sessions(QWEN_SESSIONS_STORE, tmp_path, with_titles=False)
    list_store_sessions(QWEN_SESSIONS_STORE, tmp_path)
    list_store_sessions(QWEN_SESSIONS_STORE, tmp_path, with_titles=True)

    assert seen == [False, True, True]


def test_sibling_listers_preserve_metadata_with_titles_disabled(tmp_path):
    """AGY omits unusable titles in the picker and keeps IDs for activity."""
    (tmp_path / "a960100c-b1a8-4520-8cfb-fafea20cf206.db").write_bytes(b"x")
    omp_dir = tmp_path / "omp" / "enc"
    omp_dir.mkdir(parents=True)
    (omp_dir / "2026-01-01T00-00-00_01a0b694-440e-740c-aa3a-cfa4e89c4847.jsonl").write_text(
        "{}\n", encoding="utf-8"
    )

    activity = list_agy_conversations(tmp_path, with_titles=False)
    assert activity[0]["title"] == activity[0]["id"]
    assert list_agy_conversations(tmp_path) == [dict(activity[0], title="")]
    assert list_omp_sessions(tmp_path, with_titles=False) == list_omp_sessions(tmp_path)
    assert list_store_sessions(AGY_CONVERSATIONS_STORE, tmp_path, with_titles=False) == activity
    assert list_store_sessions(OMP_SESSIONS_STORE, tmp_path, with_titles=False) == (
        list_store_sessions(OMP_SESSIONS_STORE, tmp_path)
    )


def test_latest_session_id_lookup_does_not_build_titles(tmp_path, monkeypatch):
    """The newest-id stamp after a turn wants an id, never a prompt."""
    _seed(tmp_path, 3)

    seen: list[bool] = []
    real = cli_session_stores.list_qwen_sessions

    def spy(store_dir, *, with_titles=True):
        seen.append(with_titles)
        return real(store_dir, with_titles=with_titles)

    monkeypatch.setattr(cli_session_stores, "list_qwen_sessions", spy)

    newest = cli_session_stores.latest_session_id_from_store("qwen", str(tmp_path))

    assert newest == "00000002-1111-4222-8333-444444444444"
    assert seen == [False]


@pytest.mark.django_db
def test_endpoint_threads_titles_off_but_defaults_on(tmp_path, monkeypatch, settings):
    """``?titles=0`` reaches the lister; omitting it leaves the picker alone."""
    from swarm.core import cli_session_select
    from swarm.core import cli_catalog

    sid = "db59c49d-827d-4785-a168-35e7b7b427e0"
    _write_qwen_session(tmp_path, "-p", sid, prompt="hello there")
    monkeypatch.setattr(cli_catalog, "list_sessions_argv", lambda *a, **k: None)
    monkeypatch.setattr(
        cli_catalog, "list_sessions_store", lambda *a, **k: QWEN_SESSIONS_STORE
    )
    monkeypatch.setattr(
        cli_catalog, "list_sessions_store_dir", lambda *a, **k: str(tmp_path)
    )

    seen: list[bool] = []
    real = cli_session_select.list_provider_sessions

    def spy(*args, **kwargs):
        seen.append(kwargs.get("with_titles", True))
        return real(*args, **kwargs)

    monkeypatch.setattr(cli_session_select, "list_provider_sessions", spy)

    # Host-global Qwen history is now operator-only. Explicit fixture store
    # exercises the legacy metadata walker, never the operator's native home.
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEYS = []
    monkeypatch.setattr("swarm.auth.configured_token_principals", lambda: frozenset())
    monkeypatch.setenv("SWARM_QWEN_PROJECTS_DIR", str(tmp_path))
    from django.contrib.auth import get_user_model
    user = get_user_model().objects.create_user("qwen-test-operator", is_staff=True)
    http = APIClient()
    http.force_authenticate(user=user)
    body = http.get("/v1/cli-sessions/?agent=cli_agent&cli=qwen").json()
    assert seen == [True]
    assert body["sessions"][0]["title"] == "hello there"
    assert body["sessions"][0]["updated_at"].endswith("Z")

    body = http.get("/v1/cli-sessions/?agent=cli_agent&cli=qwen&titles=0").json()
    assert seen[-1] is False
    assert body["sessions"][0]["id"] == sid
    assert body["sessions"][0]["title"] == sid
    assert body["sessions"][0]["updated_at"].endswith("Z")

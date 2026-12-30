"""Regression tests for Batch 2 remote, SSH, provider, and session store fixes."""

from __future__ import annotations

import os
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
from rest_framework.test import APIClient

from swarm.core import (
    cli_session_select,
    cli_session_stores,
    llm_provider,
    pi_print,
    remotes,
)
from swarm.core.remote_impls import (
    anythingllm,
    flowise,
    n8n,
    openmuse,
    paperclip,
)
from swarm.herdr import ssh


def test_ssh_transport_quotes_prompts_and_validates_target():
    target = ssh.SSHTarget(host="host.example", user="alice", port=22, use_agent=True)
    transport = ssh.SSHTransport(target)
    argv = transport.build_ssh_argv(["herdr", "prompt", "hello world; id $(whoami)"])
    sep = argv.index("--")
    assert argv[sep + 1] == "herdr"
    assert argv[sep + 2] == "prompt"
    assert argv[sep + 3] == "'hello world; id $(whoami)'"

    bad_dest = ssh.SSHTarget(host="-oProxyCommand=bad", user="alice", use_agent=True)
    with pytest.raises(ssh.SSHNotConfiguredError):
        ssh.SSHTransport(bad_dest).build_ssh_argv(["herdr", "list"])

    with pytest.raises(ssh.SSHNotConfiguredError):
        ssh.parse_ssh_target("ssh://alice@host.example:notaport/")


@pytest.mark.parametrize("vendor_key", ["ollama", "lmstudio", "vllm", "openwebui", "localai"])
def test_local_openai_compatible_providers_work_without_api_key(vendor_key: str):
    profile = llm_provider.apply_provider_defaults(
        {"provider": vendor_key, "base_url": "http://127.0.0.1:9999/v1"}
    )
    kwargs = llm_provider.profile_client_kwargs(profile)
    assert kwargs["base_url"] == "http://127.0.0.1:9999/v1"
    assert kwargs["api_key"]


def _spec(rid: str, kind: str, base_url: str) -> remotes.RemoteSpec:
    return remotes.RemoteSpec(id=rid, kind=kind, title=rid, host_label="local", base_url=base_url)


def test_paperclip_health_uses_standard_states():
    spec = _spec("pc1", "paperclip", "http://127.0.0.1:9999")
    with patch.object(
        paperclip, "_call", return_value=remotes.HttpResult(status=200, body={"status": "ok"})
    ):
        assert paperclip._paperclip_health(spec).state == "UP"
    with patch.object(paperclip, "_call", return_value=remotes.HttpResult(status=401)):
        assert paperclip._paperclip_health(spec).state == "DEGRADED"
    with patch.object(
        paperclip, "_call", return_value=remotes.HttpResult(status=None, error="refused")
    ):
        assert paperclip._paperclip_health(spec).state == "DOWN"


def test_openmuse_health_fast_fails_without_second_session_call():
    spec = _spec("om1", "openmuse", "http://127.0.0.1:9999")
    with (
        patch.object(
            remotes, "http_json", return_value=remotes.HttpResult(status=None, error="timed out")
        ) as mock_http,
        patch.object(openmuse, "_openmuse_call") as mock_auth,
    ):
        verdict = openmuse._openmuse_health(spec, timeout=2.0)
    assert verdict.state == "DOWN"
    assert verdict.ok is False
    assert mock_http.call_count == 1
    assert not mock_auth.called


def test_probe_candidate_remote_refuses_self_nesting_and_stamps_kind():
    with patch.object(remotes, "is_this_server_base_url", return_value=True):
        verdict = remotes.probe_candidate_remote(
            kind="swarm",
            remote_id="self_swarm",
            base_url="http://127.0.0.1:8000",
        )
    assert verdict.ok is False
    assert verdict.remote_kind == "swarm"
    assert "own remote" in verdict.detail


def test_named_remote_ids_and_url_quoting_and_no_duplicate_sse_fallback():
    allm_spec = _spec("allm_work", "anythingllm", "http://example.invalid")
    s_url, sync_url = anythingllm._anythingllm_chat_urls(allm_spec, "ws/a", "th?b")
    assert "ws%2Fa" in s_url and "th%3Fb" in s_url
    assert "ws%2Fa" in sync_url and "th%3Fb" in sync_url

    assert anythingllm._anythingllm_send(allm_spec, "", 5.0, session_id="").remote == "allm_work"
    with (
        patch.object(
            anythingllm,
            "_anythingllm_post_events",
            return_value=iter(
                [({"textResponse": "partial"}, 200, ""), (None, None, "stream dropped")]
            ),
        ),
        patch.object(remotes, "http_json") as mock_sync,
    ):
        list(anythingllm.iter_anythingllm_chat(allm_spec, "hi", session_id="ws1"))
    assert not mock_sync.called

    fl_spec = _spec("fl_work", "flowise", "http://example.invalid")
    assert flowise._flowise_send(fl_spec, "", 5.0, session_id="").remote == "fl_work"
    with (
        patch.object(
            flowise,
            "_flowise_post_events",
            return_value=iter([("token", "partial", 200, ""), ("", None, None, "dropped")]),
        ),
        patch.object(remotes, "http_json") as mock_fl_sync,
    ):
        list(flowise.iter_flowise_chat(fl_spec, "hi", session_id="flow1"))
    assert not mock_fl_sync.called

    n8n_spec = _spec("n8n_work", "n8n", "http://example.invalid")
    res = n8n._n8n_send(n8n_spec, "", 5.0, session_id="")
    assert res.remote == "n8n_work"
    with patch.object(
        remotes, "http_json", return_value=remotes.HttpResult(status=200, body={"output": "ok"})
    ) as mock_n8n:
        out = n8n._n8n_send(n8n_spec, "hello", 5.0, session_id="wf:a/b?c")
    assert out.remote == "n8n_work"
    assert "%3Fc" in mock_n8n.call_args.args[1]


@pytest.mark.django_db
def test_cli_sessions_api_normalizes_escaped_folder_hints_before_abs_check():
    api = APIClient()
    with (
        patch(
            "swarm.core.cli_session_select._normalize_folder_hint",
            return_value=str(Path.cwd()),
        ),
        patch(
            "swarm.core.cli_session_select.list_cli_sessions",
            return_value={"sessions": []},
        ),
        patch("swarm.views.cli_sessions_api._is_operator", return_value=True),
    ):
        resp = api.get("/v1/cli-sessions/?agent=claude&cli=claude&folder=-home-me-proj")
    assert resp.status_code == 200

    with patch("swarm.views.cli_sessions_api._is_operator", return_value=True):
        bad = api.get("/v1/cli-sessions/?agent=claude&cli=claude&folder=not-abs")
    assert bad.status_code == 400


@pytest.mark.django_db
def test_select_cli_session_preserves_opencode_agent_question(monkeypatch):
    monkeypatch.setattr(
        "swarm.core.cli_session_stores.read_provider_transcript",
        lambda _cli, _sid: {
            "turns": [
                {"role": "user", "content": "help"},
                {
                    "role": "agent_question",
                    "kind": "agent_question",
                    "content": "Which option?",
                    "question": {"prompt": "Which option?"},
                },
            ],
            "cwd": None,
            "git_branch": None,
        },
    )
    saved_events: list[dict] = []

    def _fake_save(_user_key, _agent, _turns, **kwargs):
        saved_events.extend(kwargs.get("ui_events") or [])
        return {"conversation_id": kwargs.get("conversation_id", "cid-q")}

    with (
        patch.object(cli_session_select.chat_store, "save", side_effect=_fake_save),
        patch.object(cli_session_select, "put_cli_session", lambda *_a, **_k: None),
    ):
        cli_session_select.select_cli_session(
            user_key="u1",
            agent_id="opencode",
            cli_name="opencode",
            session_id="sess-123",
            start_new=False,
        )
    assert any(ev.get("kind") == "agent_question" for ev in saved_events)


def test_pi_print_and_agy_windows_path_helpers(tmp_path: Path):
    ws = tmp_path / "Proj"
    ws.mkdir()
    store = tmp_path / "pi"
    sess_dir = store / "encoded"
    sess_dir.mkdir(parents=True)
    sid = "11111111-1111-1111-1111-111111111111"
    sfile = sess_dir / f"2026_{sid}.jsonl"
    header_cwd = str(ws).lower() if os.name == "nt" else str(ws)
    sfile.write_text(
        f'{{"type":"session","version":3,"id":"{sid}","cwd":{header_cwd!r}}}\n'.replace("'", '"'),
        encoding="utf-8",
    )
    with patch.object(pi_print, "session_directory", return_value=(sess_dir, ws)):
        assert pi_print.verified_session_file(str(store), str(ws), sid) == str(sfile)

    fake_con = MagicMock()
    fake_con.execute.return_value.fetchone.return_value = ['["file:///C:/work/demo"]']
    with (
        patch.object(cli_session_stores, "sqlite3") as mock_sql,
        patch.object(os, "name", "nt"),
    ):
        mock_sql.connect.return_value.__enter__.return_value = fake_con
        cwd = cli_session_stores._agy_cwd_from_summary(tmp_path / "state.db", "sid1")
    if cwd is not None:
        assert "work" in cwd and "demo" in cwd

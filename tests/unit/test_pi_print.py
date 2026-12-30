"""Exact Pi resume never falls back to prefix search or raw JSONL output."""
import json
from uuid import uuid4

import pytest

from swarm.core.pi_print import parse_print, verified_session_file


def test_pi_bound_file(tmp_path):
    sid = str(uuid4())
    workspace = tmp_path / "task"
    workspace.mkdir()
    import re

    directory = tmp_path / ("--" + re.sub(r"[/\\:]", "-", str(workspace).lstrip("/\\")) + "--")
    directory.mkdir()
    path = directory / f"before_{sid}.jsonl"
    header = {"type": "session", "version": 3, "id": sid, "cwd": str(workspace)}
    path.write_text(json.dumps(header))
    assert verified_session_file(str(tmp_path), str(workspace), sid) == str(path)
    with pytest.raises(ValueError):
        verified_session_file(str(tmp_path), str(workspace), sid[:8])
    path.write_text(json.dumps({**header, "cwd": str(tmp_path)}))
    with pytest.raises(ValueError):
        verified_session_file(str(tmp_path), str(workspace), sid)
    (directory / f"after_{sid}.jsonl").write_text(json.dumps(header))
    with pytest.raises(ValueError):
        verified_session_file(str(tmp_path), str(workspace), sid)


def test_pi_print_completed_only():
    sid = str(uuid4())
    session = {"type": "session", "version": 3, "id": sid}
    msg = {"role": "assistant", "content": [
        {"type": "thinking", "thinking": "private"}, {"type": "text", "text": "done"},
    ], "stopReason": "stop"}
    final = {"type": "message_end", "message": msg}
    done = {"type": "agent_end", "messages": [msg]}

    def read(*items):
        return parse_print(chr(10).join(json.dumps(item) for item in items))

    assert read(session, final, done) == ("done", None, sid)
    assert read(session, final, done, {"type": "agent_settled"}) == ("done", None, sid)
    for items in [
        [session, final, {**done, "willRetry": True}, {"type": "agent_settled"}],
        [], [session, final], [session, session, final, done], [session, {"type": "error"}, final, done],
        [session, final, {"type": "agent_end", "messages": []}], [session, final, done, final],
        [session, final, {"type": "agent_end", "messages": [{**msg, "stopReason": "error"}]}],
    ]:
        text, error, actual = read(*items)
        assert not text and error and actual is None


def test_pi_function_tool_rejection_is_actionable_without_reusing_partial_output():
    sid = str(uuid4())
    message = {
        "role": "assistant", "stopReason": "error",
        "errorMessage": "400: Local orchestration supports function tools only. internal request: private",
        "content": [{"type": "text", "text": "partial answer"}],
    }
    events = [
        {"type": "session", "version": 3, "id": sid},
        {"type": "message_end", "message": message},
        {"type": "agent_end", "messages": [message]},
    ]
    text, error, adopted = parse_print(chr(10).join(map(json.dumps, events)))
    assert not text and adopted is None
    assert "function tools" in error
    assert "selected model" in error
    assert "private" not in error



@pytest.mark.django_db
def test_pi_reselect_preserves_each_owned_binding(tmp_path, monkeypatch):
    from django.contrib.auth import get_user_model

    from swarm.core import chat_store
    from swarm.core.cli_session_select import select_cli_session
    from swarm.models import ChatConversation

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    user = get_user_model().objects.create_user(username="selector")
    key = chat_store.user_key_for(user)
    agent = "pi_agent"
    ids = [str(uuid4()), str(uuid4())]
    for i, sid in enumerate(ids):
        cid = f"selected-{i}"
        ChatConversation.objects.create(conversation_id=cid, student=user, agent_id=agent)
        chat_store.save(
            key, agent, [{"role": "user", "content": cid}], conversation_id=cid,
            session_id="" if not i else cid, cli_sessions={"pi": sid},
            cli_session_workspaces={"pi": str(tmp_path)}, active_cli="pi",
        )
    for i in (0, 1, 0):
        result = select_cli_session(
            key, agent, "pi", session_id=ids[i], from_conversation_id=f"selected-{1-i}",
            user=user, validated_workspace=str(tmp_path),
        )
        assert result["conversation_id"] == result["turns"][0]["content"] == f"selected-{i}"
    assert len(chat_store.list_sessions(key, agent)) == 2
    with pytest.raises(ValueError):
        select_cli_session(key, agent, "pi", session_id=ids[0], user=user, validated_workspace="/other")


def test_pinned_pi_busy_session_never_forks_to_a_fresh_process(tmp_path):
    from swarm.core.cli_adapter import CliAdapter, CliAdapterError

    adapter = CliAdapter.from_config("pi", {
        "cmd": ["pi", "-p", "--mode", "json"],
        "parse": "json:pi.final",
        "resume_argv": ["--session", "{session_id}"],
    })
    with pytest.raises(CliAdapterError, match="busy"):
        adapter._build_invocation("turn", str(tmp_path), session_id=str(uuid4()), session_mode="fork")


def test_exact_pi_picker_uses_only_the_selected_folder_and_matching_recents(tmp_path, monkeypatch):
    from swarm.core import cli_session_select as picker

    store = tmp_path / "sessions"
    alpha, beta = tmp_path / "alpha", tmp_path / "beta"
    alpha.mkdir()
    beta.mkdir()
    profile = {"parse": "json:pi.final", "list_store_dir": str(store)}
    config = {"cli_agents": {"pi": profile}}
    recents = []
    import re

    for folder in (alpha, beta):
        sid = str(uuid4())
        encoded = "--" + re.sub(r"[/\\:]", "-", str(folder).lstrip("/\\")) + "--"
        directory = store / encoded
        directory.mkdir(parents=True)
        (directory / f"entry_{sid}.jsonl").write_text(json.dumps(
            {"type": "session", "version": 3, "id": sid, "cwd": str(folder)}
        ))
        recents.append({"id": sid, "source": "swarm"})
    monkeypatch.setattr(picker, "swarm_recent_sessions", lambda *_a, **_kw: recents)
    monkeypatch.setattr(picker, "_resolve_session_cwd", lambda _agent, folder, _principal: folder)

    def read(folder):
        return picker.list_cli_sessions("owner", "seat", "pi", config=config, folder=folder)

    missing = read(None)
    assert not missing["sessions"] and not missing["recent"]
    assert "Folder" in missing["warning"]
    for index, folder in enumerate((alpha, beta)):
        result = read(str(folder))
        assert [item["id"] for item in result["sessions"]] == [recents[index]["id"]]
        assert result["recent"] == [recents[index]]
        assert result["provider_listed_sessions"] == 1
        can_list, rows, warning = picker.list_provider_sessions("pi", config=config, folder=str(folder))
        assert can_list and not warning
        assert [item["id"] for item in rows] == [recents[index]["id"]]
        assert verified_session_file(str(store), str(folder), rows[0]["id"])

    profile["workdir"] = str(alpha)
    assert [row["id"] for row in read(None)["sessions"]] == [recents[0]["id"]]
    profile["parse"] = "text"
    assert len(read(None)["sessions"]) == 2



def test_pi_native_model_error_is_not_a_completed_reply():
    sid = str(uuid4())
    message = {"role": "assistant", "stopReason": "error",
               "errorMessage": "The model produced output that does not match the expected peg-native format",
               "content": [{"type": "thinking", "thinking": "private fixture thought"},
                           {"type": "text", "text": "partial fixture answer"}]}
    rows = [{"type": "session", "version": 3, "id": sid},
            {"type": "message_end", "message": message},
            {"type": "agent_end", "messages": [message]}, {"type": "agent_settled"}]
    text, error, actual = parse_print(chr(10).join(json.dumps(row) for row in rows))
    assert not text and actual is None
    assert "peg-native format" in error
    assert "partial" not in error and "private" not in error
    # Unknown provider errors cannot echo arbitrary private payloads.
    message["errorMessage"] = "private provider payload api_key=fixture-secret"
    text, error, actual = parse_print(chr(10).join(json.dumps(row) for row in rows))
    assert not text and actual is None and "private" not in error and "fixture-secret" not in error


@pytest.mark.asyncio
@pytest.mark.parametrize("prompt_mode", ["stdin", "arg"])
async def test_pi_subprocess_closes_stdin_before_structured_answer(tmp_path, prompt_mode):
    """Pi native print mode awaits EOF even when the prompt is positional."""
    import sys
    from swarm.core.cli_adapter import CliAdapter

    sid = str(uuid4())
    script = tmp_path / "fixture.py"
    script.write_text(
        "import json,sys\n"
        "stdin=sys.stdin.read()  # must finish before emitting any reply\n"
        "prompt=stdin if len(sys.argv)==1 else sys.argv[1]\n"
        "assert stdin == ('EOF canary' if len(sys.argv)==1 else '')\n"
        f"header={{'type':'session','version':3,'id':{sid!r}}}\n"
        "msg={'role':'assistant','stopReason':'stop','content':[{'type':'text','text':prompt}]}\n"
        "for row in (header,{'type':'message_end','message':msg},{'type':'agent_end','messages':[msg]},{'type':'agent_settled'}): print(json.dumps(row))\n"
    )
    cmd = [sys.executable, str(script)] + (["{prompt}"] if prompt_mode == "arg" else [])
    adapter = CliAdapter.from_config("pi", {"cmd": cmd, "prompt_mode": prompt_mode, "parse": "json:pi.final", "timeout": 4})
    chunks = [chunk async for chunk in adapter.stream_run("EOF canary", workdir=str(tmp_path))]
    assert len(chunks) == 1 and chunks[0].final
    result = chunks[0].result
    assert result.ok and result.text == "EOF canary" and result.session_id == sid


@pytest.mark.asyncio
async def test_pi_structured_native_error_never_streams_partial_or_adopts_session(tmp_path):
    import sys
    from swarm.core.cli_adapter import CliAdapter
    sid = str(uuid4())
    msg = {"role": "assistant", "stopReason": "error",
           "errorMessage": "The model produced output that does not match the expected peg-native format",
           "content": [{"type": "thinking", "thinking": "PRIVATE"}, {"type": "text", "text": "PARTIAL"}]}
    rows = [{"type": "session", "version": 3, "id": sid},
            {"type": "message_end", "message": msg},
            {"type": "agent_end", "messages": [msg]}, {"type": "agent_settled"}]
    script = tmp_path / "error.py"
    script.write_text("import json,sys\nsys.stdin.read()\nfor row in " + repr(rows) + ": print(json.dumps(row))\n")
    adapter = CliAdapter.from_config("pi", {"cmd": [sys.executable, str(script)], "prompt_mode": "stdin",
                                           "parse": "json:pi.final", "timeout": 4})
    chunks = [chunk async for chunk in adapter.stream_run("synthetic prompt", workdir=str(tmp_path))]
    assert len(chunks) == 1 and chunks[0].final
    result = chunks[0].result
    assert not result.ok and not result.text and result.session_id is None
    assert result.parse_error and "peg-native format" in result.error
    assert "PRIVATE" not in result.error and "PARTIAL" not in result.error



@pytest.mark.asyncio
@pytest.mark.parametrize(("native_error", "diagnosis"), [
    ("The model produced output that does not match the expected peg-native format", "peg-native format"),
    ("400: Local orchestration supports function tools only", "standard function tools"),
])
async def test_pi_native_failure_is_typed_status_without_cli_fallback(tmp_path, monkeypatch, native_error, diagnosis):
    import sys
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.blueprints.common import cli_fusion_support as support

    sid = str(uuid4())
    msg = {"role": "assistant", "stopReason": "error",
           "errorMessage": native_error,
           "content": [{"type": "text", "text": "PARTIAL"}]}
    rows = [{"type": "session", "version": 3, "id": sid},
            {"type": "message_end", "message": msg},
            {"type": "agent_end", "messages": [msg]}, {"type": "agent_settled"}]
    script = tmp_path / "pi.py"
    script.write_text("import json,sys\nsys.stdin.read()\nfor row in " + repr(rows) + ": print(json.dumps(row))\n")
    marker = tmp_path / "fallback-started"
    fallback = tmp_path / "fallback.py"
    fallback.write_text("from pathlib import Path\nPath(" + repr(str(marker)) + ").touch()\nprint('fallback')\n")
    config = {"cli_agents": {
        "pi": {"cmd": [sys.executable, str(script)], "prompt_mode": "stdin", "parse": "json:pi.final", "timeout": 4, "acp_mode": "raw"},
        "second": {"cmd": [sys.executable, str(fallback)], "prompt_mode": "stdin", "parse": "text", "timeout": 4},
    }}
    monkeypatch.setattr(support, "resolve_failover_chain", lambda *_a, **_k: ["pi", "second"])
    bp = CliAgentBlueprint(blueprint_id="cli_agent", config=config)
    result = [chunk async for chunk in bp._run_cli_turn_in_workdir(
        [{"role": "user", "content": "fixture"}], {"cli": "pi", "acp_mode": "raw"}, "fixture", str(tmp_path)
    )]
    assert not marker.exists()
    assert diagnosis in str(result[-1])
    assert "dispatch_failed" in str(result[-1])
    assert "PARTIAL" not in str(result)

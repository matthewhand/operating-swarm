"""Tests for the chatbot blueprint (minimal single-agent REST template).

Mirrors the async/_collect/final-content style of test_cli_agent.py and
test_cli_fusion.py. The SWARM_TEST_MODE path is exercised directly so these
tests need no live LLM, API key, or network.
"""

from __future__ import annotations

import pytest

from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint


async def _collect(gen):
    return [c async for c in gen]


def _final_content(chunks):
    text = None
    for c in chunks:
        msgs = c.get("messages") if isinstance(c, dict) else None
        if msgs and msgs[0].get("content") is not None:
            text = msgs[0]["content"]
    return text


@pytest.fixture(autouse=True)
def _test_mode(monkeypatch):
    # Deterministic, network-free path for every test in this module.
    monkeypatch.setenv("SWARM_TEST_MODE", "1")
    for name in (
        "LITELLM_MASTER_KEY", "OPENAI_MODEL", "OPENAI_COMPAT_MODEL",
        "OPENAI_COMPAT_API_BASE", "OPENAI_COMPAT_API_KEY",
    ):
        monkeypatch.delenv(name, raising=False)


# --------------------------------------------------------------------------- #
# Metadata / discovery
# --------------------------------------------------------------------------- #

def test_metadata_name_is_chatbot():
    assert ChatbotBlueprint.metadata["name"] == "chatbot"


def test_subclasses_blueprint_base():
    from swarm.core.blueprint_base import BlueprintBase

    assert issubclass(ChatbotBlueprint, BlueprintBase)


# --------------------------------------------------------------------------- #
# run() behaviour
# --------------------------------------------------------------------------- #

async def test_echoes_user_message():
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    chunks = await _collect(bp.run([{"role": "user", "content": "ping"}]))
    assert _final_content(chunks) == "You said: ping"


async def test_last_chunk_marked_final():
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    chunks = await _collect(bp.run([{"role": "user", "content": "hi"}]))
    assert chunks[-1].get("final") is True


async def test_answer_is_nonempty_string():
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    chunks = await _collect(bp.run([{"role": "user", "content": "ping"}]))
    final = _final_content(chunks)
    assert isinstance(final, str) and final.strip()


async def test_empty_messages_gives_greeting():
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    chunks = await _collect(bp.run([]))
    final = _final_content(chunks)
    assert final == "Hello! How can I help you?"


async def test_blank_content_gives_greeting():
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    chunks = await _collect(bp.run([{"role": "user", "content": "   "}]))
    assert _final_content(chunks) == "Hello! How can I help you?"


async def test_uses_latest_turn_in_multiturn():
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    chunks = await _collect(
        bp.run(
            [
                {"role": "user", "content": "first"},
                {"role": "assistant", "content": "ok"},
                {"role": "user", "content": "second"},
            ]
        )
    )
    assert _final_content(chunks) == "You said: second"


async def test_test_mode_echoes_multimodal_text_not_filename_only():
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    chunks = await _collect(
        bp.run(
            [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "what colour is the square"},
                        {
                            "type": "image_url",
                            "image_url": {"url": "data:image/png;base64,abc"},
                        },
                    ],
                }
            ]
        )
    )
    final = _final_content(chunks)
    assert final == "You said: what colour is the square"
    assert "Attached" not in final


async def test_test_mode_echo_keeps_spaces_on_a_stamped_multimodal_turn():
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    chunks = await _collect(
        bp.run(
            [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "  what colour  "},
                        {
                            "type": "image_url",
                            "image_url": {"url": "data:image/png;base64,abc"},
                        },
                    ],
                }
            ]
        )
    )
    assert _final_content(chunks) == "You said:   what colour  "


async def test_does_not_leak_spinner_text():
    # Guards the regression the API smoke matrix protects against.
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    chunks = await _collect(bp.run([{"role": "user", "content": "ping"}]))
    assert not _final_content(chunks).startswith("Generating")


@pytest.mark.parametrize("host_commands", [True, False])
def test_browser_tool_has_its_own_instructions(monkeypatch, host_commands):
    from types import SimpleNamespace
    from swarm.core.sandbox.vm_registry import bind_bot_context, reset_bot_context

    bp = ChatbotBlueprint(blueprint_id="chatbot")
    bp.enable_terminal_commands = host_commands
    monkeypatch.setattr(bp, "_get_model_instance", lambda _: "fixture")
    token = bind_bot_context(owner_key="u", bot_id="chatbot", browser_seat="chatbot",
                             user=SimpleNamespace(pk="owner", is_authenticated=True))
    try:
        agent = bp.create_starting_agent([])
        assert any(t.name == "sandbox_browser_computer_smoke" for t in agent.tools)
        assert "sandbox_browser_computer_smoke" in agent.instructions
        assert "Do not call tools." not in agent.instructions
    finally:
        reset_bot_context(token)


def test_create_starting_agent_uses_resolved_profile(monkeypatch):
    """api_agent maps to chatbot; both must honor default_llm_profile."""
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    bp._resolved_llm_profile = "orchestration"
    seen = {}

    def fake(profile_name):
        seen["profile"] = profile_name
        raise RuntimeError("stop-before-agent")

    monkeypatch.setattr(bp, "_get_model_instance", fake)
    try:
        bp.create_starting_agent([])
    except RuntimeError as exc:
        assert "stop-before-agent" in str(exc)
    assert seen.get("profile") == "orchestration"


def test_get_model_instance_accepts_litellm_provider(monkeypatch):
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    profile = {
        "provider": "litellm",
        "model": "orchestration",
        "base_url": "http://127.0.0.1:8000/v1",
        "api_key": "sk-test",
    }
    monkeypatch.setattr(bp, "get_llm_profile", lambda _name: dict(profile))
    monkeypatch.setattr(
        "swarm.core.config_loader.named_profile_model",
        lambda *_a, **_k: "orchestration",
    )
    captured = {}

    class _Client:
        def __init__(self, **kwargs):
            captured["kwargs"] = kwargs

    class _Model:
        def __init__(self, model, openai_client):
            captured["model"] = model
            captured["client"] = openai_client

    monkeypatch.setattr(
        "swarm.blueprints.chatbot.blueprint_chatbot.AsyncOpenAI",
        _Client,
    )
    monkeypatch.setattr(
        "swarm.blueprints.chatbot.blueprint_chatbot.OpenAIChatCompletionsModel",
        _Model,
    )
    inst = bp._get_model_instance("orchestration")
    assert captured["model"] == "orchestration"
    assert isinstance(inst, _Model)


def test_get_model_instance_accepts_mistral_provider(monkeypatch):
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    profile = {
        "provider": "mistralai",
        "model": "mistral-large-latest",
        # get_llm_profile returns provider defaults already resolved.
        "base_url": "https://api.mistral.ai/v1",
        "api_key": "sk-mistral-test",
    }
    monkeypatch.setattr(bp, "get_llm_profile", lambda _name: dict(profile))
    monkeypatch.setattr(
        "swarm.core.config_loader.named_profile_model",
        lambda *_a, **_k: "mistral-large-latest",
    )
    captured = {}

    class _Client:
        def __init__(self, **kwargs):
            captured["kwargs"] = kwargs

    class _Model:
        def __init__(self, model, openai_client):
            captured["model"] = model
            captured["client"] = openai_client

    monkeypatch.setattr(
        "swarm.blueprints.chatbot.blueprint_chatbot.AsyncOpenAI",
        _Client,
    )
    monkeypatch.setattr(
        "swarm.blueprints.chatbot.blueprint_chatbot.OpenAIChatCompletionsModel",
        _Model,
    )
    inst = bp._get_model_instance("mistral-chat")
    assert captured["model"] == "mistral-large-latest"
    assert captured["kwargs"]["base_url"] == "https://api.mistral.ai/v1"
    assert captured["kwargs"]["api_key"] == "sk-mistral-test"
    assert isinstance(inst, _Model)


def test_mistral_client_rejects_unresolved_key_before_sdk(monkeypatch):
    """Neither gateway env nor SDK OpenAI defaults may replace a missing key."""
    monkeypatch.setenv("LITELLM_BASE_URL", "http://127.0.0.1:4000/v1")
    monkeypatch.setenv("LITELLM_API_KEY", "sk-gateway")
    monkeypatch.setenv("LITELLM_MODEL", "auxiliary")
    monkeypatch.delenv("MISTRAL_API_KEY", raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "other-provider-key")
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    # Class-level caches survive earlier tests that built the same base URL.
    bp._openai_client_cache = {}
    bp._model_instance_cache = {}
    bp._config = {
        "llm": {
            "mistral-chat": {
                "provider": "mistral",
                "model": "mistral-large-latest",
                "api_key": "${MISTRAL_API_KEY}",
            }
        }
    }
    captured = {}

    class _Client:
        def __init__(self, **kwargs):
            captured["kwargs"] = kwargs

    class _Model:
        def __init__(self, model, openai_client):
            captured["model"] = model

    monkeypatch.setattr(
        "swarm.blueprints.chatbot.blueprint_chatbot.AsyncOpenAI",
        _Client,
    )
    monkeypatch.setattr(
        "swarm.blueprints.chatbot.blueprint_chatbot.OpenAIChatCompletionsModel",
        _Model,
    )
    resolved = bp.get_llm_profile("mistral-chat")
    assert resolved["base_url"] == "https://api.mistral.ai/v1"
    assert "api_key" not in resolved
    with pytest.raises(ValueError, match="api_key"):
        bp._get_model_instance("mistral-chat")
    assert captured == {}


def test_get_model_instance_accepts_privategpt_provider():
    from swarm.core.privategpt_client import PrivateGPTMessagesModel

    bp = ChatbotBlueprint(
        blueprint_id="chatbot",
        config={
            "llm": {
                "pgpt": {
                    "provider": "privategpt",
                    "base_url": "http://localhost:8080/v1",
                    "model": "auto",
                    "collection": "operating_swarm",
                }
            }
        },
    )
    inst = bp._get_model_instance("pgpt")
    assert isinstance(inst, PrivateGPTMessagesModel)
    assert inst.model == "auto"
    assert inst.base_url == "http://localhost:8080/v1"
    assert inst.collection == "operating_swarm"
    assert bp._get_model_instance("pgpt") is inst


@pytest.mark.parametrize("failure_kind", ["http", "timeout"])
async def test_transport_failure_is_not_yielded_as_model_text(monkeypatch, failure_kind, caplog):
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    import httpx
    from openai import BadRequestError

    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    bp = ChatbotBlueprint(blueprint_id="chatbot")
    agent = SimpleNamespace(tools=[], mcp_servers=[], instructions="test")
    monkeypatch.setattr(bp, "create_starting_agent", lambda **_: agent)
    monkeypatch.setattr("swarm.core.api_decision_tool.attach_operator_question", lambda _: None)
    monkeypatch.setattr("swarm.core.operator_profile.apply_operator_profile_to_agent", lambda *_: None)
    monkeypatch.setattr("swarm.core.time_awareness.apply_time_awareness_to_agent", lambda *_a, **_k: None)
    monkeypatch.setattr("swarm.core.runtime_instruction.apply_runtime_instruction", lambda *_: None)
    monkeypatch.setattr("swarm.core.durable_turn_memory.attach_memory_to_runner", AsyncMock(return_value="test"))
    failure = (BadRequestError("unsupported request field SECRET_TEST_PROVIDER_BODY", response=httpx.Response(
        400, request=httpx.Request("POST","http://127.0.0.1/v1/chat/completions")), body=None)
        if failure_kind == "http" else asyncio.TimeoutError())
    monkeypatch.setattr("swarm.core.turn_seam.run_with_turn_seam", AsyncMock(side_effect=failure))
    with pytest.raises(type(failure)) as exc:
        await _collect(bp._run_non_interactive("test", messages=[{"role":"user","content":"test"}], stream=True))
    assert exc.value is failure
    assert "SECRET_TEST_PROVIDER_BODY" not in caplog.text
    # A real model may discuss failures; never classify it using string-prefix heuristics.
    text = "An error occurred: the example error describes a successful model explanation."
    monkeypatch.setattr("swarm.core.turn_seam.run_with_turn_seam", AsyncMock(return_value=SimpleNamespace(final_output=text)))
    assert _final_content(await _collect(bp._run_non_interactive("test", messages=[{"role":"user","content":"test"}], stream=True))) == text

@pytest.mark.django_db(transaction=True)
async def test_host_tools_require_exact_owner_seat_and_guarded_scopes(monkeypatch,tmp_path):
    import asyncio
    import json
    from channels.db import database_sync_to_async
    from django.contrib.auth import get_user_model
    from swarm.core.coordination import direct_turn
    from swarm.models import ChatConversation
    from types import SimpleNamespace
    from swarm.core import command_allowlist
    from swarm.core.sandbox.vm_registry import bind_bot_context, reset_bot_context
    from agents import RunContextWrapper
    root=tmp_path/"owned";root.mkdir()
    outside=tmp_path/"outside";outside.mkdir()
    (root/"proof.txt").write_text("SCOPED-READ-OK")
    (outside/"secret.txt").write_text("OUTSIDE_SECRET_MARKER")
    (root/"escape").symlink_to(outside,target_is_directory=True)
    @database_sync_to_async
    def owner():
        user = get_user_model().objects.create_user(username="host-owner", is_staff=True)
        ChatConversation.objects.create(conversation_id="demo", student=user, agent_id="api_agent")
        return user

    user = await owner()
    owner_key = f"u{user.pk}"
    config={"agents":{"api_agent":{"host_tools":{"owner_key":owner_key,"shell":True,
        "filesystem":{"permission":"readwrite","allowed_paths":[str(root)]}}}}}
    # The real API transport resolves api_agent to the Chatbot blueprint.
    bp=ChatbotBlueprint(blueprint_id="chatbot",config=config)
    live_grant = [config]
    monkeypatch.setattr("swarm.core.llm_task_routing.load_swarm_config", lambda: live_grant[0])
    monkeypatch.setattr(bp,"_get_model_instance",lambda _:"fixture")
    policy=command_allowlist.CommandPolicy(allow=("hostname","read_file_tool","list_files_tool","write_file_tool"))
    monkeypatch.setattr(command_allowlist,"load_policy",lambda seat:policy if seat=="api_agent" else command_allowlist.CommandPolicy())
    names={"read_file_tool","write_file_tool","list_files_tool","execute_shell_command_tool"}
    def bind(who=user,seat="api_agent",owner=owner_key):
        return bind_bot_context(owner_key=owner,bot_id=seat,browser_seat=seat,conversation_id="demo",user=who)
    assert names.isdisjoint({t.name for t in bp.create_starting_agent([]).tools})
    ctx=bind()
    live = direct_turn(owner_key, "api_agent", "demo")
    live.__enter__()
    release = asyncio.Event()
    try:
        tools={t.name:t for t in bp.create_starting_agent([]).tools if t.name in names}
        assert tools.keys()==names
        assert all("self" not in t.params_json_schema.get("properties",{}) for t in tools.values())
        async def invoke(name,args):
            return await tools[name].on_invoke_tool(RunContextWrapper(context=None),json.dumps(args))
        assert "SCOPED-READ-OK" in await invoke("read_file_tool",{"file_path":str(root/"proof.txt")})
        assert "proof.txt" in await invoke("list_files_tool",{"directory":str(root)})
        assert "OK" in await invoke("write_file_tool",{"file_path":str(root/"write.txt"),"content":"checked"})
        assert (root/"write.txt").read_text()=="checked"
        for location in (root/"escape"/"secret.txt",root/".."/"outside"/"secret.txt",outside/"secret.txt"):
            assert "DENIED" in await invoke("read_file_tool",{"file_path":str(location)})
        assert "DENIED" in await invoke("execute_shell_command_tool",{"command":"hostname -f"})
        assert "DENIED" in await invoke("execute_shell_command_tool",{"command":"hostname; date"})
        assert "Exit Code: 0" in await invoke("execute_shell_command_tool",{"command":"hostname"})
        def forbidden_read():
            return invoke("read_file_tool", {"file_path": str(root / "proof.txt")})

        live_grant[0] = {}
        assert "DENIED" in await forbidden_read()
        live_grant[0] = config

        next_turn = bind()
        try:
            with direct_turn(owner_key, "api_agent", "demo"):
                assert "DENIED" in await forbidden_read()
        finally:
            reset_bot_context(next_turn)

        async def inherited():
            await release.wait()
            return await forbidden_read()

        inherited_task = asyncio.create_task(inherited())

        # A previously captured SDK tool cannot survive a different turn.
        sibling=bind_bot_context(owner_key=owner_key,bot_id="api_agent",browser_seat="api_agent",conversation_id="sibling",user=user)
        try: assert "DENIED" in await invoke("read_file_tool",{"file_path":str(root/"proof.txt")})
        finally:reset_bot_context(sibling)
        foreign=bind(SimpleNamespace(pk=8,is_authenticated=True,is_staff=True,is_active=True),owner="u8")
        try:
            assert names.isdisjoint({t.name for t in bp.create_starting_agent([]).tools})
            assert "DENIED" in await invoke("read_file_tool",{"file_path":str(root/"proof.txt")})
        finally:reset_bot_context(foreign)
        for who,seat in ((SimpleNamespace(pk=7,is_authenticated=True,is_staff=True,is_active=True,swarm_shared_login=True,get_username=lambda:"preview"),"api_agent"),(user,"other")):
            bad=bind(who,seat)
            try:assert names.isdisjoint({t.name for t in bp.create_starting_agent([]).tools})
            finally:reset_bot_context(bad)
    finally:
        live.__exit__(None, None, None)
        reset_bot_context(ctx)
    release.set()
    assert "DENIED" in await inherited_task


async def test_scoped_host_command_aborts_on_output_limit():
    import sys
    from swarm.core.scoped_host_tools import _run_granted_command

    outcome = await _run_granted_command([sys.executable, "-c", "import sys; sys.stdout.write('x' * 70000)"])
    assert "exceeded its output limit" in outcome
    assert "xxxxx" not in outcome


async def test_scoped_host_command_handles_pipe_failure(monkeypatch):
    import sys
    from swarm.core import scoped_host_tools

    async def pipe_failure(*args, **kwargs):
        raise OSError("isolated simulated pipe failure")

    monkeypatch.setattr(scoped_host_tools, "_bounded_pipe", pipe_failure)
    outcome = await scoped_host_tools._run_granted_command([sys.executable, "-c", "import time; time.sleep(2)"])
    assert outcome == "ERROR: the permitted command did not complete."


@pytest.mark.django_db(transaction=True)
async def test_scoped_text_edit_is_hash_checked_atomic_and_owner_bound(monkeypatch, tmp_path):
    """Actual SDK tools; no shell is granted even though the agent edits a file."""
    import hashlib
    import json
    import os
    import stat
    from types import SimpleNamespace

    from agents import RunContextWrapper
    from channels.db import database_sync_to_async
    from django.contrib.auth import get_user_model
    from swarm.core.coordination import direct_turn
    from swarm.models import ChatConversation
    from swarm.core import command_allowlist
    from swarm.core.sandbox.vm_registry import bind_bot_context, reset_bot_context

    root = tmp_path / "owned"
    root.mkdir()
    target = root / "large.ts"
    original = b"prefix: " + b"x" * 512 + b"\r\nold unique\r\nend"
    target.write_bytes(original)
    target.chmod(0o640)
    outside = tmp_path / "private.txt"
    outside.write_text("PRIVATE")
    (root / ".env").write_text("PRIVATE")
    (root / "link.ts").symlink_to(target)
    os.link(target, root / "hard.ts")
    linked = root / "hard.ts"
    other = root / "ambiguous.txt"
    other.write_text("aaa")
    binary = root / "binary.txt"
    binary.write_bytes(b"\xff\x00")
    @database_sync_to_async
    def create_owner():
        owner = get_user_model().objects.create_user(username="text-edit-owner", is_staff=True)
        ChatConversation.objects.create(conversation_id="edit", student=owner, agent_id="api_agent")
        return owner

    user = await create_owner()
    owner_key = f"u{user.pk}"
    grant = {
        "owner_key": owner_key,
        "filesystem": {
            "permission": "readwrite",
            "allowed_paths": [str(root)],
            "max_read_bytes": 64,
            "max_write_bytes": 64,
            "max_edit_file_bytes": 1024,
        },
    }
    config = {"agents": {"api_agent": {"host_tools": grant}}}
    bp = ChatbotBlueprint(blueprint_id="chatbot", config=config)
    live_config = [config]
    monkeypatch.setattr("swarm.core.llm_task_routing.load_swarm_config", lambda: live_config[0])
    monkeypatch.setattr(bp, "_get_model_instance", lambda _: "fixture")
    inspect_name, replace_name = "inspect_file_for_edit_tool", "replace_file_text_tool"
    policy = command_allowlist.CommandPolicy(allow=(inspect_name, replace_name))
    monkeypatch.setattr(command_allowlist, "load_policy", lambda _: policy)
    def bind(conversation="edit", owner=owner_key, seat="api_agent", who=user):
        return bind_bot_context(owner_key=owner, bot_id=seat, browser_seat=seat, conversation_id=conversation, user=who)
    ctx = bind()
    turn = direct_turn(owner_key, "api_agent", "edit")
    turn.__enter__()
    try:
        tools = {t.name: t for t in bp.create_starting_agent([]).tools}
        assert {inspect_name, replace_name} <= tools.keys()
        assert "execute_shell_command_tool" not in tools
        assert "write_file_tool" not in tools
        async def invoke(name, args):
            return await tools[name].on_invoke_tool(RunContextWrapper(context=None), json.dumps(args))
        async def inspect(path, old):
            return await invoke(inspect_name, {"file_path": str(path), "old_text": old})
        async def replace(path, sha, old, new):
            return await invoke(replace_name, {
                "file_path": str(path), "expected_sha256": sha, "old_text": old, "new_text": new
            })
        digest = hashlib.sha256(original).hexdigest()
        assert "DENIED" in await inspect(target, "old unique")  # hard link, refuse either name
        assert "DENIED" in await replace(linked, digest, "old unique", "new unique")
        linked.unlink()
        for denied in (outside, root / "link.ts", root / ".env", binary):
            assert "DENIED" in await inspect(denied, "old unique")
            assert "DENIED" in await replace(denied, digest, "old unique", "new unique")
        assert outside.read_text() == "PRIVATE"
        assert json.loads(await inspect(other, "aa"))["matches"] == 2  # overlapping matches
        assert "OLD_TEXT_NOT_UNIQUE" in await replace(other, hashlib.sha256(b"aaa").hexdigest(), "aa", "z")
        before = json.loads(await inspect(target, "old unique"))
        assert before["sha256"] == digest and before["matches"] == 1
        assert before["bytes"] == len(original)
        assert "STALE_FILE" in await replace(target, "0" * 64, "old unique", "new unique")
        assert target.read_bytes() == original
        assert "EDIT_TEXT_TOO_LARGE" in await replace(target, digest, "old unique", "z" * 65)
        assert target.read_bytes() == original
        prev_inode = target.stat().st_ino
        receipt = json.loads(await replace(target, digest, "old unique", "new unique"))
        expected = original.replace(b"old unique", b"new unique")
        assert receipt["sha256"] == hashlib.sha256(expected).hexdigest()
        assert receipt["old_sha256"] == digest and receipt["replacements"] == 1
        assert target.read_bytes() == expected
        assert target.stat().st_ino != prev_inode  # atomic inode replacement, not truncate/write
        assert stat.S_IMODE(target.stat().st_mode) == 0o640
        assert not list(root.glob(".oswarm-text-edit-*"))
        assert "STALE_FILE" in await replace(target, digest, "old unique", "new unique")
        sibling = bind(conversation="other")
        try:
            assert "DENIED" in await inspect(target, "new unique")
            assert "DENIED" in await replace(target, receipt["sha256"], "new unique", "evil")
        finally:
            reset_bot_context(sibling)
        foreign = bind(owner="u8", who=SimpleNamespace(pk=8, is_authenticated=True, is_staff=True, is_active=True))
        try:
            assert "DENIED" in await inspect(target, "new unique")
            assert "DENIED" in await replace(target, receipt["sha256"], "new unique", "evil")
        finally:
            reset_bot_context(foreign)
        # A grant revoked after writing the temporary inode must not commit.
        original_sync = os.fsync
        def revoke_during_sync(fd):
            nonlocal policy
            original_sync(fd)
            policy = command_allowlist.CommandPolicy(allow=(inspect_name,))
        monkeypatch.setattr(os, "fsync", revoke_during_sync)
        assert "DENIED" in await replace(target, receipt["sha256"], "new unique", "evil")
        assert target.read_bytes() == expected
        assert not list(root.glob(".oswarm-text-edit-*"))
        monkeypatch.setattr(os, "fsync", original_sync)
        policy = command_allowlist.CommandPolicy(allow=(inspect_name,))
        assert "DENIED" in await replace(target, receipt["sha256"], "new unique", "evil")
        policy = command_allowlist.CommandPolicy(allow=(inspect_name, replace_name))
        live_config[0] = {}
        assert "DENIED" in await replace(target, receipt["sha256"], "new unique", "evil")
        assert target.read_bytes() == expected
        live_config[0] = config
        from swarm.core import coordination
        holder = coordination._direct.get()
        admitted = holder[:]
        synced = False

        def sync_temporary_file(fd):
            nonlocal synced
            original_sync(fd)
            synced = True

        def retire_during_policy_read(_seat):
            if synced:
                holder[:] = [None, None]
            return policy

        monkeypatch.setattr(os, "fsync", sync_temporary_file)
        monkeypatch.setattr(command_allowlist, "load_policy", retire_during_policy_read)
        assert "DENIED" in await replace(target, receipt["sha256"], "new unique", "evil")
        assert target.read_bytes() == expected
        assert not list(root.glob(".oswarm-text-edit-*"))
        monkeypatch.setattr(os, "fsync", original_sync)
        monkeypatch.setattr(command_allowlist, "load_policy", lambda _: policy)
        holder[:] = admitted
        policy = command_allowlist.CommandPolicy(allow=("*",))
        assert {inspect_name, replace_name}.isdisjoint({t.name for t in bp.create_starting_agent([]).tools})
        policy = command_allowlist.CommandPolicy(allow=(inspect_name, replace_name))
        bp.config["agents"]["api_agent"]["host_tools"]["filesystem"]["permission"] = "readonly"
        assert {inspect_name, replace_name}.isdisjoint({t.name for t in bp.create_starting_agent([]).tools})
        assert "DENIED" in await replace(target, receipt["sha256"], "new unique", "evil")
        assert target.read_bytes() == expected
    finally:
        turn.__exit__(None, None, None)
        reset_bot_context(ctx)

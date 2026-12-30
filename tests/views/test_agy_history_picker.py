"""AGY picker restores the exact configured native store, never another provider."""
import sqlite3
from uuid import uuid4
import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient
from swarm.core import chat_store
from swarm.models import ChatConversation
pytestmark = pytest.mark.django_db

@pytest.fixture
def agy(settings, monkeypatch, tmp_path):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_CLI_SESSION_STORE_OPERATOR_ONLY = True
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chat"))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "settings.json"))
    monkeypatch.setenv("SWARM_AGY_CONVERSATIONS_DIR", str(tmp_path / "wrong-store"))
    root = tmp_path / "configured-store"
    root.mkdir()
    config = {"cli_agents": {"agy": {"list_store_dir": str(root)}}}
    monkeypatch.setattr("swarm.views.cli_sessions_api._swarm_config", lambda: config)
    user = get_user_model().objects.create_user("agy-owner", is_staff=True)
    client = APIClient()
    client.force_authenticate(user=user)
    return client, user, root

def seed(root, text):
    sid = str(uuid4())
    text = text.encode()
    payload = b"\x9a\x01" + bytes([len(text) + 2, 18, len(text)]) + text
    with sqlite3.connect(root / f"{sid}.db") as db:
        db.execute("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)")
        db.execute("INSERT INTO steps VALUES(?,?,?)", (1, 14, payload))
    return sid

def select(client, sid, **extra):
    return client.post("/v1/cli-sessions/select/", {
        "agent": "agy_agent", "cli": "agy", "session_id": sid, **extra
    }, format="json")

def test_configured_store_is_selected_and_imported(agy):
    client, user, root = agy
    sid = seed(root, "Exact AGY synthetic history")
    rows = client.get("/v1/cli-sessions/?agent=agy_agent&cli=agy").json()["sessions"]
    assert any(r["id"] == sid for r in rows)
    other = "old-wrong-provider-chat"
    chat_store.save(chat_store.user_key_for(user), "agy_agent",
        [{"role":"user","content":"Unrelated Grok context"}],
        conversation_id=other, session_id=other, cli_sessions={"grok":"other-native"})
    result = select(client, sid, from_conversation_id=other)
    assert result.status_code == 200, result.content
    body = result.json()
    assert body["cli"] == "agy" and body["cli_session_id"] == sid
    assert body["conversation_id"] != other
    assert [r["content"] for r in body["turns"]] == ["Exact AGY synthetic history"]
    cid = body["conversation_id"]
    reopened = select(client, sid, from_conversation_id=other).json()
    assert reopened["conversation_id"] == cid
    assert [r["content"] for r in reopened["turns"]] == ["Exact AGY synthetic history"]
    assert ChatConversation.objects.filter(student=user, agent_id="agy_agent").count() == 2
    old = chat_store.load(chat_store.user_key_for(user), "agy_agent", conversation_id=other)
    assert old["cli_sessions"] == {"grok":"other-native"}
    assert old["messages"][0]["content"] == "Unrelated Grok context"

def test_missing_native_and_wrong_provider_never_create_a_binding(agy):
    client, user, root = agy
    sid = seed(root, "Exact AGY synthetic history")
    assert select(client, str(uuid4())).status_code == 409
    assert select(client, sid, cli="grok").status_code == 409
    assert not ChatConversation.objects.filter(student=user, agent_id="agy_agent").exists()


def test_wrong_provider_dispatch_is_refused_before_any_adapter(agy, monkeypatch):
    import asyncio
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.blueprints.common import cli_fusion_support as support

    _, user, _ = agy
    key = chat_store.user_key_for(user)
    cid = "historical-wrong-provider"
    chat_store.save(key, "agy_agent", [], conversation_id=cid, session_id=cid,
                    cli_sessions={"grok": "other-native"})
    bp = CliAgentBlueprint(blueprint_id="agy_agent")
    monkeypatch.setattr(bp, "_thread_ref", lambda _params: (key, "agy_agent"))
    def forbidden(*args, **kwargs):
        pytest.fail("A mismatched AGY conversation must never reach an adapter.")
    monkeypatch.setattr(support, "build_registry", forbidden)
    async def run(cli):
        return [chunk async for chunk in bp._run_cli_turn_in_workdir(
            [{"role":"user","content":"synthetic"}],
            {"cli": cli, "conversation_id": cid}, "synthetic", None, stream=True)]
    for cli in ("grok", "agy", ""):
        chunks = asyncio.run(run(cli))
        assert "not bound to AGY" in str(chunks[0])


def test_receipt_route_is_exact_and_owner_scoped(agy):
    client, user, root = agy
    sid = seed(root, "Exact AGY test")
    selected = select(client, sid).json()
    cid = selected["conversation_id"]
    path = "/v1/agents/agy_agent/sessions/?agy_route=1&conversation_id=" + cid
    receipt = client.get(path)
    assert receipt.status_code == 200
    assert receipt.json()["conversation_id"] == cid
    assert receipt.json()["agent_id"] == "agy_agent"
    assert receipt.json()["route"] is None
    other = get_user_model().objects.create_user("another-agy-owner", is_staff=True)
    client.force_authenticate(user=other)
    assert client.get(path).status_code == 404

def test_mixed_historical_and_missing_binding_never_dispatch(agy, monkeypatch):
    import asyncio
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.blueprints.common import cli_fusion_support as support
    client, user, root = agy
    key = chat_store.user_key_for(user)
    sid = seed(root, "Exact AGY synthetic history")
    bp = CliAgentBlueprint(blueprint_id="agy_agent")
    monkeypatch.setattr(bp, "_thread_ref", lambda _params: (key, "agy_agent"))
    def forbidden(*args, **kwargs):
        pytest.fail("Invalid historical AGY binding must not reach registry.")
    monkeypatch.setattr(support, "build_registry", forbidden)
    async def run(cid):
        return [chunk async for chunk in bp._run_cli_turn_in_workdir(
            [{"role":"user","content":"old"},{"role":"assistant","content":"old answer"}],
            {"cli":"agy","conversation_id":cid}, "synthetic", None, stream=True)]
    for cid, binding, active in (
        ("missing-record", None, ""),
        ("mixed-record", {"agy":sid,"grok":"groknative"}, "agy"),
        ("blank-record", {}, ""),
        ("missing-native", {"agy":"missing-native-sid"}, "agy"),
    ):
        if binding is not None:
            chat_store.save(key, "agy_agent", [{"role":"assistant","content":"historic"}],
                conversation_id=cid, session_id=cid, cli_sessions=binding, active_cli=active)
        chunks = asyncio.run(run(cid))
        assert "AGY" in str(chunks[0])


def test_verified_binding_receipt_matches_exact_model_store_and_id(agy):
    from swarm.core.agy_native_route import verified_binding
    from swarm.core.cli_session_stores import agy_native_last_model
    client, user, root = agy
    sid = seed(root, "Exact AGY synthetic native model")
    model = b"gemini-4-neon-high"
    # Native gen_metadata path (3,28), corroborated by the authorized actual AGY canary.
    nested = b"\xe2\x01" + bytes([len(model)]) + model
    payload = b"\x1a" + bytes([len(nested)]) + nested
    with sqlite3.connect(root / f"{sid}.db") as db:
        db.execute("CREATE TABLE gen_metadata(idx INTEGER,data BLOB)")
        db.execute("INSERT INTO gen_metadata VALUES(0,?)", (payload,))
    assert agy_native_last_model(root, sid) == model.decode()
    selected = select(client, sid).json()
    cid = selected["conversation_id"]
    receipt = client.get("/v1/agents/agy_agent/sessions/?agy_route=1&conversation_id="+cid).json()
    assert receipt["last_model"] == model.decode()
    key = chat_store.user_key_for(user)
    assert verified_binding(key, "agy_agent", cid, sid, root)
    other = seed(root, "Different valid native session")
    assert not verified_binding(key, "agy_agent", cid, other, root)
    assert not verified_binding(key, "agy_agent", cid, sid, root.parent)
    assert not verified_binding(key, "grok_agent", cid, sid, root)


def test_named_agy_execution_rejects_wrappers_wrong_model_and_store(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from swarm.core.agy_native_route import execution_identity
    monkeypatch.setenv("HOME", str(tmp_path))
    exe = tmp_path / "agy"
    exe.touch()
    store = tmp_path / ".gemini/antigravity-cli/conversations"
    monkeypatch.setattr("swarm.core.cli_catalog.which_cli", lambda name: str(exe))
    def adapter(cmd, env=None):
        return SimpleNamespace(name="agy", config=SimpleNamespace(cmd=cmd, remote=None, env=env or {}))
    direct = adapter(["agy", "--model", "gemini-4-neon-high"])
    assert execution_identity(direct, store, "gemini-4-neon-high")
    assert not execution_identity(direct, store, "gemini-3.8-flash-high")
    assert not execution_identity(direct, store.parent, "gemini-4-neon-high")
    assert not execution_identity(adapter(["env","grok"]), store, None)
    assert not execution_identity(adapter(["agy","--model","x-ai/grok"]), store, None)
    assert not execution_identity(adapter(["agy"], {"HOME":"/unverified"}), store, None)
    assert not execution_identity(adapter(["agy", "--model", "gemini-4-neon-high", "--model=grok"]), store, "gemini-4-neon-high")
    assert not execution_identity(adapter(["agy", "--conversation", "unrelated-native"]), store, None)

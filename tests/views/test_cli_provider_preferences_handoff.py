"""Contract tests for a Preferences handoff. Provider calls are outside this suite."""
from types import SimpleNamespace
from swarm.core.cli_adapter import CliAgentConfig

import pytest
from rest_framework.test import APIClient

from swarm.core import chat_repository, chat_store, cli_session_hop, quick_workspace
from swarm.core.transcript_roles import messages_for_model
from swarm.models import ChatConversation

pytestmark = pytest.mark.django_db

ENDPOINT = "/v1/cli-sessions/hop/"
CID = "isolated-provider-preferences"
AGENT = "cli_agent"


@pytest.fixture
def source(tmp_path, monkeypatch, django_user_model):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_FS_BROWSE_ROOTS", str(tmp_path))
    monkeypatch.setattr(quick_workspace, "provider_workspace", lambda *args: str(tmp_path))
    adapter = SimpleNamespace(config=CliAgentConfig(name="codex", cmd=["codex", "exec", "--json", "--", "{prompt}"]))
    monkeypatch.setattr(cli_session_hop, "preference_destination", lambda *args: (adapter, 3200))
    user = django_user_model.objects.create_user(username="provider-preferences-fixture")
    key = chat_store.user_key_for(user)
    chat_store.save(
        key, AGENT, [
            {"role": "user", "content": "The release exercise is named blue tulip."},
            {"role": "assistant", "content": "Recorded blue tulip.", "cli_provenance": {
                "provider": "agy", "native_session_id": "source-native-id",
            }},
        ],
        conversation_id=CID, active_cli="agy",
        cli_sessions={"agy": "source-native-id", "codex": "prior-target-id"},
        cli_session_workspaces={"agy": str(tmp_path), "codex": str(tmp_path)},
    )
    client = APIClient()
    client.force_authenticate(user)
    return client, user, key


def post(client, **overrides):
    return client.post(ENDPOINT, {
        "agent": AGENT, "conversation_id": CID, "from_cli": "agy", "to_cli": "codex",
        "preference_phase": "preview", **overrides,
    }, format="json")


def test_signed_exact_context_and_event_survive_stale_snapshot(source):
    client, user, key = source
    before = ChatConversation.objects.get(pk=CID)
    original_ids = list(before.chat_messages.values_list("pk", flat=True))
    preview = post(client)
    assert preview.status_code == 200, preview.json()
    assert preview.json()["token_budget"] == 3200
    assert cli_session_hop.conversation_cli(key, AGENT, CID) == "agy"
    proof = preview.json()["proof"]
    with cli_session_hop.claim_preference_route(key, CID) as admitted:
        assert admitted
        from contextvars import Context
        assert Context().run(post, client, preference_phase="confirm", proof=proof).status_code == 409
    switched = post(client, preference_phase="confirm", proof=proof)
    assert switched.status_code == 200, switched.json()
    assert switched.json()["status"] == "Switched from AGY to Codex"
    assert post(client, preference_phase="confirm", proof=proof).status_code == 400
    assert post(client, preference_phase="", from_cli="codex", to_cli="agy").status_code == 400
    before.refresh_from_db()
    assert list(before.chat_messages.values_list("pk", flat=True)) == original_ids
    assert before.chat_messages.filter(sender="assistant").get().extra["cli_provenance"]["provider"] == "agy"
    event, = before.ui_events
    assert event["kind"] == "provider_switch"
    assert event["provider_switch"]["previous_target_native_session"] == "prior-target-id"
    current = chat_store.load(key, AGENT, conversation_id=CID)
    assert current["cli_sessions"]["agy"] == "source-native-id"
    assert "Switched" not in str(messages_for_model([*current["messages"], event]))
    prepared = cli_session_hop.prepare_cli_turn(
        key, AGENT, "codex", [], "Please recall it.", "Please recall it.",
        conversation_id=CID, stored_session_id=None, can_resume=False, consume_hop=False,
        allow_implicit_hop=False,
    )
    assert "The release exercise is named blue tulip." in prepared["prompt"]
    assert "Recorded blue tulip." in prepared["prompt"]
    assert "Please recall it." in prepared["prompt"]
    assert "Switched from" not in prepared["prompt"]
    chat_repository.sync_transcript(user, CID, current["messages"], agent_id=AGENT, ui_events=[])
    before.refresh_from_db()
    assert before.ui_events == [event]


def test_foreign_account_same_provider_and_stale_preview(source, django_user_model):
    client, user, key = source
    assert post(client, to_cli="agy").status_code == 400
    proof = post(client).json()["proof"]
    other = APIClient()
    other.force_authenticate(django_user_model.objects.create_user(username="foreign-preference-fixture"))
    assert post(other, preference_phase="confirm", proof=proof).status_code == 400
    chat_repository.append_message(user, AGENT, CID, {"role": "user", "content": "An intervening edit."})
    assert post(client, preference_phase="confirm", proof=proof).status_code == 400
    assert cli_session_hop.conversation_cli(key, AGENT, CID) == "agy"


def test_restore_missing_cache_and_fail_closed_after_ambiguous_dispatch(source):
    client, user, key = source
    confirmed = post(client, preference_phase="confirm", proof=post(client).json()["proof"])
    assert confirmed.status_code == 200
    event_id = confirmed.json()["event_id"]
    stem = chat_store.session_stem_for_conversation(key, AGENT, CID)
    cache = chat_store._active_path(key, AGENT, chat_store.store_dir(), session_id=stem)
    cache.unlink()
    assert cli_session_hop.restore_preference_cache(user, key, AGENT, CID)
    assert "blue tulip" in cli_session_hop.pending_hop(key, AGENT, "codex", conversation_id=CID)["text"]
    cli_session_hop.record_preference_outcome(key, CID, event_id, state="dispatching", native_id=None)
    cache.unlink()
    assert cli_session_hop.restore_preference_cache(user, key, AGENT, CID)
    assert cli_session_hop.pending_hop(key, AGENT, "codex", conversation_id=CID) is None
    with pytest.raises(cli_session_hop.PendingCliHopChanged):
        cli_session_hop.require_project_cli_route(key, AGENT, "codex", conversation_id=CID)


def test_opencode_v2_reads_exact_directory_and_visible_native_turns(tmp_path):
    import json
    import sqlite3
    from swarm.core.cli_session_stores import read_provider_transcript

    native = tmp_path / "opencode.db"
    with sqlite3.connect(native) as db:
        db.execute("create table session_v2(id text, directory text, time_archived integer, parent_id text)")
        db.execute("create table session_message(session_id text, type text, seq integer, time_created integer, data text)")
        db.execute("insert into session_v2 values (?, ?, NULL, NULL)", ("ses_fixture", str(tmp_path)))
        db.executemany("insert into session_message values (?, ?, ?, ?, ?)", [
            ("ses_fixture", "user", 1, 100, json.dumps({"text": "Cedar Kite"})),
            ("ses_fixture", "assistant", 2, 200, json.dumps({"content": [
                {"type": "reasoning", "text": "Internal reasoning is unavailable to a handoff."},
                {"type": "text", "text": "A turquoise feeder."},
            ]})),
            ("ses_other", "assistant", 3, 300, json.dumps({"content": [
                {"type": "text", "text": "Different native conversation."},
            ]})),
        ])
    assert quick_workspace.provider_workspace("opencode", "ses_fixture", tmp_path) == str(tmp_path)
    assert quick_workspace.provider_workspace("opencode", "ses_other", tmp_path) is None
    transcript = read_provider_transcript("opencode", "ses_fixture", tmp_path)
    assert transcript is not None
    assert transcript["cwd"] == str(tmp_path) and transcript["git_branch"] is None and not transcript["failed"]
    assert [(row["role"], row["content"]) for row in transcript["turns"]] == [
        ("user", "Cedar Kite"), ("assistant", "A turquoise feeder."),
    ]


def configure_compaction(monkeypatch):
    monkeypatch.setattr("swarm.views.cli_session_hop_api._swarm_config", lambda: {
        "settings": {"override_per_task": True, "task_llm_profiles": {"compaction": "auxiliary"}},
        "llm": {"auxiliary": {"provider": "openai", "model": "fixture-compactor",
                             "base_url": "http://127.0.0.1:1/v1", "api_key": "fixture",
                             "context_window": 16000}},
    })


def test_configured_summary_runs_only_after_consent_and_carries_only_summary(source, monkeypatch):
    from swarm.core import provider_handoff_summary

    client, _, key = source
    configure_compaction(monkeypatch)
    calls = []

    def summarize(profile, transcript):
        calls.append((profile["model"], transcript))
        return "The garden workshop will meet on Sunday."

    monkeypatch.setattr(provider_handoff_summary, "summarize_handoff", summarize)
    preview = post(client).json()
    assert preview["summarizer"] == {"profile": "auxiliary", "model": "fixture-compactor"}
    assert not calls
    proof = preview["proof"]
    assert post(client, preference_phase="confirm", preference_strategy="previous", proof=proof).status_code == 400
    assert not calls
    confirmed = post(client, preference_phase="confirm", preference_strategy="configured", proof=proof)
    assert confirmed.status_code == 200, confirmed.json()
    assert len(calls) == 1 and "blue tulip" in calls[0][1]
    handoff = cli_session_hop.pending_hop(key, AGENT, "codex", conversation_id=CID)
    assert "blue tulip" not in handoff["text"]
    assert "Compaction summary from the configured profile auxiliary." in handoff["text"]
    assert "The garden workshop will meet on Sunday." in handoff["text"]
    chat = ChatConversation.objects.get(pk=CID)
    assert chat.chat_messages.filter(content__contains="blue tulip").count() == 2
    receipt = chat.ui_events[0]["provider_switch"]
    assert receipt["strategy"] == "configured"
    assert receipt["summarizer"]["model"] == "fixture-compactor"
    assert "blue tulip" not in receipt["seed"]


def test_summary_failure_keeps_route_and_cannot_replay_same_approval(source, monkeypatch):
    from swarm.core import provider_handoff_summary
    from swarm.core.chat_compact import CompactError

    client, _, key = source
    configure_compaction(monkeypatch)
    calls = []

    def unavailable(*args):
        calls.append(args)
        raise CompactError("Fixture summarizer unavailable.", status=502)

    monkeypatch.setattr(provider_handoff_summary, "summarize_handoff", unavailable)
    preview = post(client).json()
    retry = {"preference_phase": "confirm", "preference_strategy": "configured", "proof": preview["proof"]}
    assert post(client, **retry).status_code == 502
    assert post(client, **retry).status_code == 409
    assert len(calls) == 1
    assert cli_session_hop.conversation_cli(key, AGENT, CID) == "agy"
    assert not ChatConversation.objects.get(pk=CID).ui_events


def test_explicit_restore_uses_original_binding_after_failed_target(source):
    client, user, key = source
    preview = post(client).json()
    switched = post(client, preference_phase="confirm", proof=preview["proof"]).json()
    assert post(client, preference_phase="restore", proof=switched["event_id"]).status_code == 400
    cli_session_hop.record_preference_outcome(key, CID, switched["event_id"], state="failed", native_id=None)
    restored = post(client, preference_phase="restore", proof=switched["event_id"])
    assert restored.status_code == 200, restored.json()
    assert restored.json()["to_cli"] == "agy"
    record = chat_store.load(key, AGENT, conversation_id=CID)
    assert record["cli_sessions"]["agy"] == "source-native-id"
    assert record["cli_sessions"]["codex"] == "prior-target-id"
    assert cli_session_hop.pending_hop(key, AGENT, "agy", conversation_id=CID) is None
    before = ChatConversation.objects.get(pk=CID)
    assert [e["provider_switch"]["state"] for e in before.ui_events] == ["failed", "completed"]
    assert before.ui_events[-1]["provider_switch"]["restores_event"] == switched["event_id"]
    assert before.chat_messages.count() == 2


def test_codex_short_model_flag_is_recorded_as_the_exact_configured_model():
    from swarm.blueprints.common.cli_fusion_support import _configured_cli_model

    assert _configured_cli_model("codex", ["codex", "exec", "-m", "known-model", "--", "-"]) == "known-model"


def test_workspace_receipt_cannot_rebuild_native_address_on_another_host(source, monkeypatch):
    client, user, key = source
    proof = post(client).json()["proof"]
    reply = post(client, preference_phase="confirm", proof=proof)
    assert reply.status_code == 200, reply.json()
    stem = chat_store.session_stem_for_conversation(key, AGENT, CID)
    cache = chat_store._active_path(key, AGENT, chat_store.store_dir(), session_id=stem)
    monkeypatch.setattr(quick_workspace, "host_workspace_key", lambda: "different-execution-host")
    with pytest.raises(ValueError, match="different execution host"):
        cli_session_hop.restore_preference_cache(user, key, AGENT, CID)
    cache.unlink()
    with pytest.raises(ValueError, match="different execution host"):
        cli_session_hop.restore_preference_cache(user, key, AGENT, CID)
    assert not cache.exists()


def test_shared_preview_cannot_request_handoff(django_user_model):
    from swarm.middleware import PREVIEW_USERNAME

    client = APIClient()
    preview, _ = django_user_model.objects.get_or_create(username=PREVIEW_USERNAME)
    client.force_authenticate(preview)
    response = post(client)
    assert response.status_code == 403
    assert "private signed-in conversation" in response.json()["error"]

def test_rollback_refuses_changed_original_provider_command(source, monkeypatch):
    client, _, key = source
    confirmation = post(client, preference_phase="confirm", proof=post(client).json()["proof"])
    event_id = confirmation.json()["event_id"]
    cli_session_hop.record_preference_outcome(key, CID, event_id, state="failed", native_id=None)
    different = SimpleNamespace(config=CliAgentConfig(name="agy", cmd=["agy", "--changed", "{prompt}"]))
    monkeypatch.setattr(cli_session_hop, "preference_destination", lambda *args: (different, 3200))
    restored = post(client, preference_phase="restore", proof=event_id)
    assert restored.status_code == 400
    assert "original provider command changed" in restored.json()["error"]
    assert cli_session_hop.conversation_cli(key, AGENT, CID) == "codex"

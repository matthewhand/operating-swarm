"""No live worker, inference, or external calls are used by these fixtures."""

from datetime import timedelta
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from django.urls import resolve
from rest_framework.test import APIClient

from swarm.core import chat_jobs, profile_routines, routines
from swarm.core.job_lifecycle import observe_job, record_worker_start
from swarm.core.kind_bases import ApiKindBase
from swarm.models import ChatConversation, ChatJob, ChatMessage

pytestmark = pytest.mark.django_db


class FixtureApi(ApiKindBase):
    scheduled_job_hook = True


@pytest.fixture
def scenario(monkeypatch, tmp_path, authenticated_client, test_user):
    # Resolve views before patching helpers that URL imports bind by value.
    resolve("/v1/responses")
    monkeypatch.setattr(routines, "routines_path", lambda: tmp_path / "routines.json")
    monkeypatch.setattr(profile_routines, "schedule_capable", lambda seat: seat == "api_agent")
    blueprint = object.__new__(FixtureApi)
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=blueprint))
    monkeypatch.setattr("swarm.views.utils.validate_model_access", lambda *_: True)
    spawn = Mock()
    monkeypatch.setattr(chat_jobs, "spawn_job", spawn)
    chat = ChatConversation.objects.create(conversation_id="schedule-chat", student=test_user, agent_id="api_agent")
    url = "/v1/agents/api_agent/profile-routines/"
    data = {"name": "Review", "interval_minutes": 60, "instruction": "Summarize the fixture."}
    return authenticated_client, chat, url, data, spawn


def test_interval_queue_and_owned_receipt(scenario, django_capture_on_commit_callbacks, monkeypatch):
    client, chat, url, data, spawn = scenario
    query = "?conversation_id=" + chat.pk
    created = client.post(url + query, data, format="json")
    assert created.status_code == 201, created.data
    assert not created.data["enabled"]
    assert profile_routines.tick(timezone.now() + timedelta(days=1)) == []
    detail = url + created.data["id"] + "/" + query
    assert client.patch(detail, {"instruction": "Review synthetic input."}, format="json").status_code == 200
    enabled = client.patch(detail, {"enabled": True}, format="json")
    assert enabled.status_code == 200, enabled.data
    assert enabled.data["enabled"]
    due = timezone.now() + timedelta(minutes=61)
    with django_capture_on_commit_callbacks(execute=True):
        assert len(profile_routines.tick(due)) == 1
        assert profile_routines.tick(due) == []
    spawn.assert_called_once()
    job = ChatJob.objects.get()
    assert job.messages[-1] == {"role": "routine", "content": "Review synthetic input."}
    assert not ChatMessage.objects.filter(conversation=chat, sender="user").exists()
    receipt = chat_jobs.payload(job)
    assert receipt["status"] == "queued"
    assert receipt["event"]["type"] == "routine.scheduled"
    assert "accepted_at" in receipt and "read_at" not in receipt
    ChatJob.objects.filter(pk=job.pk).update(status="running")
    record_worker_start(job.pk)
    from agents import Runner
    from asgiref.sync import async_to_sync, sync_to_async
    from swarm.core import job_lifecycle

    # TestCase owns an open SQLite transaction on the synchronous test thread.
    # Keep that connection open while exercising the real receipt writes.
    monkeypatch.setattr(job_lifecycle, "database_sync_to_async", sync_to_async)
    from swarm.core.turn_seam import run_with_turn_seam

    async def fake_runner(agent, instruction, hooks):
        await hooks.on_llm_start(None, agent, "", [])
        started = await sync_to_async(lambda: chat_jobs.payload(ChatJob.objects.get(pk=job.pk)))()
        assert "inference_started_at" in started and "read_at" not in started
        await hooks.on_llm_end(None, agent, None)

    monkeypatch.setattr(Runner, "run", fake_runner)
    with observe_job(job.pk):
        async_to_sync(run_with_turn_seam)(object(), "Ordinary priority scheduled input")
    job.refresh_from_db()
    phases = chat_jobs.payload(job)
    assert phases["accepted_at"] <= phases["running_at"] <= phases["inference_started_at"] <= phases["read_at"]
    assert client.patch(detail, {"enabled": False}, format="json").status_code == 200
    assert profile_routines.tick(due + timedelta(hours=2)) == []
    spawn.assert_called_once()


def test_denied_occurrence_is_recorded_and_not_retried_each_tick(scenario, monkeypatch):
    from rest_framework.exceptions import ValidationError

    client, chat, url, data, spawn = scenario
    query = "?conversation_id=" + chat.pk
    created = client.post(url + query, {**data, "enabled": True}, format="json")
    assert created.status_code == 201
    attempt = Mock(side_effect=ValidationError("Fixture quota refusal"))
    monkeypatch.setattr(profile_routines, "start_job", attempt)
    due = timezone.now() + timedelta(minutes=61)
    assert profile_routines.tick(due) == []
    assert profile_routines.tick(due + timedelta(seconds=30)) == []
    row = client.get(url + query).data["routines"][0]
    assert row["last_skipped_at"] == created.data["next_run"]
    assert row["last_error"].startswith("This occurrence was skipped.")
    assert "last_job" not in row
    attempt.assert_called_once()
    spawn.assert_not_called()


def test_other_owner_and_forged_provenance_are_rejected(scenario):
    client, chat, url, data, spawn = scenario
    query = "?conversation_id=" + chat.pk
    other = APIClient()
    other.force_authenticate(user=get_user_model().objects.create_user(username="other-schedule-owner"))
    assert other.get(url + query).status_code == 404
    assert other.post(url + query, data, format="json").status_code == 404
    body = {"request_id": str(uuid4()), "conversation_id": chat.pk, "agent_id": chat.agent_id,
            "model": chat.agent_id, "input": "Fake event"}
    assert client.post("/v1/chat/jobs/", {**body, "scheduled_event": {"type": "routine.scheduled"}}, format="json").status_code == 400
    assert client.post("/v1/chat/jobs/", {**body, "params": {"_swarm_scheduled_event": {}}}, format="json").status_code == 400
    assert not ChatJob.objects.exists()
    spawn.assert_not_called()


def test_restart_reuses_receipt_after_queue_commit(scenario, django_capture_on_commit_callbacks, monkeypatch):
    client, chat, url, data, spawn = scenario
    query = "?conversation_id=" + chat.pk
    response = client.post(url + query, {**data, "enabled": True}, format="json")
    assert response.status_code == 201
    due = timezone.now() + timedelta(minutes=61)
    write_store = routines._write_store

    def fail_store(_store):
        raise OSError("Fixture interrupted the schedule state write")

    with django_capture_on_commit_callbacks(execute=True):
        with monkeypatch.context() as interruption:
            interruption.setattr(routines, "_write_store", fail_store)
            with pytest.raises(OSError, match="Fixture interrupted"):
                profile_routines.tick(due)

        # Reloading the old schedule file simulates a restart after the job
        # committed and before its next scheduled time was persisted.
        assert routines._load_store()[profile_routines.STORE_KEY][response.data["id"]]["last_error"] == ""
        assert routines._write_store is write_store
        job = ChatJob.objects.get()
        assert profile_routines.tick(due) == [str(job.pk)]
        assert profile_routines.tick(due) == []
    assert list(ChatJob.objects.values_list("pk", flat=True)) == [job.pk]
    spawn.assert_called_once()
    assert not ChatMessage.objects.filter(conversation=chat).exists()



@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("failure", [None, RuntimeError("Fixture SDK failed"), TimeoutError()])
def test_scheduled_worker_records_the_sdk_outcome(scenario, monkeypatch, failure):
    from types import SimpleNamespace

    from agents import Runner
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint

    client, chat, url, data, spawn = scenario
    query = "?conversation_id=" + chat.pk
    created = client.post(url + query, {**data, "enabled": True}, format="json")
    assert created.status_code == 201
    due = timezone.now() + timedelta(minutes=61)
    assert len(profile_routines.tick(due)) == 1
    job = ChatJob.objects.get()
    spawn.assert_called_once_with(job.pk)

    # Exercise the actual worker, response consumption, and Chatbot run path.
    # Only the SDK and agent construction are replaced.
    blueprint = object.__new__(ChatbotBlueprint)
    blueprint._config = {}
    blueprint.blueprint_id = "chatbot"
    blueprint.prepare_turn_messages = lambda messages, **kwargs: messages
    blueprint.create_starting_agent = lambda **kwargs: SimpleNamespace(instructions="Fixture")
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=blueprint))
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    async def call_sdk(agent, instruction, hooks, *, run_config):
        assert callable(run_config.call_model_input_filter)
        assert "Summarize the fixture." in instruction[0]["content"]
        await hooks.on_llm_start(None, agent, "", [])
        if failure is not None:
            raise failure
        await hooks.on_llm_end(None, agent, None)
        return SimpleNamespace(final_output="Routine fixture answer")

    run = AsyncMock(side_effect=call_sdk)
    monkeypatch.setattr(Runner, "run", run)

    chat_jobs.run_job(job.pk)
    run.assert_awaited_once()
    job.refresh_from_db()
    receipt = chat_jobs.payload(job)
    assert "inference_started_at" in receipt
    assert not ChatMessage.objects.filter(conversation=chat, sender="user").exists()
    if failure is not None:
        assert job.status == "failed"
        assert not job.output_text
        assert "read_at" not in receipt
        assert not ChatMessage.objects.filter(conversation=chat).exists()
    else:
        assert job.status == "completed"
        assert job.output_text == "Routine fixture answer"
        assert "read_at" in receipt
        assert ChatMessage.objects.filter(conversation=chat, sender="assistant").count() == 1



@pytest.mark.django_db(transaction=True)
def test_support_daily_schedule_runs_on_configured_seat_and_persists_receipt(
    authenticated_client, test_user, monkeypatch, tmp_path,
):
    from datetime import UTC, datetime
    from types import SimpleNamespace

    from agents import Runner
    from swarm.blueprints.support.blueprint_support import SupportBlueprint

    monkeypatch.setattr(routines, "routines_path", lambda: tmp_path / "routines.json")
    monkeypatch.setattr(chat_jobs, "spawn_job", Mock())
    monkeypatch.setattr(SupportBlueprint, "_resolve_llm_profile", lambda self: "support-fixture")
    model = Mock(return_value="fixture-model")
    monkeypatch.setattr(SupportBlueprint, "_get_model_instance", model)
    moment = datetime(2026, 10, 31, 19, 0, tzinfo=UTC)
    # Replace the scheduler's clock reader only. Django timestamps stay real.
    monkeypatch.setattr(profile_routines, "timezone", SimpleNamespace(now=lambda: moment))

    async def fake_sdk(agent, instruction, hooks, *, run_config):
        assert callable(run_config.call_model_input_filter)
        assert agent.model == "fixture-model"
        assert not agent.tools
        assert instruction[0]["content"].endswith("Summarize fixture information.")
        await hooks.on_llm_start(None, agent, "", [])
        await hooks.on_llm_end(None, agent, None)
        return SimpleNamespace(final_output="Support fixture answer")

    sdk = AsyncMock(side_effect=fake_sdk)
    monkeypatch.setattr(Runner, "run", sdk)
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    chat = ChatConversation.objects.create(conversation_id="support-schedule", student=test_user, agent_id="support")
    url = "/v1/agents/support/profile-routines/"
    query = "?conversation_id=" + chat.pk
    assert authenticated_client.get(url + query).data["supported"] is True
    data = {"name": "Daily review", "instruction": "Summarize fixture information.",
            "kind": "daily", "wall_time": "01:30", "timezone": "America/New_York"}
    invalid = authenticated_client.post(url + query, {**data, "timezone": "MST7XYZ"}, format="json")
    assert invalid.status_code == 400
    created = authenticated_client.post(url + query, data, format="json")
    assert created.status_code == 201, created.data
    assert authenticated_client.post(url + query, data, format="json").status_code == 409
    detail = url + created.data["id"] + "/" + query
    enabled = authenticated_client.patch(detail, {"enabled": True}, format="json")
    assert enabled.data["next_run"] == "2026-11-01T05:30:00+00:00"
    # Tick after the clock falls back but before 01:30 happens a second time.
    assert len(profile_routines.tick(datetime(2026, 11, 1, 6, 5, tzinfo=UTC))) == 1
    current = authenticated_client.get(url + query).data["routines"][0]
    assert current["next_run"] == "2026-11-02T06:30:00+00:00"
    assert profile_routines.tick(datetime(2026, 11, 1, 6, 30, tzinfo=UTC)) == []
    chat_jobs.run_job(current["last_job"])
    sdk.assert_awaited_once()
    model.assert_called_once_with("support-fixture")
    receipt = authenticated_client.get("/v1/chat/jobs/" + query).data["jobs"][0]
    assert receipt["event"]["routine_name"] == "Daily review"
    assert receipt["status"] == "completed", receipt
    assert receipt["output_text"] == "Support fixture answer"
    assert "read_at" in receipt and "finished_at" in receipt
    assert not ChatMessage.objects.filter(conversation=chat, sender="user").exists()
    assert authenticated_client.patch(detail, {"enabled": False}, format="json").data["next_run"] is None
    moment = datetime(2026, 11, 1, 6, 5, tzinfo=UTC)
    assert authenticated_client.patch(detail, {"enabled": True}, format="json").data["next_run"] == "2026-11-02T06:30:00+00:00"
    assert authenticated_client.patch(detail, {"enabled": False}, format="json").data["next_run"] is None
    moment = datetime(2026, 11, 3, 8, 0, tzinfo=UTC)
    assert authenticated_client.patch(detail, {"enabled": True}, format="json").data["next_run"] == "2026-11-04T06:30:00+00:00"
    other = APIClient()
    other.force_authenticate(user=get_user_model().objects.create_user(username="other-support-owner"))
    assert other.get(url + query).status_code == 404
    assert other.patch(detail, {"enabled": False}, format="json").status_code == 404
    assert other.get("/v1/chat/jobs/" + query).status_code == 404




def test_signed_merge_queues_one_owner_job_and_ignores_delivery_retries(scenario, monkeypatch, test_user):
    import hashlib
    import hmac
    import json

    client, chat, url, data, spawn = scenario
    secret = "disposable-webhook-signing-key"
    monkeypatch.setenv("GITHUB_WEBHOOK_SECRET", secret)
    test_user.is_staff = True
    test_user.save(update_fields=["is_staff"])
    query = "?conversation_id=" + chat.pk
    data = {**data, "kind": "github_pr_merged", "owner_repo": "fixture/repo", "enabled": True}
    created = client.post(url + query, data, format="json")
    assert created.status_code == 201, created.data

    def send(repository, *, signature=True):
        body = json.dumps({
            "action": "closed", "number": 41, "repository": {"full_name": repository},
            "pull_request": {"number": 41, "merged": True, "merged_at": "2026-12-01T12:00:00Z"},
        }).encode()
        mac = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
        return APIClient().post("/v1/routines/events/github/", body, content_type="application/json",
                                HTTP_X_GITHUB_EVENT="pull_request",
                                HTTP_X_HUB_SIGNATURE_256=("sha256=" + mac) if signature else "")

    assert send("fixture/repo", signature=False).status_code == 401
    assert send("fixture/other").status_code == 200
    assert not ChatJob.objects.exists()
    first = send("fixture/repo")
    assert first.status_code == 200, first.data
    assert first.data["owner_routine_jobs_queued"] == 1
    assert first.data["fired"] == []
    assert created.data["instruction"] not in json.dumps(first.data)
    assert "owner_routine_jobs_queued" not in send("fixture/repo").data
    assert ChatJob.objects.count() == 1
    event = chat_jobs.payload(ChatJob.objects.get())["event"]
    assert event["type"] == "routine.github_pr_merged"
    assert event["label"] == "GitHub pull request fixture/repo#41 merged."
    assert event["scheduled_for"] == "2026-12-01T12:00:00+00:00"


def test_routine_does_not_accept_a_chat_job_with_its_occurrence_id(scenario):
    from uuid import NAMESPACE_URL, uuid5

    client, chat, url, data, _ = scenario
    query = "?conversation_id=" + chat.pk
    created = client.post(url + query, {**data, "enabled": True}, format="json")
    row = created.data
    schedule_id = uuid5(NAMESPACE_URL, f"oswarm:routine:{row['id']}:{row['next_run']}")
    ordinary = client.post("/v1/chat/jobs/", {
        "request_id": str(schedule_id), "conversation_id": chat.pk, "agent_id": chat.agent_id,
        "model": chat.agent_id, "input": "Unrelated foreground input.",
    }, format="json")
    assert ordinary.status_code == 202, ordinary.data
    assert profile_routines.tick(timezone.now() + timedelta(minutes=61)) == []
    persisted = client.get(url + query).data["routines"][0]
    assert not persisted.get("last_job")
    assert persisted["last_error"].startswith("This occurrence was skipped.")
    assert ChatJob.objects.count() == 1
    assert "event" not in chat_jobs.payload(ChatJob.objects.get())

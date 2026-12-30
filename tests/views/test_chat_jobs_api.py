"""Receipts survive client loss without replaying tools or crossing owners."""
import threading
import time
from datetime import timedelta
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from django.urls import resolve
from rest_framework.test import APIClient

from swarm.core import chat_jobs
from swarm.core.kind_bases import ApiKindBase
from swarm.models import ChatConversation, ChatJob, ChatMessage

pytestmark = pytest.mark.django_db


@pytest.fixture
def setup(monkeypatch):
    # Resolve views before patching helpers that URL imports bind by value.
    resolve("/v1/responses")
    user = get_user_model().objects.create_user(username="job-owner")
    other = get_user_model().objects.create_user(username="job-other")
    chat = ChatConversation.objects.create(conversation_id="job-chat", student=user, agent_id="api_agent")
    bp = MagicMock(spec=ApiKindBase)
    bp.approval_required = False
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=bp))
    monkeypatch.setattr("swarm.views.utils.validate_model_access", lambda *args: True)
    spawn = MagicMock()
    monkeypatch.setattr(chat_jobs, "spawn_job", spawn)
    client = APIClient()
    client.force_authenticate(user=user)
    data = {
        "request_id": str(uuid4()), "conversation_id": chat.pk,
        "agent_id": "api_agent", "model": "api_agent", "input": "Do this work", "params": {},
    }
    return user, other, chat, client, data, spawn, bp


def submit(setup, django_capture_on_commit_callbacks):
    *_, client, data, spawn, bp = setup
    with django_capture_on_commit_callbacks(execute=True):
        result = client.post("/v1/chat/jobs/", data, format="json")
    assert result.status_code == 202, result.data
    return result.data


def test_lost_start_receipt_and_retry_have_one_canonical_input(setup, django_capture_on_commit_callbacks):
    first = submit(setup, django_capture_on_commit_callbacks)
    second = submit(setup, django_capture_on_commit_callbacks)
    assert first["id"] == second["id"]
    assert ChatJob.objects.count() == 1
    assert ChatMessage.objects.filter(sender="user").count() == 1
    setup[5].assert_called_once()
    receipt = setup[3].get("/v1/chat/jobs/", {"conversation_id": setup[2].pk, "request_id": setup[4]["request_id"]})
    assert [job["id"] for job in receipt.data["jobs"]] == [first["id"]]


def test_reusing_key_with_changed_input_conflicts(setup, django_capture_on_commit_callbacks):
    submit(setup, django_capture_on_commit_callbacks)
    setup[4]["input"] = "Different work"
    assert setup[3].post("/v1/chat/jobs/", setup[4], format="json").status_code == 409
    assert ChatMessage.objects.count() == 1


@pytest.mark.parametrize("method,suffix", [("get", ""), ("post", "cancel/")])
def test_other_user_cannot_read_or_cancel(setup, django_capture_on_commit_callbacks, method, suffix):
    receipt = submit(setup, django_capture_on_commit_callbacks)
    client = APIClient()
    client.force_authenticate(user=setup[1])
    assert getattr(client, method)(f"/v1/chat/jobs/{receipt['id']}/{suffix}").status_code == 404
    assert client.get("/v1/chat/jobs/", {"conversation_id": setup[2].pk}).status_code == 404
    assert not ChatJob.objects.get().cancel_requested


def test_anonymous_denied_even_in_open_mode(setup):
    response = APIClient().post("/v1/chat/jobs/", setup[4], format="json")
    assert response.status_code in (401, 403)
    assert not ChatJob.objects.exists()


@pytest.mark.parametrize("changed", ["agent_id", "conversation_id"])
def test_wrong_conversation_or_seat_has_no_write(setup, changed):
    setup[4][changed] = "foreign"
    assert setup[3].post("/v1/chat/jobs/", setup[4], format="json").status_code == 404
    assert not ChatMessage.objects.exists()


@pytest.mark.parametrize("unsupported", ["approval", "kind"])
def test_unsupported_work_is_rejected_before_canonical_write(setup, monkeypatch, unsupported):
    if unsupported == "approval":
        setup[6].approval_required = True
    else:
        monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=object()))
    assert setup[3].post("/v1/chat/jobs/", setup[4], format="json").status_code == 400
    assert not ChatMessage.objects.exists()


def test_cancellation_is_requested_until_worker_acknowledges(setup, django_capture_on_commit_callbacks):
    receipt = submit(setup, django_capture_on_commit_callbacks)
    response = setup[3].post(f"/v1/chat/jobs/{receipt['id']}/cancel/")
    assert response.data["status"] == "queued"
    assert response.data["cancel_requested"] is True
    chat_jobs.finish_job(receipt["id"], "completed", answer="late result")
    job = ChatJob.objects.get()
    assert job.status == "cancelled"
    assert not ChatMessage.objects.filter(sender="assistant").exists()


def test_restart_expires_receipt_without_replay(setup, django_capture_on_commit_callbacks):
    receipt = submit(setup, django_capture_on_commit_callbacks)
    ChatJob.objects.update(status="running", lease_expires_at=timezone.now() - timedelta(seconds=1))
    setup[5].reset_mock()
    result = setup[3].get(f"/v1/chat/jobs/{receipt['id']}/")
    assert result.data["status"] == "interrupted"
    submit(setup, django_capture_on_commit_callbacks)
    setup[5].assert_not_called()
    chat_jobs.finish_job(receipt["id"], "completed", answer="late stale worker")
    assert not ChatMessage.objects.filter(sender="assistant").exists()


def test_expired_running_worker_cannot_publish_before_first_receipt_poll(setup, django_capture_on_commit_callbacks):
    """A stale lease must not publish even if no client has swept it yet."""
    receipt = submit(setup, django_capture_on_commit_callbacks)
    ChatJob.objects.filter(pk=receipt["id"]).update(
        status="running", lease_expires_at=timezone.now() - timedelta(seconds=1),
    )
    chat_jobs.finish_job(receipt["id"], "completed", answer="fictional stale output")
    job = ChatJob.objects.get(pk=receipt["id"])
    assert job.status == "interrupted"
    assert not job.output_text
    assert not ChatMessage.objects.filter(sender="assistant").exists()


@pytest.mark.django_db(transaction=True)
def test_stalled_heartbeat_cannot_revive_expired_lease(setup, monkeypatch):
    """A late heartbeat cannot turn a dead lease into a valid publish grant."""
    entered, release = threading.Event(), threading.Event()
    monkeypatch.setattr(chat_jobs, "LEASE_SECONDS", 0.15)

    async def consume(*args, **kwargs):
        entered.set()
        import asyncio
        await asyncio.to_thread(release.wait, 4)
        return "fictional stale reply", None

    monkeypatch.setattr("swarm.views.responses_views._consume_blueprint", consume)
    monkeypatch.setattr("swarm.core.concurrency.release", lambda: None)
    receipt = setup[3].post("/v1/chat/jobs/", setup[4], format="json").data
    worker = threading.Thread(target=chat_jobs.run_job, args=(receipt["id"],))
    worker.start()
    try:
        assert entered.wait(5)
        ChatJob.objects.filter(pk=receipt["id"]).update(
            lease_expires_at=timezone.now() - timedelta(seconds=1),
        )
        time.sleep(0.4)  # More than two bounded heartbeat intervals.
        assert ChatJob.objects.get(pk=receipt["id"]).lease_expires_at < timezone.now()
    finally:
        release.set()
        worker.join(8)
    assert not worker.is_alive()
    assert ChatJob.objects.get(pk=receipt["id"]).status == "interrupted"
    assert not ChatMessage.objects.filter(sender="assistant").exists()


@pytest.mark.django_db(transaction=True)
def test_expired_queued_job_does_not_start_work_before_any_receipt_poll(
    setup, django_capture_on_commit_callbacks, monkeypatch,
):
    """A delayed worker must not dispatch an expired queued job."""
    receipt = submit(setup, django_capture_on_commit_callbacks)
    ChatJob.objects.filter(pk=receipt["id"]).update(
        lease_expires_at=timezone.now() - timedelta(seconds=1),
    )
    consume = AsyncMock(return_value=("fictional stale execution", None))
    monkeypatch.setattr("swarm.views.responses_views._consume_blueprint", consume)
    monkeypatch.setattr("swarm.core.concurrency.release", lambda: None)
    from django.db import connections

    connections["default"].ensure_connection()
    chat_jobs.run_job(receipt["id"])
    consume.assert_not_awaited()
    job = ChatJob.objects.get(pk=receipt["id"])
    assert job.status == "interrupted"
    assert not ChatMessage.objects.filter(sender="assistant").exists()


def test_terminal_result_is_inserted_once(setup, django_capture_on_commit_callbacks):
    receipt = submit(setup, django_capture_on_commit_callbacks)
    chat_jobs.finish_job(receipt["id"], "completed", answer="answer")
    chat_jobs.finish_job(receipt["id"], "completed", answer="duplicate")
    assert list(ChatMessage.objects.filter(sender="assistant").values_list("content", flat=True)) == ["answer"]
    assert ChatJob.objects.get().output_text == "answer"


def test_purged_conversation_is_not_resurrected(setup, django_capture_on_commit_callbacks):
    receipt = submit(setup, django_capture_on_commit_callbacks)
    ChatConversation.objects.update(purged_at=timezone.now())
    chat_jobs.finish_job(receipt["id"], "completed", answer="must not return")
    assert ChatJob.objects.get().status == "failed"
    assert not ChatMessage.objects.filter(sender="assistant").exists()
    assert setup[3].get(f"/v1/chat/jobs/{receipt['id']}/").status_code == 404


@pytest.mark.django_db(transaction=True)
def test_client_loss_does_not_own_server_worker(setup, monkeypatch):
    # Explicit transaction=True isolates real worker-thread commits at teardown.
    entered, release = threading.Event(), threading.Event()
    async def consume(*args, **kwargs):
        entered.set()
        import asyncio
        await asyncio.to_thread(release.wait, 5)
        return "finished while client was gone", None
    monkeypatch.setattr("swarm.views.responses_views._consume_blueprint", consume)
    monkeypatch.setattr("swarm.core.concurrency.release", lambda: None)
    receipt = setup[3].post("/v1/chat/jobs/", setup[4], format="json").data
    worker = threading.Thread(target=chat_jobs.run_job, args=(receipt["id"],))
    worker.start()
    try:
        assert entered.wait(5)
        # Discard the browser/client; worker has no socket/client reference.
        setup[3].force_authenticate(user=None)
    finally:
        release.set()
        worker.join(10)
    assert not worker.is_alive()
    assert ChatJob.objects.get().status == "completed"
    assert ChatMessage.objects.get(sender="assistant").content == "finished while client was gone"


def test_reply_job_preserves_link_through_receipt_and_finish(setup, django_capture_on_commit_callbacks, monkeypatch):
    import hashlib

    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.core.reply_threads import job_messages, row_link

    bp = object.__new__(ChatbotBlueprint)
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=bp))
    _, _, chat, _, data, *_ = setup
    ChatMessage.objects.create(conversation=chat, sender="user", content="UNRELATED_JOB_HISTORY")
    original = ChatMessage.objects.create(conversation=chat, sender="assistant", content="Earlier")
    data["params"]["reply_to"] = {"conversation": chat.pk, "parent": row_link(original)["id"],
                                   "version": hashlib.sha256(b"Earlier").hexdigest()}
    receipt = submit(setup, django_capture_on_commit_callbacks)
    assert submit(setup, django_capture_on_commit_callbacks)["id"] == receipt["id"]
    job = ChatJob.objects.get()
    assert "reply_to" not in job.params
    assert job.messages == [{"role": "user", "content": "Do this work"}]
    assert job_messages(job) == [
        {"role": "assistant", "content": "Earlier"},
        {"role": "user", "content": "> Earlier\n\nDo this work"},
    ]
    chat_jobs.finish_job(job.pk, "completed", "Final")
    result = chat.chat_messages.get(content="Final")
    assert row_link(result)["root"] == row_link(original)["id"]
    original.delete()
    with pytest.raises(PermissionError):
        job_messages(job)


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("blocked", [True, False])
def test_worker_shared_quota_and_idempotent_receipt(setup, monkeypatch, tmp_path, blocked):
    from swarm.core import usage_guardrails as guard

    monkeypatch.setenv("SWARM_USAGE_DB", str(tmp_path / "usage.sqlite"))
    monkeypatch.setattr("swarm.core.concurrency.release", lambda: None)
    consume = AsyncMock(return_value=("synthetic reply", None))
    monkeypatch.setattr("swarm.views.responses_views._consume_blueprint", consume)
    client, data = setup[3:5]
    receipt = client.post("/v1/chat/jobs/", data, format="json").data
    guard.set_quota_limits(provider_limits={"api_agent": guard.ProviderQuotaLimit(
        "api_agent", hard_stop=1 if blocked else 500,
    )})
    chat_jobs.run_job(receipt["id"])
    before = guard.get_default_ledger().session_totals("job-chat")["tokens"]
    replay = client.post("/v1/chat/jobs/", data, format="json").data
    assert replay["id"] == receipt["id"]
    chat_jobs.run_job(receipt["id"])
    assert guard.get_default_ledger().session_totals("job-chat")["tokens"] == before
    if blocked:
        assert ChatJob.objects.get().status == "failed"
        consume.assert_not_awaited()
        assert before == 0
    else:
        assert ChatJob.objects.get().status == "completed"
        consume.assert_awaited_once()
        assert before > 0


@pytest.mark.django_db(transaction=True)
def test_cancel_between_quota_admission_and_dispatch_releases_estimate(setup, monkeypatch, tmp_path):
    from swarm.core import usage_guardrails as guard
    from swarm.core.usage_store import SharedUsageLedger

    monkeypatch.setenv("SWARM_USAGE_DB", str(tmp_path / "journal.sqlite"))
    monkeypatch.setattr("swarm.core.concurrency.release", lambda: None)
    consume = AsyncMock()
    monkeypatch.setattr("swarm.views.responses_views._consume_blueprint", consume)
    receipt = setup[3].post("/v1/chat/jobs/", setup[4], format="json").data
    reserve = SharedUsageLedger.reserve

    def reserve_then_cancel(store, job_id, *args):
        from django.db import close_old_connections

        reserve(store, job_id, *args)
        try:
            chat_jobs.cancel_job(ChatJob.objects.get(pk=job_id))
        finally:
            close_old_connections()

    monkeypatch.setattr(SharedUsageLedger, "reserve", reserve_then_cancel)
    chat_jobs.run_job(receipt["id"])
    consume.assert_not_awaited()
    assert ChatJob.objects.get().status == "cancelled"
    assert guard.get_default_ledger().session_totals("job-chat")["tokens"] == 0


@pytest.mark.django_db(transaction=True)
def test_worker_task_cancel_during_reservation_releases_only_its_own_debit(setup, monkeypatch, tmp_path):
    import asyncio
    import threading
    from swarm.core import usage_guardrails as guard, usage_store

    monkeypatch.setenv("SWARM_USAGE_DB", str(tmp_path / "journal.sqlite"))
    monkeypatch.setattr("swarm.core.concurrency.release", lambda: None)
    consume = AsyncMock()
    monkeypatch.setattr("swarm.views.responses_views._consume_blueprint", consume)
    receipt = setup[3].post("/v1/chat/jobs/", setup[4], format="json").data
    other = guard.get_default_ledger()
    other.reserve("different", "p", "job-chat", 3, 100)
    admit_or_release = usage_store.admit_or_release

    async def cancel_waiting_worker(admit, release):
        worker = asyncio.current_task()
        loop = asyncio.get_running_loop()
        cancelled = threading.Event()

        def stop():
            worker.cancel()
            cancelled.set()

        def after_commit():
            admit()
            loop.call_soon_threadsafe(stop)
            assert cancelled.wait(5)

        await admit_or_release(after_commit, release)

    monkeypatch.setattr(usage_store, "admit_or_release", cancel_waiting_worker)
    chat_jobs.run_job(receipt["id"])
    consume.assert_not_awaited()
    assert ChatJob.objects.get().status == "cancelled"
    assert other.session_totals("job-chat")["tokens"] == 3


def test_composer_job_receipt_is_atomic_account_scoped_and_read_only(setup, django_capture_on_commit_callbacks):
    user, other, chat, client, data, spawn, _ = setup
    jobs = "/v1/chat/jobs/"
    receipts = "/v1/chat/composer-receipts/"
    lookup = {"transport": "job", "conversation": chat.pk, "submission": data["request_id"], "seat": data["model"]}
    owner = client.get(receipts).data["owner"]
    header = {"HTTP_X_CHAT_DRAFT_OWNER": owner}
    client.force_authenticate(other)
    assert client.post(jobs, data, format="json", **header).status_code == 403
    assert client.get(receipts, lookup, **header).status_code == 403
    assert not ChatJob.objects.exists()
    client.force_authenticate(user)
    assert client.get(receipts, lookup, **header).data["committed"] is None
    with django_capture_on_commit_callbacks(execute=True):
        first = client.post(jobs, data, format="json", **header)
        duplicate = client.post(jobs, data, format="json", **header)
    assert first.status_code == duplicate.status_code == 202
    assert first.data["id"] == duplicate.data["id"]
    assert ChatMessage.objects.filter(conversation=chat, sender="user", content=data["input"]).count() == 1
    assert client.get(receipts, lookup, **header).data["committed"] == {
        "submission": data["request_id"], "conversation": chat.pk, "seat": data["model"],
        "job_id": ChatJob.objects.get().id,
    }
    assert client.get(receipts, {**lookup, "transport": "socket"}, **header).data["committed"] is None
    spawn.assert_called_once()


def test_explicit_background_launch_materializes_fresh_draft_once(setup, django_capture_on_commit_callbacks):
    owner, other, _, client, data, spawn, _ = setup
    jobs = "/v1/chat/jobs/"
    draft_id = str(uuid4())
    data = {**data, "conversation_id": draft_id, "create_from_draft": True}
    owner_header = {"HTTP_X_CHAT_DRAFT_OWNER": client.get("/v1/chat/composer-receipts/").data["owner"]}

    assert client.get(jobs, {"conversation_id": draft_id}).status_code == 404
    assert client.post(jobs, data, format="json").status_code == 403
    client.force_authenticate(other)
    assert client.post(jobs, data, format="json", **owner_header).status_code == 403
    assert not ChatConversation.objects.filter(pk=draft_id).exists()
    assert not ChatJob.objects.exists()

    client.force_authenticate(owner)
    foreign_id = str(uuid4())
    ChatConversation.objects.create(pk=foreign_id, student=other, agent_id=data["agent_id"])
    assert client.post(jobs, {**data, "conversation_id": foreign_id}, format="json", **owner_header).status_code == 404
    assert ChatConversation.objects.get(pk=foreign_id).student == other
    with django_capture_on_commit_callbacks(execute=True):
        accepted = client.post(jobs, data, format="json", **owner_header)
        repeat = client.post(jobs, data, format="json", **owner_header)
    assert accepted.status_code == repeat.status_code == 202
    assert accepted.data["id"] == repeat.data["id"]
    assert ChatConversation.objects.get(pk=draft_id).student == owner
    assert ChatMessage.objects.filter(conversation_id=draft_id, sender="user", content=data["input"]).count() == 1
    assert ChatJob.objects.filter(conversation_id=draft_id).count() == 1
    spawn.assert_called_once()


def test_fresh_background_failure_rolls_back_conversation_and_job(setup, monkeypatch, django_capture_on_commit_callbacks):
    _, _, _, client, data, spawn, _ = setup
    draft_id = str(uuid4())
    data = {**data, "conversation_id": draft_id, "create_from_draft": True}
    header = {"HTTP_X_CHAT_DRAFT_OWNER": client.get("/v1/chat/composer-receipts/").data["owner"]}
    monkeypatch.setattr(chat_jobs.ChatRepository, "append_message", lambda *_args: None)
    with django_capture_on_commit_callbacks(execute=True):
        response = client.post("/v1/chat/jobs/", data, format="json", **header)
    assert response.status_code == 409
    assert not ChatConversation.objects.filter(pk=draft_id).exists()
    assert not ChatJob.objects.exists()
    spawn.assert_not_called()


def test_plain_durable_post_does_not_write_into_readonly_native_history(setup):
    chat = setup[2]
    chat.ui_events = [{"kind": "native_history_readonly", "role": "status", "content": "Imported"}]
    chat.save(update_fields=["ui_events"])
    result = setup[3].post("/v1/chat/jobs/", setup[4], format="json")
    assert result.status_code == 400
    assert not ChatJob.objects.exists() and not ChatMessage.objects.exists()


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize(("admitted", "resolved"), [("api", "cli"), ("cli", "api")])
def test_worker_refuses_changed_admitted_kind_before_dispatch(setup, monkeypatch, django_capture_on_commit_callbacks, admitted, resolved):
    monkeypatch.setattr(chat_jobs, "durable_seat_kind", lambda *a, **k: (admitted, ""))
    receipt = submit(setup, django_capture_on_commit_callbacks)
    monkeypatch.setattr(chat_jobs, "durable_seat_kind", lambda *a, **k: (resolved, ""))
    chat_jobs.run_job(receipt["id"])
    row = ChatJob.objects.get(pk=receipt["id"])
    assert row.status == "failed" and "changed its execution kind" in row.error
    setup[6].run.assert_not_called()


def test_chatbot_cannot_be_reclassified_by_stray_cli_params(setup, monkeypatch):
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint

    bp = ChatbotBlueprint(blueprint_id="chatbot", config={})
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=bp))
    setup[4]["params"] = {"cli": "opencode"}
    result = setup[3].post("/v1/chat/jobs/", setup[4], format="json")
    assert result.status_code == 400 and "does not execute a CLI route" in str(result.data)


def test_exact_custom_model_admission_refuses_denied_before_write(setup, monkeypatch):
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    cfg = {"llm":{"proof":{"provider":"litellm","base_url":"http://127.0.0.1:18290/v1",
                            "api_key":"fixture-key","model":"orchestration","model_ids":["orchestration","hidden"]}}}
    setup[0].is_staff = True
    setup[0].save()
    bp = ChatbotBlueprint(blueprint_id="chatbot",config=cfg)
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=bp))
    setup[4]["params"] = {"model":"proof","custom_model_id":"forbidden"}
    response = setup[3].post("/v1/chat/jobs/",setup[4],format="json")
    assert response.status_code == 400
    assert not ChatJob.objects.exists() and not ChatMessage.objects.exists()
    assert "exact model ID" in str(response.data)
    assert cfg["llm"]["proof"]["model"] == "orchestration"


def test_exact_custom_model_admission_persists_distinct_binding(setup, monkeypatch, django_capture_on_commit_callbacks):
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    cfg = {"llm":{"proof":{"provider":"litellm","base_url":"http://127.0.0.1:18290/v1",
                            "api_key":"fixture-key","model":"orchestration","model_ids":["orchestration","hidden"]}}}
    setup[0].is_staff = True
    setup[0].save()
    bp = ChatbotBlueprint(blueprint_id="chatbot",config=cfg)
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=bp))
    monkeypatch.setattr("swarm.views.blueprint_library_views.get_user_blueprint_library", lambda **_: {"custom":[]})
    setup[4]["params"] = {"model":"proof","custom_model_id":"hidden"}
    submit(setup,django_capture_on_commit_callbacks)
    job=ChatJob.objects.get()
    assert job.params["model"] == "proof" and job.params["custom_model_id"] == "hidden"
    assert bp._get_model_instance(bp.llm_profile_name).model == "hidden"
    assert cfg["llm"]["proof"]["model"] == "orchestration"


def test_exact_custom_model_respects_actual_company_policy(setup, monkeypatch):
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.models.company import Company
    cfg = {"llm":{"proof":{"provider":"litellm","base_url":"http://127.0.0.1:18290/v1",
                            "api_key":"fixture-key","model":"orchestration","model_ids":["orchestration","hidden"]}}}
    setup[0].is_staff = True
    setup[0].save()
    Company.objects.create(name="Exact model company",slug="exact-model-company",created_by=setup[0],
        model_policy={"mode":"denylist","denied_models":["hidden"]})
    bp = ChatbotBlueprint(blueprint_id="chatbot",config=cfg)
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=bp))
    monkeypatch.setattr("swarm.views.blueprint_library_views.get_user_blueprint_library", lambda **_: {"custom":[]})
    setup[4]["params"] = {"model":"proof","custom_model_id":"hidden"}
    response = setup[3].post("/v1/chat/jobs/",setup[4],format="json")
    assert response.status_code == 400 and "Company policy" in str(response.data)
    assert not ChatJob.objects.exists() and not ChatMessage.objects.exists()


def test_exact_custom_model_rejects_different_recipe_before_admission(setup):
    setup[4]["model"] = "chatbot"
    setup[4]["params"] = {"model": "proof", "custom_model_id": "hidden"}
    response = setup[3].post("/v1/chat/jobs/", setup[4], format="json")
    assert response.status_code == 400 and "exact owned API seat" in str(response.data)
    assert not ChatJob.objects.exists() and not ChatMessage.objects.exists()

def test_exact_custom_model_refuses_unreadable_seat_policy_store(setup, monkeypatch, tmp_path):
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.models.company import Company

    owner = setup[0]
    owner.is_staff = True
    owner.save()
    Company.objects.create(name="Owner company", slug="owner-company", created_by=owner)
    (tmp_path / "blueprint_library.json").write_text("{incomplete")
    monkeypatch.setattr("swarm.views.blueprint_library_views.get_user_config_dir_for_swarm", lambda: tmp_path)
    cfg = {"llm": {"proof": {"provider": "litellm", "base_url": "http://127.0.0.1:18290/v1",
                             "api_key": "fixture-key", "model": "orchestration"}}}
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(
        return_value=ChatbotBlueprint(blueprint_id="chatbot", config=cfg)))
    setup[4]["params"] = {"model": "proof", "custom_model_id": "hidden"}
    response = setup[3].post("/v1/chat/jobs/", setup[4], format="json")
    assert response.status_code == 400 and "policy could not be validated" in str(response.data)
    assert not ChatJob.objects.exists() and not ChatMessage.objects.exists()

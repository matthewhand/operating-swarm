from datetime import timedelta

import pytest
from django.utils import timezone
from rest_framework.test import APIClient

from swarm.core.chat_repository import ChatRepository
from swarm.middleware import get_or_create_preview_user
from swarm.models import ChatConversation, ChatJob

pytestmark = pytest.mark.django_db
ENDPOINT = "/v1/chat/backend-audit/"


def test_backend_audit_projects_owned_evidence_without_text_or_credentials(django_user_model):
    owner = django_user_model.objects.create_user(username="audit-owner")
    other = django_user_model.objects.create_user(username="audit-other")
    thread = ChatConversation.objects.create(pk="audit-thread", student=owner, agent_id="cli_agent")
    private_thread = ChatConversation.objects.create(pk="audit-private", student=other, agent_id="other-seat")
    secret = "private-prompt-content"
    ChatRepository.append_message(owner, thread.agent_id, thread.pk, {
        "role": "assistant", "content": secret,
        "cli_provenance": {"provider": "codex", "model": "cli-pinned-model",
                           "native_session_id": "secret-native-session", "origin": "execution"},
    })
    ChatRepository.append_message(owner, thread.agent_id, thread.pk, {
        "role": "assistant", "content": "Import may predate any server usage.", "rail_time_unknown": True,
        "cli_provenance": {"provider": "agy", "native_session_id": "old-native"},
    })
    ChatRepository.append_message(owner, thread.agent_id, thread.pk, {
        "role": "assistant", "content": "Secret error prose", "dispatch_failed": True,
    })
    ChatRepository.append_message(owner, thread.agent_id, thread.pk, {
        "role": "assistant", "content": "Another answer", "chat_cache_usage": {
            "gateway": "fallback", "model": "serving-model", "requested_model": "model-alias",
            "reported_model": "serving-model", "conversation_id": thread.pk,
        },
    })
    ChatRepository.append_message(other, private_thread.agent_id, private_thread.pk, {
        "role": "assistant", "content": secret, "cli_provenance": {"provider": "other-provider", "origin": "execution"},
    })
    chat = ChatConversation.objects.get(pk=thread.pk)
    chat.ui_events = [
        {"kind": "provider_switch", "ts": timezone.now().isoformat(), "provider_switch": {
            "id": "a"*32, "to_cli": "opencode", "state": "failed", "seed": secret, "route_binding": {"token": secret},
        }},
        {"kind": "provider_switch", "ts": timezone.now().isoformat(), "provider_switch": {
            "id": "b"*32, "to_cli": "codex", "state": "completed", "strategy": "restore_source",
            "destination_native_session": "secret-native-session",
        }},
    ]
    chat.save(update_fields=["ui_events"])
    job = ChatJob.objects.create(
        owner=owner, conversation=thread, request_id="877d6837-a9d1-40dd-bed2-baf79de8858a",
        lease_expires_at=timezone.now(), model="api_agent", status="failed",
        params={"provider": "openai-compatible", "model": "sk-forbidden-token", "api_key": secret},
        error=secret, messages=[{"role": "user", "content": secret}],
    )
    ChatJob.objects.create(
        owner=other, conversation=private_thread, request_id="852a35a8-49f1-477a-881a-930608ccce73",
        lease_expires_at=timezone.now()-timedelta(seconds=2), model="other-job", status="running",
    )

    client = APIClient()
    assert client.get(ENDPOINT).status_code in (401, 403)
    client.force_login(get_or_create_preview_user())
    assert client.get(ENDPOINT).status_code == 403
    client.force_login(owner)
    response = client.get(ENDPOINT)
    assert response.status_code == 200
    assert "private" in response["Cache-Control"] and "no-store" in response["Cache-Control"]
    body = response.json()
    assert len(body["rows"]) == 7
    assert not any(text in response.content.decode() for text in (
        secret, "Secret error prose", "secret-native-session", "other-provider", "other-job", "sk-forbidden-token",
    ))
    executed = next(row for row in body["rows"] if row.get("actual_provider") == "codex")
    assert executed["recorded_model"] == "cli-pinned-model" and executed["actual_model"] is None
    imported = next(row for row in body["rows"] if row.get("recorded_provider") == "agy")
    assert imported["status"] == "recorded" and imported["actual_provider"] is None and imported["at"] is None
    api = next(row for row in body["rows"] if row.get("gateway") == "fallback")
    assert api["requested_model"] == "model-alias" and api["actual_model"] == "serving-model"
    assert api["actual_provider"] is None
    failed_job = next(row for row in body["rows"] if row["id"] == f"job:{job.pk}")
    assert failed_job["status"] == "failed" and failed_job["requested_provider"] == "openai-compatible"
    assert failed_job["requested_model"] is None and failed_job.get("actual_provider") is None
    restored = next(row for row in body["rows"] if row["status"] == "restored")
    assert restored["actual_provider"] is None

    client.force_login(other)
    other_rows = client.get(ENDPOINT).json()["rows"]
    assert {row["status"] for row in other_rows} == {"completed", "lease_expired"}
    assert {row["seat"] for row in other_rows} == {"other-seat", "other-job"}

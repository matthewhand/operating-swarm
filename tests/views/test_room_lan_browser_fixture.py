"""Opt-in Chromium test against a disposable Django room and a local worker stub."""
import functools
import os
import subprocess
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest
from django.contrib.auth import get_user_model
from django.middleware.csrf import _get_new_csrf_string
from rest_framework.test import APIClient

from swarm.core import chat_jobs
from swarm.core.kind_bases import ApiKindBase
from swarm.models import ChatJob, ChatMessage, ChatRoomParticipant


class FixtureStaticFiles(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


@pytest.mark.django_db(transaction=True)
@pytest.mark.skipif(os.environ.get("OSWARM_ROOM_BROWSER") != "1", reason="Opt-in local Chromium fixture")
def test_room_lan_http_browser(live_server, monkeypatch):
    owner = get_user_model().objects.create_user(username="fixture-room-owner")
    client = APIClient()
    client.force_login(owner)
    csrf = _get_new_csrf_string()
    client.cookies["csrftoken"] = csrf
    worker = MagicMock(spec=ApiKindBase, approval_required=False)
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=worker))
    monkeypatch.setattr("swarm.views.blueprint_library_views.get_user_blueprint_library",
                        lambda: {"custom": []})
    monkeypatch.setattr("swarm.views.utils.get_available_blueprints_sync", lambda: {
        "api_agent": {"class_type": ApiKindBase, "metadata": {"rail": True, "name": "Fixture API Agent"}},
        "chatbot": {"class_type": ApiKindBase, "metadata": {"rail": False}},
        "reviewer": {"class_type": ApiKindBase, "metadata": {"rail": True, "name": "Fixture Reviewer"}},
    })
    calls = []

    def run_local_fixture(job_id):
        job = ChatJob.objects.get(pk=job_id)
        assert job.owner_id == owner.pk
        assert job.model in ("api_agent", "reviewer")
        calls.append(job.model)
        answer = "ROOM-OK" if job.model == "api_agent" else "REVIEW-OK"
        chat_jobs.finish_job(job_id, "completed", answer=answer)

    monkeypatch.setattr(chat_jobs, "spawn_job", run_local_fixture)
    created = client.post("/v1/rooms/", {"title": "Fixture HTTP room", "agent_id": "api_agent"},
                          format="json", HTTP_X_CSRFTOKEN=csrf)
    assert created.status_code == 201, created.data
    ChatRoomParticipant.objects.create(room_id=created.data["id"], kind="agent", agent_id="reviewer")
    frontend = Path(__file__).resolve().parents[2] / "webui" / "frontend"
    handler = functools.partial(FixtureStaticFiles, directory=frontend / "dist")
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as preview:
        thread = threading.Thread(target=preview.serve_forever, daemon=True)
        thread.start()
        try:
            env = {
                **os.environ,
                "PLAYWRIGHT_BASE_URL": f"http://room-fixture.test:{preview.server_port}",
                "PLAYWRIGHT_WORKERS": "1",
                "OSWARM_FIXTURE_BACKEND": live_server.url,
                "OSWARM_FIXTURE_SESSION": client.cookies["sessionid"].value,
                "OSWARM_FIXTURE_CSRF": csrf,
                "OSWARM_FIXTURE_ROOM": created.data["id"],
            }
            subprocess.run(
                ["node_modules/.bin/playwright", "test", "e2e/room-lan-http-fixture.spec.ts"],
                cwd=frontend, env=env, check=True, timeout=70,
            )
        finally:
            preview.shutdown()
            thread.join(timeout=5)
    assert calls == ["api_agent", "reviewer"]
    assert ChatJob.objects.filter(owner=owner).count() == 2
    assert list(ChatMessage.objects.filter(conversation_id=created.data["conversation_id"])
                .order_by("pk").values_list("sender", "content")) == [
        ("user", "Return the harmless room fixture result."),
        ("assistant", "ROOM-OK"),
        ("user", "Keep this second agent draft until I send it."),
        ("assistant", "REVIEW-OK"),
    ]

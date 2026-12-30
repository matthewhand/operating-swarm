"""Hermes external sessions hydrate instead of rendering blank.

Picking a Hermes gateway session lands on
``/chat?remote=hermes&session=<sid>`` and GETs
``/chat/thread/?agent=remote:hermes&conversation_id=remote-hermes-<sid>``.
Django has no local rows for that conversation, so the view asks the Hermes
gateway for the session's messages (``GET /api/sessions/{sid}/messages``) and
maps them into transcript rows; a harness miss stays an honest empty.
"""

from __future__ import annotations

from unittest import mock

import pytest
from django.contrib.auth import get_user_model
from django.test import Client

# Must precede any remote_impls import: remotes' wiring installs the impl
# attribute shims at import time (import-order cycle).
from swarm.core import remotes  # noqa: F401

H_CID = "remote-hermes-run_1"


@pytest.fixture(autouse=True)
def configured_profile(monkeypatch):
    config = {"remotes": {"hermes": {"base_url": "https://example.invalid"}}}
    monkeypatch.setattr(remotes, "load_raw_config", lambda *args, **kwargs: (config, None))
    return config


@pytest.fixture
def user(db):
    return get_user_model().objects.create_user(username="hermes-hydrate-user", password="pw")


@pytest.fixture
def client(user):
    c = Client()
    c.login(username="hermes-hydrate-user", password="pw")
    return c


@pytest.mark.django_db
def test_hermes_session_hydrates_turns_from_gateway(client):
    fetched: dict = {}

    def fake_http_json(method, url, **kwargs):
        fetched["method"] = method
        fetched["url"] = url
        if url.endswith("/messages"):
            return mock.Mock(
                status=200,
                body={
                    "object": "list",
                    "session_id": "run_1",
                    "data": [
                        {"role": "user", "content": "Remember ZEBRA-42"},
                        {"role": "assistant", "content": "STORED"},
                        {"role": "tool", "tool_name": "terminal", "content": "{}"},
                    ],
                },
            )
        return mock.Mock(status=404, body={})

    with mock.patch("swarm.core.remote_impls.hermes.R.http_json", side_effect=fake_http_json):
        resp = client.get(f"/chat/thread/?agent=remote:hermes&conversation_id={H_CID}")
    assert resp.status_code == 200
    body = resp.json()
    contents = [row.get("content") for row in body["messages"]]
    assert "Remember ZEBRA-42" in contents
    assert "STORED" in contents
    assert fetched["method"] == "GET"
    assert "run_1" in fetched["url"]


@pytest.mark.django_db
def test_hermes_hydrate_is_honest_when_gateway_unreachable(client):
    with mock.patch(
        "swarm.core.remote_impls.hermes.R.http_json",
        side_effect=OSError("conn refused"),
    ):
        resp = client.get(f"/chat/thread/?agent=remote:hermes&conversation_id={H_CID}")
    assert resp.status_code == 200
    assert resp.json()["messages"] == []


@pytest.mark.django_db
def test_local_rows_still_win_over_hermes_backfill(client, user):
    from swarm.core import chat_store

    chat_store.save(
        chat_store.user_key_for(user),
        "remote_harness",
        [{"role": "user", "content": "local row"}],
        conversation_id=H_CID,
        session_id=H_CID,
    )
    with mock.patch(
        "swarm.core.remote_impls.hermes.R.http_json",
        side_effect=AssertionError("gateway must not be fetched when local rows exist"),
    ) as probe:
        resp = client.get(f"/chat/thread/?agent=remote:hermes&conversation_id={H_CID}")
    assert resp.status_code == 200
    contents = [row.get("content") for row in resp.json()["messages"]]
    assert "local row" in contents
    assert probe.call_count == 0


def test_custom_instance_hydrates_only_while_configured(client, configured_profile):
    configured_profile["remotes"]["studio"] = {"kind": "hermes", "base_url": "https://example.invalid/p/lab"}
    params = {"agent": "remote:studio", "conversation_id": "remote-studio-first"}
    with mock.patch.object(remotes, "http_json", return_value=remotes.HttpResult(
        200, {"session_id": "first", "data": [{"role": "assistant", "content": "First history"}]}
    )) as request:
        data = client.get("/chat/thread/", params).json()
        assert data["messages"][0]["content"] == "First history"
        assert request.call_args.args[1].endswith("/p/lab/api/sessions/first/messages")
        configured_profile["remotes"].clear()
        data = client.get("/chat/thread/", {"agent": "remote:hermes", "conversation_id": H_CID}).json()
        assert not data["messages"]
        request.assert_called_once()



def test_first_send_requires_readable_matching_history(user, configured_profile):
    from swarm.core.native_session_history import NativeHistoryUnavailable, first_turn_history

    params = {"remote": "hermes", "session_id": "first", "op": "send"}
    with mock.patch.object(remotes, "http_json") as request:
        for status, data in [(503, {}), (200, {}), (200, {"session_id": "other", "messages": []})]:
            request.return_value = remotes.HttpResult(status, data)
            with pytest.raises(NativeHistoryUnavailable):
                first_turn_history(user, "remote-hermes-first", params)
        request.return_value = remotes.HttpResult(200, {"session_id": "first", "messages": []})
        assert first_turn_history(user, "remote-hermes-first", params) == []

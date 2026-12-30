"""API tests for /v1/remotes/."""
from __future__ import annotations

import json
from unittest.mock import patch

import pytest
from rest_framework.test import APIClient

from swarm.core.remotes import HealthResult, OperateResult, RemoteError, RemoteSpec


@pytest.fixture
def api_client():
    client = APIClient()
    from django.conf import settings

    if getattr(settings, "ENABLE_API_AUTH", False) and getattr(settings, "SWARM_API_KEY", None):
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {settings.SWARM_API_KEY}")
    return client


def _spec(rid: str = "hermes") -> RemoteSpec:
    return RemoteSpec(
        id=rid,
        title="t",
        host_label="box",
        base_url="http://198.51.100.36:8642",
        api_key="${HERMES_API_KEY}",
        notes="n",
        source="default",
    )


class TestRemotesList:
    @patch("swarm.views.remotes_api.remotes_core.list_team_members")
    @patch("swarm.views.remotes_api.remotes_core.list_configured_remotes")
    @patch("swarm.views.remotes_api.remotes_core.load_all_remotes")
    def test_list(self, mock_load, mock_configured, mock_members, api_client):
        mock_load.return_value = {"hermes": _spec()}
        mock_configured.return_value = []
        mock_members.return_value = [{"id": "hermes", "talk": "consult_hermes", "placed": False}]
        resp = api_client.get("/v1/remotes/")
        assert resp.status_code == 200
        data = resp.json()
        assert data["object"] == "list"
        assert data["data"][0]["id"] == "hermes"
        assert data["data"][0]["api_key_set"] is False
        assert data["configured"] == []
        assert any(k["id"] == "omb" and k["label"] == "OpenMousBot" for k in data["kinds"])
        assert all(k["label"] != "OMB" for k in data["kinds"])
        assert "team_members" in data
        assert data["vocabulary"]["not_teams_page"]
        assert any(m["talk"] == "consult_hermes" for m in data["team_members"])
        assert any(k["id"] == "herdr" and k["label"] == "Herdr" for k in data["kinds"])
        assert any(k["id"] == "omb" and k["label"] == "OpenMousBot" for k in data["kinds"])

    @patch("swarm.views.remotes_api.remotes_core.list_team_members")
    @patch("swarm.views.remotes_api.remotes_core.list_configured_remotes")
    @patch("swarm.views.remotes_api.remotes_core.load_all_remotes")
    def test_list_never_publishes_capabilities_operate(self, mock_load, mock_configured, mock_members, api_client):
        """#1672 — the SPA reads no remote capability other than `sessions`.

        `operate` used to ship as True for omb/rakazo while every computer op
        answered `computer_operate_unwired`, and nothing in the SPA read it.
        The wire must not offer a control the server cannot back up.
        """
        mock_load.return_value = {"hermes": _spec(), "omb": _spec("omb")}
        mock_configured.return_value = [_spec("omb")]
        mock_members.return_value = []
        resp = api_client.get("/v1/remotes/")
        assert resp.status_code == 200
        data = resp.json()
        rows = list(data["kinds"]) + list(data["data"]) + list(data["configured"])
        assert rows, "expected catalog, data and configured rows"
        for row in rows:
            caps = row["capabilities"]
            assert "operate" not in caps, row["id"]
            # Inventory-only Orca and scoped OpenRig omit generic list and send.
            assert caps["list"] == (row["id"] not in {"orca", "openrig"})
            assert caps["send"] == (row["id"] not in {"orca", "herdr", "openrig"})
            assert caps["health"] == (row["id"] != "openrig")
        omb = next(row for row in data["kinds"] if row["id"] == "omb")
        assert "sessions" in omb["capabilities"]

    @patch("swarm.core.remotes.load_remote")
    @patch("swarm.views.remotes_api.remotes_core.list_team_members")
    @patch("swarm.views.remotes_api.remotes_core.list_configured_remotes")
    @patch("swarm.views.remotes_api.remotes_core.load_all_remotes")
    def test_computer_operate_still_refuses_with_a_gap(
        self, mock_load, mock_configured, mock_members, mock_load_remote, api_client
    ):
        """#1672 — removing the flag did not remove the honest refusal.

        The gap, not a capability key, is what a client is told, so it must
        still arrive on the wire with the reason attached.
        """
        mock_load.return_value = {}
        mock_configured.return_value = []
        mock_members.return_value = []
        mock_load_remote.return_value = _spec("omb")
        resp = api_client.post(
            "/v1/remotes/omb/operate/", {"op": "computer-status"}, format="json"
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is False
        assert body["gap"] in {"computer_operate_unwired", "computer_not_supported"}
        assert "ADR-007" in body["detail"]


class TestHerdrKind:
    def test_unknown_herdr_get_is_clear_error(self, api_client):
        with patch(
            "swarm.views.remotes_api.remotes_core.load_remote",
            side_effect=RemoteError("Herdr remote is not configured. Add kind=herdr in Settings"),
        ):
            resp = api_client.get("/v1/remotes/herdr/")
        assert resp.status_code == 404
        assert "not configured" in resp.json()["error"]

    @patch("swarm.views.remotes_api.remotes_core.persist_remote")
    def test_patch_adds_herdr(self, mock_persist, api_client):
        spec = RemoteSpec(
            id="herdr",
            title="Herdr",
            host_label="",
            base_url="http://127.0.0.1:9",
            api_key="${HERDR_API_KEY}",
            source="config",
        )
        mock_persist.return_value = (spec, "/tmp/swarm_config.json")
        resp = api_client.patch(
            "/v1/remotes/herdr/",
            {"base_url": "http://127.0.0.1:9", "api_key": "${HERDR_API_KEY}"},
            format="json",
        )
        assert resp.status_code == 200
        assert resp.json()["id"] == "herdr"
        assert resp.json()["kind"] == "herdr"
        assert "sk-" not in json.dumps(resp.json())

    @patch("swarm.views.remotes_api.remotes_core.persist_remote")
    def test_create_herdr_ssh(self, mock_persist, api_client):
        spec = RemoteSpec(
            id="herdr",
            title="Herdr",
            host_label="",
            base_url="",
            source="config",
            herdr_mode="ssh",
            ssh_host="herdr.example.test",
            ssh_user="herdr",
            ssh_identity_env="HERDR_SSH_IDENTITY",
        )
        mock_persist.return_value = (spec, "/tmp/swarm_config.json")
        resp = api_client.post(
            "/v1/remotes/",
            {
                "kind": "herdr",
                "herdr_mode": "ssh",
                "ssh_host": "herdr.example.test",
                "ssh_user": "herdr",
                "ssh_identity_env": "HERDR_SSH_IDENTITY",
                "ssh_agent": True,
            },
            format="json",
        )
        assert resp.status_code == 201
        mock_persist.assert_called_once()
        kwargs = mock_persist.call_args.kwargs
        assert kwargs["herdr_mode"] == "ssh"
        assert kwargs["ssh_host"] == "herdr.example.test"
        assert kwargs["ssh_user"] == "herdr"
        assert kwargs["ssh_identity_env"] == "HERDR_SSH_IDENTITY"
        body = resp.json()
        assert body["transport"] == "ssh"
        assert body["ssh_shaped"] is True
        assert "BEGIN" not in json.dumps(body)

    @patch("swarm.views.remotes_api.remotes_core.persist_remote")
    def test_create(self, mock_persist, api_client):
        spec = _spec("omb")
        spec.title = "OpenMousBot"
        mock_persist.return_value = (spec, "/tmp/swarm_config.json")
        resp = api_client.post(
            "/v1/remotes/",
            {"kind": "omb", "base_url": "http://127.0.0.1:8802"},
            format="json",
        )
        assert resp.status_code == 201
        mock_persist.assert_called_once()
        body = resp.json()
        assert body["id"] == "omb"
        assert body["label"] == "OpenMousBot"
        assert body["persisted_to"] == "/tmp/swarm_config.json"


class TestRemoteDetail:
    @patch("swarm.views.remotes_api.remotes_core.load_remote")
    def test_get(self, mock_load, api_client):
        mock_load.return_value = _spec()
        resp = api_client.get("/v1/remotes/hermes/")
        assert resp.status_code == 200
        assert resp.json()["base_url"] == "http://198.51.100.36:8642"

    @patch("swarm.views.remotes_api.remotes_core.load_remote")
    def test_unknown(self, mock_load, api_client):
        mock_load.side_effect = RemoteError("Unknown remote 'nope'")
        resp = api_client.get("/v1/remotes/nope/")
        assert resp.status_code == 404

    @patch("swarm.views.remotes_api.remotes_core.persist_remote")
    def test_patch_persists(self, mock_persist, api_client):
        mock_persist.return_value = (_spec(), "/tmp/swarm_config.json")
        resp = api_client.patch(
            "/v1/remotes/hermes/",
            {"base_url": "http://198.51.100.36:8642", "api_key": "${HERMES_API_KEY}"},
            format="json",
        )
        assert resp.status_code == 200
        mock_persist.assert_called_once()
        assert resp.json()["persisted_to"] == "/tmp/swarm_config.json"

    def test_patch_empty(self, api_client):
        resp = api_client.patch("/v1/remotes/hermes/", {}, format="json")
        assert resp.status_code == 400

    @patch("swarm.views.remotes_api.remotes_core.persist_remote")
    def test_patch_title_round_trips_as_label(self, mock_persist, api_client):
        """#503: PATCH a title, GET-style payload reports it as label."""
        named = _spec("hermes-2")
        named.kind = "hermes"
        named.title = "Hermes (box-a)"
        mock_persist.return_value = (named, "/tmp/swarm_config.json")
        resp = api_client.patch(
            "/v1/remotes/hermes-2/",
            {"title": "Hermes (box-a)"},
            format="json",
        )
        assert resp.status_code == 200
        # The title reached persist_remote, not dropped on the floor.
        assert mock_persist.call_args.kwargs.get("title") == "Hermes (box-a)"
        assert resp.json()["label"] == "Hermes (box-a)"

    @patch("swarm.views.remotes_api.remotes_core.persist_remote")
    def test_patch_title_clear_restores_derived_label(self, mock_persist, api_client):
        """#503: clearing the title (empty string) re-derives the label."""
        derived = _spec()
        derived.title = "Hermes Agent (hermes)"
        mock_persist.return_value = (derived, "/tmp/swarm_config.json")
        resp = api_client.patch("/v1/remotes/hermes/", {"title": ""}, format="json")
        assert resp.status_code == 200
        assert mock_persist.call_args.kwargs.get("title") == ""
        # _spec has no instance id, so the bare-kind label is used.
        assert resp.json()["label"] != "TrueForge (box-a)"

    @patch("swarm.views.remotes_api.remotes_core.delete_remote")
    def test_delete(self, mock_delete, api_client):
        mock_delete.return_value = ("omb", "/tmp/swarm_config.json")
        resp = api_client.delete("/v1/remotes/omb/")
        assert resp.status_code == 200
        assert resp.json()["deleted"] is True
        mock_delete.assert_called_once()

    @patch("swarm.views.remotes_api.remotes_core.delete_remote")
    def test_delete_missing(self, mock_delete, api_client):
        mock_delete.side_effect = RemoteError("Remote 'omb' is not configured")
        resp = api_client.delete("/v1/remotes/omb/")
        assert resp.status_code == 404

    @patch("swarm.views.remotes_api.remotes_core.persist_remote")
    def test_patch_swarm_refuses_self(self, mock_persist, api_client):
        mock_persist.side_effect = RemoteError(
            "Refusing to nest this server as its own remote "
            "(base_url http://127.0.0.1:8000 matches this process listen URL)."
        )
        resp = api_client.patch(
            "/v1/remotes/swarm/",
            {"base_url": "http://127.0.0.1:8000", "api_key": "${CHANGE_ME}"},
            format="json",
        )
        assert resp.status_code == 400
        assert "own remote" in resp.json()["error"]


class TestRemoteHealth:
    @patch("swarm.views.remotes_api.remotes_core.check_health")
    def test_down_is_200_report(self, mock_health, api_client):
        mock_health.return_value = HealthResult(
            remote="hermes", ok=False, state="DOWN", detail="tcp refused"
        )
        resp = api_client.post("/v1/remotes/hermes/health/")
        assert resp.status_code == 200
        assert resp.json()["state"] == "DOWN"
        assert resp.json()["ok"] is False

    def test_unknown_remote(self, api_client):
        resp = api_client.post("/v1/remotes/nope/health/")
        assert resp.status_code == 404


class TestRemoteOperate:
    @patch("swarm.views.remotes_api.remotes_core.operate")
    def test_exact_thread_send_does_not_substitute_session_for_bot(self, mock_op, api_client):
        body = {"op": "send-thread", "thread_id": "wanted", "send_id": "test-id", "session_id": "old", "prompt": "hi"}
        assert api_client.post("/v1/remotes/omb/operate/", body, format="json").status_code == 400
        mock_op.assert_not_called()
        mock_op.return_value = OperateResult("omb", "send-thread", True, "replied")
        body["target"] = "chosen-bot"
        assert api_client.post("/v1/remotes/omb/operate/", body, format="json").status_code == 200
        assert mock_op.call_args.args == ("omb", "send-thread")
        assert mock_op.call_args.kwargs["target"] == "chosen-bot"
        assert mock_op.call_args.kwargs["thread_id"] == "wanted"
        assert mock_op.call_args.kwargs["send_id"] == "test-id"

    @patch("swarm.views.remotes_api.remotes_core.operate")
    def test_list(self, mock_op, api_client):
        mock_op.return_value = OperateResult(
            remote="omb", op="list", ok=True, detail="listed", data={"bots": []}
        )
        resp = api_client.post("/v1/remotes/omb/operate/", {"op": "list"}, format="json")
        assert resp.status_code == 200
        assert resp.json()["ok"] is True
        mock_op.assert_called_once()
        kwargs = mock_op.call_args.kwargs
        assert kwargs.get("session_id") in (None, "")

    @patch("swarm.views.remotes_api.remotes_core.operate")
    def test_send_forwards_session_id(self, mock_op, api_client):
        mock_op.return_value = OperateResult(
            remote="anythingllm", op="send", ok=True, detail="replied", data={"response": "pong"}
        )
        resp = api_client.post(
            "/v1/remotes/anythingllm/operate/",
            {
                "op": "send",
                "prompt": "hi",
                "target": "ws:thread",
                "session_id": "ws:thread",
            },
            format="json",
        )
        assert resp.status_code == 200
        kwargs = mock_op.call_args.kwargs
        assert kwargs["session_id"] == "ws:thread"
        assert kwargs["target"] == "ws:thread"
        assert kwargs["prompt"] == "hi"

    @patch("swarm.views.remotes_api.remotes_core.operate")
    def test_send_forwards_session_id_and_query(self, mock_op, api_client):
        mock_op.return_value = OperateResult(
            remote="anythingllm", op="send", ok=True, detail="replied"
        )
        resp = api_client.post(
            "/v1/remotes/anythingllm/operate/",
            {
                "op": "send",
                "prompt": "hi",
                "session_id": "docs:thread-1",
                "query": "hacker",
            },
            format="json",
        )
        assert resp.status_code == 200
        kwargs = mock_op.call_args.kwargs
        assert kwargs["session_id"] == "docs:thread-1"
        assert kwargs["query"] == "hacker"

    @patch("swarm.views.remotes_api.remotes_core.operate")
    def test_forwards_session_id_and_query(self, mock_op, api_client):
        mock_op.return_value = OperateResult(
            remote="openwebui", op="list", ok=True, detail="listed", data={"sessions": []}
        )
        resp = api_client.post(
            "/v1/remotes/openwebui/operate/",
            {"op": "list", "query": "hacker", "session_id": "abc"},
            format="json",
        )
        assert resp.status_code == 200
        mock_op.assert_called_once()
        kwargs = mock_op.call_args.kwargs
        assert kwargs.get("query") == "hacker"
        assert kwargs.get("session_id") == "abc"

    @patch("swarm.views.remotes_api.remotes_core.operate")
    def test_send_forwards_session_id_and_query(self, mock_op, api_client):
        mock_op.return_value = OperateResult(
            remote="flowise", op="send", ok=True, detail="replied"
        )
        resp = api_client.post(
            "/v1/remotes/flowise/operate/",
            {
                "op": "send",
                "prompt": "hi",
                "session_id": "support-bot:chat-1",
                "query": "onboarding",
            },
            format="json",
        )
        assert resp.status_code == 200
        kwargs = mock_op.call_args.kwargs
        assert kwargs["session_id"] == "support-bot:chat-1"
        assert kwargs["query"] == "onboarding"

    @patch("swarm.views.remotes_api.remotes_core.operate")
    def test_swarm_send(self, mock_op, api_client):
        mock_op.return_value = OperateResult(
            remote="swarm",
            op="send",
            ok=True,
            detail="sent nested swarm turn",
            data={"model": "echo"},
        )
        resp = api_client.post(
            "/v1/remotes/swarm/operate/",
            {"op": "send", "prompt": "ping", "target": "echo"},
            format="json",
        )
        assert resp.status_code == 200
        assert resp.json()["ok"] is True
        assert resp.json()["remote"] == "swarm"


class TestRemoteRoutines:
    @patch("swarm.views.remotes_api.remotes_core.operate")
    def test_routines_get(self, mock_op, api_client):
        mock_op.return_value = OperateResult(
            remote="trueforge",
            op="routines",
            ok=True,
            detail="TrueForge listed 1 routine(s)",
            data={"routines": [{"name": "Routine 1", "cron": "0 * * * *"}]},
        )
        resp = api_client.get("/v1/remotes/trueforge/routines/")
        assert resp.status_code == 200
        assert resp.json()["ok"] is True
        assert resp.json()["remote"] == "trueforge"
        assert len(resp.json()["data"]["routines"]) == 1
        mock_op.assert_called_once_with("trueforge", "routines")

    def test_routines_unknown_remote(self, api_client):
        resp = api_client.get("/v1/remotes/nonexistent_xyz/routines/")
        assert resp.status_code == 404


class TestAgentTeam:
    @patch("swarm.views.remotes_api.remotes_core.agent_team_public")
    def test_get(self, mock_pub, api_client):
        mock_pub.return_value = {
            "object": "agent_team",
            "members": ["hermes", "omb", "rakazo"],
            "team_members": [
                {"id": "hermes", "placed": True, "talk": "consult_hermes"},
            ],
            "not": "/v1/teams/ LLM-profile aliases (Profiles)",
        }
        resp = api_client.get("/v1/agent-team/")
        assert resp.status_code == 200
        assert resp.json()["object"] == "agent_team"
        assert "Profiles" in resp.json()["not"]

    @patch("swarm.views.remotes_api.remotes_core.agent_team_public")
    @patch("swarm.views.remotes_api.remotes_core.persist_agent_team")
    def test_patch_members(self, mock_persist, mock_pub, api_client):
        mock_persist.return_value = (["hermes"], "/tmp/swarm_config.json")
        mock_pub.return_value = {
            "object": "agent_team",
            "members": ["hermes"],
            "team_members": [
                {"id": "hermes", "placed": True},
                {"id": "omb", "placed": False},
                {"id": "rakazo", "placed": False},
            ],
        }
        resp = api_client.patch(
            "/v1/agent-team/",
            {"members": ["hermes"]},
            format="json",
        )
        assert resp.status_code == 200
        mock_persist.assert_called_once()
        assert resp.json()["persisted_to"] == "/tmp/swarm_config.json"
        assert resp.json()["members"] == ["hermes"]

    @patch("swarm.views.remotes_api.remotes_core.agent_team_public")
    @patch("swarm.views.remotes_api.remotes_core.unplace_team_member")
    def test_patch_unplace(self, mock_unplace, mock_pub, api_client):
        mock_unplace.return_value = (["hermes", "omb"], "/tmp/swarm_config.json")
        mock_pub.return_value = {"object": "agent_team", "members": ["hermes", "omb"]}
        resp = api_client.patch("/v1/agent-team/", {"unplace": "rakazo"}, format="json")
        assert resp.status_code == 200
        mock_unplace.assert_called_once()

    def test_patch_empty(self, api_client):
        resp = api_client.patch("/v1/agent-team/", {}, format="json")
        assert resp.status_code == 400


@pytest.mark.parametrize("payload", [None, [], {"models": None}, {"models": ["", 123]}])
def test_models_malformed_success_is_a_typed_failure(api_client, payload):
    result = OperateResult("hermes", "models", True, "ok", data=payload)
    with patch("swarm.views.remotes_api.remotes_core.operate", return_value=result):
        response = api_client.post("/v1/remotes/hermes/operate/", {"op": "models"}, format="json")
    assert response.status_code == 200
    assert not response.json()["ok"]
    assert response.json()["gap"] == "remote_models_unavailable"
    assert not (response.json().get("data") or {}).get("scope")


def test_create_is_conflict_for_existing_canonical_id_and_patch_still_updates(api_client, tmp_path, monkeypatch):
    from swarm.core import remotes

    path = tmp_path / "config.json"
    monkeypatch.setattr(remotes, "resolve_config_path", lambda override=None: path)
    payload = {"kind": "hermes", "id": "test-profile", "title": "Original", "base_url": "http://example.test"}
    assert api_client.post("/v1/remotes/", payload, format="json").status_code == 201
    original = path.read_bytes()
    for identifier in ("test-profile", " TEST-PROFILE "):
        result = api_client.post("/v1/remotes/", {**payload, "id": identifier, "title": "Overwrite"}, format="json")
        assert result.status_code == 409
        assert result.json()["code"] == "remote_id_conflict"
        assert path.read_bytes() == original
    result = api_client.patch("/v1/remotes/test-profile/", {"title": "Renamed"}, format="json")
    assert result.status_code == 200
    assert json.loads(path.read_bytes())["remotes"]["test-profile"]["title"] == "Renamed"


def test_concurrent_create_has_one_winner(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from swarm.core import remotes

    path = tmp_path / "config.json"
    monkeypatch.setattr("swarm.core.config_ownership.refresh_app_config", lambda cfg: None)
    barrier = Barrier(2)

    def create(title):
        barrier.wait()
        try:
            remotes.persist_remote("test-profile", kind="hermes", title=title, config_path=path, create_only=True)
            return title
        except remotes.RemoteAlreadyConfigured:
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(create, ("First", "Second")))
    [winner] = [result for result in results if result is not None]
    assert json.loads(path.read_bytes())["remotes"]["test-profile"]["title"] == winner


@pytest.mark.parametrize("address", [{}, {"session_id": "api_1"}, {"target": "api_1"},
                                      {"session_id": "api_1", "target": "api_2"},
                                      {"session_id": "api_1", "bot_id": "api_1"},
                                      {"session_id": "api_1", "target": "", "bot_id": "api_1"}])
def test_diagnostic_send_requires_two_matching_explicit_route_fields(api_client, address):
    with patch("swarm.views.remotes_api.remotes_core.operate") as operate:
        resp = api_client.post("/v1/remotes/hermes/operate/",
                               {"op": "diagnostic-send", "prompt": "Test", **address}, format="json")
    assert resp.status_code == 400
    operate.assert_not_called()


def test_anonymous_cannot_operate_an_exact_hermes_conversation(api_client):
    with patch("swarm.views.remotes_api.remotes_core.operate") as operate:
        response = api_client.post("/v1/remotes/hermes/operate/", {
            "op": "diagnostic-send", "prompt": "fixture", "session_id": "api-fixture", "target": "api-fixture",
        }, format="json")
    assert response.status_code == 403
    operate.assert_not_called()


@pytest.mark.parametrize("required", [False, True])
def test_unavailable_native_model_catalog_retains_exact_selection_policy_scope(api_client, required):
    result = OperateResult("hermes", "models", False, "No selectable models available.",
                           data={"models": [], "required": required})
    with patch("swarm.views.remotes_api.remotes_core.operate", return_value=result):
        response = api_client.post("/v1/remotes/hermes/operate/", {"op": "models"}, format="json")
    assert response.status_code == 200
    body = response.json()
    assert not body["ok"]
    assert body["data"]["required"] is required
    assert body["data"]["models"] == []
    assert isinstance(body["data"]["scope"], str) and body["data"]["scope"]

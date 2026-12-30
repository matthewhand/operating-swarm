"""Desktop pool hub connection settings API (Settings -> Desktop pool)."""

from __future__ import annotations

import json
import os
import stat
import urllib.error
from types import SimpleNamespace

import pytest
from rest_framework.test import APIClient

from swarm.core import desktop_pool as dp
from swarm.views import desktop_pool_settings_api as settings_api

URL = "/v1/settings/desktop-pool/"
TEST_URL = "/v1/settings/desktop-pool/test/"
SAVED_TOKEN = "saved-token-abcdef1234"
ENV_TOKEN = "env-token-zzzzzz9876"


def _operator_client():
    api = APIClient()
    api.force_authenticate(user=SimpleNamespace(is_authenticated=True, is_staff=True))
    return api


def _plain_client():
    api = APIClient()
    api.force_authenticate(user=SimpleNamespace(is_authenticated=True, is_staff=False, is_superuser=False))
    return api


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch, tmp_path):
    for name in ("DESKTOP_POOL_URL", "DESKTOP_POOL_HUB_URL", "DESKTOP_POOL_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("DESKTOP_POOL_TOKEN_FILE", str(tmp_path / "no-such.token"))


def _mode(path) -> int:
    return stat.S_IMODE(os.stat(path).st_mode)


def test_get_reports_defaults_and_sources():
    r = _operator_client().get(URL)
    assert r.status_code == 200
    body = r.json()
    assert body["hub_url"] == dp.DEFAULT_DESKTOP_POOL_URL
    assert body["url_source"] == "none"
    assert body["has_token"] is False
    assert body["token_source"] == "none"
    assert body["token_preview"] == ""


def test_patch_saves_url_and_token_with_private_permissions_and_no_echo():
    api = _operator_client()
    r = api.patch(URL, {"hub_url": "http://hub.example.test:8865/mcp", "token": SAVED_TOKEN}, format="json")
    assert r.status_code == 200, r.content
    body = r.json()
    assert body["hub_url"] == "http://hub.example.test:8865/mcp"
    assert body["url_source"] == "settings"
    assert body["has_token"] is True
    assert body["token_source"] == "settings"
    assert body["token_preview"].endswith("1234")
    assert SAVED_TOKEN not in r.content.decode()

    token_path = dp.saved_hub_token_path()
    assert token_path.is_file()
    assert _mode(token_path) == 0o600
    assert token_path.read_text().strip() == SAVED_TOKEN
    assert _mode(dp.saved_hub_settings_path()) == 0o600

    got = api.get(URL)
    assert SAVED_TOKEN not in got.content.decode()
    assert got.json()["token_preview"].endswith("1234")


def test_runtime_uses_saved_settings_over_env_without_restart(monkeypatch):
    monkeypatch.setenv("DESKTOP_POOL_URL", "http://env-hub.example.test/mcp")
    monkeypatch.setenv("DESKTOP_POOL_TOKEN", ENV_TOKEN)
    assert dp._resolve_hub_settings() == ("http://env-hub.example.test/mcp", ENV_TOKEN)
    r = _operator_client().patch(
        URL, {"hub_url": "http://saved-hub.example.test/mcp", "token": SAVED_TOKEN}, format="json"
    )
    assert r.status_code == 200
    assert dp._resolve_hub_settings() == ("http://saved-hub.example.test/mcp", SAVED_TOKEN)
    spec = dp.apply_saved_hub_connection(
        {"name": "desktop-pool", "url": "http://spec.example.test/mcp", "headers": {"Authorization": "Bearer x"}}
    )
    assert spec["url"] == "http://saved-hub.example.test/mcp"
    assert spec["headers"]["Authorization"] == f"Bearer {SAVED_TOKEN}"


def test_clear_token_falls_back_to_env(monkeypatch):
    monkeypatch.setenv("DESKTOP_POOL_TOKEN", ENV_TOKEN)
    api = _operator_client()
    api.patch(URL, {"token": SAVED_TOKEN}, format="json")
    assert api.get(URL).json()["token_source"] == "settings"

    r = api.patch(URL, {"clear_token": True}, format="json")
    assert r.status_code == 200
    body = r.json()
    assert body["token_source"] == "env"
    assert body["saved_token"] is False
    assert body["token_preview"].endswith("9876")
    assert ENV_TOKEN not in r.content.decode()
    assert dp._resolve_hub_settings()[1] == ENV_TOKEN
    assert not dp.saved_hub_token_path().exists()

    api.patch(URL, {"token": SAVED_TOKEN}, format="json")
    r = api.patch(URL, {"token": ""}, format="json")
    assert r.json()["token_source"] == "env"


def test_clear_saved_url_falls_back(monkeypatch):
    monkeypatch.setenv("DESKTOP_POOL_HUB_URL", "http://hub-url-env.example.test/mcp")
    api = _operator_client()
    api.patch(URL, {"hub_url": "http://saved.example.test/mcp"}, format="json")
    r = api.patch(URL, {"hub_url": ""}, format="json")
    assert r.json()["hub_url"] == "http://hub-url-env.example.test/mcp"
    assert r.json()["url_source"] == "env"


@pytest.mark.parametrize(
    "payload",
    [
        {"hub_url": "ftp://hub.example.test/mcp"},
        {"hub_url": "not a url"},
        {"token": "has whitespace inside"},
        {"unexpected": 1},
    ],
)
def test_patch_rejects_invalid_input(payload):
    r = _operator_client().patch(URL, payload, format="json")
    assert r.status_code == 400
    assert not dp.saved_hub_token_path().exists()


def test_settings_are_operator_only(settings):
    settings.ENABLE_API_AUTH = False
    for client in (APIClient(), _plain_client()):
        assert client.get(URL).status_code in (401, 403)
        assert client.patch(URL, {"token": SAVED_TOKEN}, format="json").status_code in (401, 403)
        assert client.post(TEST_URL, {}, format="json").status_code in (401, 403)
    assert not dp.saved_hub_token_path().exists()


def _fake_transport(result=None, error=None, seen=None):
    def transport(url, payload, headers, timeout):  # noqa: ARG001
        if error is not None:
            raise error
        if seen is not None:
            seen.append((url, dict(headers)))
        if error is not None:
            raise error
        return result

    return transport


def _listing():
    return {
        "jsonrpc": "2.0",
        "id": 1,
        "result": {
            "content": [
                {
                    "type": "text",
                    "text": json.dumps(
                        {"desktops": [{"id": "desk-a", "kind": "vnc"}, {"id": "desk-b", "kind": "rdp"}]}
                    ),
                }
            ]
        },
    }


def test_probe_reports_reachable_and_desktop_count(monkeypatch):
    seen = []
    monkeypatch.setattr(dp, "_default_rpc_transport", _fake_transport(_listing(), seen=seen))
    _operator_client().patch(URL, {"token": SAVED_TOKEN, "hub_url": "http://saved.example.test/mcp"}, format="json")
    r = _operator_client().post(TEST_URL, {}, format="json")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["reachable"] is True
    assert body["authenticated"] is True
    assert body["desktop_count"] == 2
    assert [d["id"] for d in body["desktops"]] == ["desk-a", "desk-b"]
    assert seen[0][0] == "http://saved.example.test/mcp"
    assert seen[0][1]["Authorization"] == f"Bearer {SAVED_TOKEN}"
    assert SAVED_TOKEN not in r.content.decode()


def test_probe_uses_in_flight_values_without_persisting(monkeypatch):
    seen = []
    monkeypatch.setattr(dp, "_default_rpc_transport", _fake_transport(_listing(), seen=seen))
    r = _operator_client().post(
        TEST_URL, {"hub_url": "http://draft.example.test/mcp", "token": "draft-token-0000"}, format="json"
    )
    assert r.json()["ok"] is True
    assert seen[0][0] == "http://draft.example.test/mcp"
    assert seen[0][1]["Authorization"] == "Bearer draft-token-0000"
    assert not dp.saved_hub_token_path().exists()
    assert "draft-token-0000" not in r.content.decode()


def test_probe_reports_auth_and_unreachable_errors(monkeypatch):
    err401 = urllib.error.HTTPError("http://hub.example.test/mcp", 401, "Unauthorized", {}, None)

    def raise_401(*_args, **_kwargs):
        raise err401

    monkeypatch.setattr(dp.urllib.request, "urlopen", raise_401)
    r = _operator_client().post(TEST_URL, {"token": SAVED_TOKEN}, format="json")
    body = r.json()
    assert body["ok"] is False
    assert body["reachable"] is True
    assert body["authenticated"] is False
    assert body["error_code"] == "desktop_pool_unauthorized"
    assert SAVED_TOKEN not in r.content.decode()

    def refuse(*_args, **_kwargs):
        raise urllib.error.URLError("connection refused")

    monkeypatch.setattr(dp.urllib.request, "urlopen", refuse)
    body = _operator_client().post(TEST_URL, {}, format="json").json()
    assert body["ok"] is False
    assert body["reachable"] is False
    assert body["error_code"] == "desktop_pool_unreachable"


def test_probe_rejects_bad_in_flight_url():
    r = _operator_client().post(TEST_URL, {"hub_url": "file:///etc/passwd"}, format="json")
    assert r.status_code == 400


def test_scrub_removes_token_from_error():
    assert SAVED_TOKEN not in settings_api._scrub(f"boom {SAVED_TOKEN}", SAVED_TOKEN)


def test_changed_hub_never_inherits_credentials(monkeypatch):
    monkeypatch.setenv("DESKTOP_POOL_TOKEN", ENV_TOKEN)
    api = _operator_client()
    target = "https://new.example.test/mcp"
    seen = []
    monkeypatch.setattr(dp, "_default_rpc_transport", _fake_transport(_listing(), seen=seen))
    probe = api.post(TEST_URL, {"hub_url": target}, format="json")
    assert "Authorization" not in seen[0][1]
    assert probe.json()["authenticated"] is None
    assert api.patch(URL, {"hub_url": target}, format="json").status_code == 200
    assert dp._resolve_hub_settings() == (target, "")
    spec = dp.apply_saved_hub_connection({"name": "desktop-pool", "headers": {"Authorization": "old"}})
    assert "Authorization" not in spec["headers"]


@pytest.mark.parametrize("bad", [{"token": "invalid token"}, {"clear_token": "false"}, {"token": None}, {}])
def test_rejected_edit_preserves_the_entire_connection(bad):
    api = _operator_client()
    dp.save_hub_settings(hub_url="https://first.example.test/mcp", token=SAVED_TOKEN)
    before = dp._resolve_hub_settings()
    r = api.patch(URL, {"hub_url": "https://other.example.test/mcp", **bad}, format="json")
    assert r.status_code == 400
    assert dp._resolve_hub_settings() == before


def test_failed_token_write_restores_pair(monkeypatch):
    dp.save_hub_settings(hub_url="https://first.example.test/mcp", token=SAVED_TOKEN)
    before = dp._resolve_hub_settings()
    original = dp._write_private_file

    def fail_once(path, text):
        if text.strip() == "replacement":
            raise OSError("simulated write error")
        original(path, text)

    monkeypatch.setattr(dp, "_write_private_file", fail_once)
    with pytest.raises(OSError):
        dp.save_hub_settings(hub_url="https://second.example.test/mcp", token="replacement")
    assert dp._resolve_hub_settings() == before


def test_invalid_listing_is_not_authenticated_success(monkeypatch):
    monkeypatch.setattr(dp, "_default_rpc_transport", _fake_transport({"result": {"content": []}}))
    r = _operator_client().post(TEST_URL, {}, format="json")
    assert r.json()["ok"] is False
    assert r.json()["authenticated"] is None


def test_mcp_tools_and_discovery_follow_same_runtime_endpoint(monkeypatch, tmp_path):
    from swarm.core import mcp_plugins

    url = "https://private.example.test/mcp"
    monkeypatch.setenv("DESKTOP_POOL_URL", url)
    (tmp_path / "no-such.token").write_text(ENV_TOKEN)
    spec = {"name": "desktop-pool", "url": "https://old.example.test/mcp",
            "kind": "remote", "type": "streamable-http", "headers": {"Authorization": "${DESKTOP_POOL_TOKEN}"}}
    live = dp.apply_saved_hub_connection(spec)
    assert live["url"] == url
    assert live["headers"]["Authorization"] == f"Bearer {ENV_TOKEN}"
    seen = []

    async def discover(spec, **kwargs):
        seen.append(spec)
        return []

    monkeypatch.setattr(mcp_plugins, "_discover_live", discover)
    mcp_plugins.list_tools_for_spec(spec)
    assert seen[0]["headers"] == live["headers"]
    assert seen[0]["url"] == url
    assert ENV_TOKEN not in str(spec)


def test_draft_plugin_cannot_choose_the_destination_of_an_environment_token(monkeypatch):
    monkeypatch.setenv("DESKTOP_POOL_TOKEN", ENV_TOKEN)
    alternate = "https://edited.example.test/mcp"
    live = dp.apply_saved_hub_connection({"name": "desktop-pool", "url": alternate})
    assert live["url"] == alternate
    assert "Authorization" not in live["headers"]


@pytest.mark.parametrize("raw", [None, "{", "[]"])
def test_legacy_unbound_token_can_be_replaced_without_reusing_it(raw):
    dp._write_private_file(dp.saved_hub_token_path(), SAVED_TOKEN)
    if raw is not None:
        dp._write_private_file(dp.saved_hub_settings_path(), raw)
    assert dp.describe_hub_settings()["has_token"] is False
    dp.save_hub_settings(token="replacement")
    assert dp._resolve_hub_settings()[1] == "replacement"

"""Unit tests for swarm.core.remotes — config persist, health, operate."""
from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

from swarm.core import remotes as remotes_core
from functools import partial


@pytest.fixture(autouse=True)
def clean_remotes_env(monkeypatch):
    for var in (
        "HERMES_BASE_URL", "HERMES_API_KEY",
        "OMB_BASE_URL", "OMB_API_KEY",
        "RAKAZO_BASE_URL", "RAKAZO_API_KEY", "RAKAZO_SESSION_COOKIE",
        "TRUEFORGE_BASE_URL", "TRUEFORGE_API_KEY",
        "SWARM_REMOTE_BASE_URL", "SWARM_REMOTE_API_KEY",
    ):
        monkeypatch.delenv(var, raising=False)


class _Router(BaseHTTPRequestHandler):
    routes: dict = {}
    posted: list = []

    def _handle(self, method: str) -> None:
        key = (method, self.path.split("?", 1)[0])
        if method == "POST":
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = 0
            raw = self.rfile.read(length) if length else b""
            type(self).posted.append((key[1], raw.decode("utf-8", "replace")))
        status_body = self.routes.get(key, (404, {"error": "no route"}))
        if callable(status_body):
            status_body = status_body()
        status, body = status_body
        payload = json.dumps(body).encode("utf-8") if not isinstance(body, str) else body.encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def log_message(self, *args) -> None:
        pass

# NOTE: `serve_forever`'s default poll_interval is 0.5s. It parks in
# `selector.select(0.5)`, and `shutdown()` blocks on `__is_shut_down`, which
# the serve loop can only set on its next wake -- so each fixture teardown
# below paid a flat 500ms parked in a selector. Measured on this box:
# 500.6ms at the default, 50.2ms at 0.05, 10.1ms at 0.01. pytest
# --durations=0 attributes 106s of suite teardown to this pattern across 36
# files -- 28% of the suite's wall clock. A test-fixture cost, not a
# behaviour change: the thread still runs the same serve loop.

@pytest.fixture
def http_router():
    _Router.routes = {}
    _Router.posted = []
    server = HTTPServer(("127.0.0.1", 0), _Router)
    thread = threading.Thread(target=partial(server.serve_forever, poll_interval=0.02), daemon=True)
    thread.start()
    host, port = "127.0.0.1", server.server_address[1]
    yield host, port, _Router
    server.shutdown()
    server.server_close()
    _Router.routes = {}
    _Router.posted = []


def _cfg(host: str, port: int) -> dict:
    base = f"http://{host}:{port}"
    return {
        "llm": {},
        "remotes": {
            "hermes": {"base_url": base, "api_key": "hermes-secret"},
            "omb": {"base_url": base, "api_key": "omb-secret"},
            "rakazo": {"base_url": base, "api_key": "rkz", "cookie": "sid=abc"},
            "swarm": {"base_url": base, "api_key": "CHANGE_ME"},
        },
    }


def test_missing_remote_is_empty_not_default_card(monkeypatch):
    for name in ("HERMES_BASE_URL", "OMB_BASE_URL", "RAKAZO_BASE_URL"):
        monkeypatch.delenv(name, raising=False)
    cfg = {"llm": {}, "remotes": {}}
    assert remotes_core.load_added_remotes(cfg) == {}
    assert remotes_core.added_remote_ids(cfg) == []
    kinds = remotes_core.list_remote_kinds()
    assert {"hermes", "omb", "rakazo"}.issubset({k["id"] for k in kinds})
    assert any(k["id"] == "omb" and k["label"] == "OpenMousBot" for k in kinds)
    assert all(k["label"] != "OMB" for k in kinds)


def test_team_members_are_handoff_not_profile_aliases():
    cfg = {
        "llm": {},
        "remotes": {
            "hermes": {"base_url": "http://127.0.0.1:9"},
            "omb": {"base_url": "http://127.0.0.1:9"},
            "rakazo": {"base_url": "http://127.0.0.1:9"},
        },
    }
    members = remotes_core.list_team_members(cfg)
    ids = {m["id"] for m in members}
    assert ids == {"hermes", "omb", "rakazo", "swarm", "trueforge"}
    assert all(m["via"] == "as_tool" for m in members)
    placed = {m["id"]: m["placed"] for m in members}
    assert placed["hermes"] is True
    assert placed["omb"] is True
    assert placed["rakazo"] is True
    assert placed["swarm"] is False  # catalog only until explicitly placed
    assert placed["trueforge"] is False
    assert "DynamicTeam" not in remotes_core.TEAM_VOCABULARY["team"]
    assert "/teams/" in remotes_core.TEAM_VOCABULARY["not_teams_page"]


def test_placed_members_missing_key_means_added(monkeypatch):
    for name in ("HERMES_BASE_URL", "OMB_BASE_URL", "RAKAZO_BASE_URL"):
        monkeypatch.delenv(name, raising=False)
    cfg = {"llm": {}, "remotes": {"hermes": {"base_url": "http://127.0.0.1:9"}}}
    # Missing agent_team.members uses the REQ-11 default roster (not an empty Team).
    assert remotes_core.load_placed_members(cfg) == ["hermes", "omb", "rakazo"]
    assert remotes_core.load_placed_members({"llm": {}}) == ["hermes", "omb", "rakazo"]


def test_placed_members_empty_list_is_empty_team():
    cfg = {"llm": {}, "agent_team": {"members": []}}
    assert remotes_core.load_placed_members(cfg) == []
    members = remotes_core.list_team_members(cfg)
    assert all(m["placed"] is False for m in members)
    pub = remotes_core.agent_team_public(cfg)
    assert pub["object"] == "agent_team"
    assert pub["members"] == []
    assert "Profiles" in pub["not"]


def test_place_unplace_persist(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(
        json.dumps(
            {
                "llm": {"default": {"model": "x"}},
                "remotes": {
                    "hermes": {"base_url": "http://127.0.0.1:9"},
                    "omb": {"base_url": "http://127.0.0.1:9"},
                    "rakazo": {"base_url": "http://127.0.0.1:9"},
                },
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.delenv("HERMES_BASE_URL", raising=False)
    members, path = remotes_core.unplace_team_member("rakazo", config_path=cfg)
    assert path == cfg
    assert members == ["hermes", "omb"]
    data = json.loads(cfg.read_text(encoding="utf-8"))
    assert data["agent_team"]["members"] == ["hermes", "omb"]
    assert data["llm"]["default"]["model"] == "x"
    members, _ = remotes_core.place_team_member("rakazo", config_path=cfg)
    assert members == ["hermes", "omb", "rakazo"]
    members, _ = remotes_core.persist_agent_team([], config_path=cfg)
    assert members == []
    with pytest.raises(remotes_core.RemoteError):
        remotes_core.place_team_member("not-a-harness", config_path=cfg)
    members, _ = remotes_core.place_team_member("swarm", config_path=cfg)
    assert members == ["swarm"]


def test_unknown_remote_raises():
    with pytest.raises(remotes_core.RemoteError):
        remotes_core.load_remote("not-a-harness")


def test_alias_openmausbot():
    spec = remotes_core.load_remote("openmausbot", {"llm": {}, "remotes": {}})
    assert spec.id == "omb"
    assert spec.base_url.endswith(":8802")
    assert remotes_core.kind_label("omb") == "OpenMousBot"
    assert remotes_core.kind_label("openmousbot") == "OpenMousBot"
    assert remotes_core.load_remote("openmousbot", {"llm": {}, "remotes": {}}).id == "omb"
    assert all(kind["label"] != "OMB" for kind in remotes_core.list_remote_kinds())
    assert any(kind["id"] == "omb" and kind["label"] == "OpenMousBot" for kind in remotes_core.list_remote_kinds())


def test_configured_catalog_starts_empty_then_add_and_remove(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {}}), encoding="utf-8")
    monkeypatch.delenv("HERMES_BASE_URL", raising=False)
    monkeypatch.delenv("OMB_BASE_URL", raising=False)
    monkeypatch.delenv("RAKAZO_BASE_URL", raising=False)
    empty = remotes_core.list_configured_remotes({"llm": {}, "remotes": {}})
    assert empty == []
    spec, path = remotes_core.persist_remote(
        "omb",
        base_url="http://127.0.0.1:8802",
        api_key="${API_KEY}",
        config_path=cfg,
    )
    assert path == cfg
    assert spec.id == "omb"
    assert spec.public_dict()["label"] == "OpenMousBot"
    listed = remotes_core.list_configured_remotes(json.loads(cfg.read_text(encoding="utf-8")))
    assert [item.id for item in listed] == ["omb"]
    rid, _ = remotes_core.delete_remote("omb", config_path=cfg)
    assert rid == "omb"
    data = json.loads(cfg.read_text(encoding="utf-8"))
    assert "omb" not in (data.get("remotes") or {})
    assert remotes_core.list_configured_remotes(data) == []


def test_alias_openmousbot_and_label():
    spec = remotes_core.load_remote("openmousbot", {"llm": {}, "remotes": {}})
    assert spec.id == "omb"
    pub = spec.public_dict()
    assert pub["label"] == "OpenMousBot"
    assert pub["title"] == "OpenMousBot"
    assert "OMB" not in pub["label"]
    assert remotes_core.display_label("omb") == "OpenMousBot"
    kinds = remotes_core.kind_catalog()
    assert any(k["id"] == "omb" and k["label"] == "OpenMousBot" for k in kinds)


def test_configured_remotes_empty_until_add():
    cfg = {"llm": {}, "remotes": {}}
    assert remotes_core.load_configured_remotes(cfg) == {}
    assert remotes_core.is_configured("omb", cfg) is False


def test_add_and_remove_openmousbot(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {"default": {"model": "x"}}}), encoding="utf-8")
    monkeypatch.delenv("OMB_BASE_URL", raising=False)
    spec, path = remotes_core.add_remote(
        "omb",
        base_url="http://127.0.0.1:9",
        api_key_env="OMB_API_KEY",
        config_path=cfg,
    )
    assert path == cfg
    assert spec.id == "omb"
    assert spec.public_dict()["label"] == "OpenMousBot"
    data = json.loads(cfg.read_text(encoding="utf-8"))
    assert data["remotes"]["omb"]["base_url"] == "http://127.0.0.1:9"
    assert data["remotes"]["omb"]["api_key"] == "${OMB_API_KEY}"
    assert data["remotes"]["omb"]["api_key_env"] == "OMB_API_KEY"
    assert remotes_core.is_configured("omb", data)
    rid, _ = remotes_core.remove_remote("omb", config_path=cfg)
    assert rid == "omb"
    data = json.loads(cfg.read_text(encoding="utf-8"))
    assert "omb" not in (data.get("remotes") or {})


def test_persist_remote_company_stamp_roundtrips(tmp_path: Path, monkeypatch):
    """#1317: Company stamp is written with the remote and returned on reload."""
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text("{}", encoding="utf-8")
    monkeypatch.delenv("HERMES_BASE_URL", raising=False)
    spec, _path = remotes_core.persist_remote(
        "hermes",
        base_url="http://127.0.0.1:9",
        config_path=cfg,
        extra={
            "company_id": "acme-id",
            "company_slug": "acme",
            "company_name": "Acme",
            "model": "cli/agy",
            "api_key": "sk-should-not-land",
        },
    )
    data = json.loads(cfg.read_text(encoding="utf-8"))
    entry = data["remotes"]["hermes"]
    assert entry["company_id"] == "acme-id"
    assert entry["company_slug"] == "acme"
    assert entry["model"] == "cli/agy"
    assert "api_key" not in entry or entry["api_key"] != "sk-should-not-land"
    pub = spec.public_dict()
    assert pub["company_id"] == "acme-id"
    assert pub["company_slug"] == "acme"
    assert pub["company_name"] == "Acme"
    assert pub["model"] == "cli/agy"
    reloaded = remotes_core.load_remote("hermes", config=data)
    assert reloaded.public_dict()["company_id"] == "acme-id"


def test_persist_and_reload(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {"default": {"model": "x"}}}), encoding="utf-8")
    monkeypatch.delenv("HERMES_BASE_URL", raising=False)
    spec, path = remotes_core.add_remote(
        "hermes",
        base_url="http://127.0.0.1:9",
        api_key_env="HERMES_API_KEY",
        config_path=cfg,
    )
    assert path == cfg
    data = json.loads(cfg.read_text(encoding="utf-8"))
    assert data["llm"]["default"]["model"] == "x"
    assert data["remotes"]["hermes"]["base_url"] == "http://127.0.0.1:9"
    assert data["remotes"]["hermes"]["api_key"] == "${HERMES_API_KEY}"
    assert data["remotes"]["hermes"]["api_key_env"] == "HERMES_API_KEY"
    assert spec.base_url == "http://127.0.0.1:9"
    pub = spec.public_dict()
    assert pub["kind"] == "hermes"
    assert pub["added"] is True
    assert pub["api_key_env"] == "HERMES_API_KEY"
    assert pub["api_key_set"] is False  # unresolved placeholder
    assert "hermes-secret" not in json.dumps(pub)
    assert remotes_core.added_remote_ids(data) == ["hermes"]


def test_per_instance_api_key_env_outranks_kind_env(monkeypatch):
    """Two remotes of the same kind must resolve distinct credentials.

    Regression for multi-hermes: a per-instance ``api_key_env``
    (``nemohermes`` → ``NEMOHERMES_API_KEY``) was outranked by the kind-level
    ``HERMES_API_KEY``, so both seats authenticated with the same key.
    """
    monkeypatch.setenv("HERMES_API_KEY", "kind-key-118")
    monkeypatch.setenv("NEMOHERMES_API_KEY", "instance-key-8642")
    cfg = {
        "remotes": {
            "hermes": {
                "base_url": "http://127.0.0.1:18642",
                "api_key_env": "HERMES_API_KEY",
            },
            "nemohermes": {
                "kind": "hermes",
                "base_url": "http://127.0.0.1:8642",
                "api_key_env": "NEMOHERMES_API_KEY",
            },
        }
    }

    spec_kind = remotes_core.load_remote("hermes", config=cfg)
    spec_instance = remotes_core.load_remote("nemohermes", config=cfg)

    assert spec_kind.api_key_env == "HERMES_API_KEY"
    assert spec_kind.api_key == "kind-key-118"
    assert spec_instance.api_key_env == "NEMOHERMES_API_KEY"
    assert spec_instance.api_key == "instance-key-8642"


def test_named_hermes_explicit_missing_key_does_not_fall_back_to_other_profile(monkeypatch):
    monkeypatch.setenv("HERMES_API_KEY", "other-profile")
    monkeypatch.delenv("HERMES_OPERATINGSWARM_API_KEY", raising=False)
    cfg = {"remotes": {"hermes-operatingswarm": {
        "kind": "hermes", "base_url": "http://127.0.0.1:18642/p/operatingswarm",
        "api_key_env": "HERMES_OPERATINGSWARM_API_KEY",
    }, "hermes-worker": {
        "kind": "hermes", "base_url": "http://127.0.0.1:18642/p/worker",
        "api_key_env": "HERMES_API_KEY",
    }}}
    isolated = remotes_core.load_remote("hermes-operatingswarm", config=cfg)
    shared = remotes_core.load_remote("hermes-worker", config=cfg)
    assert isolated.api_key_env == "HERMES_OPERATINGSWARM_API_KEY"
    assert not isolated.api_key
    assert "Authorization" not in remotes_core._auth_headers(isolated)
    assert shared.api_key == "other-profile"
    assert shared.base_url.endswith("/p/worker")


def test_refuse_fly_litellm_persist(tmp_path: Path):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {}}), encoding="utf-8")
    with pytest.raises(remotes_core.RemoteError, match="open-litellm"):
        remotes_core.persist_remote(
            "hermes",
            base_url="https://open-litellm.fly.dev/v1",
            config_path=cfg,
        )


def test_env_overrides_config(monkeypatch):
    """#776 hybrid: persisted URL wins unless force-env is on."""
    monkeypatch.delenv("SWARM_CONFIG_FORCE_ENV", raising=False)
    monkeypatch.setenv("OMB_BASE_URL", "http://10.9.9.9:8802")
    spec = remotes_core.load_remote("omb", {"remotes": {"omb": {"base_url": "http://198.51.100.32:8802"}}})
    assert spec.base_url == "http://198.51.100.32:8802"
    assert spec.source == "config"
    monkeypatch.setenv("SWARM_CONFIG_FORCE_ENV", "1")
    forced = remotes_core.load_remote("omb", {"remotes": {"omb": {"base_url": "http://198.51.100.32:8802"}}})
    assert forced.base_url == "http://10.9.9.9:8802"
    assert forced.source == "env"


def test_health_not_added_does_not_probe(monkeypatch):
    monkeypatch.delenv("HERMES_BASE_URL", raising=False)
    probed = []

    def _boom(*_args, **_kwargs):
        probed.append(True)
        raise AssertionError("must not TCP-probe a missing remote")

    monkeypatch.setattr(remotes_core, "_tcp_probe", _boom)
    result = remotes_core.check_health("hermes", config={"llm": {}, "remotes": {}}, timeout=0.2)
    assert result.ok is False
    assert result.state == "UNKNOWN"
    assert "not added as a remote" in result.detail
    assert "swarm-cli remotes set hermes" in result.detail
    assert probed == []
    listed = remotes_core.operate("hermes", "list", config={"llm": {}, "remotes": {}})
    assert listed.ok is False
    assert "not added as a remote" in listed.detail
    assert "HERMES_BASE_URL" in listed.detail
    sent = remotes_core.operate("hermes", "send", prompt="hey", config={"llm": {}, "remotes": {}})
    assert sent.ok is False
    assert "swarm-cli remotes set hermes" in sent.detail
    assert "HERMES_API_KEY" in sent.detail


def test_health_down_closed_port():
    spec_cfg = {"remotes": {"hermes": {"base_url": "http://127.0.0.1:1"}}}
    result = remotes_core.check_health("hermes", config=spec_cfg, timeout=0.3)
    assert result.ok is False
    assert result.state == "DOWN"
    assert "refused" in result.detail or "timed out" in result.detail


@pytest.mark.parametrize(
    ("base_path", "gateway_path"),
    [("", ""), ("/v1", ""), ("/gateway/v1/", "/gateway"), ("/gateway/v10", "/gateway/v10")],
)
def test_health_up_and_version(http_router, base_path, gateway_path):
    host, port, router = http_router
    router.routes = {
        ("GET", f"{gateway_path}/health"): (200, {"version": "fixture"}),
        ("GET", f"{gateway_path}/v1/models"): (200, {"data": [{"id": "hermes-agent"}]}),
    }
    cfg = _cfg(host, port)
    base_url = f"http://{host}:{port}{base_path}"
    cfg["remotes"]["hermes"]["base_url"] = base_url
    results = [
        remotes_core.check_health("hermes", config=cfg, timeout=2.0),
        remotes_core.probe_candidate_remote(
            "hermes", base_url=base_url, api_key="hermes-secret", timeout=2.0
        ),
    ]
    for result in results:
        assert result.ok is True
        assert result.state == "UP"
        assert result.http_status == 200
        assert result.version == {"version": "fixture"}
        assert result.url == f"http://{host}:{port}{gateway_path}/health"


def test_health_401_is_up_alive(http_router):
    host, port, router = http_router
    router.routes = {("GET", "/api/health"): (401, {"error": "auth"})}
    result = remotes_core.check_health("omb", config=_cfg(host, port), timeout=2.0)
    assert result.ok is True
    assert result.state == "UP"
    assert "auth required" in result.detail


@pytest.mark.parametrize("base_path", ["", "/v1"])
def test_hermes_list_and_send(http_router, monkeypatch, base_path):
    host, port, router = http_router
    http_json = remotes_core.http_json
    requests = []

    def authenticated_request(method, url, *, headers, **kwargs):
        requests.append((method, url, headers.get("Authorization")))
        return http_json(method, url, headers=headers, **kwargs)

    monkeypatch.setattr(remotes_core, "http_json", authenticated_request)
    router.routes = {
        ("GET", "/v1/models"): (200, {"data": [{"id": "hermes-agent"}]}),
        ("GET", "/api/sessions"): (200, {"sessions": []}),
        ("GET", "/api/jobs"): (
            200,
            [{"id": "run_1", "status": "completed", "output": "hermes-hello"}],
        ),
        ("POST", "/v1/runs"): (200, {"run_id": "run_1", "status": "started"}),
    }
    cfg = _cfg(host, port)
    cfg["remotes"]["hermes"]["base_url"] += base_path
    listed = remotes_core.operate("hermes", "list", config=cfg)
    assert listed.ok is True
    list_request_count = len(requests)
    sent = remotes_core.operate("hermes", "send", prompt="hello", config=cfg)
    assert sent.ok is True
    assert sent.data["run_id"] == "run_1"
    assert sent.data["text"] == "hermes-hello"
    assert "started Hermes run" not in sent.detail
    assert requests
    assert all(auth == "Bearer hermes-secret" for _, _, auth in requests)
    assert any(method == "GET" and url.endswith("/api/jobs") for method, url, _ in requests[list_request_count:])

    request_count = len(requests)
    routines = remotes_core.operate("hermes", "routines", config=cfg)
    assert not routines.ok
    assert routines.data == {"routines": []}
    assert len(requests) == request_count


def test_omb_list_and_send_creates_bot(http_router, monkeypatch):
    host, port, router = http_router
    monkeypatch.setattr(remotes_core, "_OMB_REPLY_TIMEOUT_S", 0.4)
    monkeypatch.setattr(remotes_core, "_OMB_POLL_INTERVAL_S", 0.01)
    state = {"created": False}
    user = {"id": "u1", "role": "user", "kind": "text", "text": "hi"}
    reply = {
        "id": "a1",
        "role": "bot",
        "kind": "text",
        "text": "hello-from-bot",
        "turnTerminal": True,
    }

    def bots():
        if not state["created"]:
            return 200, {"bots": []}
        return 200, {
            "bots": [
                {
                    "id": "b1",
                    "threadId": "th-1",
                    "busy": False,
                    "activity": "waiting-on-you",
                    "messages": [user, reply],
                }
            ]
        }

    def create():
        state["created"] = True
        return 201, {"bot": {"id": "b1"}}

    router.routes = {
        ("GET", "/api/health"): (200, {"app": "openmousbot", "ok": True}),
        ("GET", "/api/bots"): bots,
        ("POST", "/api/bots"): create,
        ("POST", "/api/bots/b1/messages"): (202, {"ok": True, "threadId": "th-1", "message": {"id": "u1"}}),
        ("GET", "/api/threads/th-1/messages"): (200, {"messages": [user, reply]}),
    }
    health = remotes_core.check_health("omb", config=_cfg(host, port), timeout=2.0)
    assert health.ok is True
    assert health.state == "UP"
    listed = remotes_core.operate("omb", "list", config=_cfg(host, port))
    assert listed.ok is True
    assert "OpenMousBot" in listed.detail
    assert "OMB" not in listed.detail
    sent = remotes_core.operate("omb", "send", prompt="hi", config=_cfg(host, port))
    assert sent.ok is True
    assert sent.data["bot_id"] == "b1"
    assert sent.data["text"] == "hello-from-bot"
    assert "OpenMousBot" in sent.detail
    assert "accepted the turn" not in sent.detail


def test_openmousbot_list_and_send_to_bot_id(http_router, monkeypatch):
    host, port, router = http_router
    monkeypatch.setattr(remotes_core, "_OMB_REPLY_TIMEOUT_S", 0.4)
    monkeypatch.setattr(remotes_core, "_OMB_POLL_INTERVAL_S", 0.01)
    user = {"id": "u1", "role": "user", "kind": "text", "text": "hello"}
    reply = {
        "id": "a1",
        "role": "bot",
        "kind": "text",
        "text": "alpha",
        "turnTerminal": True,
    }
    bot = {
        "id": "bot-9",
        "name": "alpha",
        "threadId": "th-1",
        "busy": False,
        "activity": "waiting-on-you",
        "messages": [user, reply],
    }
    router.routes = {
        ("GET", "/api/bots"): (200, {"bots": [bot]}),
        ("POST", "/api/bots/bot-9/messages"): (
            202,
            {"ok": True, "queued": True, "threadId": "th-1", "message": {"id": "u1"}},
        ),
        ("GET", "/api/threads/th-1/messages"): (200, {"messages": [user, reply]}),
    }
    listed = remotes_core.operate("omb", "list", config=_cfg(host, port))
    assert listed.ok is True
    assert listed.data["bots"][0]["id"] == "bot-9"
    sent = remotes_core.operate(
        "omb", "send", prompt="hello", target="bot-9", config=_cfg(host, port)
    )
    assert sent.ok is True
    assert sent.data["bot_id"] == "bot-9"
    assert sent.data["text"] == "alpha"
    assert sent.http_status == 202
    assert "accepted the turn" not in sent.detail
    assert sent.data.get("minted") is False


def test_omb_list_summarizes_bots_and_strips_messages(http_router):
    host, port, router = http_router
    fat_messages = [{"role": "assistant", "content": "x" * 8000} for _ in range(50)]
    router.routes = {
        ("GET", "/api/bots"): (
            200,
            {
                "bots": [
                    {
                        "id": "desk-1",
                        "name": "Desk",
                        "title": "ignored-when-name-present",
                        "messages": fat_messages,
                    },
                    {"id": "spec-9", "title": "Specialist", "messages": fat_messages},
                ]
            },
        ),
    }
    listed = remotes_core.operate("omb", "list", config=_cfg(host, port))
    assert listed.ok is True
    assert listed.data == {
        "bots": [
            {"id": "desk-1", "name": "Desk"},
            {"id": "spec-9", "name": "Specialist"},
        ]
    }
    blob = json.dumps(listed.data)
    assert "messages" not in blob
    assert len(blob) < 500


def test_omb_send_without_target_mints_dedicated_bot_not_bots0(http_router, monkeypatch):
    host, port, router = http_router
    monkeypatch.setattr(remotes_core, "_OMB_REPLY_TIMEOUT_S", 0.4)
    monkeypatch.setattr(remotes_core, "_OMB_POLL_INTERVAL_S", 0.01)
    user = {"id": "u1", "role": "user", "kind": "text", "text": "hi"}
    reply = {
        "id": "a1",
        "role": "bot",
        "kind": "text",
        "text": "dedicated-hello",
        "turnTerminal": True,
    }
    router.routes = {
        ("GET", "/api/bots"): (
            200,
            {
                "bots": [
                    {
                        "id": "dedicated-1",
                        "name": "open-swarm",
                        "threadId": "th-d",
                        "busy": False,
                        "activity": "waiting-on-you",
                        "messages": [user, reply],
                    },
                    {"id": "spec-1", "name": "Specialist"},
                ]
            },
        ),
        ("POST", "/api/bots"): (201, {"bot": {"id": "dedicated-1", "name": "open-swarm"}}),
        ("POST", "/api/bots/dedicated-1/messages"): (
            202,
            {"ok": True, "threadId": "th-d", "message": {"id": "u1"}},
        ),
        ("GET", "/api/threads/th-d/messages"): (200, {"messages": [user, reply]}),
    }
    sent = remotes_core.operate("omb", "send", prompt="hi", config=_cfg(host, port))
    assert sent.ok is True
    assert sent.data["bot_id"] == "dedicated-1"
    assert sent.data["minted"] is True
    assert sent.data["text"] == "dedicated-hello"


def test_omb_send_kind_id_target_does_not_post_to_omb_bot(http_router, monkeypatch):
    host, port, router = http_router
    monkeypatch.setattr(remotes_core, "_OMB_REPLY_TIMEOUT_S", 0.4)
    monkeypatch.setattr(remotes_core, "_OMB_POLL_INTERVAL_S", 0.01)
    user = {"id": "u1", "role": "user", "kind": "text", "text": "hi"}
    reply = {
        "id": "a1",
        "role": "bot",
        "kind": "text",
        "text": "minted-hello",
        "turnTerminal": True,
    }
    router.routes = {
        ("GET", "/api/bots"): (
            200,
            {
                "bots": [
                    {
                        "id": "dedicated-2",
                        "threadId": "th-2",
                        "busy": False,
                        "activity": "waiting-on-you",
                        "messages": [user, reply],
                    }
                ]
            },
        ),
        ("POST", "/api/bots"): (201, {"bot": {"id": "dedicated-2"}}),
        ("POST", "/api/bots/dedicated-2/messages"): (
            202,
            {"ok": True, "threadId": "th-2", "message": {"id": "u1"}},
        ),
        ("POST", "/api/bots/omb/messages"): (202, {"ok": True, "wrong": True}),
        ("GET", "/api/threads/th-2/messages"): (200, {"messages": [user, reply]}),
    }
    sent = remotes_core.operate(
        "omb", "send", prompt="hi", target="omb", config=_cfg(host, port)
    )
    assert sent.ok is True
    assert sent.data["bot_id"] == "dedicated-2"
    assert sent.data["minted"] is True
    assert sent.data["text"] == "minted-hello"


def test_omb_send_without_target_uses_chief_of_staff_bot(http_router, monkeypatch):
    host, port, router = http_router
    monkeypatch.setattr(remotes_core, "_OMB_REPLY_TIMEOUT_S", 0.4)
    monkeypatch.setattr(remotes_core, "_OMB_POLL_INTERVAL_S", 0.01)
    user = {"id": "u1", "role": "user", "kind": "text", "text": "hi"}
    reply = {
        "id": "a1",
        "role": "bot",
        "kind": "text",
        "text": "cos-hello",
        "turnTerminal": True,
    }
    router.routes = {
        ("GET", "/api/bots"): (
            200,
            {
                "bots": [
                    {
                        "id": "cos-1",
                        "name": "Chief of Staff",
                        "threadId": "th-cos",
                        "busy": False,
                        "activity": "waiting-on-you",
                        "messages": [user, reply],
                    },
                    {"id": "spec-1", "name": "Specialist"},
                ]
            },
        ),
        ("POST", "/api/bots"): (201, {"bot": {"id": "should-not-mint"}}),
        ("POST", "/api/bots/cos-1/messages"): (
            202,
            {"ok": True, "threadId": "th-cos", "message": {"id": "u1"}},
        ),
        ("GET", "/api/threads/th-cos/messages"): (200, {"messages": [user, reply]}),
    }
    sent = remotes_core.operate("omb", "send", prompt="hi", config=_cfg(host, port))
    assert sent.ok is True
    assert sent.data["bot_id"] == "cos-1"
    assert sent.data["minted"] is False
    assert sent.data["text"] == "cos-hello"
    assert all(path != "/api/bots" for path, _ in router.posted)


def test_omb_send_without_target_and_no_cos_reports_omb_bot_required(http_router, monkeypatch):
    host, port, router = http_router
    monkeypatch.setattr(remotes_core, "_OMB_REPLY_TIMEOUT_S", 0.4)
    monkeypatch.setattr(remotes_core, "_OMB_POLL_INTERVAL_S", 0.01)
    router.routes = {
        ("GET", "/api/bots"): (200, {"bots": [{"id": "spec-1", "name": "Specialist"}]}),
        ("POST", "/api/bots"): (500, {"error": "mint refused"}),
    }
    sent = remotes_core.operate("omb", "send", prompt="hi", config=_cfg(host, port))
    assert sent.ok is False
    assert sent.gap == remotes_core.OMB_BOT_REQUIRED_GAP


def test_openmousbot_health_down_is_report_not_crash():
    result = remotes_core.check_health(
        "omb",
        config={"remotes": {"omb": {"base_url": "http://127.0.0.1:1"}}},
        timeout=0.3,
    )
    assert result.ok is False
    assert result.state == "DOWN"
    assert result.remote == "omb"


def test_rakazo_list_401_is_honest_gap(http_router):
    host, port, router = http_router
    router.routes = {("POST", "/rpc/bots/list"): (401, {"error": "UNAUTHORIZED"})}
    result = remotes_core.operate("rakazo", "list", config=_cfg(host, port))
    assert result.ok is False
    assert result.http_status == 401
    assert result.gap == "rakazo_rpc_requires_better_auth_session"
    assert "Better Auth" in result.detail


def _rk_receipt():
    return 200, {"json": {"taskId": "t1", "runId": "r1", "seq": 1}}


def _rk_message(run="r1", seq=3, bot="bot-9", thread="thread-9", role="bot", text="Real reply", message_id="message-3"):
    return {"id": message_id, "threadId": thread, "botId": bot, "runId": run,
            "seq": seq, "role": role, "blocks": [{"kind": "text", "text": text}]}


def _rk_snapshot(messages=None, bot="bot-9", thread="thread-9", active=None, run=None):
    return 200, {"json": {"botId": bot, "threadId": thread, "cursor": 4,
            "messages": messages or [], "run": run, "activeRuns": active or []}}


def test_rakazo_send_ok(http_router):
    host, port, router = http_router
    calls = iter([
        _rk_snapshot([_rk_message(seq=0, text="stale"), _rk_message(run="foreign", text="foreign"),
                      _rk_message(message_id="progress:1", text="still working")],
                     active=[{"id": "r1", "status": "running"}]),
        _rk_snapshot([_rk_message(text="actual answer")]),
    ])
    router.routes = {
        ("POST", "/rpc/threads/send"): _rk_receipt(),
        ("POST", "/rpc/threads/get"): lambda: next(calls),
    }
    result = remotes_core.operate(
        "rakazo", "send", prompt="go", target="bot-9", config=_cfg(host, port), timeout=2
    )
    assert result.ok is True
    assert result.data["text"] == "actual answer"
    assert result.data["thread_id"] == "thread-9"
    assert sum(path == "/rpc/threads/send" for path, _ in router.posted) == 1
    assert all(json.loads(raw)["json"]["botId"] == "bot-9" for _, raw in router.posted)


@pytest.mark.parametrize("bad_snapshot", [
    _rk_snapshot(bot="bot-foreign", messages=[_rk_message(text="leak")]),
    _rk_snapshot(messages=[_rk_message(run="other", text="foreign")]),
    _rk_snapshot(messages=[_rk_message(bot="other", text="foreign")]),
    _rk_snapshot(messages=[_rk_message(thread="other", text="foreign")]),
    _rk_snapshot(messages=[_rk_message(seq=1, text="old")]),
    _rk_snapshot(run={"id":"r1","status":"failed"}),
    (401, {"error":"UNAUTHORIZED"}),
])
def test_rakazo_receipt_is_not_a_reply_and_send_is_never_repeated(http_router, bad_snapshot):
    host, port, router = http_router
    router.routes = {
        ("POST", "/rpc/threads/send"): _rk_receipt(),
        ("POST", "/rpc/threads/get"): bad_snapshot,
    }
    result = remotes_core.operate(
        "rakazo", "send", prompt="go", target="bot-9", config=_cfg(host, port), timeout=0.3
    )
    assert result.ok is False
    assert "accepted" in result.detail.lower()
    assert "resend" in result.detail.lower()
    assert "foreign" not in result.detail and "leak" not in result.detail
    assert sum(path == "/rpc/threads/send" for path, _ in router.posted) == 1


def test_rakazo_missing_receipt_is_unconfirmed_not_a_reply(http_router):
    host, port, router = http_router
    router.routes = {("POST", "/rpc/threads/send"): (200, {"json": {"ok": True}})}
    result = remotes_core.operate(
        "rakazo", "send", prompt="go", target="bot-9", config=_cfg(host, port), timeout=0.3
    )
    assert not result.ok
    assert "resend" in result.detail.lower()
    assert len(router.posted) == 1


def test_operate_unknown_op():
    result = remotes_core.operate("hermes", "explode", config={"remotes": {"hermes": {"base_url": "http://127.0.0.1:1"}}})
    assert result.ok is False
    assert "Unknown op" in result.detail


def test_alias_open_swarm():
    spec = remotes_core.load_remote("open-swarm", {"llm": {}, "remotes": {}})
    assert spec.id == "swarm"
    assert spec.base_url == "http://127.0.0.1:9"
    assert spec.public_dict()["member"]["talk"] == "consult_swarm"


def test_register_swarm_remote(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {}}), encoding="utf-8")
    monkeypatch.delenv("SWARM_REMOTE_BASE_URL", raising=False)
    monkeypatch.delenv("SWARM_REMOTE_API_KEY", raising=False)
    spec, path = remotes_core.persist_remote(
        "swarm",
        base_url="http://127.0.0.1:9",
        api_key="${CHANGE_ME}",
        config_path=cfg,
    )
    assert path == cfg
    data = json.loads(cfg.read_text(encoding="utf-8"))
    assert data["remotes"]["swarm"]["base_url"] == "http://127.0.0.1:9"
    assert data["remotes"]["swarm"]["api_key"] == "${CHANGE_ME}"
    assert spec.base_url == "http://127.0.0.1:9"
    pub = spec.public_dict()
    assert pub["api_key_set"] is False
    assert "api_key" not in pub


def test_refuse_self_listen_url_as_swarm_remote(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {}}), encoding="utf-8")
    monkeypatch.setenv("PORT", "8000")
    monkeypatch.delenv("SWARM_LISTEN_URL", raising=False)
    with pytest.raises(remotes_core.RemoteError, match="own remote"):
        remotes_core.persist_remote(
            "swarm",
            base_url="http://127.0.0.1:8000",
            api_key="${CHANGE_ME}",
            config_path=cfg,
        )
    with pytest.raises(remotes_core.RemoteError, match="own remote"):
        remotes_core.persist_remote(
            "swarm",
            base_url="http://localhost:8000/",
            config_path=cfg,
        )


def test_swarm_list_and_send_stub_child(http_router):
    host, port, router = http_router
    router.routes = {
        ("GET", "/v1/blueprints/"): (
            200,
            {"object": "list", "data": [{"id": "echo", "object": "blueprint", "name": "echo"}]},
        ),
        ("POST", "/v1/chat/completions/"): (
            200,
            {
                "id": "chatcmpl-1",
                "object": "chat.completion",
                "choices": [{"message": {"role": "assistant", "content": "pong"}}],
            },
        ),
    }
    listed = remotes_core.operate("swarm", "list", config=_cfg(host, port))
    assert listed.ok is True
    assert listed.data["agents"][0]["id"] == "echo"
    sent = remotes_core.operate(
        "swarm", "send", prompt="ping", target="echo", config=_cfg(host, port)
    )
    assert sent.ok is True
    assert sent.data["model"] == "echo"
    assert sent.data["response"]["choices"][0]["message"]["content"] == "pong"


def test_swarm_missing_child_is_clean_error():
    """A nested-swarm seat on the catalog placeholder is *unconfigured*, not DOWN.

    ``http://127.0.0.1:9`` is the RFC 863 discard port: nothing can ever
    answer there. Reporting DOWN would claim a reachability probe happened
    against an instance that was never configured, so the verdict is UNKNOWN
    with an actionable gap. ``test_swarm_real_but_absent_base_url_is_down``
    keeps the DOWN path covered for a genuine, non-placeholder address.
    """
    spec_cfg = {"remotes": {"swarm": {"base_url": "http://127.0.0.1:9", "api_key": "CHANGE_ME"}}}
    listed = remotes_core.operate("swarm", "list", config=spec_cfg, timeout=0.4)
    assert listed.ok is False
    assert listed.detail
    assert "hang" not in listed.detail.lower()
    assert remotes_core.NOT_POINTED_MARKER in listed.detail
    health = remotes_core.check_health("swarm", config=spec_cfg, timeout=0.4)
    assert health.ok is False
    assert health.state == "UNKNOWN"
    assert remotes_core.NOT_POINTED_MARKER in health.detail


def test_swarm_real_but_absent_base_url_is_down(monkeypatch):
    """A real address with nothing on it is still honestly DOWN.

    Guards the other half of the placeholder rule: the fail-fast must not
    swallow a genuine reachability verdict.
    """
    monkeypatch.setenv("SWARM_REWRITE_LOOPBACK", "0")
    cfg = {"remotes": {"swarm": {"base_url": "http://127.0.0.1:1"}}}
    health = remotes_core.check_health("swarm", config=cfg, timeout=0.4)
    assert health.ok is False
    assert health.state == "DOWN"
    assert remotes_core.NOT_POINTED_MARKER not in health.detail


# --- #849 close-out: single flexible ssh_target passthrough -----------------


def test_persist_remote_ssh_target_parses_flexible_forms(tmp_path: Path):
    """ssh_target feeds parse_ssh_target — host/user/port land split."""
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {}, "remotes": {}}), encoding="utf-8")
    spec, _path = remotes_core.persist_remote(
        "herdr-box",
        kind="herdr",
        herdr_mode="ssh",
        ssh_target="operator@docs-host:2222",
        config_path=cfg,
    )
    assert spec.ssh_user == "operator"
    assert spec.ssh_host == "docs-host"
    assert spec.ssh_port == 2222


def test_persist_remote_ssh_target_ssh_uri(tmp_path: Path):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {}, "remotes": {}}), encoding="utf-8")
    spec, _path = remotes_core.persist_remote(
        "herdr-uri",
        kind="herdr",
        herdr_mode="ssh",
        ssh_target="ssh://deploy@192.0.2.55",
        config_path=cfg,
    )
    assert spec.ssh_user == "deploy"
    assert spec.ssh_host == "192.0.2.55"
    assert spec.ssh_port == 22


def test_persist_remote_ssh_target_plain_host_uses_default_user(tmp_path: Path):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {}, "remotes": {}}), encoding="utf-8")
    spec, _path = remotes_core.persist_remote(
        "herdr-plain",
        kind="herdr",
        herdr_mode="ssh",
        ssh_target="192.0.2.77",
        config_path=cfg,
    )
    assert spec.ssh_host == "192.0.2.77"
    assert spec.ssh_user  # default-user fallback filled it in
    assert spec.ssh_port == 22


def test_persist_remote_ssh_target_bad_port_raises(tmp_path: Path):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {}, "remotes": {}}), encoding="utf-8")
    with pytest.raises(remotes_core.RemoteError):
        remotes_core.persist_remote(
            "herdr-bad",
            kind="herdr",
            herdr_mode="ssh",
            ssh_target="docs-host:notaport",
            config_path=cfg,
        )


def test_named_rakazo_refuses_implicit_first_bot(http_router):
    host, port, router = http_router
    cfg = {"remotes": {"desk": {"kind": "rakazo", "base_url": f"http://{host}:{port}"}}}
    router.routes = {
        ("POST", "/rpc/bots/list"): (200, {"json": [{"id": "unselected"}]}),
        ("POST", "/rpc/threads/send"): _rk_receipt(),
        ("POST", "/rpc/threads/get"): _rk_snapshot(bot="chosen", messages=[_rk_message(bot="chosen")]),
    }
    result = remotes_core.operate("desk", "send", prompt="hi", config=cfg)
    assert not result.ok and result.gap == "rakazo_bot_required" and result.remote == "desk"
    selected = remotes_core.operate("desk", "send", prompt="hi", config=cfg, target="chosen")
    assert selected.ok and selected.remote == "desk"
    assert selected.data["text"] == "Real reply"
    assert all(json.loads(raw)["json"]["botId"] == "chosen" for _, raw in router.posted)

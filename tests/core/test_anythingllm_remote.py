"""Unit tests for the AnythingLLM remote kind (REQ: threads as sessions).

Covers: kind registries, opt-in add/persist, health, list (workspace threads
normalized to sessions with ``workspace:thread`` resume keys), and send into an
existing thread (never mints new threads). All HTTP is mocked via a local
threading HTTP server — no LAN, no docker, no secrets.
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

from swarm.core import remotes as remotes_core
from helpers.private_net import assert_no_private_ip
from swarm.core.remote_harness import (
    REMOTE_IMPL_IDS,
    all_harnesses,
    capabilities_for,
    get_harness,
    is_remote_impl_id,
    sessions_from_operate,
)
from functools import partial


class _Router(BaseHTTPRequestHandler):
    routes: dict[tuple[str, str], tuple[int, dict | list | str]] = {}
    receipts: list[tuple[str,str,dict]] = []

    def _handle(self, method: str) -> None:
        key = (method, self.path.split("?", 1)[0])
        raw = self.rfile.read(int(self.headers.get("Content-Length","0")))
        submitted = json.loads(raw) if raw else {}
        self.receipts.append((*key, submitted))
        # A transport-level absent endpoint is plain HTTP404, not an
        # upstream JSON error from a handler that may have dispatched.
        status, body = self.routes.get(key, (404, "no route"))
        payload = json.dumps(body).encode("utf-8") if not isinstance(body, str) else body.encode()
        self.send_response(status)
        ctype = "application/json"
        if isinstance(body, str) and body.lstrip().startswith("data:"):
            ctype = "text/event-stream"
        self.send_header("Content-Type", ctype)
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
    server = HTTPServer(("127.0.0.1", 0), _Router)
    thread = threading.Thread(target=partial(server.serve_forever, poll_interval=0.02), daemon=True)
    thread.start()
    host, port = "127.0.0.1", server.server_address[1]
    yield host, port, _Router
    server.shutdown()
    server.server_close()
    _Router.routes = {}
    _Router.receipts = []


def _cfg(host: str, port: int, **extra: dict) -> dict:
    base = f"http://{host}:{port}"
    block = {"base_url": base, "api_key": "allm-key"}
    block.update(extra)
    return {"llm": {}, "remotes": {"anythingllm": block}}


_WORKSPACES = {
    "workspaces": [
        {
            "slug": "demo-bastion",
            "name": "demo-bastion",
            "threads": [
                {"slug": "f8c17211-9d11-4fc7-879a-42c19975b130", "name": "latest hacker news?"},
                {"slug": "aaa11111-0000-0000-0000-000000000000", "name": "onboarding docs"},
            ],
        },
        {"slug": "empty-ws", "name": "Empty", "threads": []},
    ]
}


def test_anythingllm_is_a_catalog_remote_kind():
    assert "anythingllm" in REMOTE_IMPL_IDS
    assert is_remote_impl_id("anythingllm")
    assert is_remote_impl_id("AnythingLLM")  # aliases are case-insensitive ids
    assert remotes_core.kind_label("anythingllm") == "AnythingLLM"
    kinds = {k["id"]: k for k in remotes_core.list_remote_kinds()}
    row = kinds["anythingllm"]
    assert row["kind"] == "remote"
    assert row["impl"] == "anythingllm"
    assert row["label"] == "AnythingLLM"
    caps = row["capabilities"]
    assert caps["list"] is True and caps["send"] is True and caps["health"] is True
    # #1672: `operate` is not published at all (server-side classification
    # only), so the catalog cannot offer a computer control it cannot back up.
    assert "operate" not in caps
    assert capabilities_for("anythingllm").operate is False
    assert capabilities_for("anythingllm").transport == "http"


def test_anythingllm_is_opt_in_not_auto_placed(monkeypatch):
    # Hermetic: the host may export OMB_BASE_URL / HERMES_BASE_URL etc., which
    # legitimately auto-place those kinds. This test is about anythingllm only.
    for var in ("ANYTHINGLLM_BASE_URL", "OMB_BASE_URL", "HERMES_BASE_URL"):
        monkeypatch.delenv(var, raising=False)
    assert "anythingllm" in remotes_core.OPT_IN_REMOTE_IDS
    cfg = {"llm": {}, "remotes": {}}
    assert remotes_core.is_configured("anythingllm", cfg) is False
    assert "anythingllm" not in remotes_core.added_remote_ids(cfg)
    # REQ-11 default roster does not include it.
    assert "anythingllm" not in remotes_core.load_placed_members(cfg)
    # Not configured ⇒ honest "not configured", no LAN probe.
    assert remotes_core.operate("anythingllm", "list", config=cfg).ok is False
    health = remotes_core.check_health("anythingllm", config=cfg, timeout=0.2)
    assert health.state == "UNKNOWN"
    assert "not configured" in health.detail


def test_add_and_remove_anythingllm(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {"default": {"model": "x"}}}), encoding="utf-8")
    monkeypatch.delenv("ANYTHINGLLM_BASE_URL", raising=False)
    monkeypatch.delenv("ANYTHINGLLM_API_KEY", raising=False)
    spec, path = remotes_core.add_remote(
        "anythingllm",
        base_url="http://127.0.0.1:3001",
        api_key_env="ANYTHINGLLM_API_KEY",
        config_path=cfg,
    )
    assert path == cfg
    assert spec.id == "anythingllm"
    data = json.loads(cfg.read_text(encoding="utf-8"))
    assert data["remotes"]["anythingllm"]["base_url"] == "http://127.0.0.1:3001"
    assert data["remotes"]["anythingllm"]["api_key"] == "${ANYTHINGLLM_API_KEY}"
    assert data["remotes"]["anythingllm"]["api_key_env"] == "ANYTHINGLLM_API_KEY"
    assert remotes_core.is_configured("anythingllm", data)
    rid, _ = remotes_core.remove_remote("anythingllm", config_path=cfg)
    assert rid == "anythingllm"
    data = json.loads(cfg.read_text(encoding="utf-8"))
    assert "anythingllm" not in (data.get("remotes") or {})


def test_env_bootstrap_shows_anythingllm(monkeypatch):
    monkeypatch.setenv("ANYTHINGLLM_BASE_URL", "http://127.0.0.1:3001")
    monkeypatch.delenv("ANYTHINGLLM_API_KEY", raising=False)
    ids = remotes_core.added_remote_ids({"llm": {}, "remotes": {}})
    assert "anythingllm" in ids
    spec = remotes_core.load_remote("anythingllm", {"llm": {}, "remotes": {}})
    assert spec.base_url == "http://127.0.0.1:3001"
    assert spec.source == "env"


def test_default_spec_is_sanitized_and_has_no_secret():
    """Default is env-pointable with no baked private host (sanitization gate)."""
    spec = remotes_core.default_spec("anythingllm")
    assert spec.base_url == "http://127.0.0.1:3001"
    assert_no_private_ip(spec.base_url)
    assert remotes_core._ENV_BASE["anythingllm"] == "ANYTHINGLLM_BASE_URL"
    assert remotes_core._ENV_KEY["anythingllm"] == "ANYTHINGLLM_API_KEY"
    assert spec.health_path == "/api/v1/workspaces"
    assert spec.api_key == "${ANYTHINGLLM_API_KEY}"
    pub = spec.public_dict()
    assert pub["api_key_set"] is False  # unresolved placeholder, never a secret


def test_list_threads_as_sessions(http_router):
    host, port, router = http_router
    router.routes[("GET", "/api/v1/workspaces")] = (200, _WORKSPACES)
    result = remotes_core.operate("anythingllm", "list", config=_cfg(host, port))
    assert result.ok is True
    assert result.op == "list"
    assert result.http_status == 200
    sessions = sessions_from_operate(result)
    ids = [s.id for s in sessions]
    assert "demo-bastion:f8c17211-9d11-4fc7-879a-42c19975b130" in ids
    assert "demo-bastion:aaa11111-0000-0000-0000-000000000000" in ids
    assert "demo-bastion" in ids
    assert "empty-ws" in ids
    thread = next(s for s in sessions if s.id.endswith("f8c17211-9d11-4fc7-879a-42c19975b130"))
    assert thread.title == "latest hacker news?"
    assert thread.source == "anythingllm"
    assert thread.channel == "demo-bastion"
    assert thread.thread_ts == "f8c17211-9d11-4fc7-879a-42c19975b130"
    assert len(sessions) == 4


def test_list_auth_required_is_honest(http_router):
    host, port, router = http_router
    router.routes[("GET", "/api/v1/workspaces")] = (401, {"detail": "Unauthorized"})
    result = remotes_core.operate("anythingllm", "list", config=_cfg(host, port))
    assert result.ok is False
    assert result.http_status == 401
    assert "API key" in result.detail
    assert "ANYTHINGLLM_API_KEY" in result.detail


def test_send_requires_existing_thread(http_router):
    host, port, _router = http_router
    result = remotes_core.operate(
        "anythingllm", "send", prompt="hi", config=_cfg(host, port), session_id=None
    )
    assert result.ok is False
    assert result.gap == "anythingllm_thread_required"
    assert "does not mint new" in result.detail
    result2 = remotes_core.operate(
        "anythingllm", "send", prompt="hi", config=_cfg(host, port), session_id=""
    )
    assert result2.ok is False
    assert result2.gap == "anythingllm_thread_required"


def test_send_via_target_hits_thread_chat(http_router):
    host, port, router = http_router
    key = ("POST", "/api/v1/workspace/demo-bastion/thread/f8c17211-9d11-4fc7-879a-42c19975b130/chat")
    router.routes[key] = (200, {"textResponse": "PONG from target", "sources": []})
    result = remotes_core.operate(
        "anythingllm",
        "send",
        prompt="say pong",
        target="demo-bastion:f8c17211-9d11-4fc7-879a-42c19975b130",
        config=_cfg(host, port),
    )
    assert result.ok is True
    assert result.data["response"] == "PONG from target"
    assert result.data["thread"] == "demo-bastion:f8c17211-9d11-4fc7-879a-42c19975b130"


def test_list_sessions_are_searchable(http_router):
    host, port, router = http_router
    router.routes[("GET", "/api/v1/workspaces")] = (200, _WORKSPACES)
    listed = remotes_core.operate("anythingllm", "list", config=_cfg(host, port))
    from swarm.core.remotes import filter_anythingllm_sessions

    filtered = filter_anythingllm_sessions(listed.data["sessions"], "onboarding")
    assert [row["id"] for row in filtered] == [
        "demo-bastion:aaa11111-0000-0000-0000-000000000000",
    ]
    result = remotes_core.operate(
        "anythingllm", "list", config=_cfg(host, port), query="hacker"
    )
    assert result.ok is True
    sessions = sessions_from_operate(result)
    assert [s.id for s in sessions] == [
        "demo-bastion:f8c17211-9d11-4fc7-879a-42c19975b130",
    ]


def test_send_into_existing_thread(http_router):
    host, port, router = http_router
    key = ("POST", "/api/v1/workspace/demo-bastion/thread/f8c17211-9d11-4fc7-879a-42c19975b130/chat")
    router.routes[key] = (200, {"textResponse": "PONG from AnythingLLM", "sources": []})
    result = remotes_core.operate(
        "anythingllm",
        "send",
        prompt="say pong",
        config=_cfg(host, port),
        session_id="demo-bastion:f8c17211-9d11-4fc7-879a-42c19975b130",
    )
    assert result.ok is True
    assert result.http_status == 200
    assert result.data["response"] == "PONG from AnythingLLM"
    assert result.data["thread"] == "demo-bastion:f8c17211-9d11-4fc7-879a-42c19975b130"


def test_send_surfaces_gateway_error(http_router):
    host, port, router = http_router
    key = ("POST", "/api/v1/workspace/demo-bastion/thread/f8c17211-9d11-4fc7-879a-42c19975b130/chat")
    # AnythingLLM returns HTTP 200 with an abort/error body when its chat
    # model is misconfigured — we must surface that, never fake a reply.
    router.routes[key] = (
        200,
        {"type": "abort", "textResponse": None, "sources": [], "close": True, "error": "Connection error."},
    )
    result = remotes_core.operate(
        "anythingllm",
        "send",
        prompt="say pong",
        config=_cfg(host, port),
        session_id="demo-bastion:f8c17211-9d11-4fc7-879a-42c19975b130",
    )
    assert result.ok is False
    assert "Connection error" in result.detail


def test_harness_registered_and_callable(http_router):
    harness = get_harness("anythingllm")
    assert harness is not None
    assert harness.label == "AnythingLLM"
    assert harness.impl_id == "anythingllm"
    assert {h.impl_id for h in all_harnesses()} == set(REMOTE_IMPL_IDS)
    # Advertises resumable sessions (threads).
    assert capabilities_for("anythingllm").sessions is True
    # The bound wrapper must route to the real adapter (not a stub): a live
    # list call through the harness returns the workspace thread sessions.
    host, port, router = http_router
    router.routes[("GET", "/api/v1/workspaces")] = (200, _WORKSPACES)
    spec = remotes_core.load_remote(
        "anythingllm", {"llm": {}, "remotes": {"anythingllm": {"base_url": f"http://{host}:{port}", "api_key": "k"}}}
    )
    result = harness.list(spec, timeout=3)
    assert result.ok is True
    ids = [s.id for s in sessions_from_operate(result)]
    assert any(sid.startswith("demo-bastion:") for sid in ids)
    assert "demo-bastion" in ids
    # Health is config-aware (see test_req203_remote_harness patterns): the
    # harness resolves the target from config, so pass the same config used
    # for the list call above.
    health = harness.health(spec, timeout=0.3, config=_cfg(host, port))
    assert health.ok is True
    assert health.state == "UP"


def test_session_id_passes_sanitize():
    """Resume keys (workspace:thread) must survive the session-id sanitizer."""
    from swarm.core.cli_sessions import sanitize_cli_session_id

    sid = "demo-bastion:f8c17211-9d11-4fc7-879a-42c19975b130"
    assert sanitize_cli_session_id(sid) == sid
    assert sanitize_cli_session_id("demo-bastion") == "demo-bastion"


def test_send_into_workspace_main_chat(http_router):
    host, port, router = http_router
    router.routes[("POST", "/api/v1/workspace/demo-bastion/chat")] = (
        200,
        {"textResponse": "workspace pong", "sources": []},
    )
    result = remotes_core.operate(
        "anythingllm",
        "send",
        prompt="say pong",
        config=_cfg(host, port),
        session_id="demo-bastion",
    )
    assert result.ok is True
    assert result.data["response"] == "workspace pong"
    assert result.data["thread"] == "demo-bastion"


def test_stream_chat_yields_deltas(http_router):
    host, port, router = http_router
    sse = (
        'data: {"textResponse": "Hel", "close": false}\n\n'
        'data: {"textResponse": "Hello", "close": true}\n\n'
    )
    key = (
        "POST",
        "/api/v1/workspace/demo-bastion/thread/f8c17211-9d11-4fc7-879a-42c19975b130/stream-chat",
    )
    router.routes[key] = (200, sse)
    result = remotes_core.operate(
        "anythingllm",
        "send",
        prompt="hi",
        config=_cfg(host, port),
        session_id="demo-bastion:f8c17211-9d11-4fc7-879a-42c19975b130",
    )
    assert result.ok is True
    assert result.data["response"] == "Hello"


def test_list_fetches_threads_when_nested_missing(http_router):
    host, port, router = http_router
    router.routes[("GET", "/api/v1/workspaces")] = (
        200,
        {"workspaces": [{"slug": "docs", "name": "Docs"}]},
    )
    router.routes[("GET", "/api/v1/workspace/docs/threads")] = (
        200,
        {"threads": [{"slug": "t1", "name": "intro"}]},
    )
    result = remotes_core.operate("anythingllm", "list", config=_cfg(host, port))
    ids = [s.id for s in sessions_from_operate(result)]
    assert "docs" in ids
    assert "docs:t1" in ids

@pytest.mark.parametrize("status,payload", [
    (400, {"error": "Invalid model name"}),
    (401, {"error": "Unauthorized"}),
    (403, {"error": "Forbidden"}),
    (404, {"error": "Workspace or thread invalid"}),
    (500, {"error": "Provider has failed"}),
    (200, ""),
    (200, 'data: {"textResponse":"Partial","close":false}\n\n'),
])
def test_anythingllm_never_resends_uncertain_or_failed_stream(http_router,status,payload):
    host, port, router = http_router
    path = "/api/v1/workspace/docs/thread/owned"
    router.routes[("POST", path + "/stream-chat")] = (status,payload)
    router.routes[("POST", path + "/chat")] = (200,{"textResponse":"must-not-resend"})
    result = remotes_core.operate("anythingllm","send",prompt="one unique user draft",
        session_id="docs:owned",config=_cfg(host,port))
    assert not result.ok
    posts=[x for x in router.receipts if x[0]=="POST"]
    assert posts == [("POST",path+"/stream-chat",{"message":"one unique user draft","mode":"chat"})]
    assert "must-not-resend" not in result.detail
    if status==400:
        assert "Invalid model name" in result.detail
    if status==200:
        assert "Check" in result.detail
        assert result.data["thread"]=="docs:owned"
        assert result.data["delivery"]=="unknown"
        assert result.data["retry_safe"] is False


@pytest.mark.parametrize("status",[404,405,501])
def test_only_definitively_missing_stream_endpoint_can_fall_back_exactly_once(http_router,status):
    host,port,router=http_router
    path="/api/v1/workspace/docs/thread/owned"
    router.routes[("POST",path+"/stream-chat")]=(status,"no route")
    router.routes[("POST",path+"/chat")]=(200,{"textResponse":"real accepted response"})
    result=remotes_core.operate("anythingllm","send",prompt="unique draft",
        session_id="docs:owned",config=_cfg(host,port))
    assert result.ok and result.data["response"]=="real accepted response"
    assert router.receipts==[
        ("POST",path+"/stream-chat",{"message":"unique draft","mode":"chat"}),
        ("POST",path+"/chat",{"message":"unique draft","mode":"chat"}),
    ]


def test_transport_error_before_first_chunk_never_reposts(monkeypatch):
    from swarm.core.remote_impls import anythingllm
    spec=remotes_core.default_spec("anythingllm")
    monkeypatch.setattr(anythingllm,"_anythingllm_post_events",lambda *a,**k:iter([(None,None,"timeout")]))
    def refuse(*a,**k):
        pytest.fail("uncertain delivery must not produce a second POST")
    monkeypatch.setattr(remotes_core,"http_json",refuse)
    rows=list(anythingllm.iter_anythingllm_chat(spec,"one draft",session_id="docs:owned"))
    assert rows and rows[-1][1] and "Check" in rows[-1][2]


def test_empty_authoritative_nested_threads_skip_nonexistent_endpoint(http_router):
    host,port,router=http_router
    router.routes[("GET","/api/v1/workspaces")]=(200,{"workspaces":[{"slug":"empty","threads":[]}]})
    result=remotes_core.operate("anythingllm","list",config=_cfg(host,port))
    assert result.ok
    assert router.receipts==[("GET","/api/v1/workspaces",{})]


def test_refused_workspace_catalog_never_uses_untrusted_rows(http_router):
    host,port,router=http_router
    router.routes[("GET","/api/v1/workspaces")]=(403,{"workspaces":[{"slug":"foreign"}]})
    result=remotes_core.operate("anythingllm","send",prompt="do not send",config=_cfg(host,port))
    assert not result.ok
    assert all(method!="POST" for method,_,_ in router.receipts)


@pytest.mark.parametrize("status,body", [(404, "workspace missing"), (405, ["model declined"]), (501, "upstream failed")])
def test_ambiguous_stream_error_never_posts_to_sync_endpoint(http_router, status, body):
    host, port, router = http_router
    route = "/api/v1/workspace/docs/thread/owned"
    router.routes[("POST", route + "/stream-chat")] = (status, body)
    router.routes[("POST", route + "/chat")] = (200, {"textResponse": "duplicate"})
    result = remotes_core.operate("anythingllm", "send", prompt="one turn", session_id="docs:owned", config=_cfg(host, port))
    assert not result.ok
    assert [receipt[1] for receipt in router.receipts] == [route + "/stream-chat"]


def test_close_without_text_has_unknown_delivery(monkeypatch):
    from swarm.core.remote_impls import anythingllm
    spec = remotes_core.default_spec("anythingllm")
    monkeypatch.setattr(anythingllm, "_anythingllm_post_events", lambda *args, **kwargs: iter([({"close": True}, 200, "")]))
    rows = list(anythingllm.iter_anythingllm_chat(spec, "one turn", session_id="docs:owned"))
    assert len(rows) == 1
    assert "delivery status unknown" in rows[0][2]


def test_sync_fallback_with_truncated_response_has_unknown_delivery(monkeypatch):
    from http.client import IncompleteRead
    from swarm.core.remote_impls import anythingllm
    spec = remotes_core.default_spec("anythingllm")
    monkeypatch.setattr(anythingllm, "_anythingllm_post_events", lambda *args, **kwargs: iter([(None, 404, "stream endpoint unsupported")]))
    def truncated(*args, **kwargs):
        raise IncompleteRead(b'{"partial":', 40)
    monkeypatch.setattr(remotes_core, "http_json", truncated)
    rows = list(anythingllm.iter_anythingllm_chat(spec, "one turn", session_id="docs:owned"))
    assert len(rows) == 1
    assert "delivery status unknown" in rows[0][2]

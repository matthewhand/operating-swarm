"""Unit tests for the external Open WebUI remote kind (issue #90).

Covers: catalog/opt-in, list (chats as sessions + search), resume send into an
existing chat (never mints), one-shot streaming and confirmed native replies. All HTTP is mocked
via a local threading server — no LAN, no docker, no secrets. This remote is
not Operating Swarm's own WebUI (os-webui).
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import urlparse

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
    posts: list[tuple[str, dict | list | str | None]] = []

    def _handle(self, method: str) -> None:
        parsed = urlparse(self.path)
        key = (method, parsed.path)
        status, body = self.routes.get(key, (404, {"error": "no route"}))
        if method == "POST":
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b""
            try:
                posted = json.loads(raw.decode("utf-8")) if raw else None
            except json.JSONDecodeError:
                posted = raw.decode("utf-8", errors="replace")
            self.posts.append((parsed.path, posted))
        sse = isinstance(body, str) and body.lstrip().startswith("data:")
        payload = body.encode("utf-8") if isinstance(body, str) else json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/event-stream" if sse else "application/json")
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
    _Router.routes[("GET", "/api/version")] = (200, {"version": "0.12.0"})
    try:
        yield host, port, _Router
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        _Router.routes = {}
        _Router.posts = []
        assert not thread.is_alive()


def _cfg(host: str, port: int, **extra) -> dict:
    base = f"http://{host}:{port}"
    block = {"base_url": base, "api_key": "owui-key"}
    block.update(extra)
    return {"llm": {}, "remotes": {"openwebui": block}}


_CHAT_A = "550e8400-e29b-41d4-a716-446655440000"
_CHAT_B = "660f9511-f3ac-52e5-b827-557766551111"

_CHATS = [
    {"id": _CHAT_A, "title": "latest hacker news?", "updated_at": 1709251200},
    {"id": _CHAT_B, "title": "onboarding docs", "updated_at": 1709164800},
]

_CHAT_DETAIL = {
    "id": _CHAT_A,
    "title": "latest hacker news?",
    "chat": {
        "title": "latest hacker news?",
        "models": ["llama3"],
        "messages": [
            {"role": "user", "content": "what's on hn?"},
            {"role": "assistant", "content": "Here are today's stories."},
        ],
    },
}


def test_openwebui_is_a_catalog_remote_kind():
    assert "openwebui" in REMOTE_IMPL_IDS
    assert is_remote_impl_id("openwebui")
    assert is_remote_impl_id("Open WebUI".replace(" ", "").lower() or "openwebui")
    assert is_remote_impl_id("open-webui")
    assert remotes_core.kind_label("openwebui") == "Open WebUI"
    kinds = {k["id"]: k for k in remotes_core.list_remote_kinds()}
    row = kinds["openwebui"]
    assert row["kind"] == "remote"
    assert row["impl"] == "openwebui"
    assert row["label"] == "Open WebUI"
    caps = row["capabilities"]
    assert caps["list"] is True and caps["send"] is True and caps["health"] is True
    # #1672: `operate` is not published at all (server-side classification
    # only), so the catalog cannot offer a computer control it cannot back up.
    assert "operate" not in caps
    assert capabilities_for("openwebui").operate is False
    assert caps["sessions"] is True
    assert capabilities_for("openwebui").transport == "http"


def test_openwebui_is_opt_in_not_auto_placed(monkeypatch):
    for var in ("OPENWEBUI_BASE_URL", "OMB_BASE_URL", "HERMES_BASE_URL", "ANYTHINGLLM_BASE_URL"):
        monkeypatch.delenv(var, raising=False)
    assert "openwebui" in remotes_core.OPT_IN_REMOTE_IDS
    cfg = {"llm": {}, "remotes": {}}
    assert remotes_core.is_configured("openwebui", cfg) is False
    assert "openwebui" not in remotes_core.added_remote_ids(cfg)
    assert "openwebui" not in remotes_core.load_placed_members(cfg)
    assert remotes_core.operate("openwebui", "list", config=cfg).ok is False
    health = remotes_core.check_health("openwebui", config=cfg, timeout=0.2)
    assert health.state == "UNKNOWN"
    assert "not configured" in health.detail


def test_add_and_remove_openwebui(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {"default": {"model": "x"}}}), encoding="utf-8")
    monkeypatch.delenv("OPENWEBUI_BASE_URL", raising=False)
    monkeypatch.delenv("OPENWEBUI_API_KEY", raising=False)
    spec, path = remotes_core.add_remote(
        "openwebui",
        base_url="http://127.0.0.1:8080",
        api_key_env="OPENWEBUI_API_KEY",
        config_path=cfg,
    )
    assert path == cfg
    assert spec.id == "openwebui"
    data = json.loads(cfg.read_text(encoding="utf-8"))
    assert data["remotes"]["openwebui"]["base_url"] == "http://127.0.0.1:8080"
    assert data["remotes"]["openwebui"]["api_key"] == "${OPENWEBUI_API_KEY}"
    assert remotes_core.is_configured("openwebui", data)
    rid, _ = remotes_core.remove_remote("openwebui", config_path=cfg)
    assert rid == "openwebui"
    data = json.loads(cfg.read_text(encoding="utf-8"))
    assert "openwebui" not in (data.get("remotes") or {})


def test_env_bootstrap_shows_openwebui(monkeypatch):
    monkeypatch.setenv("OPENWEBUI_BASE_URL", "http://127.0.0.1:8080")
    monkeypatch.delenv("OPENWEBUI_API_KEY", raising=False)
    ids = remotes_core.added_remote_ids({"llm": {}, "remotes": {}})
    assert "openwebui" in ids
    spec = remotes_core.load_remote("openwebui", {"llm": {}, "remotes": {}})
    assert spec.base_url == "http://127.0.0.1:8080"
    assert spec.source == "env"


def test_default_spec_is_sanitized_and_has_no_secret():
    spec = remotes_core.default_spec("openwebui")
    # Documentation address, not 127.0.0.1:8080: on this host :8080 is a gateway
    # that stamps x-request-id on every path, so a "test" click answered with a
    # stranger's 404.
    assert spec.base_url == "http://192.0.2.1:8080"
    assert remotes_core.is_placeholder_base_url(spec.base_url) is True
    assert_no_private_ip(spec.base_url)
    assert remotes_core._ENV_BASE["openwebui"] == "OPENWEBUI_BASE_URL"
    assert remotes_core._ENV_KEY["openwebui"] == "OPENWEBUI_API_KEY"
    assert spec.health_path == "/health"
    assert spec.api_key == "${OPENWEBUI_API_KEY}"
    pub = spec.public_dict()
    assert pub["api_key_set"] is False
    assert "os-webui" in spec.notes.lower()
    assert "not operating swarm's own webui" in spec.notes.lower()


def test_list_chats_as_sessions(http_router):
    host, port, router = http_router
    router.routes[("GET", "/api/v1/chats/")] = (200, _CHATS)
    result = remotes_core.operate("openwebui", "list", config=_cfg(host, port))
    assert result.ok is True
    assert result.op == "list"
    sessions = sessions_from_operate(result)
    ids = [s.id for s in sessions]
    assert ids == [_CHAT_A, _CHAT_B]
    first = sessions[0]
    assert first.title == "latest hacker news?"
    assert first.source == "openwebui"
    assert first.channel == "Open WebUI"


def test_list_search_filters_when_many(http_router):
    host, port, router = http_router
    router.routes[("GET", "/api/v1/chats/search")] = (
        200,
        [{"id": _CHAT_B, "title": "onboarding docs", "updated_at": 1}],
    )
    result = remotes_core.operate(
        "openwebui", "list", config=_cfg(host, port), query="onboarding"
    )
    assert result.ok is True
    sessions = sessions_from_operate(result)
    assert [s.id for s in sessions] == [_CHAT_B]


def test_list_search_falls_back_to_local_filter(http_router):
    host, port, router = http_router
    router.routes[("GET", "/api/v1/chats/search")] = (404, {"detail": "not found"})
    router.routes[("GET", "/api/v1/chats/")] = (200, _CHATS)
    result = remotes_core.operate(
        "openwebui", "list", config=_cfg(host, port), query="hacker"
    )
    assert result.ok is True
    sessions = sessions_from_operate(result)
    assert [s.id for s in sessions] == [_CHAT_A]


def test_list_auth_required_is_honest(http_router):
    host, port, router = http_router
    router.routes[("GET", "/api/v1/chats/")] = (401, {"detail": "Unauthorized"})
    result = remotes_core.operate("openwebui", "list", config=_cfg(host, port))
    assert result.ok is False
    assert result.http_status == 401
    assert "API key" in result.detail
    assert "OPENWEBUI_API_KEY" in result.detail
    assert "Operating Swarm's WebUI" in result.detail or "not Operating Swarm" in result.detail


def test_send_requires_existing_chat(http_router):
    host, port, _router = http_router
    result = remotes_core.operate(
        "openwebui", "send", prompt="hi", config=_cfg(host, port), session_id=None
    )
    assert result.ok is False
    assert result.gap == "openwebui_chat_required"
    assert "does not mint" in result.detail


def test_send_into_existing_chat_streams(http_router):
    host, port, router = http_router
    router.routes[("GET", f"/api/v1/chats/{_CHAT_A}")] = (200, _CHAT_DETAIL)
    router.routes[("POST", "/api/chat/completions")] = (
        200,
        'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'
        'data: {"choices":[{"delta":{"content":" from Open WebUI"}}]}\n\n'
        "data: [DONE]\n\n",
    )
    router.routes[("POST", "/api/chat/completed")] = (200, {"ok": True})
    result = remotes_core.operate(
        "openwebui",
        "send",
        prompt="say hello",
        config=_cfg(host, port),
        session_id=_CHAT_A,
    )
    assert result.ok is True
    assert result.data["response"] == "Hello from Open WebUI"
    assert result.data["chat_id"] == _CHAT_A
    paths = [path for path, _ in router.posts]
    assert "/api/chat/completions" in paths
    assert "/api/chat/completed" in paths
    completed = next(body for path, body in router.posts if path == "/api/chat/completed")
    assert completed["chat_id"] == _CHAT_A
    assert completed["messages"][-1]["content"] == "Hello from Open WebUI"
    completions = next(body for path, body in router.posts if path == "/api/chat/completions")
    assert completions["chat_id"] == _CHAT_A
    assert completions["stream"] is True
    assert completions["messages"][-1] == {"role": "user", "content": "say hello"}


def test_send_json_completions_body(http_router):
    host, port, router = http_router
    router.routes[("GET", f"/api/v1/chats/{_CHAT_A}")] = (200, _CHAT_DETAIL)
    router.routes[("POST", "/api/chat/completions")] = (
        200,
        {"choices": [{"message": {"content": "PONG from Open WebUI"}}]},
    )
    router.routes[("POST", "/api/chat/completed")] = (200, {"ok": True})
    result = remotes_core.operate(
        "openwebui",
        "send",
        prompt="say pong",
        config=_cfg(host, port),
        session_id=_CHAT_A,
    )
    assert result.ok is True
    assert result.data["response"] == "PONG from Open WebUI"


def test_send_missing_chat_is_honest(http_router):
    host, port, router = http_router
    router.routes[("GET", f"/api/v1/chats/{_CHAT_A}")] = (404, {"detail": "Not found"})
    result = remotes_core.operate(
        "openwebui",
        "send",
        prompt="hi",
        config=_cfg(host, port),
        session_id=_CHAT_A,
    )
    assert result.ok is False
    assert "not found" in result.detail.lower() or "404" in result.detail


def test_harness_registered_and_callable(http_router):
    harness = get_harness("openwebui")
    assert harness is not None
    assert harness.label == "Open WebUI"
    assert harness.impl_id == "openwebui"
    assert {h.impl_id for h in all_harnesses()} == set(REMOTE_IMPL_IDS)
    assert capabilities_for("openwebui").sessions is True
    host, port, router = http_router
    router.routes[("GET", "/api/v1/chats/")] = (200, _CHATS)
    spec = remotes_core.load_remote(
        "openwebui",
        {"llm": {}, "remotes": {"openwebui": {"base_url": f"http://{host}:{port}", "api_key": "k"}}},
    )
    result = harness.list(spec, timeout=3)
    assert result.ok is True
    assert sessions_from_operate(result)[0].id == _CHAT_A
    router.routes[("GET", "/health")] = (200, {"status": True})
    health = harness.health(spec, timeout=0.3, config=_cfg(host, port))
    assert health.ok is True
    assert health.state == "UP"


def test_session_id_passes_sanitize():
    from swarm.core.cli_sessions import sanitize_cli_session_id

    assert sanitize_cli_session_id(_CHAT_A) == _CHAT_A


def test_alias_open_webui_resolves():
    assert remotes_core.kind_of_instance("open-webui") == "openwebui"
    assert remotes_core.kind_of_instance("open_webui") == "openwebui"
    assert remotes_core.kind_of_instance("owui") == "openwebui"
    assert remotes_core.kind_of_instance("openwebui-lab") == "openwebui"


@pytest.mark.parametrize("failure", ["", "missing", "changed_user", "changed_post", "truncated"])
def test_modern_openwebui_requires_reopened_native_reply(monkeypatch, failure):
    from swarm.core import openwebui_remote

    current = {"id": _CHAT_A, "chat": {"models": ["local-model"], "history": {"currentId": None, "messages": {}}}}
    posted = []

    def get(_spec, path, _timeout):
        if path == "/api/version":
            return remotes_core.HttpResult(status=200, body={"version": "0.13.5"})
        assert path == f"/api/v1/chats/{_CHAT_A}"
        return remotes_core.HttpResult(status=200, body=current)

    def post(method, url, *, headers, body, timeout):
        assert method == "POST" and url.endswith("/api/chat/completions")
        posted.append(body)
        assert body["chat_id"] == _CHAT_A
        assert body["stream"] is False
        assert "session_id" not in body
        user = body["user_message"]
        reply = {
            "id": body["id"], "role": "assistant", "parentId": user["id"],
            "content": "persisted locally", "done": True,
        }
        rows = {**current["chat"]["history"]["messages"], user["id"]: user}
        if failure == "changed_user":
            rows[user["id"]] = {**user, "models": ["different"]}
        if failure != "missing":
            rows[reply["id"]] = reply
        current["chat"]["history"] = {"currentId": user["id"], "messages": rows}
        response = {"choices": [{"message": {"content": "persisted locally"}}]}
        if failure == "changed_post":
            response["model"] = "different"
        if failure == "truncated":
            response["choices"][0]["finish_reason"] = "length"
        return remotes_core.HttpResult(status=200, body=response)

    monkeypatch.setattr(openwebui_remote, "_get_json", get)
    monkeypatch.setattr(remotes_core, "http_json", post)
    out = remotes_core.operate(
        "openwebui", "send", target=_CHAT_A, prompt="QA", config=_cfg("127.0.0.1", 1),
    )
    assert len(posted) == 1
    assert out.ok is (not failure)
    if not failure:
        assert out.data["response"] == "persisted locally"
        spec = remotes_core.load_remote("openwebui", config=_cfg("127.0.0.1", 1))
        monkeypatch.setattr(remotes_core, "is_configured", lambda _: True)
        monkeypatch.setattr(remotes_core, "load_remote", lambda *a, **kw: spec)
        reopened = openwebui_remote.read_openwebui_recent_turns("openwebui", _CHAT_A)
        assert [row["content"] for row in reopened] == ["QA", "persisted locally"]
        followup = openwebui_remote.openwebui_send(spec, "Next", 5, target=_CHAT_A)
        assert followup.ok and len(posted) == 2
        assert posted[1]["parent_id"] == posted[0]["id"]
        assert posted[1]["messages"][:-1] == reopened
    else:
        assert "persisted reply is unconfirmed" in out.detail

@pytest.mark.parametrize("version, expected", [(503, 0), (200, 1)])
def test_ambiguous_openwebui_send_is_never_repeated(http_router, version, expected):
    host, port, router = http_router
    router.routes[("GET", "/api/version")] = (version, {"version": "0.12.0"})
    router.routes[("GET", f"/api/v1/chats/{_CHAT_A}")] = (200, _CHAT_DETAIL)
    router.routes[("POST", "/api/chat/completions")] = (200, {})
    result = remotes_core.operate(
        "openwebui", "send", prompt="one request", session_id=_CHAT_A, config=_cfg(host, port)
    )
    assert not result.ok
    assert len(router.posts) == expected


def test_wrong_openwebui_chat_cannot_receive_prompt(http_router):
    host, port, router = http_router
    router.routes[("GET", f"/api/v1/chats/{_CHAT_A}")] = (200, {**_CHAT_DETAIL, "id": _CHAT_B})
    result = remotes_core.operate(
        "openwebui", "send", prompt="single", session_id=_CHAT_A, config=_cfg(host, port)
    )
    assert not result.ok and not router.posts


@pytest.mark.django_db
@pytest.mark.parametrize("remote", ["openwebui", "openwebui-lab"])
def test_openwebui_thread_reopens_only_the_selected_chat(admin_client, admin_user, monkeypatch, remote):
    from swarm.core import chat_store, openwebui_remote

    reads = []

    def history(instance, chat_id):
        reads.append((instance, chat_id))
        return [{"role": "assistant", "content": "saved answer"}]

    monkeypatch.setattr(openwebui_remote, "read_openwebui_recent_turns", history)
    params = {"agent": f"remote:{remote}", "conversation_id": f"remote-{remote}-{_CHAT_A}"}
    wrong = {**params, "conversation_id": f"remote-elsewhere-{_CHAT_A}"}
    for miss in (wrong, {**params, "before": "1"}):
        assert admin_client.get("/chat/thread/", miss).json()["messages"] == []
    assert reads == []
    result = admin_client.get("/chat/thread/", params)
    assert result.status_code == 200
    assert [row["content"] for row in result.json()["messages"]] == ["saved answer"]
    assert reads == [(remote, _CHAT_A)]

    # Reconnecting the socket can create an empty local cache entry.
    cid = params["conversation_id"]
    chat_store.save(
        chat_store.user_key_for(admin_user), "remote_harness",
        [], conversation_id=cid, session_id=cid,
    )
    again = admin_client.get("/chat/thread/", {**params, "limit": 10})
    assert [row["content"] for row in again.json()["messages"]] == ["saved answer"]
    assert reads == [(remote, _CHAT_A)] * 2


@pytest.mark.django_db
def test_openwebui_existing_local_history_wins(admin_client, admin_user, monkeypatch):
    from swarm.core import chat_store, openwebui_remote

    cid = f"remote-openwebui-{_CHAT_A}"
    chat_store.save(
        chat_store.user_key_for(admin_user), "remote_harness",
        [{"role": "user", "content": "local row"}], conversation_id=cid, session_id=cid,
    )
    monkeypatch.setattr(openwebui_remote, "read_openwebui_recent_turns", lambda *_: pytest.fail("unexpected fetch"))
    result = admin_client.get("/chat/thread/", {"agent": "remote:openwebui", "conversation_id": cid})
    assert [row["content"] for row in result.json()["messages"]] == ["local row"]


@pytest.mark.django_db
@pytest.mark.parametrize("state", ["cleared", "trashed", "purged", "other-seat", "other-user"])
def test_openwebui_does_not_restore_unavailable_history(admin_client, admin_user, monkeypatch, state):
    from django.utils import timezone
    from swarm.core import openwebui_remote
    from swarm.models import ChatConversation

    cid = f"remote-openwebui-{_CHAT_A}"
    params = {"agent": "remote:openwebui", "conversation_id": cid}
    if state == "cleared":
        cleared = admin_client.post(
            "/chat/thread/?agent=remote:openwebui",
            {"action": "clear", "conversation_id": cid}, content_type="application/json",
        )
        assert cleared.status_code == 200
        from swarm.core.context_cull_policy import record_context_event

        public = record_context_event(cid, "compress", user=admin_user)
        assert "native_history_cleared" not in public
    else:
        owner = admin_user
        if state == "other-user":
            owner = type(admin_user).objects.create_user(username="other-owner")
        ChatConversation.objects.create(
            conversation_id=cid, student=owner,
            agent_id="support" if state == "other-seat" else "remote_harness",
            trashed_at=timezone.now() if state == "trashed" else None,
            purged_at=timezone.now() if state == "purged" else None,
        )
    monkeypatch.setattr(openwebui_remote, "read_openwebui_recent_turns", lambda *_: pytest.fail("unexpected fetch"))
    result = admin_client.get("/chat/thread/", params)
    assert result.json()["messages"] == []


@pytest.mark.django_db
@pytest.mark.parametrize("alias", ["owui", "open-webui", "OpenWebUI"])
def test_openwebui_cleared_history_cannot_reopen_under_an_alias(admin_client, monkeypatch, alias):
    from swarm.core import openwebui_remote

    cleared = admin_client.post(
        "/chat/thread/?agent=remote:openwebui",
        {"action": "clear", "conversation_id": f"remote-openwebui-{_CHAT_A}"},
        content_type="application/json",
    )
    assert cleared.status_code == 200
    monkeypatch.setattr(openwebui_remote, "read_openwebui_recent_turns", lambda *_: pytest.fail("unexpected fetch"))
    result = admin_client.get(
        "/chat/thread/",
        {"agent": f"remote:{alias}", "conversation_id": f"remote-{alias}-{_CHAT_A}"},
    )
    assert result.json()["messages"] == []


def test_selected_model_reaches_only_selected_chat(http_router):
    host, port, router = http_router
    router.routes[("GET", f"/api/v1/chats/{_CHAT_A}")] = (200, _CHAT_DETAIL)
    router.routes[("GET", "/api/models")] = (200, {"data": [{"id": "a"}, {"id": "b"}]})
    router.routes[("POST", "/api/chat/completions")] = (200, {"choices": [{"message": {"content": "OK"}}]})
    router.routes[("POST", "/api/chat/completed")] = (200, {"ok": True})
    params = dict(prompt="hello", config=_cfg(host, port), session_id=_CHAT_A)
    assert not remotes_core.operate("openwebui", "send", remote_model="stale", **params).ok
    assert not remotes_core.operate("openwebui", "send", remote_model="b", target=_CHAT_B, **params).ok
    assert not router.posts
    assert remotes_core.operate("openwebui", "send", remote_model="b", **params).ok
    assert len(router.posts) == 2
    for _, body in router.posts:
        assert body["model"] == "b" and body["chat_id"] == _CHAT_A


@pytest.mark.parametrize("models", [[], ["first", "second"]])
def test_openwebui_never_guesses_a_model(http_router, models):
    host, port, router = http_router
    router.routes[("GET", f"/api/v1/chats/{_CHAT_A}")] = (200, {"id": _CHAT_A, "chat": {"models": models}})
    router.routes[("GET", "/api/models")] = (200, {"data": [{"id": "first"}]})
    result = remotes_core.operate("openwebui", "send", prompt="check", config=_cfg(host, port), session_id=_CHAT_A)
    assert not result.ok and "model" in result.detail and not router.posts


@pytest.mark.parametrize("done,content", [(False, "working"), (True, "")])
def test_direct_pending_tip_cannot_start_a_second_turn(done, content):
    from swarm.core.openwebui_remote import _native_tip

    with pytest.raises(ValueError, match="completed"):
        _native_tip("a", {"a": {"role": "assistant", "done": done, "content": content}})



def test_webui_stream_uses_selected_branch_and_refuses_different_model(http_router):
    host, port, router = http_router
    history = {"currentId": "chosen", "messages": {
        "chosen": {"id": "chosen", "parentId": None, "role": "assistant", "content": "here", "done": True},
        "other": {"id": "other", "parentId": None, "role": "assistant", "content": "elsewhere", "done": True},
    }}
    router.routes[("GET", f"/api/v1/chats/{_CHAT_A}")] = (
        200, {"id": _CHAT_A, "chat": {"models": ["choice"], "history": history}},
    )
    router.routes[("POST", "/api/chat/completions")] = (
        200, {"model": "other", "choices": [{"message": {"content": "unexpected"}}]},
    )
    result = remotes_core.operate(
        "openwebui", "send", prompt="continue", config=_cfg(host, port), session_id=_CHAT_A
    )
    assert not result.ok and "different model" in result.detail
    assert len(router.posts) == 1
    assert [m["content"] for m in router.posts[0][1]["messages"]] == ["here", "continue"]


def test_native_webui_does_not_discard_flat_only_history():
    from swarm.core.openwebui_remote import _selected_history

    assert len(_selected_history(_CHAT_DETAIL)[1]) == 2
    with pytest.raises(ValueError, match="parent"):
        _selected_history(_CHAT_DETAIL, native=True)


@pytest.mark.parametrize(
    ("tail", "expected"),
    [
        ("", "did not confirm"),
        ('data: {"model":"other","choices":[{"delta":{"content":"oops"}}]}\n\ndata: [DONE]\n\n',
         "different model"),
        ("data: {broken}\n\ndata: [DONE]\n\n", "did not confirm"),
        ('data: {"choices":[{"finish_reason":"length"}]}\n\ndata: [DONE]\n\n', "did not confirm"),
        ("data: [DONE]", None),
        ('data: {"choices":[{"finish_reason":"stop"}]}\n\n', None),
    ],
)
def test_sse_only_commits_a_confirmed_turn(http_router, tail, expected):
    host, port, router = http_router
    router.routes[("GET", f"/api/v1/chats/{_CHAT_A}")] = (200, _CHAT_DETAIL)
    chunk = {"model": _CHAT_DETAIL["chat"]["models"][0], "choices": [{"delta": {"content": "a" * 295 + "✓"}}]}
    stream = "data: " + json.dumps(chunk, ensure_ascii=False) + "\r\n\r\n" + tail
    router.routes[("POST", "/api/chat/completions")] = (200, stream)
    router.routes[("POST", "/api/chat/completed")] = (200, {"ok": True})
    result = remotes_core.operate(
        "openwebui", "send", prompt="continue", config=_cfg(host, port), session_id=_CHAT_A
    )
    paths = [path for path, _ in router.posts]
    if expected:
        assert not result.ok and expected in result.detail
        assert paths == ["/api/chat/completions"]
    else:
        assert result.ok and result.data["response"] == "a" * 295 + "✓"
        assert paths == ["/api/chat/completions", "/api/chat/completed"]


def test_truncated_json_response_is_not_completed(http_router):
    host, port, router = http_router
    router.routes[("GET", f"/api/v1/chats/{_CHAT_A}")] = (200, _CHAT_DETAIL)
    router.routes[("POST", "/api/chat/completions")] = (
        200, {"choices": [{"message": {"content": "part"}, "finish_reason": "length"}]},
    )
    router.routes[("POST", "/api/chat/completed")] = (200, {"ok": True})
    result = remotes_core.operate("openwebui", "send", prompt="QA", config=_cfg(host, port), session_id=_CHAT_A)
    assert not result.ok
    assert len(router.posts) == 1

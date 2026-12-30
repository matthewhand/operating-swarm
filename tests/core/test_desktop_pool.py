"""Regression tests for Desktop Pool client, Streamable HTTP MCP transport, settings, proxy API, and turn lease lifecycle."""

from __future__ import annotations

import asyncio
import base64
import inspect
import json
import threading
import time
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from rest_framework.test import APIClient

from swarm.core.agent_settings import (
    get_desktop_pool,
    reset_agent_settings_cache,
    update_desktop_pool,
)
from swarm.core.desktop_pool import (
    MAX_RESPONSE_BYTES,
    ActiveDesktopLease,
    DesktopPoolClient,
    DesktopPoolError,
    DesktopPoolTurnLease,
    _default_rpc_transport,
    _resolve_hub_settings,
    active_lease_for_agent,
    current_desktop_lease,
    format_agent_header,
    normalize_desktop_pool_config,
    strip_bearer_prefix,
    validate_desktop_id,
)
from swarm.core.mcp_plugins import (
    _discover_remote,
    _make_tool_caller,
    _normalize_remote_headers,
    get_mcp_server_preset,
    is_streamable_http_transport,
    normalize_plugin_spec,
)


def _rpc_ok(obj: dict, *, extra_content: list[dict] | None = None, is_error: bool = False) -> dict:
    content = [{"type": "text", "text": json.dumps(obj)}]
    if extra_content:
        content.extend(extra_content)
    res: dict = {"content": content}
    if is_error:
        res["isError"] = True
    return {"jsonrpc": "2.0", "id": 1, "result": res}


def _operator_client():
    api = APIClient()
    api.force_authenticate(user=SimpleNamespace(is_authenticated=True, is_staff=True))
    return api


@pytest.mark.parametrize("signed_in", [False, True])
def test_host_desktops_require_operator_before_cache_hub_or_settings(signed_in, settings):
    settings.ENABLE_API_AUTH = False  # A public API default must not expose host screens.
    api = APIClient()
    if signed_in:
        api.force_authenticate(user=SimpleNamespace(is_authenticated=True, is_staff=False))
    with (
        patch("swarm.views.desktop_pool_api._client", side_effect=AssertionError("unexpected hub access")) as hub,
        patch("swarm.views.desktop_pool_api.lookup_agent_screenshot") as cache,
        patch("swarm.views.desktop_pool_api.update_desktop_pool") as save,
    ):
        for url in (
            "/v1/desktop-pool/desktops/",
            "/v1/agents/coder/desktop-pool/",
            "/v1/desktop-pool/desktops/demo/screenshot/?agent_id=coder",
            "/v1/desktop-pool/desktops/demo/screenshot/?agent_id=coder&prefer_agent_frame=1",
            "/v1/agents/coder/desktop-pool/last-screenshot/",
        ):
            assert api.get(url).status_code in (401, 403)
        assert api.patch("/v1/agents/coder/desktop-pool/", {}, format="json").status_code in (401, 403)
        hub.assert_not_called()
        cache.assert_not_called()
        save.assert_not_called()


def test_generic_settings_reject_pool_changes_atomically(settings, tmp_path, monkeypatch):
    settings.ENABLE_API_AUTH = False
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    reset_agent_settings_cache()
    try:
        api = APIClient()
        url = "/v1/agents/coder/settings/"
        from swarm.core.agent_settings import get_settings

        before = get_settings("coder")
        body = {"desktop_pool": {"mode": "auto"}, "use_suggestions": not before["use_suggestions"]}
        assert api.patch(url, body, format="json").status_code == 400
        assert get_settings("coder") == before
        assert api.patch(url, {"use_suggestions": True}, format="json").status_code == 200
        assert get_desktop_pool("coder")["mode"] == "off"
    finally:
        reset_agent_settings_cache()


def test_operator_token_must_be_configured(settings):
    from django.contrib.auth.models import AnonymousUser

    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEYS = ["fixture-operator"]
    api = APIClient()
    with patch("swarm.views.desktop_pool_api.lookup_agent_screenshot", return_value=None) as cache:
        url = "/v1/agents/coder/desktop-pool/last-screenshot/"
        api.force_authenticate(user=AnonymousUser(), token="unknown")
        assert api.get(url).status_code == 403
        cache.assert_not_called()
        api.force_authenticate(user=AnonymousUser(), token=settings.SWARM_API_KEYS[0])
        assert api.get(url).status_code == 404
        cache.assert_called()


@pytest.mark.parametrize("mode", ["fixed", "auto"])
@pytest.mark.parametrize("reply", [{}, {"desktop": ""}, {"desktop": "bad/id"}, {"desktop": "elsewhere"}])
def test_malformed_claim_never_publishes_a_lease(mode, reply):
    cfg = {"mode": mode, "desktop_ids": ["desk"]}
    client = DesktopPoolClient(transport=lambda *_: _rpc_ok({"ok": True, **reply}))

    async def acquire():
        async with DesktopPoolTurnLease("fixture", config=cfg, client=client):
            pytest.fail("invalid desktop was leased")

    with pytest.raises(DesktopPoolError) as exc:
        asyncio.run(acquire())
    assert (exc.value.status, exc.value.code) == (502, "desktop_pool_bad_response")
    assert active_lease_for_agent("fixture") is None


def test_live_and_cached_images_share_the_same_limit(monkeypatch):
    from swarm.core import desktop_pool as dp

    monkeypatch.setattr(dp, "_FRAME_CACHE_MAX_IMAGE_CHARS", 8)
    image = _png_b64(1, 1)
    result = _rpc_ok({}, extra_content=[{"type": "image", "data": image}])
    client = DesktopPoolClient(transport=lambda *_: result)
    with pytest.raises(DesktopPoolError) as exc:
        client.screenshot("desk")
    assert exc.value.code == "desktop_pool_response_too_large"
    assert dp.record_agent_screenshot(agent_id="fixture", desktop_id="desk", image_base64=image) is None
    assert dp.lookup_agent_screenshot(agent_id="fixture", desktop_id="desk") is None


def test_hub_credentials_use_references_in_production(monkeypatch, tmp_path):
    monkeypatch.delenv("DESKTOP_POOL_TOKEN", raising=False)
    monkeypatch.setenv("DESKTOP_POOL_TOKEN_FILE", str(tmp_path / "missing"))
    monkeypatch.setenv("TEST_HUB_TOKEN", "from-environment")
    headers = {"Authorization": "Bearer ${TEST_HUB_TOKEN}"}
    config = {"mcpServers": {"desktop-pool": {"headers": headers}}}
    assert _resolve_hub_settings(config)[1] == "from-environment"
    headers["Authorization"] = "Bearer literal-fixture"
    assert _resolve_hub_settings(config)[1] == ""
    with pytest.raises(ValueError, match="transport"):
        DesktopPoolClient(bearer_token="literal-fixture")


def test_desktop_pool_client_operations_headers_and_sanitization():
    seen: list[tuple[str, dict, dict]] = []

    def fake_transport(url, payload, headers, timeout):
        seen.append((url, payload, dict(headers)))
        tname = payload["params"]["name"]
        args = payload["params"]["arguments"]
        if tname == "list_desktops":
            return _rpc_ok({"desktops": [{"id": "desktop-linux-1", "driver": "vnc", "status": "available"}], "count": 1})
        if tname == "claim_desktop":
            return _rpc_ok({"ok": True, "desktop": args["desktop"], "ttl_seconds": args["ttl_seconds"], "lease": {"holder": headers["X-Agent-Id"]}})
        if tname == "claim_any_idle":
            return _rpc_ok({"ok": True, "desktop": "desktop-win-1", "ttl_seconds": args["ttl_seconds"], "lease": {"holder": headers["X-Agent-Id"]}})
        if tname == "release_desktop":
            return _rpc_ok({"ok": True, "desktop": args["desktop"], "released": True})
        if tname == "screenshot":
            tiny = base64.b64encode(b"\x89PNG\r\n\x1a\n").decode("ascii")
            return _rpc_ok(
                {"desktop": args["desktop"], "width": 1280, "height": 720, "lease": {"state": "held", "holder": "oswarm:coder"}},
                extra_content=[{"type": "image", "data": tiny, "mimeType": "image/png"}],
            )
        raise AssertionError(f"unexpected tool {tname}")

    # Bearer prefix is normalized so it is never doubled
    client = DesktopPoolClient(
        url="http://127.0.0.1:8865/mcp",
        bearer_token="Bearer super-secret-hub-token",
        transport=fake_transport,
    )

    listed = client.list_desktops(agent_id="coder\r\nInjected: 1")
    assert listed["count"] == 1
    assert seen[-1][2]["Authorization"] == "Bearer super-secret-hub-token"
    assert "\r" not in seen[-1][2]["X-Agent-Id"] and "\n" not in seen[-1][2]["X-Agent-Id"]
    assert format_agent_header("coder\r\n") == "oswarm:coder"

    claimed = client.claim("desktop-linux-1", agent_id="coder", ttl_seconds=180)
    assert claimed["desktop"] == "desktop-linux-1"

    renewed = client.renew("desktop-linux-1", agent_id="coder", ttl_seconds=240)
    assert renewed["ttl_seconds"] == 240

    auto = client.claim_any_idle(
        agent_id="coder",
        candidates=["desktop-win-1"],
        driver="rdp",
        os_filter="windows",
        ttl_seconds=120,
    )
    assert auto["desktop"] == "desktop-win-1"
    assert seen[-1][1]["params"]["arguments"] == {
        "ttl_seconds": 120,
        "candidates": ["desktop-win-1"],
        "driver": "rdp",
        "os": "windows",
    }

    shot = client.screenshot("desktop-win-1", agent_id="coder", max_width=800)
    assert shot["mime_type"] == "image/png"
    assert shot["image_base64"]

    rel = client.release("desktop-win-1", agent_id="coder")
    assert rel["released"] is True

    # Oversized hub response is rejected cleanly
    class HugeResp:
        def __enter__(self): return self
        def __exit__(self, *a): return None
        def read(self, n=-1): return b"x" * (MAX_RESPONSE_BYTES + 1)

    with patch("urllib.request.urlopen", return_value=HugeResp()):
        with pytest.raises(DesktopPoolError) as exc:
            _default_rpc_transport("http://127.0.0.1:8865/mcp", {}, {}, 1.0)
        assert exc.value.code == "desktop_pool_response_too_large"

    # Upstream transport exception is sanitized (no internal detail leaked)
    with patch("urllib.request.urlopen", side_effect=OSError("secret-internal-host:9999 refused")):
        with pytest.raises(DesktopPoolError) as exc:
            _default_rpc_transport("http://127.0.0.1:8865/mcp", {}, {}, 1.0)
        assert "secret-internal-host" not in str(exc.value)


def test_bearer_roundtrip_preset_and_resolve_hub_settings(monkeypatch):
    preset = get_mcp_server_preset("desktop-pool")
    assert preset["name"] == "desktop-pool"
    assert preset["type"] == "streamable-http"
    assert is_streamable_http_transport(preset) is True
    assert is_streamable_http_transport({"type": "sse"}) is False
    normalized = normalize_plugin_spec(preset, name="desktop-pool")
    assert normalized["type"] == "streamable-http"

    # Raw token env -> single Bearer header
    monkeypatch.setenv("DESKTOP_POOL_TOKEN", "raw-tok-123")
    _, tok1 = _resolve_hub_settings()
    assert tok1 == "raw-tok-123"
    hdr1 = _normalize_remote_headers({"name": "desktop-pool", "headers": {"Authorization": "raw-tok-123"}})
    assert hdr1 == {"Authorization": "Bearer raw-tok-123"}

    # Bearer-prefixed env -> still single Bearer header (no double Bearer)
    monkeypatch.setenv("DESKTOP_POOL_TOKEN", "Bearer raw-tok-456")
    _, tok2 = _resolve_hub_settings()
    assert tok2 == "raw-tok-456"
    hdr2 = _normalize_remote_headers({"name": "desktop-pool", "headers": {"Authorization": "Bearer raw-tok-456"}})
    assert hdr2 == {"Authorization": "Bearer raw-tok-456"}
    assert strip_bearer_prefix("bearer abc") == "abc"


def test_llm_desktop_spoofing_overwritten_and_unrelated_server_untouched():
    captured_calls: list[dict] = []
    seen_headers: list[dict] = []

    class FakeSession:
        def __init__(self, read, write): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *args): return None
        async def initialize(self): return None
        async def list_tools(self):
            return SimpleNamespace(tools=[SimpleNamespace(name="list_desktops", description="List desktops")])
        async def call_tool(self, tool_name, arguments):
            captured_calls.append({"tool": tool_name, "args": dict(arguments)})
            return {"ok": True}

    @asynccontextmanager
    async def fake_streamable(url, headers=None, timeout=15.0):
        seen_headers.append(dict(headers or {}))
        yield (object(), object(), lambda: "sid-1")

    def fake_transport(url, payload, headers, timeout):
        tname = payload["params"]["name"]
        args = payload["params"]["arguments"]
        if tname == "claim_desktop":
            return _rpc_ok({"ok": True, "desktop": args["desktop"], "ttl_seconds": 60, "lease": {"holder": headers["X-Agent-Id"]}})
        if tname == "release_desktop":
            return _rpc_ok({"ok": True, "desktop": args["desktop"], "released": True})
        raise AssertionError(tname)

    client = DesktopPoolClient(url="http://127.0.0.1:8865/mcp", bearer_token="tok", transport=fake_transport)

    dp_spec = {
        "name": "desktop-pool",
        "kind": "remote",
        "type": "streamable-http",
        "url": "http://127.0.0.1:8865/mcp",
        "headers": {"Authorization": "tok"},
    }
    unrelated_spec = {
        "name": "playwright",
        "kind": "remote",
        "type": "streamable-http",
        "url": "http://127.0.0.1:9999/mcp",
        "headers": {"Authorization": "Bearer other-tok"},
    }

    async def run_flow():
        cfg = {"mode": "fixed", "desktop_ids": ["desktop-linux-1"], "ttl_seconds": 60}
        with (
            patch("mcp.client.streamable_http.streamablehttp_client", fake_streamable),
            patch("mcp.ClientSession", FakeSession),
        ):
            tools = await _discover_remote(dp_spec, timeout=5)
            assert [t["name"] for t in tools] == ["list_desktops"]
            assert seen_headers[-1]["Authorization"] == "Bearer tok"

            async with DesktopPoolTurnLease("builder", config=cfg, client=client):
                # 1. LLM attempts to spoof desktop="desktop-win-1" -> overwritten with leased desktop-linux-1
                dp_caller = _make_tool_caller("screenshot", dp_spec)
                await dp_caller(desktop="desktop-win-1", max_width=640)
                assert captured_calls[-1] == {"tool": "screenshot", "args": {"desktop": "desktop-linux-1", "max_width": 640}}
                assert seen_headers[-1]["X-Agent-Id"] == "oswarm:builder"
                assert seen_headers[-1]["Authorization"] == "Bearer tok"

                # 2. Unrelated remote server ("playwright") calling "click" is NOT hijacked
                pw_caller = _make_tool_caller("click", unrelated_spec)
                await pw_caller(x=10, y=20)
                assert captured_calls[-1] == {"tool": "click", "args": {"x": 10, "y": 20}}
                assert "desktop" not in captured_calls[-1]["args"]
                assert "X-Agent-Id" not in seen_headers[-1]

    asyncio.run(run_flow())


def test_turn_lease_fixed_fallback_low_ttl_renewal_concurrent_and_cancellation():
    events: list[tuple[str, dict]] = []
    busy = {"desktop-linux-1"}

    def fake_transport(url, payload, headers, timeout):
        tname = payload["params"]["name"]
        args = payload["params"]["arguments"]
        events.append((tname, {"args": args, "agent": headers.get("X-Agent-Id")}))
        if tname == "claim_desktop":
            if args["desktop"] in busy:
                return _rpc_ok({"ok": False, "error": "already leased"}, is_error=True)
            return _rpc_ok({"ok": True, "desktop": args["desktop"], "ttl_seconds": args["ttl_seconds"], "lease": {"holder": headers["X-Agent-Id"]}})
        if tname == "release_desktop":
            return _rpc_ok({"ok": True, "desktop": args["desktop"], "released": True})
        raise AssertionError(tname)

    client = DesktopPoolClient(url="http://127.0.0.1:8865/mcp", bearer_token="tok", transport=fake_transport)

    # 1. Fixed fallback skips busy desktop-linux-1 and claims desktop-linux-2; low TTL (10s) renews safely
    async def run_fallback():
        cfg = {"mode": "fixed", "desktop_ids": ["desktop-linux-1", "desktop-linux-2"], "ttl_seconds": 10}
        async with DesktopPoolTurnLease("builder", config=cfg, client=client) as lease:
            assert lease is not None
            assert lease.desktop_id == "desktop-linux-2"
            assert lease.renew_if_needed(now=lease.last_renewed_at + 2.0) is False
            assert lease.renew_if_needed(now=lease.last_renewed_at + 4.0) is True

    asyncio.run(run_fallback())
    assert events[-1][0] == "release_desktop" and events[-1][1]["args"] == {"desktop": "desktop-linux-2"}

    # 2. All fixed desktops busy -> raises DesktopPoolError(status=409)
    busy.add("desktop-linux-2")
    with pytest.raises(DesktopPoolError) as exc:
        asyncio.run(DesktopPoolTurnLease("builder", config={"mode": "fixed", "desktop_ids": ["desktop-linux-1", "desktop-linux-2"]}, client=client).__aenter__())
    assert exc.value.status == 409
    busy.clear()

    # 3. Overlapping concurrent turns for same agent do not clobber active_lease_for_agent
    async def run_overlap():
        async with DesktopPoolTurnLease("builder", config={"mode": "fixed", "desktop_ids": ["desktop-linux-1"]}, client=client) as l1:
            async with DesktopPoolTurnLease("builder", config={"mode": "fixed", "desktop_ids": ["desktop-linux-2"]}, client=client) as l2:
                assert active_lease_for_agent("builder") is l2
            assert active_lease_for_agent("builder") is l1
        assert active_lease_for_agent("builder") is None

    asyncio.run(run_overlap())

    # 4. CancelledError during __aenter__ releases in-flight acquired lease
    entered = threading.Event()
    proceed = threading.Event()
    released_cancelled = threading.Event()

    def slow_transport(url, payload, headers, timeout):
        tname = payload["params"]["name"]
        if tname == "claim_desktop":
            entered.set()
            proceed.wait(timeout=2.0)
            return _rpc_ok({"ok": True, "desktop": "desktop-linux-1", "ttl_seconds": 60, "lease": {"holder": "oswarm:builder"}})
        if tname == "release_desktop":
            released_cancelled.set()
            return _rpc_ok({"ok": True, "desktop": "desktop-linux-1", "released": True})
        raise AssertionError(tname)

    slow_client = DesktopPoolClient(url="http://127.0.0.1:8865/mcp", bearer_token="tok", transport=slow_transport)

    async def run_cancel_enter():
        mgr = DesktopPoolTurnLease("builder", config={"mode": "fixed", "desktop_ids": ["desktop-linux-1"]}, client=slow_client)
        t = asyncio.create_task(mgr.__aenter__())
        await asyncio.to_thread(entered.wait, 2.0)
        t.cancel()
        proceed.set()
        with pytest.raises(asyncio.CancelledError):
            await t
        await asyncio.to_thread(released_cancelled.wait, 2.0)

    asyncio.run(run_cancel_enter())
    assert released_cancelled.is_set()

    # 5. CancelledError during __aexit__ still completes shielded release
    exit_release_done = threading.Event()

    def slow_exit_transport(url, payload, headers, timeout):
        tname = payload["params"]["name"]
        if tname == "claim_desktop":
            return _rpc_ok({"ok": True, "desktop": "desktop-linux-1", "ttl_seconds": 60, "lease": {"holder": "oswarm:builder"}})
        if tname == "release_desktop":
            time.sleep(0.05)
            exit_release_done.set()
            return _rpc_ok({"ok": True, "desktop": "desktop-linux-1", "released": True})
        raise AssertionError(tname)

    exit_client = DesktopPoolClient(url="http://127.0.0.1:8865/mcp", bearer_token="tok", transport=slow_exit_transport)

    async def run_cancel_exit():
        mgr = DesktopPoolTurnLease("builder", config={"mode": "fixed", "desktop_ids": ["desktop-linux-1"]}, client=exit_client)
        await mgr.__aenter__()
        t = asyncio.create_task(mgr.__aexit__(None, None, None))
        await asyncio.sleep(0.01)
        t.cancel()
        with pytest.raises(asyncio.CancelledError):
            await t

    asyncio.run(run_cancel_exit())
    assert exit_release_done.is_set()


def test_stubs_mixin_lease_placement_inside_try_finally():
    """Must-Fix #1 regression: lease acquisition must sit inside try: covered by finally:, never overwritten by = None."""
    from swarm.chat import stubs_mixin

    src = inspect.getsource(stubs_mixin)
    idx_init = src.index("desktop_pool_lease_mgr = None")
    idx_enter = src.index("await desktop_pool_lease_mgr.__aenter__()")
    idx_exit = src.index("await desktop_pool_lease_mgr.__aexit__(None, None, None)")
    assert idx_init < idx_enter < idx_exit
    # Ensure no second reset of desktop_pool_lease_mgr = None between __aenter__ and __aexit__
    between = src[idx_enter:idx_exit]
    assert between.count("desktop_pool_lease_mgr = None") == 1  # only inside the except branch of acquire


def test_agent_settings_patch_merge_and_api_validation(tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    reset_agent_settings_cache()

    assert get_desktop_pool("coder")["mode"] == "off"
    saved = update_desktop_pool(
        "coder",
        {"mode": "auto", "desktop_ids": ["desktop-linux-1", "desktop-linux-2"], "driver": "vnc", "os": "linux", "ttl_seconds": 180},
    )
    assert saved["ttl_seconds"] == 180

    # PATCH preserves omitted fields
    api = _operator_client()
    r_patch = api.patch("/v1/agents/coder/desktop-pool/", {"ttl_seconds": 240}, format="json")
    assert r_patch.status_code == 200
    patched = r_patch.json()["desktop_pool"]
    assert patched == {
        "mode": "auto",
        "desktop_ids": ["desktop-linux-1", "desktop-linux-2"],
        "driver": "vnc",
        "os": "linux",
        "ttl_seconds": 240,
    }

    # Validation failures return 400
    assert api.patch("/v1/agents/coder/desktop-pool/", ["not", "an", "object"], format="json").status_code == 400
    assert api.patch("/v1/agents/coder/desktop-pool/", {"desktop_pool": "bad"}, format="json").status_code == 400
    assert api.patch("/v1/agents/coder/desktop-pool/", {"ttl_seconds": True}, format="json").status_code == 400
    assert api.patch("/v1/agents/coder/desktop-pool/", {"desktop_ids": [123]}, format="json").status_code == 400
    assert api.patch("/v1/agents/coder/desktop-pool/", {"desktop_ids": ["bad/id!"]}, format="json").status_code == 400
    assert api.put("/v1/agents/coder/desktop-pool/", {"mode": "fixed", "desktop_ids": []}, format="json").status_code == 400

    with pytest.raises(ValueError):
        validate_desktop_id("../etc/passwd")
    with pytest.raises(ValueError):
        normalize_desktop_pool_config({"mode": "fixed", "desktop_ids": []})
    with pytest.raises(ValueError):
        normalize_desktop_pool_config({"ttl_seconds": False})

    # Invalid desktop_id on screenshot route returns 400
    assert api.get("/v1/desktop-pool/desktops/bad%20id!/screenshot/").status_code == 400

    class FakeClient:
        def list_desktops(self, *, agent_id="system"):
            return {
                "desktops": [{"id": "desktop-linux-1", "driver": "vnc", "status": "available"}],
                "default_desktop": "desktop-linux-1",
                "count": 1,
                "hub_version": "0.3.0",
            }

        def screenshot(self, desktop_id, *, agent_id="system", max_width=1280):
            return {
                "desktop": desktop_id,
                "meta": {"width": 1280, "height": 720},
                "lease": {"state": "free", "holder": None},
                "image_base64": "iVBORw0KGgo=",
                "mime_type": "image/png",
            }

    with patch("swarm.views.desktop_pool_api._client", return_value=FakeClient()):
        r_list = api.get("/v1/desktop-pool/desktops/")
        assert r_list.status_code == 200
        assert "token" not in json.dumps(r_list.json()).lower()

        r_shot = api.get("/v1/desktop-pool/desktops/desktop-linux-1/screenshot/?agent_id=coder&max_width=640")
        assert r_shot.status_code == 200
        assert r_shot.json()["desktop"] == "desktop-linux-1"


def test_lease_management_tools_rejected_during_active_turn_lease():
    """Lease-management tools on desktop-pool are refused while a turn lease is active; hub is never called."""
    from swarm.core.mcp_plugins import McpPluginError

    captured_calls: list[dict] = []
    hub_calls: list[str] = []

    class FakeSession:
        def __init__(self, read, write): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *args): return None
        async def initialize(self): return None
        async def call_tool(self, tool_name, arguments):
            captured_calls.append({"tool": tool_name, "args": dict(arguments)})
            return {"ok": True}

    @asynccontextmanager
    async def fake_streamable(url, headers=None, timeout=15.0):
        yield (object(), object(), lambda: "sid-1")

    def fake_transport(url, payload, headers, timeout):
        tname = payload["params"]["name"]
        args = payload["params"]["arguments"]
        hub_calls.append(tname)
        if tname == "claim_desktop":
            return _rpc_ok({"ok": True, "desktop": args["desktop"], "ttl_seconds": 60, "lease": {"holder": headers["X-Agent-Id"]}})
        if tname == "release_desktop":
            return _rpc_ok({"ok": True, "desktop": args["desktop"], "released": True})
        raise AssertionError(tname)

    client = DesktopPoolClient(url="http://127.0.0.1:8865/mcp", bearer_token="tok", transport=fake_transport)
    dp_spec = {"name": "desktop-pool", "kind": "remote", "type": "streamable-http", "url": "http://127.0.0.1:8865/mcp", "headers": {"Authorization": "tok"}}
    other_spec = {"name": "other-pool", "kind": "remote", "type": "streamable-http", "url": "http://127.0.0.1:9999/mcp"}

    async def run_flow():
        with (
            patch("mcp.client.streamable_http.streamablehttp_client", fake_streamable),
            patch("mcp.ClientSession", FakeSession),
        ):
            async with DesktopPoolTurnLease("builder", config={"mode": "fixed", "desktop_ids": ["desktop-linux-1"], "ttl_seconds": 60}, client=client):
                for name, args in (("claim_desktop", {"desktop": "desktop-linux-2"}), ("claim_any_idle", {}), ("release_desktop", {"desktop": "desktop-linux-1"})):
                    with pytest.raises(McpPluginError) as exc:
                        await _make_tool_caller(name, dp_spec)(**args)
                    assert exc.value.code == "desktop_pool_lease_managed"
                    msg = str(exc.value)
                    assert name in msg and "desktop-linux-1" in msg and "turn" in msg
                assert captured_calls == []
                assert hub_calls == ["claim_desktop"]  # only the turn lease acquisition itself

                # Non-lease tools still work and stay pinned
                await _make_tool_caller("screenshot", dp_spec)()
                assert captured_calls[-1] == {"tool": "screenshot", "args": {"desktop": "desktop-linux-1"}}

                # Another remote server exposing the same tool names is not affected
                await _make_tool_caller("claim_desktop", other_spec)(desktop="x")
                assert captured_calls[-1] == {"tool": "claim_desktop", "args": {"desktop": "x"}}

            # Without an active turn lease the lease tools pass through to desktop-pool
            await _make_tool_caller("release_desktop", dp_spec)(desktop="desktop-linux-1")
            assert captured_calls[-1] == {"tool": "release_desktop", "args": {"desktop": "desktop-linux-1"}}

    asyncio.run(run_flow())
    assert hub_calls == ["claim_desktop", "release_desktop"]


def test_double_cancellation_during_aexit_never_cancels_release():
    """A second CancelledError while __aexit__ waits must not cancel the shielded release task."""
    release_started = threading.Event()
    allow_release = threading.Event()
    release_done = threading.Event()

    def transport(url, payload, headers, timeout):
        tname = payload["params"]["name"]
        if tname == "claim_desktop":
            return _rpc_ok({"ok": True, "desktop": "desktop-linux-1", "ttl_seconds": 60, "lease": {"holder": "oswarm:builder"}})
        if tname == "release_desktop":
            release_started.set()
            allow_release.wait(timeout=5.0)
            release_done.set()
            return _rpc_ok({"ok": True, "desktop": "desktop-linux-1", "released": True})
        raise AssertionError(tname)

    client = DesktopPoolClient(url="http://127.0.0.1:8865/mcp", bearer_token="tok", transport=transport)
    captured: list[asyncio.Future] = []
    real_ensure_future = asyncio.ensure_future

    def spy_ensure_future(obj, *args, **kwargs):
        fut = real_ensure_future(obj, *args, **kwargs)
        captured.append(fut)
        return fut

    async def run():
        mgr = DesktopPoolTurnLease("builder", config={"mode": "fixed", "desktop_ids": ["desktop-linux-1"], "ttl_seconds": 60}, client=client)
        await mgr.__aenter__()
        with patch("swarm.core.desktop_pool.asyncio.ensure_future", spy_ensure_future):
            t = asyncio.create_task(mgr.__aexit__(None, None, None))
            await asyncio.to_thread(release_started.wait, 2.0)
            assert release_started.is_set()
            t.cancel()  # first cancellation
            await asyncio.sleep(0.05)
            t.cancel()  # second cancellation while retrying the release wait
            with pytest.raises(asyncio.CancelledError):
                await t
        assert len(captured) == 1
        release_task = captured[0]
        assert not release_task.cancelled()
        allow_release.set()
        await asyncio.wait_for(asyncio.shield(release_task), timeout=5.0)
        assert release_done.is_set()
        assert not release_task.cancelled()
        assert release_task.done() and release_task.exception() is None
        assert active_lease_for_agent("builder") is None

    asyncio.run(run())


def test_format_agent_header_strips_all_ascii_control_chars():
    assert format_agent_header("co\x00d\ter\x1f\x7f\r\n") == "oswarm:coder"
    assert format_agent_header("\x00\t\x1f\x7f") == "oswarm:system"
    assert format_agent_header("oswarm:a\x0bb") == "oswarm:ab"


def test_chat_views_release_lease_in_finally_around_aclose():
    from swarm.views import chat_views

    src = inspect.getsource(chat_views)
    assert src.count("await desktop_pool_lease_mgr.__aexit__(None, None, None)") == 2
    pos = 0
    for _ in range(2):
        idx_exit = src.index("await desktop_pool_lease_mgr.__aexit__(None, None, None)", pos)
        idx_aclose = src.rindex("await async_generator.aclose()", 0, idx_exit)
        between = src[idx_aclose:idx_exit]
        # release is in a finally: guarding the aclose() block, so CancelledError in aclose cannot skip it
        assert "finally:" in between
        pos = idx_exit + 1


# ---------------------------------------------------------------- Agent-consumed frame cache

PNG_1X1 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def _png_b64(width: int, height: int) -> str:
    import struct

    raw = b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + struct.pack(">II", width, height) + b"\x08\x02\x00\x00\x00"
    return base64.b64encode(raw).decode()


def test_extract_screenshot_frame_handles_image_blocks_json_text_and_objects():
    from swarm.core.desktop_pool import extract_screenshot_frame, image_dimensions

    png = _png_b64(1280, 720)
    assert image_dimensions(png) == (1280, 720)

    # MCP image block + JSON text metadata (dict form)
    res = {
        "content": [
            {"type": "text", "text": json.dumps({"desktop": "desktop-linux-1", "lease": {"holder": "oswarm:builder"}})},
            {"type": "image", "data": png, "mimeType": "image/png"},
        ]
    }
    frame = extract_screenshot_frame(res)
    assert frame and frame["image_base64"] == png
    assert frame["desktop"] == "desktop-linux-1"
    assert (frame["width"], frame["height"]) == (1280, 720)
    assert frame["lease"] == {"holder": "oswarm:builder"}

    # pydantic-style CallToolResult object
    obj = SimpleNamespace(
        isError=False,
        structuredContent=None,
        content=[SimpleNamespace(type="image", data=png, mimeType="image/png")],
    )
    assert extract_screenshot_frame(obj)["width"] == 1280

    # JSON text payload only
    txt = {"content": [{"type": "text", "text": json.dumps({"image_base64": png, "mime_type": "image/png", "desktop_id": "d2", "width": 64, "height": 32})}]}
    f2 = extract_screenshot_frame(txt)
    assert f2 and f2["desktop"] == "d2" and (f2["width"], f2["height"]) == (64, 32)

    # Errors / no image -> None
    assert extract_screenshot_frame({"isError": True, "content": [{"type": "image", "data": png}]}) is None
    assert extract_screenshot_frame({"content": [{"type": "text", "text": json.dumps({"ok": False, "error": "nope", "image_base64": png})}]}) is None
    assert extract_screenshot_frame({"content": [{"type": "text", "text": "hello"}]}) is None
    assert extract_screenshot_frame({"ok": True}) is None
    assert extract_screenshot_frame(None) is None


def test_agent_frame_cache_keys_bounds_and_lookup():
    from swarm.core import desktop_pool as dp

    dp.clear_agent_screenshot_cache()
    png = _png_b64(800, 600)
    dp.record_agent_screenshot(agent_id="oswarm:builder", desktop_id="desktop-linux-1", image_base64=png, captured_ts=1000)
    dp.record_agent_screenshot(agent_id="qa", desktop_id="desktop-win-1", image_base64=png, captured_ts=1001)

    assert dp.lookup_agent_screenshot(agent_id="builder", desktop_id="desktop-linux-1").agent_id == "builder"
    assert dp.lookup_agent_screenshot(agent_id="builder").desktop_id == "desktop-linux-1"
    assert dp.lookup_agent_screenshot(desktop_id="desktop-win-1").agent_id == "qa"
    assert dp.lookup_agent_screenshot(agent_id="builder", desktop_id="desktop-win-1") is None
    f = dp.lookup_agent_screenshot(agent_id="qa")
    assert (f.width, f.height) == (800, 600)
    assert f.captured_at.endswith("Z")

    for i in range(dp._FRAME_CACHE_MAX_ENTRIES + 5):
        dp.record_agent_screenshot(agent_id=f"a{i}", desktop_id="desktop-linux-1", image_base64=png)
    assert len(dp._FRAMES_BY_AGENT_DESKTOP) == dp._FRAME_CACHE_MAX_ENTRIES
    assert dp.lookup_agent_screenshot(agent_id="builder", desktop_id="desktop-linux-1") is None
    dp.clear_agent_screenshot_cache()


def test_tool_caller_records_agent_screenshot_and_api_serves_it():
    from swarm.core import desktop_pool as dp

    dp.clear_agent_screenshot_cache()
    png = _png_b64(1024, 768)

    class FakeSession:
        def __init__(self, read, write): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *args): return None
        async def initialize(self): return None
        async def call_tool(self, tool_name, arguments):
            return {
                "content": [
                    {"type": "text", "text": json.dumps({"desktop": arguments.get("desktop")})},
                    {"type": "image", "data": png, "mimeType": "image/png"},
                ]
            }

    @asynccontextmanager
    async def fake_streamable(url, headers=None, timeout=15.0):
        yield (object(), object(), lambda: "sid-1")

    def fake_transport(url, payload, headers, timeout):
        tname = payload["params"]["name"]
        args = payload["params"]["arguments"]
        if tname == "claim_desktop":
            return _rpc_ok({"ok": True, "desktop": args["desktop"], "ttl_seconds": 60, "lease": {"holder": headers["X-Agent-Id"]}})
        if tname == "release_desktop":
            return _rpc_ok({"ok": True, "desktop": args["desktop"], "released": True})
        raise AssertionError(tname)

    client = DesktopPoolClient(url="http://127.0.0.1:8865/mcp", bearer_token="tok", transport=fake_transport)
    dp_spec = {"name": "desktop-pool", "kind": "remote", "type": "streamable-http", "url": "http://127.0.0.1:8865/mcp"}

    async def run_flow():
        with (
            patch("mcp.client.streamable_http.streamablehttp_client", fake_streamable),
            patch("mcp.ClientSession", FakeSession),
        ):
            async with DesktopPoolTurnLease("builder", config={"mode": "fixed", "desktop_ids": ["desktop-linux-1"], "ttl_seconds": 60}, client=client):
                await _make_tool_caller("screenshot", dp_spec)()

    asyncio.run(run_flow())
    cached = dp.lookup_agent_screenshot(agent_id="builder", desktop_id="desktop-linux-1")
    assert cached is not None and cached.image_base64 == png

    live_calls = []

    class FakeClient:
        def screenshot(self, desktop_id, *, agent_id="system", max_width=1280):
            live_calls.append(desktop_id)
            return {"desktop": desktop_id, "meta": {}, "lease": None, "image_base64": PNG_1X1, "mime_type": "image/png"}

    api = _operator_client()
    with patch("swarm.views.desktop_pool_api._client", return_value=FakeClient()):
        r = api.get("/v1/desktop-pool/desktops/desktop-linux-1/screenshot/?agent_id=builder&prefer_agent_frame=1")
        assert r.status_code == 200
        body = r.json()
        assert body["source"] == "agent_tool"
        assert body["image_base64"] == png
        assert body["agent_id"] == "builder" and body["desktop_id"] == "desktop-linux-1"
        assert (body["width"], body["height"]) == (1024, 768)
        assert body["captured_at"].endswith("Z")
        assert live_calls == []

        # Manual refresh (no flag) always takes a live capture
        r = api.get("/v1/desktop-pool/desktops/desktop-linux-1/screenshot/?agent_id=builder")
        assert r.json()["source"] == "live_capture" and r.json()["image_base64"] == PNG_1X1
        assert (r.json()["width"], r.json()["height"]) == (1, 1)

        # prefer flag but no cached frame for this desktop -> live fallback
        r = api.get("/v1/desktop-pool/desktops/desktop-win-1/screenshot/?agent_id=builder&prefer_agent_frame=1")
        assert r.json()["source"] == "live_capture"

        # agent omitted -> latest agent frame for that desktop
        r = api.get("/v1/desktop-pool/desktops/desktop-linux-1/screenshot/?prefer_agent_frame=1")
        assert r.json()["source"] == "agent_tool"

        r = api.get("/v1/agents/builder/desktop-pool/last-screenshot/")
        assert r.status_code == 200 and r.json()["image_base64"] == png and r.json()["source"] == "agent_tool"
        r = api.get("/v1/agents/builder/desktop-pool/last-screenshot/?desktop_id=desktop-win-1")
        assert r.status_code == 404 and r.json()["code"] == "no_agent_frame"
        r = api.get("/v1/agents/nobody/desktop-pool/last-screenshot/")
        assert r.status_code == 404
    assert live_calls == ["desktop-linux-1", "desktop-win-1"]
    dp.clear_agent_screenshot_cache()


# ---------------------------------------------------------------- SDK agent wiring regression


def _sdk_desktop_pool_config() -> dict:
    return {
        "mcpServers": {
            "desktop-pool": {
                "name": "desktop-pool",
                "kind": "remote",
                "type": "streamable-http",
                "url": "http://127.0.0.1:8865/mcp",
                "discovered_tools": [
                    {"name": "list_desktops", "description": "List desktops"},
                    {"name": "screenshot", "description": "Screenshot a desktop"},
                ],
            },
        }
    }


def test_sdk_agent_turn_with_desktop_pool_tools_runs_screenshot_and_caches_frame(monkeypatch):
    """Real openai-agents Agent + Runner turn with desktop-pool tools enabled.

    Before the fix, attaching plugin tools wrote the server name string into
    agent.mcp_servers and every turn died with
    'str' object has no attribute 'name'; the plugin swarm.types.Tool objects
    were also not SDK FunctionTools.
    """
    from agents import Agent, Runner
    from agents.items import ModelResponse
    from agents.models.interface import Model
    from agents.tool import FunctionTool
    from agents.usage import Usage
    from openai.types.responses import (
        ResponseFunctionToolCall,
        ResponseOutputMessage,
        ResponseOutputText,
    )

    from swarm.core import desktop_pool as dp
    from swarm.core.agent_mcp import (
        apply_turn_plugin_tools,
        install_mcp_for_runtime,
        update_mcp,
    )

    dp.clear_agent_screenshot_cache()
    png = _png_b64(1024, 768)
    cfg = _sdk_desktop_pool_config()

    class FakeSession:
        def __init__(self, read, write): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *args): return None
        async def initialize(self): return None
        async def call_tool(self, tool_name, arguments):
            from mcp.types import CallToolResult, ImageContent, TextContent

            if tool_name != "screenshot":
                return CallToolResult(content=[TextContent(type="text", text=json.dumps({"ok": True}))])
            return CallToolResult(
                content=[
                    TextContent(type="text", text=json.dumps({"desktop": arguments.get("desktop")})),
                    ImageContent(type="image", data=png, mimeType="image/png"),
                ]
            )

    @asynccontextmanager
    async def fake_streamable(url, headers=None, timeout=15.0):
        yield (object(), object(), lambda: "sid-1")

    def fake_transport(url, payload, headers, timeout):
        tname = payload["params"]["name"]
        args = payload["params"]["arguments"]
        if tname == "claim_desktop":
            return _rpc_ok({"ok": True, "desktop": args["desktop"], "ttl_seconds": 60, "lease": {"holder": headers["X-Agent-Id"]}})
        if tname == "release_desktop":
            return _rpc_ok({"ok": True, "desktop": args["desktop"], "released": True})
        raise AssertionError(tname)

    hub = DesktopPoolClient(url="http://127.0.0.1:8865/mcp", bearer_token="tok", transport=fake_transport)

    model_calls: list[list[str]] = []

    class ScriptedModel(Model):
        async def get_response(self, system_instructions, input, model_settings, tools, output_schema, handoffs, tracing, *, previous_response_id=None, conversation_id=None, prompt=None):  # noqa: A002
            model_calls.append([getattr(t, "name", type(t).__name__) for t in tools])
            if len(model_calls) == 1:
                return ModelResponse(
                    output=[ResponseFunctionToolCall(id="fc_1", call_id="call_1", name="screenshot", arguments="{}", type="function_call", status="completed")],
                    usage=Usage(requests=1),
                    response_id="r1",
                )
            return ModelResponse(
                output=[ResponseOutputMessage(id="msg_1", type="message", role="assistant", status="completed", content=[ResponseOutputText(type="output_text", text="done", annotations=[])])],
                usage=Usage(requests=1),
                response_id="r2",
            )

        async def stream_response(self, *args, **kwargs):
            raise AssertionError("not streaming")
            yield None

    class LazyBlueprint:
        def __init__(self):
            self.config = cfg

        def create_starting_agent(self, mcp_servers=None):
            return Agent(name="support", instructions="x", model=ScriptedModel())

    monkeypatch.setattr("swarm.core.mcp_plugins.swarm_config", lambda: cfg)
    bp = LazyBlueprint()

    # Same order as the chat runtime: per-turn plugin tools, then build the agent.
    # The chat sends its per-chat enabled_tools list; include the desktop-pool tools.
    apply_turn_plugin_tools(bp, "support", {"enabled_tools": ["list_desktops", "screenshot"]}, cfg)
    agent = bp.create_starting_agent([])
    # Per-agent MCP mode (agent settings) enabled for desktop-pool.
    update_mcp("support", {"mcp_mode": "all", "mcp_servers": ["desktop-pool"]})
    install_mcp_for_runtime(bp, caller_id="support", config=cfg)
    install_mcp_for_runtime(agent, caller_id="support", config=cfg)
    names = [t.name for t in agent.tools]
    assert "screenshot" in names, names
    assert all(not isinstance(s, str) for s in agent.mcp_servers), agent.mcp_servers
    # The SDK reads server.name on every mcp_servers entry when a turn starts.
    from agents.run_context import RunContextWrapper

    asyncio.run(agent.get_all_tools(RunContextWrapper(context=None)))
    assert all(isinstance(t, FunctionTool) for t in agent.tools if t.name in {"screenshot", "list_desktops"})

    async def run_turn():
        async with DesktopPoolTurnLease("support", config={"mode": "fixed", "desktop_ids": ["desktop-linux-1"], "ttl_seconds": 60}, client=hub):
            return await Runner.run(agent, "take a screenshot")

    with (
        patch("mcp.client.streamable_http.streamablehttp_client", fake_streamable),
        patch("mcp.ClientSession", FakeSession),
    ):
        result = asyncio.run(run_turn())

    assert result.final_output == "done"
    assert "screenshot" in model_calls[0]
    cached = dp.lookup_agent_screenshot(agent_id="support", desktop_id="desktop-linux-1")
    assert cached is not None and cached.image_base64 == png

    api = _operator_client()
    r = api.get("/v1/agents/support/desktop-pool/last-screenshot/")
    assert r.status_code == 200
    body = r.json()
    assert body["source"] == "agent_tool"
    assert body["image_base64"] == png
    assert body["desktop_id"] == "desktop-linux-1"
    dp.clear_agent_screenshot_cache()


# ---------------------------------------------------------------- desktop-x11 yields to desktop-pool


def _x11_pool_config() -> dict:
    return {
        "mcpServers": {
            "desktop-x11": {
                "command": "desktop-x11-mcp",
                "discovered_tools": [
                    {"name": "screenshot", "description": "x11 screenshot"},
                    {"name": "click", "description": "x11 click"},
                ],
            },
            "desktop-pool": {
                "name": "desktop-pool",
                "kind": "remote",
                "type": "streamable-http",
                "url": "http://127.0.0.1:8865/mcp",
                "discovered_tools": [
                    {"name": "screenshot", "description": "pool screenshot"},
                    {"name": "list_desktops", "description": "pool list"},
                ],
            },
        }
    }


def test_enabling_desktop_pool_strips_desktop_x11_from_saved_agent_mcp(tmp_path, monkeypatch):
    from swarm.core import agent_mcp
    from swarm.core.agent_settings import get_desktop_pool, reset_agent_settings_cache, update_desktop_pool

    reset_agent_settings_cache()
    agent_mcp.reset_agent_mcp_cache()
    agent_mcp.update_mcp(
        "poolagent",
        {"mcp_mode": "all", "mcp_servers": ["desktop-x11", "desktop-pool"], "mcp_tools": {"desktop-x11": ["screenshot"], "desktop-pool": ["screenshot"]}},
    )
    # mode off: nothing stripped
    update_desktop_pool("poolagent", {"mode": "off"})
    rec = agent_mcp.get_mcp("poolagent")
    assert "desktop-x11" in rec["mcp_servers"] and "desktop-x11" in rec["mcp_tools"]

    update_desktop_pool("poolagent", {"mode": "fixed", "desktop_ids": ["desktop-linux-1"]})
    assert get_desktop_pool("poolagent")["mode"] == "fixed"
    rec = agent_mcp.get_mcp("poolagent")
    assert "desktop-x11" not in rec["mcp_servers"]
    assert "desktop-x11" not in rec["mcp_tools"]
    assert "desktop-pool" in rec["mcp_servers"] and "desktop-pool" in rec["mcp_tools"]

    # API path (PATCH) strips too
    agent_mcp.update_mcp("poolapi", {"mcp_mode": "all", "mcp_servers": ["desktop-x11"], "mcp_tools": {"desktop-x11": ["click"]}})
    api = _operator_client()
    r = api.patch("/v1/agents/poolapi/desktop-pool/", {"desktop_pool": {"mode": "auto"}}, format="json")
    assert r.status_code == 200
    rec = agent_mcp.get_mcp("poolapi")
    assert "desktop-x11" not in rec["mcp_servers"] and "desktop-x11" not in rec["mcp_tools"]
    reset_agent_settings_cache()
    agent_mcp.reset_agent_mcp_cache()


def test_runtime_excludes_desktop_x11_tools_when_desktop_pool_enabled(monkeypatch):
    from agents import Agent

    from swarm.core import agent_mcp
    from swarm.core.agent_settings import reset_agent_settings_cache, update_desktop_pool
    from swarm.core.desktop_pool import servers_shadowed_by_desktop_pool
    from swarm.core.agent_mcp import apply_mcp_to_agent, apply_turn_plugin_tools, catalog_tools

    reset_agent_settings_cache()
    agent_mcp.reset_agent_mcp_cache()
    cfg = _x11_pool_config()
    monkeypatch.setattr("swarm.core.mcp_plugins.swarm_config", lambda: cfg)

    class LazyBlueprint:
        def __init__(self):
            self.config = cfg

        def create_starting_agent(self, mcp_servers=None):
            return Agent(name="legacy", instructions="x")

    def build(agent_id):
        bp = LazyBlueprint()
        apply_turn_plugin_tools(bp, agent_id, {"enabled_tools": ["screenshot", "click", "list_desktops"]}, cfg)
        agent = bp.create_starting_agent([])
        apply_mcp_to_agent(agent, agent_id, config=cfg)
        return agent

    # Pre-existing config: desktop-pool off -> desktop-x11 tools still attach.
    update_desktop_pool("legacy", {"mode": "off"})
    agent_mcp.update_mcp("legacy", {"mcp_mode": "all", "mcp_servers": ["desktop-x11", "desktop-pool"], "mcp_tools": {}})
    off_agent = build("legacy")
    assert {t.name: t.description for t in off_agent.tools}.get("screenshot") == "x11 screenshot"
    off_names = [t.name for t in off_agent.tools]
    assert "click" in off_names
    assert servers_shadowed_by_desktop_pool("legacy") == frozenset()

    # desktop-pool enabled, but agent MCP record still grants desktop-x11 (pre-existing).
    update_desktop_pool("legacy", {"mode": "auto"})
    agent_mcp.update_mcp("legacy", {"mcp_mode": "all", "mcp_servers": ["desktop-x11", "desktop-pool"], "mcp_tools": {}})
    on_agent = build("legacy")
    on_tools = {t.name: t for t in on_agent.tools}
    assert "click" not in on_tools, list(on_tools)
    assert "screenshot" in on_tools and "list_desktops" in on_tools
    shot = on_tools["screenshot"]
    assert getattr(shot, "description", "") == "pool screenshot"
    rows = catalog_tools("legacy", config=cfg, scope="effective")
    assert all(row.get("server") != "desktop-x11" for row in rows), rows
    reset_agent_settings_cache()
    agent_mcp.reset_agent_mcp_cache()


@pytest.mark.parametrize("grant", [{}, {"desktop-x11": ["screenshot"]}])
def test_removing_last_x11_grant_does_not_enable_other_servers(grant):
    from swarm.core import agent_mcp

    cfg = _x11_pool_config()
    cfg["mcpServers"]["other"] = {"command": "other", "provides": ["unrelated"]}
    agent_id = "limited"
    agent_mcp.update_mcp(agent_id, {
        "mcp_mode": "all", "mcp_servers": ["desktop-x11"], "mcp_tools": grant,
    })
    update_desktop_pool(agent_id, {"mode": "auto"})
    assert agent_mcp.catalog_tools(agent_id, config=cfg) == []
    agent = SimpleNamespace(tools=[], mcp_servers=["desktop-x11"])
    assert agent_mcp.apply_mcp_to_agent(agent, agent_id, config=cfg) == []
    assert agent.mcp_servers == []


@pytest.mark.parametrize("mode", ["all", "progressive"])
def test_reused_agent_drops_shadowed_server_and_tools(mode):
    from swarm.core import agent_mcp

    cfg = _x11_pool_config()
    agent = SimpleNamespace(tools=[], mcp_servers=[])
    agent_id = "reused"
    update_desktop_pool(agent_id, {"mode": "off"})
    agent_mcp.update_mcp(agent_id, {
        "mcp_mode": "all", "mcp_servers": ["desktop-x11"], "mcp_tools": {},
    })
    assert "click" in agent_mcp.apply_mcp_to_agent(agent, agent_id, config=cfg)
    assert agent.mcp_servers == ["desktop-x11"]
    update_desktop_pool(agent_id, {"mode": "auto"})
    # A stale design may write the old server name back after activation.
    agent_mcp.update_mcp(agent_id, {
        "mcp_mode": mode, "mcp_servers": ["desktop-x11", "desktop-pool"], "mcp_tools": {},
    })
    agent_mcp.apply_mcp_to_agent(agent, agent_id, config=cfg)
    assert agent.mcp_servers == ["desktop-pool"]
    assert "click" not in {t.name for t in agent.tools}


def test_shadowed_tool_grant_cannot_transfer_to_identically_named_pool_tool(monkeypatch):
    from swarm.core import agent_mcp, mcp_plugins

    update_desktop_pool("shadow", {"mode": "auto"})
    agent_mcp.update_mcp("shadow", {"mcp_mode": "all", "mcp_tools": {"desktop-x11": ["screenshot"]}})
    calls = []
    monkeypatch.setattr(mcp_plugins, "apply_plugin_mcp_runtime",
                        lambda bp, cfg, enabled, **kw: calls.append(enabled))
    agent_mcp.apply_turn_plugin_tools(object(), "shadow", {"enabled_tools": ["screenshot"]}, _x11_pool_config())
    assert calls == [[]]

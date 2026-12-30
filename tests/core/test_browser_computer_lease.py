import asyncio

import pytest

from swarm.browser_computer_ws import _same_origin
from swarm.core.sandbox import browser_computer as broker


def test_browser_computer_origin_includes_scheme_and_port():
    def allowed(origin):
        return _same_origin({
            "scheme": "wss",
            "headers": [(b"host", b"swarm.test:8443"), (b"origin", origin)],
        })

    assert allowed(b"https://swarm.test:8443")
    assert not allowed(b"http://swarm.test:8443")
    assert not allowed(b"https://swarm.test:9443")
    assert not allowed(b"https://outside.test:8443")


def test_tls_terminating_proxy_uses_existing_django_trust_setting(settings):
    scope = {"type": "websocket", "scheme": "ws", "headers": [
        (b"host", b"swarm.test"), (b"origin", b"https://swarm.test"), (b"x-forwarded-proto", b"https"),
    ]}
    settings.SECURE_PROXY_SSL_HEADER = None
    assert not _same_origin(scope)
    settings.SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")
    assert _same_origin(scope)
    for other in (b"http://swarm.test", b"https://swarm.test:9443", b"https://other.test"):
        scope["headers"][1] = (b"origin", other)
        assert not _same_origin(scope)


@pytest.mark.asyncio
async def test_concurrent_expiry_and_stop_close_the_socket_once():
    from swarm.browser_computer_ws import BrowserComputerConsumer

    consumer = BrowserComputerConsumer()
    consumer.attach_deadline = 1
    consumer.lease = None
    closed = []
    waiting = asyncio.Event()

    async def close(code):
        closed.append(code)
        await waiting.wait()

    consumer.close = close
    first = asyncio.create_task(consumer._disconnect_guest())
    await asyncio.sleep(0)
    second = asyncio.create_task(consumer._disconnect_guest())
    waiting.set()
    await asyncio.gather(first, second)
    assert closed == [4001]


@pytest.mark.asyncio
async def test_browser_computer_leases_scope_simultaneous_requests_and_reject_stale_results():
    queues = [asyncio.Queue() for _ in range(4)]
    a = broker.BrowserComputerLease("owner", "api-a", "guest-a", queues[0].put)
    b = broker.BrowserComputerLease("owner", "api-b", "guest-b", queues[1].put)
    outsider = broker.BrowserComputerLease("different", "api-a", "guest-c", queues[2].put)
    replacement = broker.BrowserComputerLease("owner", "api-a", "guest-d", queues[3].put)
    for lease in (a, b, outsider):
        assert lease.register()
    assert not replacement.register()
    assert not broker.BrowserComputerLease("owner", "other", "guest-a", queues[3].put).register()
    try:
        work_a, work_b = asyncio.create_task(a.smoke()), asyncio.create_task(b.smoke())
        frame_a, frame_b = [await asyncio.wait_for(queue.get(), 1) for queue in queues[:2]]
        assert a.token != b.token != outsider.token
        b.result({"request": frame_a["request"], "stdout": "crossed", "stderr": "", "exit_code": 0})
        assert not work_b.done()
        b.result({"request": frame_b["request"], "stdout": "b", "stderr": "diagnostic", "exit_code": 3})
        result_b = await asyncio.wait_for(work_b, 1)
        assert (result_b.stdout, result_b.stderr, result_b.exit_code) == ("b", "diagnostic", 3)

        a.revoke()
        assert (await asyncio.wait_for(work_a, 1)).error == broker.DISCONNECTED
        assert replacement.register()
        a.revoke()
        a.result({"request": frame_a["request"], "stdout": "late", "stderr": "", "exit_code": 0})
        assert replacement.live()
        assert (await a.smoke()).error == broker.DISCONNECTED
    finally:
        for lease in (a, b, outsider, replacement):
            lease.revoke()


@pytest.mark.asyncio
async def test_browser_computer_revocation_unblocks_a_stalled_delivery():
    entered = asyncio.Event()

    async def stalled_send(message):
        entered.set()
        await asyncio.Future()

    lease = broker.BrowserComputerLease("owner", "api-a", "guest-a", stalled_send)
    assert lease.register()
    work = asyncio.create_task(lease.smoke())
    await asyncio.wait_for(entered.wait(), 1)
    lease.revoke()
    assert (await asyncio.wait_for(work, 1)).error == broker.DISCONNECTED


@pytest.mark.asyncio
async def test_late_result_after_silence_is_not_accepted_before_watchdog(monkeypatch):
    clock = broker.monotonic()
    monkeypatch.setattr(broker, "monotonic", lambda: clock)
    delivered = asyncio.Queue()
    lease = broker.BrowserComputerLease("owner", "api-a", "guest-a", delivered.put)
    assert lease.register()
    work = asyncio.create_task(lease.smoke())
    try:
        frame = await asyncio.wait_for(delivered.get(), 1)
        clock = lease.heartbeat + broker.HEARTBEAT_TIMEOUT
        assert not lease.live()
        lease.result({"request": frame["request"], "stdout": "late", "stderr": "", "exit_code": 0})
        assert lease.pending and not lease.pending[1].done()
        lease.revoke()
        assert (await asyncio.wait_for(work, 1)).error == broker.DISCONNECTED
    finally:
        lease.revoke()

@pytest.mark.parametrize("expiry", ["idle", "lifetime"])
def test_busy_heartbeats_do_not_extend_guest_limits(monkeypatch, expiry):
    now = broker.monotonic()
    lease = broker.BrowserComputerLease("owner", "chatbot", "guest", None)
    assert lease.register()
    try:
        deadline = now + (broker.IDLE_TIMEOUT if expiry == "idle" else broker.MAX_LIFETIME)
        monkeypatch.setattr(broker, "monotonic", lambda: deadline)
        lease.created = now
        lease.heartbeat = deadline
        lease.activity = now if expiry == "idle" else deadline
        assert not lease.live()
    finally:
        lease.revoke()


@pytest.mark.asyncio
async def test_turn_needs_this_owners_seat_and_lease_generation():
    from types import SimpleNamespace
    from agents import RunContextWrapper
    from swarm.core.sandbox.vm_registry import bind_bot_context, reset_bot_context

    queue = asyncio.Queue()
    a = broker.BrowserComputerLease("owner", "chatbot", "guest-a", queue.put)
    b = broker.BrowserComputerLease("owner", "api_agent", "guest-b", queue.put)
    old = broker.BrowserComputerLease("owner", "chatbot", "old", queue.put)
    assert old.register()
    old.revoke()
    assert a.register() and b.register()
    try:
        for owner, generation in [("owner", ""), ("owner", b.token), ("owner", old.token),
                                   ("other-owner", a.token)]:
            token = bind_bot_context(owner_key="seat", bot_id="chatbot", browser_seat="chatbot",
                                     browser_lease=generation,
                                     user=SimpleNamespace(pk=owner, is_authenticated=True))
            try:
                (tool,) = broker.browser_computer_agent_tools()
                assert await tool.on_invoke_tool(RunContextWrapper(context=None), "{}") == broker.DISCONNECTED
            finally:
                reset_bot_context(token)
        assert queue.empty()
    finally:
        a.revoke()
        b.revoke()


@pytest.mark.asyncio
async def test_revocation_releases_a_pending_tool_approval(monkeypatch):
    from types import SimpleNamespace
    from agents import RunContextWrapper
    from swarm.core import safety
    from swarm.core.sandbox.vm_registry import bind_bot_context, reset_bot_context

    queue = asyncio.Queue()
    lease = broker.BrowserComputerLease("owner", "chatbot", "guest", queue.put)
    assert lease.register()
    token = bind_bot_context(owner_key="u", bot_id="chatbot", browser_seat="chatbot", browser_lease=lease.token,
                             user=SimpleNamespace(pk="owner", is_authenticated=True))
    started, cancelled = asyncio.Event(), asyncio.Event()

    async def approve(*args):
        started.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    monkeypatch.setattr(safety, "current_safety_session", lambda: SimpleNamespace(approve_async=approve))
    try:
        (tool,) = broker.browser_computer_agent_tools()
        pending = asyncio.create_task(tool.on_invoke_tool(RunContextWrapper(context=None), "{}"))
        await asyncio.wait_for(started.wait(), 1)
        lease.revoke()
        assert await asyncio.wait_for(pending, 0.5) == broker.DISCONNECTED
        assert cancelled.is_set() and queue.empty()
    finally:
        lease.revoke()
        reset_bot_context(token)


@pytest.mark.asyncio
async def test_sdk_tool_uses_bound_seat_and_safety_then_returns_guest_framebuffer(monkeypatch):
    from types import SimpleNamespace
    from agents import RunContextWrapper
    from swarm.core import safety
    from swarm.core.sandbox.vm_registry import bind_bot_context, reset_bot_context

    commands = asyncio.Queue()
    lease = broker.BrowserComputerLease("owner", "chatbot", "guest-a", commands.put)
    assert lease.register()
    user = SimpleNamespace(pk="owner", is_authenticated=True)
    context = bind_bot_context(owner_key="u", bot_id="chatbot", browser_seat="chatbot",
                               browser_lease=lease.token, user=user)
    approval = False

    async def approve(tool, arguments):
        assert tool == "sandbox_browser_computer_smoke"
        assert arguments == {"command": "browser-computer-smoke"}
        return SimpleNamespace(approved=approval)

    gate = None
    monkeypatch.setattr(safety, "current_safety_session", lambda: gate)
    try:
        (tool,) = broker.browser_computer_agent_tools()
        from swarm.core.background_jobs import is_tool_backgroundable
        assert not is_tool_backgroundable(tool)
        wrapper = RunContextWrapper(context=None)
        assert "not approved" in await asyncio.wait_for(tool.on_invoke_tool(wrapper, "{}"), 0.3)
        assert commands.empty()
        gate = SimpleNamespace(approve_async=approve)
        assert "not approved" in await tool.on_invoke_tool(wrapper, "{}")
        assert commands.empty()
        approval = True
        pending = asyncio.create_task(tool.on_invoke_tool(wrapper, "{}"))
        frame = await asyncio.wait_for(commands.get(), 1)
        screen = "\n".join(["+" * 24] * 16)
        assert lease.result({
            "request": frame["request"], "stdout": "Linux", "stderr": "diagnostic",
            "exit_code": 0, "screen": screen,
        })
        result = await asyncio.wait_for(pending, 1)
        assert "Linux" in result and "diagnostic" in result and "Exit status: 0" in result
        assert screen in result
        lease.revoke()
        assert "disconnected" in await tool.on_invoke_tool(wrapper, "{}")
        (fresh_tool,) = broker.browser_computer_agent_tools()
        assert "disconnected" in await fresh_tool.on_invoke_tool(wrapper, "{}")
        assert commands.empty()
    finally:
        reset_bot_context(context)
        lease.revoke()

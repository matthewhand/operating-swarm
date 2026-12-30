"""Offline F2 regression tests for authenticated subagent continuation context."""

from __future__ import annotations

import ast
import asyncio
import inspect
import textwrap

import pytest

from swarm.chat.stubs_mixin import StubsMixin, _with_server_section_principal
from swarm.core.agent_folder import _SECTION_PRINCIPAL, bind_section_principal


async def test_deferred_wake_uses_server_owner_and_restores_outer_context():
    async def fake_wake(*, params):
        assert params == {"principal": "user:spoofed"}
        await asyncio.sleep(0)
        return _SECTION_PRINCIPAL.get()

    with bind_section_principal("user:outer"):
        actual = await _with_server_section_principal(
            "user:alice", fake_wake, params={"principal": "user:spoofed"}
        )
        assert actual == "user:alice"
        assert _SECTION_PRINCIPAL.get() == "user:outer"
    assert _SECTION_PRINCIPAL.get() is None


async def test_delayed_stub_child_inherits_captured_principal():
    ready = asyncio.Event()

    async def fake_stub():
        async def delayed_child():
            await ready.wait()
            return _SECTION_PRINCIPAL.get()

        return asyncio.create_task(delayed_child())

    child = await _with_server_section_principal("user:alice", fake_stub)
    assert _SECTION_PRINCIPAL.get() is None
    ready.set()
    assert await child == "user:alice"
    assert _SECTION_PRINCIPAL.get() is None


async def test_wake_error_cleans_up_principal():
    async def broken():
        assert _SECTION_PRINCIPAL.get() == "user:alice"
        raise RuntimeError("fictional wake failed")

    with pytest.raises(RuntimeError, match="fictional wake failed"):
        await _with_server_section_principal("user:alice", broken)
    assert _SECTION_PRINCIPAL.get() is None


async def test_wake_cancel_restores_principal_in_finally():
    started = asyncio.Event()
    captured = []

    async def stalled():
        try:
            started.set()
            await asyncio.Event().wait()
        finally:
            captured.append(_SECTION_PRINCIPAL.get())

    task = asyncio.create_task(_with_server_section_principal("user:alice", stalled))
    await asyncio.wait_for(started.wait(), timeout=1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert captured == ["user:alice"]
    assert _SECTION_PRINCIPAL.get() is None


async def test_concurrent_wakes_never_cross_tenant_context():
    async def fake_wake(principal):
        await asyncio.sleep(0)
        assert _SECTION_PRINCIPAL.get() == principal
        return principal

    results = await asyncio.gather(*(
        _with_server_section_principal(principal, fake_wake, principal)
        for principal in ("user:alice", "user:bob", "user:carol")
    ))
    assert results == ["user:alice", "user:bob", "user:carol"]
    assert _SECTION_PRINCIPAL.get() is None


async def test_missing_server_identity_does_not_inherit_outer_owner():
    async def fake_wake():
        return _SECTION_PRINCIPAL.get()

    with bind_section_principal("user:outer"):
        assert await _with_server_section_principal("", fake_wake) is None
        assert _SECTION_PRINCIPAL.get() == "user:outer"


def test_stub_and_all_wake_sites_use_server_bound_wrapper():
    tree = ast.parse(textwrap.dedent(inspect.getsource(StubsMixin.respond_with_blueprint)))
    wrapped = [node for node in ast.walk(tree)
               if isinstance(node, ast.Call)
               and isinstance(node.func, ast.Name)
               and node.func.id == "_with_server_section_principal"]
    assert len(wrapped) == 4
    operations = []
    for call in wrapped:
        assert isinstance(call.args[0], ast.Name) and call.args[0].id == "server_principal"
        target = call.args[1]
        assert isinstance(target, ast.Attribute)
        operations.append(target.attr)
    assert operations.count("respond_with_subagent_stub") == 1
    assert operations.count("_deliver_subagent_wake_followup") == 3

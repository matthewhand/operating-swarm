"""Sequential execution for an openai-agents roster.

"Sequential" is the roster's ``sequential`` flag. It means the members run
**one at a time in roster order**, each handed the replies of the members
before it — it serialises *execution*, not the order the answers are rendered
in. Serialising the fan-out without the relay would only change latency, not
the group's answer, which would leave the roster order cosmetic; the relay is
what makes reordering load-bearing and therefore worth warning about.

What this file holds down:

* a roster that predates the flag keeps fanning its members out concurrently;
* with it on, exactly one member is in flight at a time, in roster order;
* the relay actually reaches the prompt, so order changes the answer;
* the failure paths cannot stall the chain: a raise, a hang past
  ``per_member_timeout``, and an explicit cancel each advance to the next
  member and surface the failure instead of swallowing it.

The stored default and the on-disk persistence live in
``tests/unit/test_team_rosters_sequential_store_1881.py``; the wire contract
lives in ``tests/views/test_team_rosters_sequential_1881.py``.
"""

from __future__ import annotations

import asyncio
import time

import pytest

from swarm.core import team_roster_executor as ex
from swarm.core.team_rosters import normalize_roster

pytestmark = pytest.mark.asyncio


def _member(member_id: str, source: str, name: str | None = None) -> dict:
    return {
        "id": member_id,
        "name": name or member_id,
        "kind": source.split(":", 1)[0],
        "role": "default",
        "source": source,
    }


def _roster(members, *, sequential: bool | None = None) -> dict:
    raw: dict = {"id": "t1", "name": "Squad", "members": members}
    if sequential is not None:
        raw["sequential"] = sequential
    # Loaded through the store, so the fixture carries an explicit run mode
    # exactly as a roster read back from team_rosters.json would.
    return normalize_roster(raw)


def _patch_roster(monkeypatch, roster) -> None:
    monkeypatch.setattr(ex, "resolve_roster", lambda rid: roster if rid == "t1" else None)


# --------------------------------------------------------------------------
# Concurrent stays the default
# --------------------------------------------------------------------------


async def test_a_roster_without_the_flag_still_fans_out(monkeypatch):
    """The regression guard: off means overlap, not a serial loop."""
    in_flight = 0
    max_in_flight = 0

    async def slow(blueprint_id, prompt, *, brief=None, **_kwargs):
        nonlocal in_flight, max_in_flight
        del prompt, brief
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(0.3)
            return f"ok:{blueprint_id}"
        finally:
            in_flight -= 1

    monkeypatch.setattr(ex, "_run_blueprint_member", slow)

    roster = _roster(
        [
            _member("alpha", "blueprint:alpha"),
            _member("bravo", "blueprint:bravo"),
            _member("charlie", "blueprint:charlie"),
        ]
    )
    assert roster["sequential"] is False, "a stored roster must state its run mode"
    _patch_roster(monkeypatch, roster)

    run = await ex.execute_roster("t1", "all", "go", config={})

    assert max_in_flight == 3, f"expected a fan-out, max in flight was {max_in_flight}"
    assert [r.status for r in run.results] == ["done", "done", "done"]


# --------------------------------------------------------------------------
# Sequential runs the members one at a time, in order
# --------------------------------------------------------------------------


async def test_sequential_never_overlaps_and_keeps_roster_order(monkeypatch):
    in_flight = 0
    max_in_flight = 0
    order: list[str] = []
    prompts: dict[str, str] = {}

    async def slow(blueprint_id, prompt, *, brief=None, **_kwargs):
        nonlocal in_flight, max_in_flight
        del brief
        prompts[blueprint_id] = prompt
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        order.append(blueprint_id)
        try:
            await asyncio.sleep(0.2)
            return f"ok:{blueprint_id}"
        finally:
            in_flight -= 1

    monkeypatch.setattr(ex, "_run_blueprint_member", slow)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha", name="Alpha"),
                _member("bravo", "blueprint:bravo", name="Bravo"),
                _member("charlie", "blueprint:charlie", name="Charlie"),
            ],
            sequential=True,
        ),
    )
    log: list[ex.FanOutEvent] = []

    started = time.monotonic()
    run = await ex.execute_roster("t1", "all", "go", config={}, status_log=log)
    elapsed = time.monotonic() - started

    assert max_in_flight == 1, f"legs overlapped (max in flight {max_in_flight})"
    assert order == ["alpha", "bravo", "charlie"], order
    assert [r.member_id for r in run.results] == ["alpha", "bravo", "charlie"]
    assert elapsed >= 0.55, f"three serial legs cannot finish in {elapsed:.2f}s"
    # Every leg is announced before any of them starts, so the UI can show the
    # whole plan rather than revealing members as they arrive.
    assert [e.status for e in log][:3] == ["queued", "queued", "queued"]
    for leg_id in ("alpha", "bravo", "charlie"):
        seq = [e.status for e in log if e.leg_id == leg_id]
        assert seq == ["queued", "running", "done"], (leg_id, seq)


async def test_sequential_relays_earlier_replies_into_the_next_prompt(monkeypatch):
    """Order has to decide the answer, or the toggle buys nothing."""
    prompts: dict[str, str] = {}

    async def capture(blueprint_id, prompt, *, brief=None, **_kwargs):
        del brief
        prompts[blueprint_id] = prompt
        return f"reply from {blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", capture)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha", name="Alpha"),
                _member("bravo", "blueprint:bravo", name="Bravo"),
            ],
            sequential=True,
        ),
    )

    await ex.execute_roster("t1", "all", "ship the release", config={})

    # The first member sees only the operator's message.
    # The first member gets the operator's message verbatim — no empty relay
    # header is prepended when there is nothing to relay.
    assert prompts["alpha"] == "ship the release"
    # The second sees it plus what the first said.
    assert prompts["bravo"].startswith("ship the release")
    assert "reply from alpha" in prompts["bravo"]
    assert "Alpha:" in prompts["bravo"]


async def test_the_call_argument_overrides_the_stored_flag(monkeypatch):
    """A caller can pick the mode for one send; ``None`` means 'the roster'."""
    in_flight = 0
    max_in_flight = 0

    async def slow(blueprint_id, prompt, *, brief=None, **_kwargs):
        nonlocal in_flight, max_in_flight
        del prompt, brief
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(0.2)
            return f"ok:{blueprint_id}"
        finally:
            in_flight -= 1

    monkeypatch.setattr(ex, "_run_blueprint_member", slow)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha"),
                _member("bravo", "blueprint:bravo"),
            ],
            sequential=True,
        ),
    )

    run = await ex.execute_roster("t1", "all", "go", config={}, sequential=False)

    assert max_in_flight == 2
    assert [r.status for r in run.results] == ["done", "done"]


# --------------------------------------------------------------------------
# The chain must not stall
# --------------------------------------------------------------------------


async def test_a_raising_member_does_not_stall_the_chain(monkeypatch):
    prompts: dict[str, str] = {}
    ran: list[str] = []

    async def boom_midway(blueprint_id, prompt, *, brief=None, **_kwargs):
        del brief
        prompts[blueprint_id] = prompt
        ran.append(blueprint_id)
        if blueprint_id == "bravo":
            raise RuntimeError("model refused")
        return f"ok:{blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", boom_midway)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha"),
                _member("bravo", "blueprint:bravo"),
                _member("charlie", "blueprint:charlie"),
            ],
            sequential=True,
        ),
    )

    run = await asyncio.wait_for(
        ex.execute_roster("t1", "all", "go", config={}, per_member_timeout=5),
        timeout=5,
    )

    assert ran == ["alpha", "bravo", "charlie"]
    by_id = {r.member_id: r for r in run.results}
    assert by_id["bravo"].status == "error"
    assert "model refused" in (by_id["bravo"].error or "")
    assert by_id["charlie"].status == "done"
    # The failure is surfaced to the operator *and* to the next member.
    assert "[failed: model refused]" in run.combined
    assert "failed: model refused" in prompts["charlie"]


async def test_a_hanging_member_is_bounded_and_the_chain_resumes(monkeypatch):
    """A member that never returns must not freeze the members behind it."""
    ran: list[str] = []
    prompts: dict[str, str] = {}

    async def hang_midway(blueprint_id, prompt, *, brief=None, **_kwargs):
        del brief
        ran.append(blueprint_id)
        prompts[blueprint_id] = prompt
        if blueprint_id == "bravo":
            await asyncio.sleep(60)
            return "bravo-should-not-finish"
        return f"ok:{blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", hang_midway)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha"),
                _member("bravo", "blueprint:bravo"),
                _member("charlie", "blueprint:charlie"),
            ],
            sequential=True,
        ),
    )

    run = await asyncio.wait_for(
        ex.execute_roster("t1", "all", "go", config={}, per_member_timeout=0.2),
        timeout=5,
    )

    assert ran == ["alpha", "bravo", "charlie"]
    by_id = {r.member_id: r for r in run.results}
    assert by_id["bravo"].status == "error"
    assert "timed out" in (by_id["bravo"].error or "")
    assert by_id["charlie"].status == "done"
    assert "bravo-should-not-finish" not in run.combined
    # Charlie ran behind a hung leg, so his prompt is a relay rather than the
    # bare message, and it names the leg that timed out.
    assert prompts["charlie"] != "go"
    assert "timed out" in prompts["charlie"]


async def test_cancelling_a_later_member_skips_it_and_keeps_going(monkeypatch):
    """Stop lands on a leg that has not started; the loop must skip past it."""
    handle = ex.FanOutCancel()
    reached_bravo = asyncio.Event()
    ran: list[str] = []

    async def gated(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        ran.append(blueprint_id)
        if blueprint_id == "alpha":
            reached_bravo.set()
            await asyncio.sleep(0.3)
        return f"ok:{blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", gated)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha"),
                _member("bravo", "blueprint:bravo"),
                _member("charlie", "blueprint:charlie"),
            ],
            sequential=True,
        ),
    )

    job = asyncio.create_task(
        ex.execute_roster(
            "t1",
            "all",
            "go",
            config={},
            cancel=handle,
            per_member_timeout=5,
        )
    )
    await asyncio.wait_for(reached_bravo.wait(), timeout=2)
    handle.cancel("bravo")

    run = await asyncio.wait_for(job, timeout=5)
    by_id = {r.member_id: r for r in run.results}
    assert by_id["bravo"].status == "cancelled"
    assert "bravo" not in ran
    assert by_id["charlie"].status == "done"
    assert "charlie" in ran

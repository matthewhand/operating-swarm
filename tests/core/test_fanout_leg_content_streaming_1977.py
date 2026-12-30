"""Fan-out streams each leg's *content* as it completes, not one blob at the end.

Leg status was already incremental (``fan_out_leg`` frames), but leg content was
not: ``_run_blueprint_member`` drained the whole generator into a string,
``execute_roster`` gathered the strings, ``_aggregate`` concatenated them, and
``respond_with_roster_run`` appended the whole thing in a single frame. The user
watched N spinners for the duration of the slowest member and then received one
blob.

These assert behaviour on the two objects that decide it — ``RosterRun`` from the
executor and the websocket frames the consumer emits — and they assert the
awkward parts, not just the happy path:

* completion order vs. dispatch order;
* what the final message does once the legs have been shown individually
  (there is no second synthesis; it is a re-render of the same bytes);
* a leg that fails, times out, or is cancelled mid-stream;
* a consumer that unmounts while legs are in flight;
* the sequential relay, which must survive streaming untouched.
"""
from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from swarm.core import team_roster_executor as ex
from swarm.core.team_roster_executor import MemberResult

# ``pytest.ini`` sets ``asyncio_mode = auto``, so the async tests need no marker
# and the synchronous ones below must not be given one.


def _member(member_id, source, name=None):
    return {
        "id": member_id,
        "name": name or member_id,
        "kind": source.split(":", 1)[0],
        "role": "default",
        "source": source,
    }


def _roster(members, **extra):
    return {"id": "t1", "name": "Fan Out", "members": members, **extra}


def _patch_roster(monkeypatch, roster, roster_id="t1"):
    monkeypatch.setattr(
        ex, "resolve_roster", lambda rid: roster if rid == roster_id else None
    )


# --------------------------------------------------------------------------
# executor: per-leg content reaches the sink as each leg settles
# --------------------------------------------------------------------------


async def test_each_leg_text_reaches_the_sink_before_its_siblings_finish(monkeypatch):
    """One leg's content is handed over while another leg is still running.

    This is the defect. With only a status stream, the sink sees nothing until
    ``execute_roster`` returns, so a three-leg fan-out is silent for as long as
    the slowest member takes.
    """
    slow_started = asyncio.Event()
    slow_release = asyncio.Event()
    streamed: list[tuple[str, float]] = []
    finished_at: dict[str, float] = {}

    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        if blueprint_id == "slow":
            slow_started.set()
            await asyncio.wait_for(slow_release.wait(), timeout=5)
            finished_at["slow"] = _now()
            return "slow answer"
        await asyncio.sleep(0.02)
        finished_at["fast"] = _now()
        return "fast answer"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [_member("fast", "blueprint:fast"), _member("slow", "blueprint:slow")]
        ),
    )

    async def sink(fragment, result, **_kwargs):
        streamed.append((result.member_id, _now()))

    job = asyncio.create_task(
        ex.execute_roster("t1", "all", "go", config={}, on_leg_text=sink)
    )
    await asyncio.wait_for(slow_started.wait(), timeout=5)
    # The fast leg is done and delivered while `slow` is still blocked.
    await asyncio.sleep(0.15)
    assert not job.done(), "run ended while a leg was still in flight"
    assert [mid for mid, _ in streamed] == ["fast"], streamed

    slow_release.set()
    run = await asyncio.wait_for(job, timeout=5)

    assert [mid for mid, _ in streamed] == ["fast", "slow"]
    # The fast leg's content was delivered before the slow leg even finished.
    assert streamed[0][1] < finished_at["slow"]


async def test_streamed_order_is_completion_order_not_dispatch_order(monkeypatch):
    """The transcript shows legs in the order they finished.

    Dispatch order is roster order. A reader who watched ``charlie``'s answer
    appear first cannot be shown a final message that re-orders the blocks
    around them, so completion order is the contract and it is asserted
    explicitly rather than left to whichever order the scheduler produced.
    """
    order: list[str] = []

    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        # Roster order is alpha, bravo, charlie. Completion order is reversed.
        await asyncio.sleep({"alpha": 0.09, "bravo": 0.05, "charlie": 0.01}[blueprint_id])
        order.append(blueprint_id)
        return f"{blueprint_id} answer"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha"),
                _member("bravo", "blueprint:bravo"),
                _member("charlie", "blueprint:charlie"),
            ]
        ),
    )
    seen: list[str] = []

    async def sink(fragment, result, **_kwargs):
        seen.append(result.member_id)

    run = await ex.execute_roster("t1", "all", "go", config={}, on_leg_text=sink)

    assert order == ["charlie", "bravo", "alpha"], order
    assert seen == ["charlie", "bravo", "alpha"]
    # ``results`` stays in roster order: it is the dispatch record, and the
    # sequential relay depends on it.
    assert [r.member_id for r in run.results] == ["alpha", "bravo", "charlie"]
    # The rendered text follows what was streamed, in that same order.
    assert run.combined.index("charlie answer") < run.combined.index("bravo answer")
    assert run.combined.index("bravo answer") < run.combined.index("alpha answer")


async def test_streamed_text_is_exactly_the_final_message_no_second_copy(monkeypatch):
    """There is no synthesis pass: the final message re-renders the stream.

    Showing each leg and then appending an aggregate would print every answer
    twice. The invariant is byte equality between what the sink received and
    what ``combined`` holds, plus one separator between blocks and nowhere else.
    """
    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del blueprint_id, prompt, brief
        await asyncio.sleep(0.01)
        return "an answer"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [_member("a", "blueprint:a", name="A"), _member("b", "blueprint:b", name="B")]
        ),
    )
    fragments: list[str] = []

    async def sink(fragment, result, **_kwargs):
        fragments.append(fragment)

    run = await ex.execute_roster("t1", "all", "go", config={}, on_leg_text=sink)

    assert run.combined == "A:\nan answer\n\nB:\nan answer"
    # The stream the consumer appended, concatenated, equals the final text.
    assert "".join(fragments) == run.combined
    # Exactly two blocks, so exactly one separator, and no trailing separator
    # that would render as a stray blank row.
    assert run.combined.count("\n\n") == 1
    assert not run.combined.endswith("\n\n")


async def test_every_leg_carries_its_own_label(monkeypatch):
    """Attribution is in the block, so a block is never an unattributed answer."""
    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        await asyncio.sleep(0.01)
        return f"reply from {blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha", name="Alpha"),
                _member("bravo", "blueprint:bravo", name="Bravo"),
            ]
        ),
    )
    fragments: list[str] = []

    async def sink(fragment, result, **_kwargs):
        fragments.append((fragment, result.member_id, result.label))

    await ex.execute_roster("t1", "all", "go", config={}, on_leg_text=sink)

    seen = {member_id: fragment.lstrip("\n") for fragment, member_id, _label in fragments}
    assert seen["alpha"] == "Alpha:\nreply from alpha"
    assert seen["bravo"] == "Bravo:\nreply from bravo"
    for _fragment, member_id, label in fragments:
        assert label and member_id


# --------------------------------------------------------------------------
# partial and failed cases
# --------------------------------------------------------------------------


async def test_a_failing_leg_streams_its_failure_line_not_a_reply(monkeypatch):
    """One leg raises while its siblings succeed; the stream says so.

    A leg that failed must not silently vanish from a transcript that claims to
    be complete, and must not contribute a block that reads like a reply.
    """
    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        await asyncio.sleep(0.01)
        if blueprint_id == "bad":
            raise RuntimeError("seat refused")
        return f"ok {blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("good", "blueprint:good", name="Good"),
                _member("bad", "blueprint:bad", name="Bad"),
            ]
        ),
    )
    fragments: list[str] = []

    async def sink(fragment, result, **_kwargs):
        fragments.append(fragment)

    run = await ex.execute_roster("t1", "all", "go", config={}, on_leg_text=sink)

    assert run.combined == "Good:\nok good\n\nBad: [failed: seat refused]"
    assert "".join(fragments) == run.combined
    bad_block = next(f for f in fragments if "Bad" in f)
    assert bad_block.endswith("[failed: seat refused]")
    # Same shape the non-streamed aggregate produces, so the two paths cannot
    # drift apart in what they claim about a failed leg.
    assert ex._aggregate({"id": "t1", "members": []}, run.results) == (
        "Good:\nok good\n\nBad: [failed: seat refused]"
    )


async def test_a_timed_out_leg_streams_its_failure_line(monkeypatch):
    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        if blueprint_id == "slow":
            await asyncio.sleep(30)
        return "ok"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [_member("quick", "blueprint:quick"), _member("slow", "blueprint:slow")]
        ),
    )
    fragments: list[str] = []

    async def sink(fragment, result, **_kwargs):
        fragments.append(fragment)

    run = await ex.execute_roster(
        "t1", "all", "go", config={}, on_leg_text=sink, per_member_timeout=0.05
    )

    assert any("timed out" in f for f in fragments)
    assert "timed out" in run.combined


async def test_a_cancelled_leg_streams_nothing_and_never_a_half_row(monkeypatch):
    """Cancel mid-fan-out: the stopped leg contributes no block at all.

    Cancel is cooperative, not a thread kill, so the leg's result is
    *discarded*. Emitting it anyway — or emitting it after the cancel — is how a
    partial answer ends up in the transcript reading as a finished answer.
    """
    started = asyncio.Event()
    fragments: list[str] = []

    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        if blueprint_id == "doomed":
            started.set()
            await asyncio.sleep(30)
            return "doomed answer that must never be shown"
        await asyncio.sleep(0.02)
        return f"ok {blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("doomed", "blueprint:doomed", name="Doomed"),
                _member("alpha", "blueprint:alpha", name="Alpha"),
                _member("bravo", "blueprint:bravo", name="Bravo"),
            ]
        ),
    )

    async def sink(fragment, result, **_kwargs):
        fragments.append(fragment)

    handle = ex.FanOutCancel()
    job = asyncio.create_task(
        ex.execute_roster(
            "t1", "all", "go", config={}, on_leg_text=sink, cancel=handle
        )
    )
    await asyncio.wait_for(started.wait(), timeout=5)
    await asyncio.sleep(0.05)
    assert handle.cancel("doomed") is True
    run = await asyncio.wait_for(job, timeout=5)

    assert [r.status for r in run.results if r.member_id == "doomed"] == ["cancelled"]
    assert not any("Doomed" in f for f in fragments)
    assert "doomed answer" not in run.combined
    # The surviving legs are unaffected and still streamed.
    assert run.combined == "Alpha:\nok alpha\n\nBravo:\nok bravo"
    assert "".join(fragments) == run.combined


async def test_leg_cancelled_before_it_starts_streams_nothing(monkeypatch):
    """A leg marked before it starts never runs, and never speaks."""
    ran: list[str] = []

    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        ran.append(blueprint_id)
        await asyncio.sleep(0.01)
        return "answer"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [_member("a", "blueprint:a", name="A"), _member("b", "blueprint:b", name="B")]
        ),
    )
    handle = ex.FanOutCancel()
    handle.track("a")
    handle.track("b")
    handle.cancel("a")
    fragments: list[str] = []

    async def sink(fragment, result, **_kwargs):
        fragments.append(fragment)

    run = await ex.execute_roster(
        "t1", "all", "go", config={}, on_leg_text=sink, cancel=handle
    )

    assert "a" not in ran
    assert run.combined == "B:\nanswer"
    assert not any(f.startswith("A:") for f in fragments)


# --------------------------------------------------------------------------
# the streaming sink must not be able to break the run
# --------------------------------------------------------------------------


async def test_a_failing_sink_does_not_fail_the_roster_or_lose_the_answer(
    monkeypatch,
):
    """A dead socket during streaming costs the display, not the answer.

    The block is recorded before delivery, so a sink that raises on every call
    (a consumer that unmounted) leaves ``combined`` intact and the sibling legs
    running. The alternative is losing an inference the user already paid for.
    """
    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        await asyncio.sleep(0.01)
        return f"ok {blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha", name="Alpha"),
                _member("bravo", "blueprint:bravo", name="Bravo"),
            ]
        ),
    )
    calls: list[str] = []

    async def dead_socket(fragment, result, **_kwargs):
        calls.append(result.member_id)
        raise RuntimeError("socket is gone")

    run = await ex.execute_roster("t1", "all", "go", config={}, on_leg_text=dead_socket)

    assert sorted(calls) == ["alpha", "bravo"]
    assert [r.status for r in run.results] == ["done", "done"]
    assert run.combined == "Alpha:\nok alpha\n\nBravo:\nok bravo"


async def test_a_sink_failure_mid_fanout_does_not_stop_later_legs(monkeypatch):
    """The first leg's delivery dies; the second leg still streams."""
    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        await asyncio.sleep(0.01)
        return f"ok {blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha", name="Alpha"),
                _member("bravo", "blueprint:bravo", name="Bravo"),
            ]
        ),
    )
    delivered: list[str] = []

    async def flaky(fragment, result, **_kwargs):
        if result.member_id == "alpha":
            raise RuntimeError("socket is gone")
        delivered.append(fragment)

    run = await ex.execute_roster("t1", "all", "go", config={}, on_leg_text=flaky)

    assert delivered == ["\n\nBravo:\nok bravo"]
    assert run.combined == "Alpha:\nok alpha\n\nBravo:\nok bravo"


# --------------------------------------------------------------------------
# sequential relay is untouched by streaming
# --------------------------------------------------------------------------


async def test_sequential_streaming_keeps_the_relay_chain(monkeypatch):
    """Legs run one at a time and each prompt still carries the earlier replies.

    Streaming must not turn a sequential roster into a concurrent one, and the
    block for member N+1 must not appear before member N's answer exists — the
    relay depends on the ordering being real, not cosmetic.
    """
    prompts: list[str] = []
    fragments: list[str] = []

    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del brief
        prompts.append((blueprint_id, prompt))
        return f"{blueprint_id} answer"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("first", "blueprint:first", name="First"),
                _member("second", "blueprint:second", name="Second"),
                _member("third", "blueprint:third", name="Third"),
            ],
            sequential=True,
        ),
    )

    async def sink(fragment, result, **_kwargs):
        fragments.append(fragment)

    run = await ex.execute_roster("t1", "all", "ship it", config={}, on_leg_text=sink)

    assert [p[0] for p in prompts] == ["first", "second", "third"]
    # Second saw first's reply; third saw both. That is the ordering guarantee.
    assert "first answer" not in prompts[0][1]
    assert "first answer" in prompts[1][1]
    assert "second answer" not in prompts[1][1]
    assert "first answer" in prompts[2][1] and "second answer" in prompts[2][1]

    # Streaming follows the same order, and the final text matches it.
    assert fragments == [
        "First:\nfirst answer",
        "\n\nSecond:\nsecond answer",
        "\n\nThird:\nthird answer",
    ]
    assert run.combined == "".join(fragments)


async def test_sequential_streaming_survives_a_failed_leg(monkeypatch):
    """A sequential run still advances past a leg that raises."""

    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        if blueprint_id == "broken":
            raise RuntimeError("nope")
        return f"{blueprint_id} answer"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("first", "blueprint:first", name="First"),
                _member("broken", "blueprint:broken", name="Broken"),
                _member("last", "blueprint:last", name="Last"),
            ],
            sequential=True,
        ),
    )
    fragments: list[str] = []

    async def sink(fragment, result, **_kwargs):
        fragments.append(fragment)

    run = await ex.execute_roster("t1", "all", "go", config={}, on_leg_text=sink)

    assert run.combined == "First:\nfirst answer\n\nBroken: [failed: nope]\n\nLast:\nlast answer"
    assert "".join(fragments) == run.combined


# --------------------------------------------------------------------------
# Chief of Staff: marker kept, position not hoisted
# --------------------------------------------------------------------------


async def test_streamed_cos_keeps_its_marker_and_is_not_hoisted(monkeypatch):
    """The CoS is still identified, but streaming does not reorder it.

    Hoisting the CoS to the front is an artefact of rendering an aggregate the
    reader has not seen yet. Once blocks have streamed, moving one above a
    block already on screen is the duplication/reordering this change exists to
    avoid — so the ``(Chief of Staff)`` marker carries the identification and
    completion order is respected.
    """

    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        # The CoS finishes last despite being first in the roster.
        await asyncio.sleep(0.08 if blueprint_id == "cos" else 0.01)
        return f"{blueprint_id} answer"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    roster = _roster(
        [
            _member("cos", "blueprint:cos", name="Chief"),
            _member("other", "blueprint:other", name="Other"),
        ],
        chief_of_staff_id="cos",
    )
    _patch_roster(monkeypatch, roster)
    fragments: list[str] = []

    async def sink(fragment, result, **_kwargs):
        fragments.append(fragment)

    run = await ex.execute_roster("t1", "all", "go", config={}, on_leg_text=sink)

    assert fragments == ["Other:\nother answer", "\n\nChief (Chief of Staff):\ncos answer"]
    assert run.combined == "Other:\nother answer\n\nChief (Chief of Staff):\ncos answer"
    assert run.combined.count("Chief (Chief of Staff)") == 1
    # The unstreamed path keeps its hoisted aggregate — the two differ only in
    # position, and that difference is the whole point.
    assert ex._aggregate(roster, run.results).startswith("Chief (Chief of Staff):")


async def test_without_a_sink_nothing_is_streamed(monkeypatch):
    """No sink, no streaming: the aggregate path is byte-for-byte unchanged."""
    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        await asyncio.sleep(0.01)
        return f"{blueprint_id} answer"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha", name="Alpha"),
                _member("bravo", "blueprint:bravo", name="Bravo"),
            ]
        ),
    )
    run = await ex.execute_roster("t1", "all", "go", config={})

    assert run.leg_blocks == []
    assert run.combined == "Alpha:\nalpha answer\n\nBravo:\nbravo answer"


# --------------------------------------------------------------------------
# consumer: the frames the SPA sees
# --------------------------------------------------------------------------


def _consumer():
    from swarm.consumers import DjangoChatConsumer

    user = MagicMock()
    user.is_authenticated = True
    user.pk = 1
    consumer = DjangoChatConsumer()
    consumer.scope = {
        "user": user,
        "url_route": {"kwargs": {"conversation_id": "fanout-1977"}},
    }
    consumer.user = user
    # These receive-only fixtures do not invoke connect(), which binds the
    # admitted conversation and seat before the real socket starts a turn.
    consumer.conversation_id = consumer.scope["url_route"]["kwargs"]["conversation_id"]
    consumer.default_blueprint = "t1"
    consumer.messages = []
    consumer.ui_events = []
    consumer.send = AsyncMock()
    return consumer


def _sent(consumer) -> list[str]:
    out: list[str] = []
    for call in consumer.send.await_args_list:
        raw = call.kwargs.get("text_data") or (call.args[0] if call.args else "")
        if isinstance(raw, str):
            out.append(raw)
    return out


def _json_frames(consumer) -> list[dict]:
    out: list[dict] = []
    for raw in _sent(consumer):
        if not raw.startswith("{"):
            continue
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if isinstance(payload, dict):
            out.append(payload)
    return out


def _leg_frames(consumer) -> list[dict]:
    return [f for f in _json_frames(consumer) if f.get("type") == "fan_out_leg"]


def _render_interpolating(template, context):
    """A stand-in that keeps the message body visible in the frame.

    The real template puts ``message`` in the node the SPA swaps in, which is
    how a cancelled turn's placeholder is replaced by "Interrupted." — the
    streamed blocks are *displaced*, not left beside it. Stubbing the renderer
    to a bare ``<div>`` would hide exactly the frame under test.
    """
    contents_id = context.get("contents_div_id", "")
    message = context.get("message", "")
    return (
        f'<div id="{contents_id}" class="assistant-message" hx-swap-oob="true">'
        f"{message}</div>"
    )


async def _run_consumer_fanout(consumer, monkeypatch, roster, *, send_text="fan out"):
    with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
        await asyncio.wait_for(
            consumer.receive(
                json.dumps(
                    {"message": send_text, "params": {"team": "t1", "target": "all"}}
                )
            ),
            timeout=10,
        )


async def test_consumer_streams_each_leg_content_as_its_own_frame(monkeypatch):
    """Each leg's block is its own OOB append, in completion order.

    Parsed from the frames, not from the source: the property is that the SPA
    receives three appends carrying three separate answers, ordered by when the
    legs finished.
    """
    release = asyncio.Event()
    slow_started = asyncio.Event()

    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        if blueprint_id == "charlie":
            slow_started.set()
            await asyncio.wait_for(release.wait(), timeout=10)
            return "charlie answer"
        await asyncio.sleep(0.02)
        return f"{blueprint_id} answer"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha", name="Alpha"),
                _member("bravo", "blueprint:bravo", name="Bravo"),
                _member("charlie", "blueprint:charlie", name="Charlie"),
            ]
        ),
    )
    consumer = _consumer()
    with patch("swarm.demo.is_demo_mode", lambda: False):
        job = asyncio.create_task(
            consumer.receive(
                json.dumps(
                    {"message": "go", "params": {"team": "t1", "target": "all"}}
                )
            )
        )
        await asyncio.wait_for(slow_started.wait(), timeout=5)
        await asyncio.sleep(0.2)
        # Alpha's and Bravo's content is already on the wire; Charlie is not
        # done yet. This is the whole point of the change.
        streamed_now = "".join(
            frame for frame in _sent(consumer) if "hx-swap-oob" in frame
        )
        assert "Alpha:\nalpha answer" in streamed_now
        assert "Bravo:\nbravo answer" in streamed_now
        assert "charlie answer" not in streamed_now
        release.set()
        await asyncio.wait_for(job, timeout=10)

    # The appends into the assistant bubble (the turn's streaming path), not the
    # user echo / assistant-start / final frames that surround them.
    appends = [f for f in _sent(consumer) if "beforeend:#message-response-" in f]
    assert len(appends) == 3, appends
    streamed = "".join(appends)
    assert streamed.index("Alpha") < streamed.index("Bravo") < streamed.index("Charlie")
    assert "alpha answer" in appends[0]
    assert "bravo answer" in appends[1]
    assert "charlie answer" in appends[2]
    # The final frame re-renders the same words rather than appending a second
    # copy. Each label appears exactly once on the wire in total: the streamed
    # append plus the replacement, not three appends and a fourth summary.
    final = next(f for f in _sent(consumer) if 'hx-swap-oob="true"' in f)
    for label in ("Alpha", "Bravo", "Charlie"):
        assert final.count(f"{label}:") == 1, final
        assert sum(f.count(f"{label}:") for f in appends) == 1


async def test_consumer_cancel_after_a_leg_streamed_leaves_no_partial_row(
    monkeypatch,
):
    """Stop mid-fan-out: the streamed leg does not survive as a finished answer.

    The pinned contract is that a cancelled turn persists no assistant row and
    does not fall through to the stub. Streaming raises the stakes: a leg has
    already been shown, and something must make clear that what is on screen is
    not the turn's answer.
    """
    slow_started = asyncio.Event()

    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        if blueprint_id == "slow":
            slow_started.set()
            await asyncio.sleep(30)
            return "slow answer that must not be shown"
        await asyncio.sleep(0.02)
        return f"ok {blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha", name="Alpha"),
                _member("slow", "blueprint:slow", name="Slow"),
            ]
        ),
    )
    consumer = _consumer()
    turn_id = ""
    with patch("swarm.demo.is_demo_mode", lambda: False), patch(
        "swarm.consumers.render_to_string", side_effect=_render_interpolating
    ):
        job = asyncio.create_task(
            consumer.receive(
                json.dumps(
                    {"message": "go", "params": {"team": "t1", "target": "all"}}
                )
            )
        )
        await asyncio.wait_for(slow_started.wait(), timeout=5)
        for _ in range(100):
            await asyncio.sleep(0.02)
            frames = _json_frames(consumer)
            turn_id = next(
                (f["turn_id"] for f in frames if f.get("type") == "turn_started"), ""
            )
            if turn_id and any(
                f.get("type") == "fan_out_leg" and f.get("status") == "done"
                for f in frames
            ):
                break
        assert turn_id, "turn_started never arrived"
        # Alpha's block really is on screen before the stop.
        assert any("Alpha:\nok alpha" in f for f in _sent(consumer))
        await consumer.receive(json.dumps({"type": "cancel_turn", "turn_id": turn_id}))
        await asyncio.wait_for(job, timeout=10)

    joined = "\n".join(_sent(consumer))
    # Nothing the stop should have discarded is presented as the answer.
    assert "Interrupted." in joined
    assert "slow answer that must not be shown" not in joined
    # The already-streamed leg is not left standing as a finished answer: the
    # cancel frame replaces the bubble, and no assistant row is persisted.
    last_replacement = [
        f for f in _sent(consumer) if 'hx-swap-oob="true"' in f
    ][-1]
    assert "ok alpha" not in last_replacement
    assert not any(row.get("role") == "assistant" for row in consumer.messages)


async def test_consumer_cancels_one_leg_and_streams_the_other_two(monkeypatch):
    """Cancelling a single leg leaves the survivors' blocks and no block for it."""
    from swarm.core.team_roster_executor import FanOutCancel

    slow_started = asyncio.Event()

    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        if blueprint_id == "doomed":
            slow_started.set()
            await asyncio.sleep(30)
            return "doomed answer"
        await asyncio.sleep(0.02)
        return f"ok {blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha", name="Alpha"),
                _member("doomed", "blueprint:doomed", name="Doomed"),
                _member("bravo", "blueprint:bravo", name="Bravo"),
            ]
        ),
    )
    consumer = _consumer()
    turn_id = ""
    with patch("swarm.demo.is_demo_mode", lambda: False), patch(
        "swarm.consumers.render_to_string", return_value="<div></div>"
    ):
        job = asyncio.create_task(
            consumer.receive(
                json.dumps(
                    {"message": "go", "params": {"team": "t1", "target": "all"}}
                )
            )
        )
        await asyncio.wait_for(slow_started.wait(), timeout=5)
        handles = consumer._fan_out_handles()
        assert handles, "no fan-out handle was registered"
        for handle in handles.values():
            assert isinstance(handle, FanOutCancel)
            assert handle.cancel("doomed") is True
        for _ in range(100):
            await asyncio.sleep(0.02)
            frames = _json_frames(consumer)
            turn_id = next(
                (f["turn_id"] for f in frames if f.get("type") == "turn_started"), ""
            )
            if turn_id:
                break
        await asyncio.wait_for(job, timeout=10)

    streamed = "".join(f for f in _sent(consumer) if "hx-swap-oob" in f)
    assert "Alpha:\nok alpha" in streamed
    assert "Bravo:\nok bravo" in streamed
    assert "Doomed" not in streamed
    assert "doomed answer" not in streamed


async def test_consumer_that_unmounts_mid_fanout_still_records_the_full_run(
    monkeypatch,
):
    """The client vanishing mid-stream costs the display, not the answer.

    The SPA leaving the page while legs are in flight is ``send`` raising on the
    streaming appends. Every leg must still run to completion and the turn must
    record exactly one assistant row holding every answer: a sink that raised
    fatally would abort the roster and drop inference the user already paid for,
    and the alternative failure — recording the legs that made it — is a
    transcript with a hole in it presented as a complete turn.
    """
    streamed_failures: list[str] = []
    state = {"failed": False}

    async def flaky_send(*, text_data=None, **_kwargs):
        if isinstance(text_data, str) and "beforeend:#message-response-" in text_data:
            # Only the first streamed leg fails: the client went away and the
            # turn outlived it.
            if not state["failed"]:
                state["failed"] = True
                streamed_failures.append(text_data)
                raise RuntimeError("socket is gone")
        return None

    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        await asyncio.sleep(0.01)
        return f"ok {blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha", name="Alpha"),
                _member("bravo", "blueprint:bravo", name="Bravo"),
            ]
        ),
    )
    consumer = _consumer()
    consumer.send = AsyncMock(side_effect=flaky_send)
    with patch("swarm.demo.is_demo_mode", lambda: False), patch(
        "swarm.consumers.render_to_string", return_value="<div></div>"
    ):
        await asyncio.wait_for(
            consumer.receive(
                json.dumps(
                    {"message": "go", "params": {"team": "t1", "target": "all"}}
                )
            ),
            timeout=10,
        )

    assert len(streamed_failures) == 1, streamed_failures
    assistants = [row for row in consumer.messages if row.get("role") == "assistant"]
    assert len(assistants) == 1, consumer.messages
    # Both answers, not only the one whose frame made it onto the socket.
    assert assistants[0]["content"] == "Alpha:\nok alpha\n\nBravo:\nok bravo"


async def test_a_fully_dead_socket_records_no_partial_assistant_row(monkeypatch):
    """A socket that never accepts a frame records nothing, partial or whole.

    Pinned so streaming cannot quietly introduce a half-written row: if the
    final replacement cannot be delivered the turn has no answer to stand
    behind, and an assistant row recording only the legs that managed to reach
    a listener would read as a complete turn that finished early.
    """

    async def run_member(blueprint_id, prompt, *, brief=None, **_kwargs):
        del prompt, brief
        await asyncio.sleep(0.01)
        return f"ok {blueprint_id}"

    monkeypatch.setattr(ex, "_run_blueprint_member", run_member)
    _patch_roster(
        monkeypatch,
        _roster(
            [
                _member("alpha", "blueprint:alpha", name="Alpha"),
                _member("bravo", "blueprint:bravo", name="Bravo"),
            ]
        ),
    )
    consumer = _consumer()
    consumer.send = AsyncMock(side_effect=RuntimeError("socket is gone"))
    with patch("swarm.demo.is_demo_mode", lambda: False), patch(
        "swarm.consumers.render_to_string", return_value="<div></div>"
    ):
        with pytest.raises(Exception):
            await asyncio.wait_for(
                consumer.receive(
                    json.dumps(
                        {"message": "go", "params": {"team": "t1", "target": "all"}}
                    )
                ),
                timeout=10,
            )

    assert not any(row.get("role") == "assistant" for row in consumer.messages)


def _now() -> float:
    import time

    return time.monotonic()


# --------------------------------------------------------------------------
# the shared block renderer is the single source of both paths
# --------------------------------------------------------------------------


def test_streamed_and_aggregated_blocks_are_the_same_bytes():
    """One renderer, two orderings — so the two paths cannot drift apart.

    Structural rather than textual: this exercises the real renderer both paths
    call, with the outcomes a fan-out actually produces.
    """
    outcomes = [
        MemberResult(member_id="a", label="A", kind="blueprint", ok=True, text="one", status="done"),
        MemberResult(member_id="b", label="B", kind="cli", ok=False, error="boom", status="error"),
        MemberResult(member_id="c", label="C", kind="remote", ok=False, error="cancelled", status="cancelled"),
        MemberResult(member_id="d", label="D", kind="blueprint", ok=False, error="", status="error"),
    ]
    roster = {"id": "t", "chief_of_staff_id": "a", "members": []}

    assert ex._aggregate(roster, outcomes) == "A (Chief of Staff):\none\n\nB: [failed: boom]"
    # Same blocks, in the order the legs settled rather than roster order.
    streamed = [
        ex._leg_block(outcomes[1]),
        ex._leg_block(outcomes[0], chief=True),
    ]
    assert "\n\n".join(streamed) == "B: [failed: boom]\n\nA (Chief of Staff):\none"
    # A cancelled leg and a leg with neither reply nor error contribute nothing.
    assert ex._leg_block(outcomes[2]) == ""
    assert ex._leg_block(outcomes[3]) == ""


async def test_sink_receives_the_member_result_so_attribution_needs_no_parsing():
    """The sink gets the ``MemberResult``, not just a string to re-parse.

    A caller that only received text would have to recover the member id out of
    the block's own label line, which is exactly the parsing this change exists
    to avoid.
    """
    from swarm.core.team_roster_executor import _emit_leg_text

    result = MemberResult(
        member_id="a", label="A", kind="blueprint", ok=True, text="x", status="done"
    )
    seen: list[object] = []
    blocks: list[str] = []

    async def sink(fragment, res):
        seen.append(res)

    await _emit_leg_text(result, blocks=blocks, on_leg_text=sink)

    assert seen == [result]
    assert blocks == ["A:\nx"]


@pytest.mark.parametrize(
    "status,ok,error,expected",
    [
        ("done", True, None, "A:\ntext"),
        ("error", False, "kaboom", "A: [failed: kaboom]"),
        ("cancelled", False, "cancelled", ""),
    ],
)
def test_block_renderer_covers_every_terminal_outcome(status, ok, error, expected):
    result = MemberResult(
        member_id="a",
        label="A",
        kind="blueprint",
        ok=ok,
        text="text" if ok else "",
        error=error,
        status=status,
    )
    assert ex._leg_block(result) == expected
"""Managed API question wire identity and lifecycle; no provider requests."""
import asyncio
from types import SimpleNamespace
import pytest
from swarm.consumers import DjangoChatConsumer
from swarm.core.ask_user import demo_profile_question

def consumer():
    c=DjangoChatConsumer()
    c.user=SimpleNamespace(pk=1,is_authenticated=True)
    c.active_agent="api_agent"
    c._pending_question_answers={}
    c.frames=[]
    async def record(event):
        c.frames.append(event)
    c.emit_tool_event=record
    return c

async def wait_open(c, n=1):
    for _ in range(50):
        opens=[frame for frame in c.frames if frame["type"]=="user_question"]
        if len(opens)>=n:
            return opens
        await asyncio.sleep(0)
    raise AssertionError("no question opened")

@pytest.mark.asyncio
async def test_concurrent_same_local_id_cancel_answer_and_cross_owner():
    c=consumer(); another=consumer()
    question=demo_profile_question()
    a=asyncio.create_task(c.elicit_user_question(question, managed=True))
    b=asyncio.create_task(c.elicit_user_question(question, managed=True))
    opened=await wait_open(c,2)
    other=asyncio.create_task(another.elicit_user_question(question, managed=True))
    foreign=(await wait_open(another))[0]
    id1,id2=[event["id"] for event in opened]
    assert len({id1,id2,foreign["id"]})==3
    assert all(event["managed"] is True for event in opened)
    await another.resolve_question_answer({"id":id1,"answer":"wrong owner"})
    await c.resolve_question_answer({"id":id1,"answer":" "})
    await c.resolve_question_answer({"id":id1,"answer":{"not":"a string"}})
    assert not a.done() and not b.done() and not other.done()
    await c.resolve_question_answer({"id":id1,"answer":"staging"})
    assert await a=="staging"
    await c.resolve_question_answer({"id":id1,"answer":"duplicate"})
    assert not b.done()
    await c.resolve_question_answer({"id":id2}, cancel=True)
    assert "cancelled" in await b
    closed=[(f["id"],f["state"]) for f in c.frames if f["type"]=="question_settled"]
    assert closed==[(id1,"answered"),(id2,"cancelled")]
    assert not c._pending_question_answers and not other.done()
    await another.resolve_question_answer({"id":foreign["id"],"answer":"canary"})
    assert await other=="canary"

@pytest.mark.asyncio
async def test_timeout_and_task_cancel_emit_terminal_only_for_exact_managed_question(monkeypatch):
    from swarm.core import ask_user as ask
    c=consumer()
    monkeypatch.setattr(ask,"TIMEOUT_SEC",.005)
    result=await c.elicit_user_question(demo_profile_question(),managed=True)
    assert "timed out" in result
    [opened,settled]=c.frames
    assert opened["id"]==settled["id"] and settled["state"]=="timed_out"
    monkeypatch.setattr(ask,"TIMEOUT_SEC",5)
    task=asyncio.create_task(c.elicit_user_question(demo_profile_question(),managed=True))
    second=(await wait_open(c,2))[1]
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert c.frames[-1]["state"]=="cancelled" and c.frames[-1]["id"]==second["id"]
    assert not c._pending_question_answers

@pytest.mark.asyncio
async def test_remote_legacy_question_cannot_be_cancelled_with_api_control():
    c=consumer()
    task=asyncio.create_task(c.elicit_user_question(demo_profile_question()))
    [opened]=await wait_open(c)
    assert not opened.get("managed")
    await c.resolve_question_answer({"id":opened["id"]},cancel=True)
    assert not task.done()
    await c.resolve_question_answer({"id":opened["id"],"answer":"canary"})
    assert await task=="canary"
    assert not any(frame["type"]=="question_settled" for frame in c.frames)

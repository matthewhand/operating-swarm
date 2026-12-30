"""A task harness's leg records a correlated receipt, and never a fake answer.

A ``remote:`` leg used to have exactly one success shape: words came back, and
those words were the member's answer. A **task** harness (Paperclip today)
answers with an acceptance receipt instead, and that receipt is a dict full of
strings — a task id, a status word, the reference naming the command that
re-reads it. The reply-text extraction walked the payload for the first string
it could find, so on a receipt-only payload it returned the task id, and the
transcript showed a bare identifier under the worker's name as though the
upstream board had answered the operator.

That is the failure these tests hold shut, and the fix is deliberately at the
owner rather than at the call site: a payload that declares itself a receipt
yields no reply text at all, whatever strings it holds. The receipt travels
beside the transcript line as the canonical ``external_task`` projection, so the
leg says something truthful *and* the recorded turn keeps the correlated
upstream identity.

Each test states both halves — the refusal and the thing that must still work —
because a negative assertion alone ("no reply text") is true on the pre-fix
tree for the wrong reason whenever the payload was never a receipt, and would
keep passing if the extraction were simply deleted.

Assertions are on returned values, stored state and parsed structure. None is
on source text.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model

from swarm.core import team_roster_executor as ex
from swarm.core.chat_db import extra_from_turn, turn_from_row
from swarm.core.external_task import EXTERNAL_TASK_KEY
from swarm.core.team_roster_executor import MemberResult, RosterRun
from swarm.core.thread_load import public_message

CID = "task-harness-receipt"

# The shape Paperclip's ``send`` really returns: every string in it is
# bookkeeping, and not one of them is an answer.
RECEIPT_DATA = {
    "text": "",
    "response": "",
    "task_id": "37f9a1c2-0000-4000-8000-000000000001",
    "task_ref": "paperclip:issue:37f9a1c2-0000-4000-8000-000000000001",
    "task_identifier": "OSI-4",
    "issue_number": 4,
    "task_status": "backlog",
    "task_terminal": False,
    "assignee_agent_id": "",
    "company_id": "c-1",
    "source": "paperclip",
    "awaiting_input": False,
    "receipt_only": True,
    "next_op": "task paperclip:issue:37f9a1c2-0000-4000-8000-000000000001",
    "idempotency_key": "swarm:0123456789abcdef0123456789abcdef0123456789ab",
    "task_created": True,
    "replayed": False,
    "deduplication_reason": "",
}

RECEIPT_DETAIL = (
    "Paperclip accepted task 37f9a1c2-0000-4000-8000-000000000001 "
    "(status=backlog, no assignee). This is an acceptance receipt, not a "
    "completed task: Paperclip executes its own work. Read status/result with "
    "--op task paperclip:issue:37f9a1c2-0000-4000-8000-000000000001."
)


class _Result:
    """Stand-in for :class:`~swarm.core.remotes.OperateResult`."""

    def __init__(self, data, detail="", ok=True):
        self.ok = ok
        self.data = data
        self.detail = detail


@pytest.fixture
def user(db):
    return get_user_model().objects.create_user(username="task-harness-op", password="pw")


@pytest.fixture(autouse=True)
def _isolate_chat_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))


def _consumer(user, monkeypatch, *, agent="demo-sdlc-pipeline"):
    from swarm.consumers import DjangoChatConsumer

    consumer = DjangoChatConsumer()
    consumer.scope = {"user": user, "url_route": {"kwargs": {"conversation_id": CID}}}
    consumer.user = user
    consumer.conversation_id = CID
    consumer.messages = []
    consumer.ui_events = []
    consumer.default_blueprint = agent
    consumer.active_agent = agent
    sent: list[str] = []

    async def _send(text_data=None, **_kwargs):
        sent.append(text_data or "")

    monkeypatch.setattr(consumer, "send", _send)
    monkeypatch.setattr(
        "swarm.chat.stubs_mixin.R._oob_append_html",
        lambda div, text: f'<div hx-swap-oob="beforeend:#{div}">{text}</div>',
    )
    return consumer, sent


# --- 1. a receipt is not an answer -----------------------------------------


def test_a_receipt_only_payload_yields_no_reply_text():
    """The original failure: the extraction promoted bookkeeping to an answer.

    Every candidate string is named, so a fix that only dodged one of them is
    still caught: the id, the human identifier, the status, and the id inside
    the command that re-reads the task all read as plausible "replies" to a
    recursive scan.
    """
    assert ex._remote_reply_text(_Result(RECEIPT_DATA, RECEIPT_DETAIL)) == ""
    for leaked in (
        RECEIPT_DATA["task_id"],
        RECEIPT_DATA["task_identifier"],
        RECEIPT_DATA["task_status"],
        RECEIPT_DATA["next_op"],
        "issue:37f9a1c2-0000-4000-8000-000000000001",
    ):
        assert leaked not in ex._remote_reply_text(
            _Result(RECEIPT_DATA, RECEIPT_DETAIL)
        ), f"{leaked!r} was read as the remote's answer"


def test_a_chat_shaped_payload_still_yields_its_reply():
    """The refusal is scoped to receipts, not a blanket loss of reply text."""
    assert ex._remote_reply_text(_Result({"text": "reply"})) == "reply"
    assert ex._remote_reply_text(_Result({"response": "resp"})) == "resp"
    assert ex._remote_reply_text(_Result({"job": {"message": "nested"}})) == "nested"
    assert ex._remote_reply_text(_Result("plain")) == "plain"
    assert ex._remote_reply_text(_Result({}, detail="Hermes reply")) == ""


def test_a_real_reply_wins_over_the_receipt_fallback():
    """A remote that returns words *and* a receipt keeps its words.

    The receipt is metadata about the submission; when upstream actually
    answered, the answer is the answer and the recursive scan must not be
    disabled for that payload.
    """
    payload = dict(RECEIPT_DATA, text="the worker's own words")
    assert ex._remote_reply_text(_Result(payload, RECEIPT_DETAIL)) == "the worker's own words"


# --- 2. the leg carries the receipt beside its transcript line ---------------


async def test_a_task_leg_returns_the_receipt_and_upstreams_own_line(monkeypatch):
    from swarm.core import remotes

    monkeypatch.setattr(
        remotes, "operate", lambda *_a, **_k: _Result(dict(RECEIPT_DATA), RECEIPT_DETAIL)
    )
    outcome = await ex._run_remote_member("paperclip", "do the thing")
    # Upstream's own wording, verbatim: it already names the reference and
    # states that acceptance is not completion.
    assert outcome.text == RECEIPT_DETAIL
    receipt = outcome.external_task
    assert receipt is not None
    assert receipt["task_ref"] == RECEIPT_DATA["task_ref"]
    assert receipt["task_created"] is True and receipt["replayed"] is False
    assert receipt["state"] == "submitted"


async def test_a_replay_is_reported_as_a_replay_not_a_second_task(monkeypatch):
    from swarm.core import remotes

    replayed = dict(RECEIPT_DATA, task_created=False, replayed=True, deduplication_reason="idempotency_key")
    monkeypatch.setattr(remotes, "operate", lambda *_a, **_k: _Result(replayed, RECEIPT_DETAIL))
    receipt = (await ex._run_remote_member("paperclip", "do the thing")).external_task
    assert receipt is not None
    assert receipt["replayed"] is True and receipt["task_created"] is False
    assert receipt["deduplication_reason"] == "idempotency_key"


async def test_a_chat_remote_still_returns_text_and_no_receipt(monkeypatch):
    from swarm.core import remotes

    monkeypatch.setattr(remotes, "operate", lambda *_a, **_k: _Result({"text": "hi"}, "hi"))
    outcome = await ex._run_remote_member("hermes", "hello")
    assert outcome.text == "hi"
    assert outcome.external_task is None


async def test_a_failed_send_still_raises_and_records_nothing(monkeypatch):
    from swarm.core import remotes

    monkeypatch.setattr(
        remotes,
        "operate",
        lambda *_a, **_k: _Result({}, "Paperclip rejected the submission.", ok=False),
    )
    with pytest.raises(RuntimeError, match="rejected"):
        await ex._run_remote_member("paperclip", "do the thing")


def test_an_unrelated_remote_that_names_no_task_has_no_receipt():
    run = RosterRun(
        roster_id="r",
        target="all",
        results=[MemberResult(member_id="h", label="H", kind="remote", ok=True, text="hi", status="done")],
    )
    assert run.external_task is None


def test_two_task_legs_record_no_single_receipt():
    """Ambiguity is reported as absence, not as whichever task finished last."""
    receipts = [
        {"task_ref": f"paperclip:issue:{n}", "source": "paperclip", "task_status": "backlog"}
        for n in ("a", "b")
    ]
    run = RosterRun(
        roster_id="r",
        target="all",
        results=[
            MemberResult(
                member_id=f"m{n}",
                label=f"M{n}",
                kind="remote",
                ok=True,
                text="submitted",
                status="done",
                external_task=receipt,
            )
            for n, receipt in zip(("0", "1"), receipts, strict=True)
        ],
    )
    assert run.external_task is None


@pytest.mark.parametrize(
    ("status", "ok", "error"),
    [("cancelled", False, None), ("error", False, "remote send failed")],
)
def test_a_stopped_or_failed_leg_drops_its_receipt_with_its_answer(status, ok, error):
    """Cancel is cooperative and its answer is discarded, so its receipt is too.

    A receipt kept on a discarded leg would be a durable record of a submission
    the transcript deliberately does not show — the one place where the stored
    fact and the visible one would disagree.
    """
    kept = MemberResult(
        member_id="paperclip",
        label="Paperclip",
        kind="remote",
        ok=True,
        text="accepted",
        status="done",
        external_task={"task_ref": "paperclip:issue:kept", "source": "paperclip"},
    )
    dropped = MemberResult(
        member_id="opencode",
        label="OpenCode",
        kind="remote",
        ok=ok,
        text="",
        error=error,
        status=status,
        external_task={"task_ref": "paperclip:issue:dropped", "source": "paperclip"},
    )
    run = RosterRun(
        roster_id="r", target="all", results=[kept, dropped], combined="Paperclip:\naccepted"
    )
    if status == "cancelled":
        assert ex._leg_block(dropped) == ""
    else:
        assert "failed" in ex._leg_block(dropped)
    assert run.external_task == ex.external_task_receipt(
        {"task_ref": "paperclip:issue:kept", "source": "paperclip"}
    )


# --- 3. the recorded turn keeps the correlated identity ---------------------


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_the_recorded_turn_carries_the_receipt_to_django_and_the_client(
    user, monkeypatch
):
    """One row, one fact: the transcript, the database row and the client
    projection all carry the same correlated reference.

    The browser is the reason this is asserted end to end. ``public_message`` is
    a fixed-key whitelist, so a receipt that reached Django and then failed the
    client projection would leave the operator reading a transcript line that
    names a task the page cannot resolve.
    """
    from swarm.models import ChatMessage

    consumer, _sent = _consumer(user, monkeypatch)
    receipt = {
        "source": "paperclip",
        "task_ref": RECEIPT_DATA["task_ref"],
        "task_id": RECEIPT_DATA["task_id"],
        "task_identifier": RECEIPT_DATA["task_identifier"],
        "task_status": RECEIPT_DATA["task_status"],
        "task_created": True,
        "replayed": False,
        "idempotency_key": RECEIPT_DATA["idempotency_key"],
    }
    run = RosterRun(
        roster_id="demo-sdlc-pipeline",
        target="all",
        results=[
            MemberResult(
                member_id="paperclip",
                label="Paperclip",
                kind="remote",
                ok=True,
                text=RECEIPT_DETAIL,
                status="done",
                external_task=receipt,
            )
        ],
        batch_id="submission-only",
        combined=f"Paperclip:\n{RECEIPT_DETAIL}",
    )
    await consumer.respond_with_roster_run(
        {"team": "demo-sdlc-pipeline"}, "go", "message-response-1", run
    )

    assistants = [t for t in consumer.messages if t.get("role") == "assistant"]
    assert len(assistants) == 1
    # A submission receipt alone cannot establish an external worker's outcome.
    assert "team_run" not in assistants[0]
    stored = assistants[0][EXTERNAL_TASK_KEY]
    assert stored["task_ref"] == RECEIPT_DATA["task_ref"]

    # the same reference, in the same write that stored the text
    [row] = list(
        ChatMessage.objects.filter(
            conversation__conversation_id=CID, sender="assistant"
        ).order_by("timestamp", "id")
    )
    assert row.extra[EXTERNAL_TASK_KEY]["task_ref"] == RECEIPT_DATA["task_ref"]
    assert row.content == f"Paperclip:\n{RECEIPT_DETAIL}"

    # ... and it survives the reload, all the way to the client projection
    restored = turn_from_row(row)
    assert restored[EXTERNAL_TASK_KEY]["idempotency_key"] == RECEIPT_DATA["idempotency_key"]
    assert public_message(restored)[EXTERNAL_TASK_KEY]["task_ref"] == RECEIPT_DATA["task_ref"]
    # the receipt is metadata, never content: it adds no assistant words
    assert public_message(restored)["content"] == f"Paperclip:\n{RECEIPT_DETAIL}"


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_a_run_with_no_task_receipt_stores_no_receipt_key(user, monkeypatch):
    """The contrast half: the ordinary roster run is unchanged."""
    consumer, _sent = _consumer(user, monkeypatch)
    run = RosterRun(
        roster_id="demo-sdlc-pipeline",
        target="all",
        results=[
            MemberResult(member_id="ba", label="BA", kind="blueprint", ok=True, text="brief", status="done")
        ],
        combined="BA:\nbrief",
    )
    await consumer.respond_with_roster_run(
        {"team": "demo-sdlc-pipeline"}, "go", "message-response-1", run
    )
    assistants = [t for t in consumer.messages if t.get("role") == "assistant"]
    assert len(assistants) == 1
    assert EXTERNAL_TASK_KEY not in assistants[0]
    assert EXTERNAL_TASK_KEY not in extra_from_turn(assistants[0])

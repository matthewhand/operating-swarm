"""The producer of a transcript row is recorded, carried, and never invented.

Every assistant row used to be structurally single-identity: it carried a role
and a body, and which seat had produced it was reconstructed at render time from
whatever seat the page happened to have open. Two rows from two seats were
indistinguishable, and a row from a seat the operator had navigated away from
was relabelled with the new one.

This fixes the **record**. Three properties matter, and the third is the one
that is easy to ship wrong:

1. **Recorded.** The producer is a column on ``ChatMessage``, written from the
   turn, read back onto it, and projected by the derived JSON cache and the
   HTTP/WS projection -- the hops every key in this repo has to clear.
2. **Producer, not presenter.** ``produced_by`` answers "which seat's turn wrote
   this text". It is deliberately *not* defaulted to the socket's seat, because
   on a seat graph the answering seat and the seat the operator opened are
   different identities, and conflating them is the defect.
3. **Silence when unresolvable.** A row whose producer the runtime could not
   name stores an empty column and projects **no key at all**. Not ``""``, not
   the seat from the socket.

Design of these tests, which is also the reason they are shaped the way they
are: **every test asserts both a resolved and an unresolved case.** A negative
assertion on its own ("no key is projected") is true on the pre-fix tree for the
wrong reason -- there was no key anywhere -- so it proves nothing and, worse,
ships silently. Pairing it with a positive assertion in the same test means the
test cannot pass until the mechanism exists *and* declines to invent a value.
That is why the unresolved cases below are not standalone.

Assertions are on stored state and parsed structure. None is on source text.

``speaker_attribution`` is imported inside the tests that need its refusal
rules, never at module scope: the pre-fix tree has no such module, and a
module-scope import would make the whole file fail to *collect* rather than
letting each test report its own failure.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model

from swarm.core.chat_db import extra_from_turn, turn_from_row
from swarm.core.chat_repository import (
    append_message,
    insert_turns,
    replace_thread,
    sync_transcript,
)
from swarm.core.chat_store import _normalize_messages
from swarm.core.thread_load import public_message
from swarm.models import ChatConversation, ChatMessage

SEAT = "reviewer"
GRAPH_SEAT = "sdlc_handoff"
ANSWERING_NODE = "tester"
CID = "producer-1980"


@pytest.fixture
def user(db):
    return get_user_model().objects.create_user(username="producer-op", password="pw")


@pytest.fixture(autouse=True)
def _isolate_chat_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))


def _rows(cid: str = CID) -> list[ChatMessage]:
    return list(
        ChatMessage.objects.filter(conversation__conversation_id=cid).order_by(
            "timestamp", "id"
        )
    )


def _ts(n: int) -> str:
    return f"2026-01-01T00:00:{n:02d}Z"


class _AnswersAs:
    """A blueprint stand-in whose turn names the seat that produced it."""

    def __init__(self, meta: dict | None) -> None:
        self.capabilities: dict = {}
        self._meta = meta or {}

    def set_params(self, params):
        self._params = dict(params or {})

    async def run(self, messages, **_kwargs):
        chunk = {"messages": [{"role": "assistant", "content": "the answer"}], "final": True}
        if self._meta:
            chunk["meta"] = self._meta
        yield chunk


def _consumer(user, monkeypatch, *, agent: str = SEAT, frames: list[str] | None = None):
    from swarm.consumers import DjangoChatConsumer

    consumer = DjangoChatConsumer()
    consumer.scope = {"user": user, "url_route": {"kwargs": {"conversation_id": CID}}}
    consumer.user = user
    consumer.conversation_id = CID
    consumer.messages = []
    consumer.ui_events = []
    consumer.default_blueprint = agent
    consumer.active_agent = agent

    sent: list[str] = frames if frames is not None else []

    async def _send(text_data=None, **_kwargs):
        sent.append(text_data or "")

    monkeypatch.setattr(consumer, "send", _send)
    return consumer, sent


def _blueprint(monkeypatch, meta: dict | None):
    async def _instance(*_args, **_kwargs):
        return _AnswersAs(meta)

    monkeypatch.setattr(
        "swarm.views.utils.get_blueprint_instance", _instance, raising=False
    )


def _named_seat_meta(node: str) -> dict:
    from swarm.core.speaker_attribution import meta_producer_patch

    return {"backends": ["sdlc_handoff", node], **meta_producer_patch(node)}


# --- 1. recorded, and projected on every hop -------------------------------


@pytest.mark.django_db
def test_a_named_producer_reaches_the_column_and_every_projection(user):
    """Django column -> turn dict -> HTTP/WS payload, plus the JSON cache."""
    append_message(
        user,
        SEAT,
        CID,
        {"role": "assistant", "content": "answered", "ts": _ts(1), "produced_by": ANSWERING_NODE},
    )

    row = _rows()[0]
    assert row.produced_by == ANSWERING_NODE

    reloaded = turn_from_row(row)
    assert reloaded["produced_by"] == ANSWERING_NODE, "the reload lost the producer"
    assert public_message(reloaded)["produced_by"] == ANSWERING_NODE, (
        "the HTTP/WS projection dropped the producer, so a reloaded transcript "
        "would lose the attribution a live one has"
    )
    assert _normalize_messages([reloaded])[0]["produced_by"] == ANSWERING_NODE, (
        "the derived cache dropped the producer"
    )


@pytest.mark.django_db
def test_a_projected_pair_agrees_and_an_unresolved_one_projects_no_key(user):
    """The silence half of property 3, paired so it cannot pass vacuously.

    Without the resolved half this test is true on the pre-fix tree for the
    wrong reason: there was no key anywhere to project.
    """
    append_message(
        user,
        SEAT,
        CID,
        {"role": "assistant", "content": "named", "ts": _ts(1), "produced_by": ANSWERING_NODE},
    )
    append_message(user, SEAT, CID, {"role": "assistant", "content": "anon", "ts": _ts(2)})

    named, anon = turn_from_row(_rows()[0]), turn_from_row(_rows()[1])

    # Resolved: the key is present and carries the name.
    assert public_message(named).get("produced_by") == ANSWERING_NODE
    assert _normalize_messages([named])[0].get("produced_by") == ANSWERING_NODE

    # Unresolved: absent, never blank. A blank is what a reader resolves by
    # substituting the seat it already has open.
    assert "produced_by" not in anon, "an unresolved producer must project no key"
    assert "produced_by" not in public_message(anon), (
        "the HTTP/WS projection must omit an unresolved producer, not blank it"
    )
    assert "produced_by" not in _normalize_messages([anon])[0], (
        "the derived cache must omit an unresolved producer, not blank it"
    )


@pytest.mark.django_db
def test_sync_transcript_fills_a_blank_producer_and_never_erases_a_known_one(user):
    append_message(user, SEAT, CID, {"role": "user", "content": "q", "ts": _ts(0)})
    append_message(
        user,
        SEAT,
        CID,
        {"role": "assistant", "content": "a", "ts": _ts(1), "produced_by": "engineer"},
    )
    append_message(user, SEAT, CID, {"role": "assistant", "content": "legacy", "ts": _ts(2)})

    # A later writer that DOES know repairs the row written before attribution
    # existed -- and cannot re-attribute the row that already has one.
    sync_transcript(
        user,
        CID,
        [
            {"role": "user", "content": "q", "ts": _ts(0)},
            {"role": "assistant", "content": "a", "ts": _ts(1), "produced_by": "tester"},
            {"role": "assistant", "content": "legacy", "ts": _ts(2), "produced_by": "skeptic"},
        ],
        agent_id=SEAT,
    )
    rows = _rows()
    assert rows[1].produced_by == "engineer", (
        "a stale writer holding a shorter snapshot overwrote provenance; a "
        "content edit must not be able to re-attribute a historical row"
    )
    assert rows[2].produced_by == "skeptic", (
        "a row whose producer was unknown had one learned later and lost it"
    )


@pytest.mark.django_db
def test_the_hop_and_append_write_paths_carry_the_producer(user):
    replace_thread(
        user,
        CID,
        [{"role": "assistant", "content": "hop", "ts": _ts(0), "produced_by": "ba"}],
        agent_id=SEAT,
    )
    assert _rows()[0].produced_by == "ba", "the hop/compact write path dropped the producer"

    chat = ChatConversation.objects.get(conversation_id=CID)
    insert_turns(
        chat,
        [{"role": "assistant", "content": "more", "ts": _ts(1), "produced_by": "tester"}],
    )
    assert _rows()[1].produced_by == "tester", "insert_turns dropped the producer"


@pytest.mark.django_db
def test_the_producer_is_recorded_on_its_column_and_not_mirrored_into_extra(user):
    """One fact, one home. A column *and* an ``extra`` key give a row two
    producers with no defined one when they disagree."""
    append_message(
        user,
        SEAT,
        CID,
        {"role": "assistant", "content": "a", "ts": _ts(1), "produced_by": "engineer"},
    )
    row = _rows()[0]
    assert row.produced_by == "engineer"
    assert "produced_by" not in row.extra, (
        "produced_by is a column; mirroring it into extra gives the row two "
        "producers and no rule for which wins"
    )
    assert "produced_by" not in extra_from_turn(
        {"role": "assistant", "content": "a", "ts": _ts(1), "produced_by": "engineer"}
    )


# --- 2. the unit refuses to guess, proven through the public write surface ---


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("engineer", "engineer"),
        ("  engineer  ", "engineer"),
        ("", ""),
        ("   ", ""),
        (None, ""),
        (0, ""),
        (1, ""),
        (True, ""),
        ([], ""),
        ({}, ""),
        ("x" * 400, "x" * 255),
    ],
)
def test_only_a_named_string_becomes_a_producer(user, value, expected):
    """A non-string is not an identity, and ``str()`` is not how you get one.

    Coercing ``None`` would store the string ``"None"`` and the row would claim
    an agent called None forever. Over-long ids are bounded rather than
    rejected: the value is visibly truncated instead of failing the write.
    """
    append_message(
        user,
        SEAT,
        CID,
        {"role": "assistant", "content": f"c{expected[:12]}", "ts": _ts(1), "produced_by": value},
    )
    stored = _rows()[0].produced_by
    assert stored == expected
    assert isinstance(stored, str)

    # Paired in the same test so no parametrised case is vacuously true on a tree
    # with no attribution at all: on every value, a name the runtime *did* give
    # is recorded. Without this the rejection cases would pass on a build that
    # simply never stored anything, which is how a normalizer that accepts
    # everything would ship green.
    append_message(
        user,
        SEAT,
        CID,
        {"role": "assistant", "content": "control", "ts": _ts(2), "produced_by": "engineer"},
    )
    assert _rows()[1].produced_by == "engineer", (
        "a named producer was not stored, so this case proves nothing about "
        "the value it was rejecting"
    )


# --- 3. a seat graph names the node that answered, not the seat opened ------


@pytest.mark.django_db
async def test_seat_graph_records_the_responding_node_not_the_seat_the_operator_opened(monkeypatch):
    """The producer/presenter distinction, on the one seat that can show it.

    The operator opened ``sdlc_handoff``; the ``tester`` node answered. Reading
    the producer off the socket would have said ``sdlc_handoff`` and been wrong
    for every non-entry node.
    """
    from swarm.blueprints.sdlc_handoff.blueprint_sdlc_handoff import SdlcHandoffBlueprint

    async def fake_graph(messages):
        """The seam that exists since the seat runs its handoff graph.

        ``_chat_llm`` was removed when the raw provider call became
        ``Runner.run``: there is no transport to patch on this seat any more, and
        a test that patches a method which is not there asserts nothing about the
        code it means to cover. Patching ``_run_graph`` keeps the consumer, the
        row write, the frame and the producer projection all live.
        """
        return "the verdict", ANSWERING_NODE

    bp = SdlcHandoffBlueprint()
    bp.set_params({"seat": ANSWERING_NODE})
    monkeypatch.setattr(bp, "_run_graph", fake_graph)

    chunks = [chunk async for chunk in bp.run([{"role": "user", "content": "go"}])]
    final = chunks[-1]

    assert final["messages"][0]["content"] == "the verdict"
    assert final["meta"]["produced_by"] == ANSWERING_NODE, (
        "the seat that answered did not claim the row it produced"
    )
    assert final["meta"]["produced_by"] != GRAPH_SEAT, (
        "the producer came from the socket's seat rather than the answering node"
    )
    # The CLI fingerprint the meta already carried is untouched.
    assert "sdlc_handoff" in final["meta"]["backends"]


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("garbage", ["   ", None, 17, ["engineer"]])
async def test_a_chunk_meta_that_names_no_agent_falls_back_to_the_seat_that_ran(
    user, monkeypatch, garbage
):
    """Garbage in the ``meta`` must never reach the column as an identity.

    ``respond_with_blueprint`` ran ``SEAT``'s turn, so ``SEAT`` produced the text
    when the meta names nobody -- that is a fact about the run, not a guess. What
    must not happen is the garbage being coerced (``str(17) == "17"``,
    ``str(["engineer"]) == "['engineer']"``) and stored as an agent that does not
    exist.
    """
    consumer, _ = _consumer(user, monkeypatch)
    _blueprint(monkeypatch, {"backends": ["x"], "produced_by": garbage})

    await consumer.respond_with_blueprint(SEAT, "message-response-1", params={})

    turn = next(t for t in consumer.messages if t.get("role") == "assistant")
    assert turn.get("produced_by") == SEAT, (
        f"chunk meta producer {garbage!r} became the stored identity instead of "
        "the seat that actually ran the turn"
    )
    assert _rows()[0].produced_by == SEAT


# --- 4. #1902 stays open: same producer, two rows, no collapse -------------


@pytest.mark.django_db
def test_two_rows_from_the_same_producer_stay_two_addressable_rows(user):
    """#1902 must stay implementable on top of this.

    Distinguishing a second chat session with the *same* agent is done by an
    avatar plus a ``#`` overlay on the secondary instance. That only works if two
    rows sharing one producer remain two addressable rows -- so the producer
    cannot be part of a uniqueness constraint, and re-syncing must not merge on
    it.
    """
    append_message(user, SEAT, CID, {"role": "assistant", "content": "first", "ts": _ts(1), "produced_by": "engineer"})
    append_message(user, SEAT, CID, {"role": "assistant", "content": "second", "ts": _ts(2), "produced_by": "engineer"})

    sync_transcript(
        user,
        CID,
        [
            {"role": "assistant", "content": "first", "ts": _ts(1), "produced_by": "engineer"},
            {"role": "assistant", "content": "second", "ts": _ts(2), "produced_by": "engineer"},
        ],
        agent_id=SEAT,
    )
    rows = _rows()
    assert [r.content for r in rows] == ["first", "second"]
    assert [r.produced_by for r in rows] == ["engineer", "engineer"]
    assert rows[0].id != rows[1].id, "two rows from one producer were merged into one"

    unique = {
        tuple(f.name for f in c.fields)
        for c in ChatMessage._meta.constraints
        if getattr(c, "unique", False)
    }
    for fields in unique:
        assert "produced_by" not in fields, (
            f"produced_by is part of unique constraint {fields}; two rows from "
            "the same seat must stay two rows"
        )


# --- 5. the live frame and the stored row come from one value --------------


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_the_final_partial_carries_exactly_the_producer_the_row_records(user, monkeypatch):
    """Live and hydrated must agree, or the transcript changes its mind on reload.

    Driven through the real consumer, so the assertion is that one resolved value
    reached both the column and the frame -- not that two separate code paths
    happen to produce the same string today.
    """
    consumer, sent = _consumer(user, monkeypatch)
    _blueprint(monkeypatch, _named_seat_meta(ANSWERING_NODE))
    monkeypatch.setattr(
        "swarm.chat.stubs_mixin.R._oob_append_html",
        lambda div, text: f'<div hx-swap-oob="beforeend:#{div}">{text}</div>',
    )

    await consumer.respond_with_blueprint(SEAT, "message-response-1", params={})

    assert _rows()[0].produced_by == ANSWERING_NODE

    attributed = [frame for frame in sent if "data-produced-by" in frame]
    assert len(attributed) == 1, f"expected one attributed final frame, got {len(attributed)}"
    assert f'data-produced-by="{ANSWERING_NODE}"' in attributed[0]


@pytest.mark.django_db
def test_the_final_partial_omits_the_attribute_when_the_producer_is_unresolved():
    """Absent, not blank.

    ``data-produced-by=""`` is present-and-empty, which a reader cannot
    distinguish from present-and-resolved-to-nothing -- and resolving an empty
    value is exactly how the page's current seat gets painted onto a row.
    Paired with the named case in the test above; asserted here on the rendered
    template because that is the whole surface being claimed.
    """
    from django.template.loader import render_to_string

    template = "websocket_partials/final_system_message.html"
    context = {"contents_div_id": "message-response-1", "message": "hi"}

    named = render_to_string(template, {**context, "produced_by": ANSWERING_NODE})
    unnamed = render_to_string(template, {**context, "produced_by": ""})

    assert f'data-produced-by="{ANSWERING_NODE}"' in named, (
        "the final partial cannot carry a named producer"
    )
    assert "data-produced-by" not in unnamed, (
        "an unresolved producer renders a present-and-empty attribute, which a "
        "reader cannot tell from a resolved one"
    )


# --- 6. the roster aggregate names nobody, and that is a decision -----------


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_a_roster_aggregate_names_no_producer_while_a_single_seat_turn_does(
    user, monkeypatch
):
    """One socket, one seat, two turns -- one attributed, one not.

    ``respond_with_roster_run`` renders every member's answer into ONE row, so
    that row has N producers and none of its own; ``run.results`` names each
    member separately. Naming the roster seat would be the guess this column
    exists to refuse: the seat recorded the run, it did not write the text.

    The contrast is the test. Asserting only the aggregate's blankness is true
    on the pre-fix tree for the wrong reason, and would stay true if the whole
    mechanism were never built.
    """
    from swarm.core.team_roster_executor import MemberResult, RosterRun

    consumer, _ = _consumer(user, monkeypatch, agent="demo-sdlc-pipeline")
    _blueprint(monkeypatch, None)
    monkeypatch.setattr(
        "swarm.chat.stubs_mixin.R._oob_append_html",
        lambda div, text: f'<div hx-swap-oob="beforeend:#{div}">{text}</div>',
    )

    await consumer.respond_with_blueprint("demo-sdlc-pipeline", "message-response-1", params={})

    run = RosterRun(
        roster_id="demo-sdlc-pipeline",
        target="all",
        results=[
            MemberResult(member_id="ba", label="BA", kind="blueprint", ok=True, text="brief", status="done"),
            MemberResult(member_id="tester", label="Tester", kind="blueprint", ok=True, text="verdict", status="done"),
        ],
        combined="BA:\nbrief\n\nTester:\nverdict",
    )
    await consumer.respond_with_roster_run(
        {"team": "demo-sdlc-pipeline"}, "go", "message-response-2", run
    )

    assistants = [t for t in consumer.messages if t.get("role") == "assistant"]
    assert len(assistants) == 2, "the roster run did not append a turn at all"

    # The single-seat turn: the seat that ran it produced the text.
    assert assistants[0].get("produced_by") == "demo-sdlc-pipeline", (
        "a turn the seat answered itself recorded no producer, so the roster "
        "blankness below would prove nothing about a deliberate refusal"
    )
    # The aggregate: N producers, none of its own.
    assert not str(assistants[1].get("produced_by") or "").strip(), (
        "the roster seat was recorded as the producer of a row it did not write"
    )
    assert assistants[1].get("produced_by") != "demo-sdlc-pipeline"
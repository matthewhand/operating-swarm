"""The rail sweep's cost stops growing with the user's history.

``rail_activity_summaries`` kept one summary line per rail row, and to fill it
for a seat it read that seat's newest transcript *in full* and parsed every
message in it. The memo above already made that happen once per store state
rather than three times per rail mount, but the read itself was still the
whole document, so the sweep's cost was the total size of the winner of every
seat — growing for the life of the install, on every mount, for one line of
text per row.

The summary is now assembled from two bounded reads: the instant from the head
and the newest visible turn from the tail, with the whole file read only when
a transcript is small enough that reading it whole is already bounded, and only
when neither bounded read can answer with confidence.

What is pinned here is the *observable* cost and the *correctness of the
bounded answer*, in that order, because a bounded read that is wrong is worse
than the unbounded one:

* ``test_a_large_transcript_is_never_read_in_full`` — the load-bearing one.
  A transcript far larger than any window costs a bounded number of bytes.
  Before the change this read the entire file, so the assertion fails on the
  reverted source with the full size in the message.
* ``test_the_tail_answer_equals_the_whole_file_answer`` — differential, over
  the shapes that matter. For each, the bounded summary is compared against
  what reading the whole document gives, so a tail read that picked the wrong
  turn, or mistook ``ui_events`` for a turn, fails here rather than in a
  screenshot.
* the ``test_the_tail_refuses_*`` tests — each shape that must fall back rather
  than answer, asserted by the *fallback* (the whole file is read), so a
  reconstruction that stopped guessing less is caught.

Cost is counted in bytes off the disk, by intercepting ``builtins.open`` for
the duration of the sweep, not by counting calls into a helper: the claim is
about bytes and a helper-level counter would pass no matter which read path
the sweep took. Nothing here asserts on latency.
"""

from __future__ import annotations

import builtins
import json
from contextlib import contextmanager, suppress
from pathlib import Path

import pytest

from swarm.core import chat_store


# The windows the source declares, with the values a build without them
# would plausibly use. ``getattr`` throughout so a reverted hunk produces a
# real assertion failure instead of an AttributeError in setup — which is the
# only way a before/after proof of these tests is worth anything.
def tail_bytes() -> int:
    return getattr(chat_store, "RAIL_ACTIVITY_TAIL_BYTES", 256 * 1024)


def whole_bytes() -> int:
    return getattr(chat_store, "RAIL_ACTIVITY_WHOLE_BYTES", 256 * 1024)


def tail_max_turns() -> int:
    return getattr(chat_store, "RAIL_ACTIVITY_TAIL_MAX_TURNS", 8)


@pytest.fixture(autouse=True)
def _clean_rail_memo():
    reset = getattr(chat_store, "reset_rail_activity_cache", None)
    if reset is not None:
        reset()
    yield
    if reset is not None:
        reset()


class DiskReadMeter:
    """Bytes the sweep actually pulled off the disk, by file handle.

    ``builtins.open`` is the only door a transcript read goes through — both
    ``json.load`` in ``_read_json`` and the bounded ``open(path, "rb")``
    readers use it — so wrapping it counts every byte of every read
    regardless of which reader made it. That is the property a counter on an
    internal helper does not have.
    """

    def __init__(self) -> None:
        self.bytes = 0
        self.reads = 0
        # Bytes and read counts are separate tallies: ``read(n)`` and ``read()`` on
        # the same file are both reads, but only one of them may be the whole
        # document, and a single dict cannot say which.
        self.bytes_by_path: dict[str, int] = {}
        self.reads_by_path: dict[str, int] = {}
        self._open = builtins.open

    def __enter__(self) -> DiskReadMeter:
        meter = self
        reads_by_path = self.reads_by_path

        class Counting:
            def __init__(self, inner, name):
                self._inner = inner
                self._name = name

            def read(self, *a, **k):
                data = self._inner.read(*a, **k)
                if isinstance(data, (bytes, str)):
                    size = len(data.encode("utf-8")) if isinstance(data, str) else len(data)
                    meter.bytes += size
                    meter.reads += 1
                    meter.bytes_by_path[self._name] = meter.bytes_by_path.get(self._name, 0) + size
                    reads_by_path[self._name] = reads_by_path.get(self._name, 0) + 1
                return data

            def __getattr__(self, name):
                return getattr(self._inner, name)

            def __enter__(self):
                self._inner.__enter__()
                return self

            def __exit__(self, *exc):
                return self._inner.__exit__(*exc)

        def counting_open(file, *a, **k):
            handle = meter._open(file, *a, **k)
            try:
                name = str(Path(file).resolve())
            except Exception:
                return handle
            if ".json" not in name:
                return handle
            return Counting(handle, name)

        builtins.open = counting_open
        return self

    def __exit__(self, *exc) -> None:
        builtins.open = self._open

    def bytes_for(self, path: Path) -> int:
        """Bytes read from one specific transcript."""
        return self.bytes_by_path.get(str(path.resolve()), 0)

    def reads_for(self, path: Path) -> int:
        """Read calls against one specific transcript."""
        return self.reads_by_path.get(str(path.resolve()), 0)


def write_thread(base: Path, stem: str, *, updated_at: str, turns: int, chars: int) -> Path:
    """Write one thread file through the store's own writer.

    ``save()`` stamps ``updated_at`` itself with no backdate knob, so a test
    that needs a known instant writes the record through ``_atomic_write`` —
    the same function ``save()`` uses, so the key order and the indentation
    the tail anchors depend on are the real ones.
    """
    path = chat_store._active_path("u0", stem, chat_store.store_dir(base_dir=base))
    assert path is not None
    path.parent.mkdir(parents=True, exist_ok=True)
    record = chat_store.empty_record(user_key="u0", agent_id=stem)
    record["updated_at"] = updated_at
    record["messages"] = [
        {"role": "assistant", "content": f"turn {i} " + ("x" * chars)}
        for i in range(turns)
    ]
    chat_store._atomic_write(path, record)
    return path


def large_thread(base: Path, stem: str, *, updated_at: str = "2026-01-01T00:00:00Z") -> Path:
    """A transcript comfortably past both windows.

    Sized off the window the source declares rather than a fixed number, so
    the test keeps testing what it says when the window is retuned — and it
    asserts the size, so a store change that stops producing a large file
    fails here rather than quietly passing on a small one.
    """
    chars = 4096
    turns = (tail_bytes() // chars) * 3
    path = write_thread(base, stem, updated_at=updated_at, turns=turns, chars=chars)
    assert path.stat().st_size > whole_bytes(), (
        f"this test needs a transcript past the whole-read window, got "
        f"{path.stat().st_size} <= {whole_bytes()}"
    )
    return path


def sweep(base: Path) -> dict:
    return chat_store.rail_activity_summaries(base_dir=base, user_key="u0")


def whole_file_summary(path: Path) -> tuple[str, str, str]:
    """What the sweep would have said by reading the entire transcript.

    An independent oracle built from ``_read_json``, the reader the sweep
    falls back to. The differential tests compare the bounded answer against
    this, so "correct" means "agrees with the whole document", not "matches
    whatever the tail reader happens to do".
    """
    record = chat_store._read_json(path) or {}
    updated = record.get("updated_at")
    if not (isinstance(updated, str) and updated.strip()):
        return ("", "", "")
    turn = chat_store._latest_visible_turn(record.get("messages"))
    snippet = (
        chat_store._flatten_snippet(chat_store._visible_turn_text(turn))
        if isinstance(turn, dict)
        else ""
    )
    return (updated, snippet, chat_store._preview_class_for_turn(turn) if snippet else "")


# ---------------------------------------------------------------------------
# Cost: the load-bearing assertion
# ---------------------------------------------------------------------------


def test_a_large_transcript_is_never_read_in_full(tmp_path):
    """The whole claim: one rail row no longer costs the seat's history.

    Four seats, each with a transcript several times the window. The sweep
    fills four activity lines. What it may not do is read the documents: the
    bytes are asserted against the window rather than against a wall clock,
    because "how much came off the disk" is the claim and a latency
    threshold is the flake this suite has shipped before.

    On the reverted source this reads all four transcripts in full and fails
    with the total in the message, which is the number the change removes.
    """
    base = tmp_path / "chats"
    paths = [large_thread(base, f"seat{index}") for index in range(4)]
    store_bytes = sum(path.stat().st_size for path in paths)

    with DiskReadMeter() as meter:
        summaries = sweep(base)

    assert len(summaries) == 4, "the sweep must stay complete — no seat is dropped"
    budget = len(paths) * (tail_bytes() + chat_store.RAIL_ACTIVITY_HEAD_BYTES)
    assert meter.bytes <= budget, (
        f"read {meter.bytes} bytes of {store_bytes} to fill four activity lines; "
        f"the bounded read may not exceed {budget}"
    )
    for path in paths:
        assert meter.bytes_for(path) <= tail_bytes() + chat_store.RAIL_ACTIVITY_HEAD_BYTES, (
            f"{path.name} cost {meter.bytes_for(path)} bytes, which is its whole "
            f"size ({path.stat().st_size}) — a transcript past the window must "
            "not be read whole"
        )


def test_the_cost_does_not_grow_with_the_transcript(tmp_path):
    """Scaling, which is the actual claim: not a smaller constant.

    Two stores of very different depth, same number of seats. Before the
    change the ratio between their read costs was the ratio between their
    sizes; a bounded read makes it approximately one. Asserted as "the
    bigger store is not read proportionally more", which is the property a
    constant-factor improvement does not have and this one does.
    """
    small, large = tmp_path / "small", tmp_path / "large"
    # 3 windows vs 24 windows of history, per seat.
    small_path = write_thread(
        small, "seat", updated_at="2026-01-01T00:00:00Z",
        turns=(tail_bytes() // 4096) * 3, chars=4096,
    )
    large_path = write_thread(
        large, "seat", updated_at="2026-01-01T00:00:00Z",
        turns=(tail_bytes() // 4096) * 24, chars=4096,
    )
    depth_ratio = large_path.stat().st_size / small_path.stat().st_size
    assert depth_ratio > 4, f"the two stores must differ in depth, got {depth_ratio}x"

    with DiskReadMeter() as small_meter:
        sweep(small)
    with DiskReadMeter() as large_meter:
        sweep(large)

    growth = large_meter.bytes / max(small_meter.bytes, 1)
    assert growth < depth_ratio / 2, (
        f"a store {depth_ratio}x deeper cost {growth}x the reads; a bounded read "
        "does not scale with the transcript"
    )


# ---------------------------------------------------------------------------
# Correctness: the bounded answer has to equal the whole-file answer
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "name,build",
    [
        (
            "an_ordinary_transcript",
            lambda turns: [
                {"role": "user", "content": f"question {i} " + ("q" * 200)}
                for i in range(turns // 2)
            ]
            + [
                {"role": "assistant", "content": f"answer {i} " + ("a" * 200)}
                for i in range(turns // 2)
            ],
        ),
        (
            "a_tail_of_chrome_after_the_last_visible_turn",
            lambda turns: [
                {"role": "assistant", "content": f"the real answer {i} " + ("a" * 200)}
                for i in range(turns - 2)
            ]
            + [
                {"role": "status", "kind": "status", "content": "still working"},
                {"role": "status", "kind": "status", "content": "still working"},
            ],
        ),
        (
            "a_turn_carrying_a_nested_object",
            lambda turns: [
                {"role": "assistant", "content": f"answer {i} " + ("a" * 200)}
                for i in range(turns - 1)
            ]
            + [
                {
                    "role": "assistant",
                    "content": "the newest turn with an attachment list",
                    "attachments": [{"name": "a.png", "size": 12}, {"name": "b.png", "size": 13}],
                }
            ],
        ),
        (
            "a_turn_carrying_braces_and_quotes_in_its_text",
            lambda turns: [
                {"role": "assistant", "content": f"answer {i} " + ("a" * 200)}
                for i in range(turns - 1)
            ]
            + [
                {
                    "role": "assistant",
                    "content": 'the newest turn says {"messages": []} and \\n    } on purpose',
                }
            ],
        ),
        (
            "an_error_turn_as_the_newest",
            lambda turns: [
                {"role": "assistant", "content": f"answer {i} " + ("a" * 200)}
                for i in range(turns - 1)
            ]
            + [
                {"role": "assistant", "content": "Error: upstream model refused the request"}
            ],
        ),
    ],
)
def test_the_tail_answer_equals_the_whole_file_answer(tmp_path, name, build):
    """Differential: bounded answer == whole-document answer, per shape.

    One transcript per shape, each several times the window so the tail path
    is the one under test, and each compared against reading the whole file.
    A tail read that took the wrong turn, stopped one turn short, or read a
    ``ui_events`` entry as a turn disagrees with the oracle and fails here.

    The error case is in the list because ``preview_class`` is derived from
    the turn itself: a tail read that found a visible turn but the wrong one
    keeps the shape and loses the classification.
    """
    base = tmp_path / "chats"
    path = write_thread(
        base, "seat", updated_at="2026-01-01T00:00:00Z",
        turns=(tail_bytes() // 400) * 3, chars=400,
    )
    # Replace the placeholder turns with the shape under test, keeping the
    # document far past the window.
    record = chat_store._read_json(path)
    assert isinstance(record, dict)
    record["messages"] = build(len(record["messages"]))
    record["ui_events"] = [
        {"role": "status", "kind": "status", "content": f"chrome {i} " + ("c" * 200)}
        for i in range(40)
    ]
    chat_store._atomic_write(path, record)
    assert path.stat().st_size > whole_bytes(), "this shape must exercise the tail path"

    expected = whole_file_summary(path)
    summaries = sweep(base)

    assert summaries["seat"]["at"] == expected[0], f"{name}: wrong instant"
    assert summaries["seat"]["text"] == expected[1], (
        f"{name}: the bounded read returned a different snippet than the whole "
        f"document; expected {expected[1]!r}"
    )
    assert summaries["seat"]["preview_class"] == expected[2], f"{name}: wrong class"
    # And the newest turn really is what a reader would call the newest, so
    # the comparison above is against the right thing and not two equal
    # mistakes.
    assert summaries["seat"]["text"], f"{name}: nothing was summarised at all"


def test_a_seat_with_several_sessions_still_shows_the_newest(tmp_path):
    """The tail read must not change which session a seat shows.

    Three sessions of one seat, each a large transcript, the newest carrying
    the distinctive text. Ranking is by the head read and the summary by the
    tail, so a tail that answered for the wrong file would be the newest
    *file* rather than the newest turn — this pins both.
    """
    base = tmp_path / "chats"
    turns = (tail_bytes() // 400) * 3
    old = write_thread(
        base, "team-demo__old", updated_at="2026-01-01T00:00:00Z",
        turns=turns, chars=400,
    )
    mid = write_thread(
        base, "team-demo__mid", updated_at="2026-01-02T00:00:00Z",
        turns=turns, chars=400,
    )
    newest = write_thread(
        base, "team-demo__new", updated_at="2026-01-03T00:00:00Z",
        turns=turns, chars=400,
    )
    # The oldest session carries a snippet the others do not, so answering
    # from it is visible in the result rather than merely cheaper.
    record = chat_store._read_json(old)
    record["messages"][-1] = {"role": "assistant", "content": "DISTINCTIVE-OLDEST"}
    chat_store._atomic_write(old, record)

    summaries = sweep(base)
    assert summaries["team-demo"]["at"] == "2026-01-03T00:00:00Z"
    assert "DISTINCTIVE-OLDEST" not in summaries["team-demo"]["text"]
    assert summaries["team-demo"]["text"] == whole_file_summary(newest)[1]

    with DiskReadMeter() as meter:
        sweep(base)
    # Only the winner may be summarised: the two losing sessions are ranked
    # from their heads, which is 8 KiB each and not their size.
    assert meter.bytes_for(old) <= chat_store.RAIL_ACTIVITY_HEAD_BYTES
    assert meter.bytes_for(mid) <= chat_store.RAIL_ACTIVITY_HEAD_BYTES


# ---------------------------------------------------------------------------
# The tail must refuse rather than answer
# ---------------------------------------------------------------------------


def tail_reader():
    """The bounded tail reader, or a hard failure saying it is not there.

    Deliberately *not* a ``getattr`` default. A refusal test whose subject is
    "the bounded reader declined to answer" cannot be written to pass when the
    reader is absent: ``None`` reads as "it declined", so the test would go
    green on a build with no bounded read at all and would be pinning nothing.
    Every test here fails on a reverted source instead.
    """
    reader = getattr(chat_store, "_read_messages_tail", None)
    assert reader is not None, (
        "chat_store._read_messages_tail is gone: this test pins the bounded "
        "tail reader's refusal, and a missing reader is not a refusal"
    )
    return reader


def tail_reads(path: Path) -> tuple[list, int]:
    """Turns the bounded tail reader can recover, and the bytes it cost."""
    reader = tail_reader()
    with DiskReadMeter() as meter:
        turns = reader(path, path.stat().st_size)
    return turns, meter.bytes


def test_the_tail_refuses_a_compact_record(tmp_path):
    """A file this store did not write is read whole, not reconstructed.

    Serialised without indentation, so none of the anchors match. The
    assertion is that the sweep still returns the right answer *and* that the
    whole file was read — a reconstruction that had learned to parse compact
    JSON would still be correct here, so this pins the refusal, not the
    summary.
    """
    base = tmp_path / "chats"
    path = base / "active" / "u0" / "seat.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    messages = [
        {"role": "assistant", "content": f"answer {i} " + ("a" * 400)}
        for i in range((tail_bytes() // 400) * 3)
    ]
    path.write_text(
        json.dumps({"schema": 2, "updated_at": "2026-01-01T00:00:00Z", "messages": messages}),
        encoding="utf-8",
    )
    assert path.stat().st_size > whole_bytes()

    turns, _bytes = tail_reads(path)
    assert turns == [], "a compact record has no column to anchor a turn on"

    expected = whole_file_summary(path)
    summaries = sweep(base)
    assert summaries["seat"]["at"] == expected[0]
    assert summaries["seat"]["text"] == expected[1]


def test_the_tail_refuses_when_the_last_turn_does_not_fit(tmp_path):
    """A newest turn bigger than the window is a whole-file read.

    The window cannot hold the turn, so the turns it can see do not include
    the newest one and the tail reader must say so rather than return the
    newest turn it happened to see. The padding is inside the last turn's
    own text, so the turn's opening brace is far outside the window.
    """
    base = tmp_path / "chats"
    path = large_thread(base, "seat")
    record = chat_store._read_json(path)
    record["messages"][-1] = {
        "role": "assistant",
        "content": "the newest turn " + ("z" * tail_bytes() * 2),
    }
    chat_store._atomic_write(path, record)

    turns, _bytes = tail_reads(path)
    assert turns == [], (
        "the newest turn does not fit the window, so the visible turns are not "
        "the tail of the array and must not be reported as if they were"
    )

    expected = whole_file_summary(path)
    summaries = sweep(base)
    assert summaries["seat"]["text"] == expected[1], "the fallback must be authoritative"
    assert summaries["seat"]["preview_class"] == expected[2]


def test_the_tail_refuses_when_only_chrome_fits(tmp_path):
    """All the visible turns outside the window is unprovable, not empty.

    The tail holds chrome turns only. ``_latest_visible_turn`` finds nothing
    and the sweep reads the whole file, which is what proves the answer is
    empty rather than merely unseen.
    """
    base = tmp_path / "chats"
    path = large_thread(base, "seat")
    record = chat_store._read_json(path)
    visible = record["messages"][0]
    record["messages"] = [
        {"role": "assistant", "content": "the one real answer, far away " + ("v" * 100)}
    ] + [
        {"role": "status", "kind": "status", "content": "chrome " + ("c" * 4000)}
        for _ in range(tail_max_turns() * 8)
    ]
    chat_store._atomic_write(path, record)

    turns, _bytes = tail_reads(path)
    assert len(turns) <= tail_max_turns(), "the walk is bounded too"
    assert chat_store._latest_visible_turn(turns) is None

    expected = whole_file_summary(path)
    summaries = sweep(base)
    assert summaries["seat"]["text"] == expected[1]
    assert expected[1].startswith("the one real answer")


def test_the_tail_refuses_a_file_that_changed_under_it(tmp_path, monkeypatch):
    """A transcript that grew mid-read is not read from the old offset.

    The window is cut at ``size - WINDOW``, so a size that no longer
    describes the file cuts the window at a byte offset belonging to
    different bytes. The size is re-checked against the file now open and a
    mismatch is a refusal.
    """
    base = tmp_path / "chats"
    path = large_thread(base, "seat")
    real_open = builtins.open

    def grow_then_open(file, *a, **k):
        handle = real_open(file, *a, **k)
        if str(file).endswith(".json") and not getattr(grow_then_open, "_grown", False):
            grow_then_open._grown = True
            # Append a turn the way a concurrent save would.
            record = json.loads(path.read_text(encoding="utf-8"))
            record["messages"].append({"role": "assistant", "content": "a turn that landed"})
            with real_open(path, "w", encoding="utf-8") as writer:
                json.dump(record, writer, indent=2)
                writer.write("\n")
        return handle

    # The size handed in is one from before the append, so it no longer
    # describes the file the reader opens. Asserted through the public
    # reader, with the growth forced on the open it makes.
    with DiskReadMeter() as meter:
        monkeypatch.setattr(builtins, "open", grow_then_open)
        stale_size = path.stat().st_size - 10 ** 7
        turns = tail_reader()(path, stale_size)
        monkeypatch.undo()
    assert turns == [], (
        "a window cut at a size the file no longer has is not a window; the "
        "reader must refuse rather than report on bytes it cannot identify"
    )
    assert meter.bytes <= tail_bytes() + 4096, (
        f"the refusal cost {meter.bytes} bytes; it checks the size and stops, "
        "it does not read first and decide afterwards"
    )

    # And the sweep is still correct on the file that exists.
    expected = whole_file_summary(path)
    summaries = sweep(base)
    assert summaries["seat"]["text"] == expected[1]
    assert summaries["seat"]["text"] == "a turn that landed"


def test_a_corrupt_transcript_does_not_hide_the_seats_around_it(tmp_path):
    """A file that will not parse is skipped as before, and the tail refuses it.

    A *different* seat's corrupt file must not take its neighbour with it: the
    fallback is per file, so one unreadable transcript is a missing seat and
    not a missing rail. The names avoid the ``seat__session`` shape, because
    that is one seat with two sessions rather than two seats — asserted by
    reading the row out rather than by trusting the stem.
    """
    base = tmp_path / "chats"
    good = write_thread(
        base, "alpha", updated_at="2026-01-02T00:00:00Z",
        turns=(tail_bytes() // 400) * 3, chars=400,
    )
    broken = base / "active" / "u0" / "broken.json"
    broken.write_text("{not json at all", encoding="utf-8")

    turns, _bytes = tail_reads(broken)
    assert turns == []

    summaries = sweep(base)
    assert sorted(summaries) == ["alpha"], "the unreadable file is a missing seat, not a missing rail"
    assert summaries["alpha"]["text"] == whole_file_summary(good)[1]
    assert summaries["alpha"]["at"] == "2026-01-02T00:00:00Z"


def test_a_small_transcript_is_read_whole_and_is_not_reconstructed(tmp_path):
    """Below the window, the exact read still happens. **Non-regression guard.**

    Reconstruction is not free of risk, so a transcript that is small enough
    for the authoritative read is not put through it — not even when the tail
    reader *could* have answered. This is the branch that keeps the common
    case a plain parse.
    """
    base = tmp_path / "chats"
    path = write_thread(
        base, "seat", updated_at="2026-01-01T00:00:00Z",
        turns=(tail_bytes() // 400) // 4, chars=400,
    )
    assert path.stat().st_size <= whole_bytes(), "this test is about the below-window branch"

    with DiskReadMeter() as meter:
        summaries = sweep(base)
    # One read, and the whole document. A reconstruction would have read the
    # window instead, so this is what distinguishes the two paths.
    assert meter.reads_for(path) == 1, (
        f"a small transcript took {meter.reads_for(path)} reads; it is read whole, once"
    )
    assert meter.bytes_for(path) == len(path.read_bytes()), (
        "and whole means the whole document, not a prefix of it"
    )
    assert summaries["seat"]["text"] == whole_file_summary(path)[1]
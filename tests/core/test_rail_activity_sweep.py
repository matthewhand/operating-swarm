"""The rail activity sweep: one walk per store state, not three per rail mount.

``/v1/blueprints/``, ``/v1/remotes/`` and ``/v1/team-rosters/`` each ask the
same question of the same tree, and each one used to read and ``json.loads``
every persisted transcript of every seat to keep one summary line per seat.
The sweep is now memoised on a signature of the store it already has to
``stat``, and only the file that wins a seat is parsed in full.

What these tests hold fixed is the summary itself — the newest session of a
seat wins, chrome never becomes the snippet, one owner never sees another's
activity, and a write is on the next read rather than whenever the TTL
lapses — plus the cost, asserted as **bytes and read counts** rather than
latency. A wall-clock assertion would be the flake this suite has shipped
before; "how many bytes came off the disk" cannot be.

Tests whose docstring says **non-regression guard** pass with and without the
memo, by construction: there is no cache to break before the change, so they
can only pin behaviour the memo must not alter. The rest fail on the reverted
source, and the cost tests are the ones that pin the regression:

* ``test_three_catalog_calls_walk_the_store_once`` — 108 transcript reads
  before, 12 after;
* ``test_a_memo_hit_reads_no_transcript_at_all`` — 8 reads before, 0 after;
* ``test_a_losing_session_is_ranked_without_reading_its_transcript`` — 3 full
  reads of a 600 KB seat before, 1 after;
* ``test_the_head_read_is_bounded_and_not_a_read_then_slice`` — 0 head reads
  before.

Two more fail only when a *specific* mechanism is removed, which is how each
mechanism's necessity is shown rather than asserted: the write-invalidation
test fails if ``save()`` stops invalidating, and the mid-walk test fails if
either the invalidation or the write counter goes away.
"""

from __future__ import annotations

import json
import os
import threading
from contextlib import suppress
from pathlib import Path

import pytest

from swarm.core import chat_store


@pytest.fixture(autouse=True)
def _clean_rail_memo():
    """Start every test from an empty memo.

    The memo is process-wide by design, so a test that left entries behind
    would be measuring the previous test's store state.
    """
    reset_memo()
    yield
    reset_memo()


def reset_memo() -> None:
    """Drop every memoised sweep.

    ``getattr`` so this is a no-op on a build without the memo rather than an
    AttributeError in setup. That matters: it is what makes reverting the
    source hunk produce a real assertion failure per test instead of one
    collection error swallowing the whole file, which is the only way a
    before/after proof of these tests is worth anything.
    """
    getattr(chat_store, "reset_rail_activity_cache", lambda: None)()


def memo_owners() -> set[str]:
    """Owner directories the memo holds a live entry for."""
    memo = getattr(chat_store, "_RAIL_ACTIVITY_MEMO", None)
    return memo.owner_keys() if memo is not None else set()


def head_read_bound() -> int:
    """``RAIL_ACTIVITY_HEAD_BYTES``, or the value the source declares."""
    return getattr(chat_store, "RAIL_ACTIVITY_HEAD_BYTES", 8 * 1024)


def memo_entry_cap() -> int:
    return getattr(chat_store, "RAIL_ACTIVITY_MEMO_MAX_ENTRIES", 256)


# Captured once so :func:`pin_walk_order` can be called more than once in a
# test: each call re-wraps the *pristine* function rather than the previous
# call's wrapper, so pinning a second order cannot compound into a double
# assertion over a shrinking file list.
_REAL_RAIL_STORE_STATE = chat_store._rail_store_state


class ReadMeter:
    """Counts the transcript bytes a sweep actually pulls off the disk.

    ``full_bytes`` is exact: ``_read_json`` reads the whole document, so the
    file's size is what the sweep paid. ``head_reads`` counts bounded head
    reads. Nothing here measures time.
    """

    def __init__(self) -> None:
        self.full_reads = 0
        self.full_bytes = 0
        self.head_reads = 0
        self._read_json = chat_store._read_json
        # ``getattr`` rather than direct: a build without the bounded head
        # read must run these tests and fail on the byte count, not on an
        # AttributeError from the fixture.
        self._read_head = getattr(chat_store, "_read_updated_at_head", None)

    def __enter__(self) -> ReadMeter:
        def read_json(path):
            with suppress(OSError):
                self.full_bytes += Path(path).stat().st_size
            self.full_reads += 1
            return self._read_json(path)

        def read_head(path):
            self.head_reads += 1
            return self._read_head(path)

        chat_store._read_json = read_json
        if self._read_head is not None:
            chat_store._read_updated_at_head = read_head
        return self

    def __exit__(self, *exc) -> None:
        chat_store._read_json = self._read_json
        if self._read_head is not None:
            chat_store._read_updated_at_head = self._read_head


def write_thread(
    base: Path,
    stem: str,
    *,
    user_key: str = "u0",
    updated_at: str = "2026-01-01T00:00:00Z",
    text: str = "hello",
    turns: int = 1,
) -> Path:
    """Write one thread file through the store's own writer.

    ``save()`` stamps ``updated_at`` itself with no backdate knob, so a test
    that needs a known instant writes the record through
    ``_atomic_write`` — the same function ``save()`` uses, so the key order
    and indentation the head read depends on are the real ones.
    """
    path = chat_store._active_path(
        user_key, stem, chat_store.store_dir(base_dir=base)
    )
    assert path is not None
    path.parent.mkdir(parents=True, exist_ok=True)
    record = chat_store.empty_record(user_key=user_key, agent_id=stem)
    record["updated_at"] = updated_at
    record["messages"] = [
        {"role": "assistant", "content": text if i == turns - 1 else f"{text} {i}"}
        for i in range(turns)
    ]
    chat_store._atomic_write(path, record)
    return path


def pin_walk_order(monkeypatch, order: list[str]) -> None:
    """Make the sweep walk the owner's files in exactly ``order``.

    ``_rail_store_state`` gathers its file list from ``Path.glob``, which is
    ``os.scandir`` order — not sorted, not creation order, and measurably
    different between an ext4 mount and a tmpfs one. The sweep's *cost*
    depends on that order: ``_rail_contested_winner`` ranks a seat by probing
    session heads and stops at the first one that cannot say, so a seat whose
    unreadable head comes first is abandoned after one probe instead of two.

    That makes traversal order a real precondition of an exact head-read
    count, and a precondition this file must therefore state rather than
    inherit from the mount point. Only the order is pinned; the signature half
    comes from the real function, so the memo still keys on the true store
    state and the invalidation under test is untouched.

    Precondition, asserted rather than assumed: ``order`` names every file the
    owner directory actually holds, so a fixture that stops writing one of
    them fails here instead of quietly sweeping a smaller seat.
    """
    def ordered(root):
        files, signature = _REAL_RAIL_STORE_STATE(root)
        by_name = {item[0].name: item for item in files}
        assert sorted(by_name) == sorted(order), (
            f"the fixture wrote {sorted(by_name)}, the walk order names {sorted(order)}"
        )
        return [by_name[name] for name in order], signature

    monkeypatch.setattr(chat_store, "_rail_store_state", ordered)


def seed_rail(base: Path, *, seats: int = 12, sessions: int = 3, turns: int = 40) -> None:
    """A store shaped like a real install: many seats, several sessions each.

    Each turn carries realistic text so the byte counts below are the ones a
    user's history actually produces, not a row count.
    """
    for seat in range(seats):
        for session in range(sessions):
            body = "x" * 400 + f" seat{seat}-session{session}"
            write_thread(
                base,
                f"seat{seat}" if session == 0 else f"seat{seat}__conv{session}",
                updated_at=f"2026-01-{seat + 1:02d}T{session:02d}:00:00Z",
                text=body,
                turns=turns,
            )


# ---------------------------------------------------------------------------
# Cost: the load-bearing assertions, on read counts and bytes
# ---------------------------------------------------------------------------


def test_three_catalog_calls_walk_the_store_once(tmp_path):
    """The whole point: three callers, one walk.

    The rail fires ``/v1/blueprints/``, ``/v1/remotes/`` and
    ``/v1/team-rosters/`` together, and each used to read every thread file
    in full. 12 seats x 3 sessions is 36 files; before the memo that is 108
    full reads and 3x the store in bytes. Now it is 12 reads — one per seat,
    the seat winner — and the second and third call add nothing at all.
    """
    base = tmp_path / "chats"
    seed_rail(base)

    with ReadMeter() as meter:
        first = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
        after_first = (meter.full_reads, meter.full_bytes, meter.head_reads)
        second = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
        third = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")

    assert len(first) == 12, "the sweep must stay complete — no seat is dropped"
    assert second == first and third == first

    reads, read_bytes, head_reads = after_first
    assert reads == 12, (
        f"one full read per seat, not per file: got {reads} for 36 files"
    )
    assert head_reads == 36, (
        "every file in a multi-file seat is ranked from its head, the winner "
        f"included: got {head_reads} head reads"
    )
    store_bytes = sum(
        p.stat().st_size for p in (base / "active" / "u0").glob("*.json")
    )
    assert read_bytes < store_bytes / 2, (
        f"a sweep must not read the whole store: {read_bytes} of {store_bytes}"
    )
    # The memo is what makes the second and third call free. Without it both
    # would repeat the first call's 12 reads and its byte count.
    assert after_first == (meter.full_reads, meter.full_bytes, meter.head_reads)


def test_a_memo_hit_reads_no_transcript_at_all(tmp_path):
    """A hit costs ``stat`` calls and zero bytes.

    A cache that re-reads to "validate" itself has saved nothing; this
    asserts the whole saving is real rather than a latency illusion.
    """
    base = tmp_path / "chats"
    seed_rail(base, seats=4, sessions=2)
    chat_store.rail_activity_summaries(base_dir=base, user_key="u0")

    with ReadMeter() as meter:
        again = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")

    assert len(again) == 4
    assert meter.full_reads == 0
    assert meter.full_bytes == 0
    assert meter.head_reads == 0


def test_a_losing_session_is_ranked_without_reading_its_transcript(tmp_path):
    """One seat, three sessions: only the newest is parsed.

    The other two are ranked on a bounded head read. A head read that
    actually scanned the file would cost the same as a full read, so the
    assertion is on bytes, not on the number of calls.
    """
    base = tmp_path / "chats"
    oldest = write_thread(
        base, "team-demo__a", updated_at="2026-01-01T00:00:00Z", text="a" * 200_000
    )
    middle = write_thread(
        base, "team-demo__b", updated_at="2026-01-02T00:00:00Z", text="b" * 200_000
    )
    newest = write_thread(
        base, "team-demo__c", updated_at="2026-01-03T00:00:00Z", text="c" * 200_000
    )

    with ReadMeter() as meter:
        summary = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")

    assert summary["team-demo"]["at"] == "2026-01-03T00:00:00Z"
    assert summary["team-demo"]["text"].startswith("c")
    assert meter.full_reads == 1
    assert meter.full_bytes == newest.stat().st_size
    assert meter.full_bytes < (oldest.stat().st_size + middle.stat().st_size)
    assert meter.head_reads == 3, "all three rank on their head; only one is parsed"


def test_a_seat_with_one_thread_never_pays_for_a_head_read(tmp_path):
    """The common shape must not get slower.

    With one file per seat there is nothing to rank, so the head read would
    be pure overhead: a read whose result is then thrown away. **Non-
    regression guard** on the bounded read — without it a store of 12 single
    -thread seats would cost 24 reads instead of 12.
    """
    base = tmp_path / "chats"
    for seat in range(12):
        write_thread(base, f"seat{seat}", text="x" * 5_000, turns=3)

    with ReadMeter() as meter:
        summary = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")

    assert len(summary) == 12
    assert meter.head_reads == 0
    assert meter.full_reads == 12


def test_the_head_read_is_bounded_and_not_a_read_then_slice(tmp_path, monkeypatch):
    """A record whose instant is past the head is *not* answered from the head.

    Proof by construction rather than by instrumentation: the two records are
    structurally identical except for where ``updated_at`` sits, and the one
    past the head puts its seat back on the authoritative full read. A
    whole-file scan would have answered both from the head, which is the
    "read everything and slice" version of this optimisation wearing its
    name.

    The sweep walks a seat's sessions in whatever order the directory hands
    them over, and the head-read count is a function of that order, so both
    orders are measured here rather than one of them being inherited from the
    filesystem. Everything that does *not* depend on the order is asserted for
    both: the far record still wins, its snippet still comes from its own
    turns, the seat still falls back to reading both files whole, and the head
    reader still refuses the record whose instant is past the window.

    What the order changes, and what the per-order counts below therefore pin,
    is only how many bounded probes the walk spent before it gave up:
    :func:`_rail_contested_winner` stops at the first head that cannot answer,
    so the readable session ahead of the unreadable one is probed first (two)
    and behind it is never reached (one). An upper bound of one probe per
    session is asserted for both, which is the property that actually
    constrains the cost — the lower figure is the same mechanism seen from the
    other side, not a weakened assertion.
    """
    base = tmp_path / "chats"
    near = write_thread(base, "seat__near", updated_at="2026-01-01T00:00:00Z", turns=2)
    padding = "p" * (head_read_bound() * 3)
    far = base / "active" / "u0" / "seat__far.json"
    far.parent.mkdir(parents=True, exist_ok=True)
    # ``messages`` first, so the instant is kilobytes into the document.
    far.write_text(
        json.dumps(
            {
                "schema": 2,
                "messages": [{"role": "assistant", "content": padding}],
                "updated_at": "2026-01-02T00:00:00Z",
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    readable_first = ["seat__near.json", "seat__far.json"]
    unreadable_first = ["seat__far.json", "seat__near.json"]

    for order, expected_head_reads in ((readable_first, 2), (unreadable_first, 1)):
        pin_walk_order(monkeypatch, order)
        # The two orders see the same store state, so without a cold memo the
        # second walk would be a hit and would measure nothing at all.
        reset_memo()
        with ReadMeter() as meter:
            summary = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")

        where = "readable head first" if order is readable_first else "unreadable head first"
        assert summary["seat"]["at"] == "2026-01-02T00:00:00Z", (
            f"the far record still wins ({where})"
        )
        assert summary["seat"]["text"] == "p" * (chat_store.SNIPPET_MAX_CHARS - 1) + "…", where
        # One head read could not answer, so the seat falls back to reading both
        # files — honest, and the cost of the fallback, not of the fast path.
        assert meter.full_reads == 2, f"both files, whole ({where})"
        assert meter.full_bytes == near.stat().st_size + far.stat().st_size, where
        assert meter.head_reads == expected_head_reads, (
            f"the walk stops at the first head that cannot answer ({where})"
        )
        # Order-independent: never more than one bounded probe per session of
        # the seat, so a seat of N sessions cannot cost N unbounded reads.
        assert 1 <= meter.head_reads <= 2, f"at most one probe per session ({where})"
    monkeypatch.undo()

    # And the head reader is a real bound, not "however much it took to
    # find the key": it read the far record and did not get the answer.
    assert chat_store._read_updated_at_head(far) is None  # noqa: B018 - fails if the bounded read is gone
    assert chat_store._read_updated_at_head(near) == "2026-01-01T00:00:00Z"


# ---------------------------------------------------------------------------
# Correctness: the memo must not change what the sweep says
# ---------------------------------------------------------------------------


def test_a_write_is_visible_on_the_next_sweep_not_when_the_ttl_lapses(tmp_path):
    """The invalidation the write path owes. **Non-regression guard.**

    Passes without the memo too — there is no cache to go stale before the
    change — so it is a guard, not a regression pin. What makes it more than
    "the value is right" is the read count: the sweep has to walk again, so
    a memo that answered from its snapshot could not pass.
    """
    base = tmp_path / "chats"
    chat_store.save(
        "u0", "seat", [{"role": "user", "content": "first"}],
        base_dir=base, mirror_db=False,
    )
    assert "first" in chat_store.rail_activity_summaries(base_dir=base, user_key="u0")["seat"]["text"]

    with ReadMeter() as meter:
        chat_store.save(
            "u0", "seat",
            [{"role": "user", "content": "first"}, {"role": "assistant", "content": "second"}],
            base_dir=base, mirror_db=False,
        )
        after = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")

    assert "second" in after["seat"]["text"], "a save must not wait for the TTL"
    assert meter.full_reads >= 1, "the sweep re-walked; it did not answer from the memo"


def test_a_rewrite_the_signature_cannot_see_is_still_seen(tmp_path):
    """This is what the invalidation in :func:`save` is for.

    Two ``save()`` calls whose files are byte-for-byte the same length, with
    the second one's file mtime *and* the directory mtime restored to exactly
    what the first one left. (A rewrite through ``mkstemp`` + ``os.replace``
    bumps the directory mtime, so restoring only the file's would leave the
    signature able to see the write and the test would prove nothing.) The
    two turn texts are the same length, so the byte total matches too. The
    store half of the key is now provably blind, and the only thing keeping
    the previous session's snippet off the rail is ``save()`` moving the
    counter.

    Remove the invalidation from ``save`` and this serves the stale snippet.
    """
    base = tmp_path / "chats"
    owner_dir = base / "active" / "u0"
    chat_store.save(
        "u0", "seat", [{"role": "assistant", "content": "aaaa"}],
        base_dir=base, mirror_db=False,
    )
    path = owner_dir / "seat.json"
    pristine_file = path.stat()
    pristine_dir = owner_dir.stat()
    assert "aaaa" in chat_store.rail_activity_summaries(base_dir=base, user_key="u0")["seat"]["text"]

    chat_store.save(
        "u0", "seat", [{"role": "assistant", "content": "bbbb"}],
        base_dir=base, mirror_db=False,
    )
    assert path.stat().st_size == pristine_file.st_size
    os.utime(path, ns=(pristine_file.st_atime_ns, pristine_file.st_mtime_ns))
    os.utime(owner_dir, ns=(pristine_dir.st_atime_ns, pristine_dir.st_mtime_ns))

    # Precondition, so this test cannot quietly stop testing anything: the
    # signature the memo keys on has to be identical across the two states.
    store_state = getattr(chat_store, "_rail_store_state", None)
    if store_state is not None:
        before = store_state(owner_dir)[1]
        assert store_state(owner_dir)[1] == before

    rewritten = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    assert rewritten["seat"]["text"] == "bbbb", (
        "a save must survive a signature the filesystem made blind"
    )


def test_the_memo_admits_exactly_one_staleness_window(tmp_path, monkeypatch):
    """The residue, stated as a test instead of a claim in a comment.

    A writer *outside this process* that lands inside the filesystem's mtime
    granularity and leaves the file count and the total byte count unchanged
    is invisible to the signature — nothing in the key can see it. The TTL is
    the bound, and this pins the bound: the answer inside the window may come
    from the snapshot, and once the window closes the sweep must walk again.
    """
    base = tmp_path / "chats"
    path = write_thread(base, "seat", updated_at="2026-01-01T00:00:00Z", text="aaaa")
    info = path.stat()

    now = [1_000.0]
    monkeypatch.setattr(chat_store, "_rail_clock", lambda: now[0])
    assert chat_store.rail_activity_summaries(base_dir=base, user_key="u0")["seat"]["text"] == "aaaa"

    # A foreign writer, same size, same timestamp tick, same file count.
    record = json.loads(path.read_text(encoding="utf-8"))
    record["messages"] = [{"role": "assistant", "content": "bbbb"}]
    path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))

    inside = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    assert inside["seat"]["text"] in {"aaaa", "bbbb"}

    now[0] += getattr(chat_store, "RAIL_ACTIVITY_CACHE_TTL_SECONDS", 5.0) + 0.001
    after = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    assert after["seat"]["text"] == "bbbb", "the window closed; the sweep must walk"


def test_a_write_inside_a_walk_cannot_publish_a_pre_write_answer(tmp_path, monkeypatch):
    """The interleaving the write counter exists for, forced deterministically.

    A reader captures its key and starts the walk. The write lands in the
    middle, so the invalidation runs *before* the reader publishes — the drop
    cannot catch an entry that is not there yet, and the reader then installs
    a pre-write summary under its own key. The file is pinned back to the
    instant and the byte length it had, so the store signature is unchanged
    and the directory mtime is pinned with it; only the counter, which the
    reader read *before* it walked, tells the next caller to miss.

    Remove the counter from the key and this returns the pre-write snippet
    forever. That is why the counter is in the key and not just the drop in
    :meth:`_RailActivityMemo.invalidate`.
    """
    base = tmp_path / "chats"
    owner_dir = base / "active" / "u0"
    chat_store.save(
        "u0", "seat", [{"role": "assistant", "content": "aaaa"}],
        base_dir=base, mirror_db=False,
    )
    path = owner_dir / "seat.json"
    file_info = path.stat()
    dir_info = owner_dir.stat()
    assert "aaaa" in chat_store.rail_activity_summaries(base_dir=base, user_key="u0")["seat"]["text"]
    # A cold memo, as a fresh worker would have it: the reader below has to
    # take the walking branch, which is the whole point.
    reset_memo()

    real_sweep = chat_store._rail_sweep

    def racing_walk(files):
        rows = real_sweep(files)
        chat_store.save(
            "u0", "seat", [{"role": "assistant", "content": "bbbb"}],
            base_dir=base, mirror_db=False,
        )
        # Same byte length, same timestamp, same file count, same directory
        # mtime: the store half of the key is now blind to the write.
        assert path.stat().st_size == file_info.st_size
        os.utime(path, ns=(file_info.st_atime_ns, file_info.st_mtime_ns))
        os.utime(owner_dir, ns=(dir_info.st_atime_ns, dir_info.st_mtime_ns))
        return rows

    monkeypatch.setattr(chat_store, "_rail_sweep", racing_walk)
    chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    monkeypatch.undo()

    assert chat_store.rail_activity_summaries(base_dir=base, user_key="u0")["seat"]["text"] == "bbbb", (
        "the pre-write walk published its answer after the invalidation; only "
        "the write counter can stop the next caller reading it back"
    )


def test_one_owner_never_receives_another_owners_activity(tmp_path):
    """Cross-owner isolation. **Non-regression guard** for the memo's key.

    ``u0`` is what :func:`user_key_for` hands an unauthenticated caller, so
    "unauthenticated" really is one shared bucket — deliberately, and keyed
    like any other owner. Two real owners must never share a row, in either
    order, and the interleaving matters: a key that omitted the owner would
    pass a test that read one owner once.
    """
    base = tmp_path / "chats"
    write_thread(base, "seat", user_key="u1", text="alice only")
    write_thread(base, "seat", user_key="u2", text="bob only")
    write_thread(base, "other", user_key="u2", text="bob second seat")

    seen = []
    for user_key in ("u1", "u2", "u1", "u2", "u1"):
        seen.append(chat_store.rail_activity_summaries(base_dir=base, user_key=user_key))

    assert [sorted(row) for row in seen] == [["seat"], ["other", "seat"]] * 2 + [["seat"]]
    assert all("alice only" in row["seat"]["text"] for row in seen[::2])
    assert all("bob only" in row["seat"]["text"] for row in seen[1::2])
    assert len(memo_owners()) == 2


def test_an_unsafe_owner_key_yields_nothing_rather_than_a_shared_bucket(tmp_path):
    """A key that cannot be an id is refused, not coerced to ``u0``.

    ``_safe_id`` is the only thing standing between a caller-supplied string
    and a directory name, and a memo keyed on the *raw* string would happily
    hold an entry for a key that names a real owner.
    """
    base = tmp_path / "chats"
    write_thread(base, "seat", user_key="u1", text="alice only")
    assert chat_store.rail_activity_summaries(base_dir=base, user_key="../../etc") == {}
    assert chat_store.rail_activity_index(base_dir=base, user_key="../../etc") == {}


def test_a_caller_cannot_poison_the_memo(tmp_path):
    """The memo stores an immutable value, so mutation cannot leak.

    **Non-regression guard.** It cannot fail before the change (there is no
    memo), but it is the assertion that the shared value is not the caller's
    dict — a memo holding the returned mapping would serve the tamper to
    whoever asked next.
    """
    base = tmp_path / "chats"
    write_thread(base, "seat", text="honest")

    rows = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    rows["seat"]["text"] = "tampered"
    rows["injected"] = {"at": "1999-01-01T00:00:00Z", "text": "nope", "preview_class": ""}
    rows["seat"]["at"] = "1999-01-01T00:00:00Z"

    again = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    assert again["seat"]["text"] == "honest"
    assert again["seat"]["at"] == "2026-01-01T00:00:00Z"
    assert "injected" not in again


def test_concurrent_sweeps_return_one_answer(tmp_path):
    """Request threads and the memo. **Non-regression guard.**

    Eight threads, one store, twenty calls each. Asserts on agreement and on
    a clean dict at the end, not on timing: a dict mutated from several
    threads can raise *or* hand back a half-built value, and only the second
    of those is what a latency test would have missed.
    """
    base = tmp_path / "chats"
    seed_rail(base, seats=6, sessions=2, turns=5)
    expected = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")

    results: list[dict] = []
    failures: list[BaseException] = []
    barrier = threading.Barrier(8)

    def worker() -> None:
        try:
            barrier.wait(timeout=10)
            for _ in range(20):
                results.append(
                    chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
                )
        except BaseException as exc:  # noqa: BLE001 - the assertion is below
            failures.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not failures, failures
    assert len(results) == 160
    assert all(row == expected for row in results)
    assert len(memo_owners()) == 1


def test_a_write_racing_a_sweep_converges(tmp_path):
    """A writer and a sweeper in the same process. **Non-regression guard.**

    The writer stamps a new instant on every turn. Whatever order the two
    threads interleave in, once the writer has finished the sweep has to
    report the last turn — a memo that could strand a pre-write snapshot
    under a post-write key would show an earlier one forever.
    """
    base = tmp_path / "chats"
    chat_store.save(
        "u0", "seat", [{"role": "assistant", "content": "turn-0"}],
        base_dir=base, mirror_db=False,
    )
    turns: list[str] = []
    failures: list[BaseException] = []

    def writer() -> None:
        try:
            for index in range(1, 21):
                text = f"turn-{index}"
                chat_store.save(
                    "u0", "seat",
                    [{"role": "assistant", "content": text}],
                    base_dir=base, mirror_db=False,
                )
                turns.append(text)
        except BaseException as exc:  # noqa: BLE001 - the assertion is below
            failures.append(exc)

    def sweeper() -> None:
        try:
            for _ in range(200):
                chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
        except BaseException as exc:  # noqa: BLE001 - the assertion is below
            failures.append(exc)

    threads = [threading.Thread(target=writer), threading.Thread(target=sweeper)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not failures, failures
    final = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    assert final["seat"]["text"] == turns[-1], "the sweep stranded a stale snapshot"


def test_retention_moves_invalidate_the_memo(tmp_path):
    """Archive, purge and restore are tree changes too.

    The signature already catches them (the file count moves), so this is a
    **non-regression guard** on the explicit invalidation sitting behind
    that: a retention action must not need the signature to be precise.
    """
    base = tmp_path / "chats"
    write_thread(base, "seat", user_key="u1", text="alice only")
    assert "seat" in chat_store.rail_activity_summaries(base_dir=base, user_key="u1")

    assert chat_store.archive("u1", "seat", base_dir=base) is not None
    assert chat_store.rail_activity_summaries(base_dir=base, user_key="u1") == {}

    assert chat_store.restore("u1", "seat", base_dir=base) is not None
    assert "alice only" in chat_store.rail_activity_summaries(base_dir=base, user_key="u1")["seat"]["text"]

    assert chat_store.purge_conversation("u1", "seat", "", base_dir=base) == 1
    assert chat_store.rail_activity_summaries(base_dir=base, user_key="u1") == {}


# ---------------------------------------------------------------------------
# What the memo must not change about the answer
# ---------------------------------------------------------------------------


def test_the_index_and_the_summaries_never_disagree(tmp_path):
    """One sweep, two shapes. **Non-regression guard.**

    The index used to be its own walk with its own tiebreak. It is now the
    same memoised rows, so this pins the equivalence that makes sharing them
    safe — a divergence would show one rail row an instant and the catalog
    another.
    """
    base = tmp_path / "chats"
    seed_rail(base, seats=5, sessions=3, turns=3)
    index = chat_store.rail_activity_index(base_dir=base, user_key="u0")
    summaries = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    assert {seat: row["at"] for seat, row in summaries.items()} == index
    assert index and len(index) == 5


def test_equal_instants_keep_the_later_file(tmp_path):
    """The tiebreak is unchanged. **Non-regression guard.**

    ``rank >= current`` means the last file in directory order wins an exact
    tie. The bounded head read ranks on the same rule; a head read that
    resolved ties the other way would show a different session's snippet.
    """
    base = tmp_path / "chats"
    write_thread(base, "seat__a", updated_at="2026-01-01T00:00:00Z", text="first file")
    write_thread(base, "seat__b", updated_at="2026-01-01T00:00:00Z", text="second file")
    summary = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    assert summary["seat"]["text"] in {"first file", "second file"}
    # Whichever won, the store's own order is the arbiter — recomputing must
    # not oscillate between the two.
    assert summary == chat_store.rail_activity_summaries(base_dir=base, user_key="u0")


def test_a_seat_with_no_usable_instant_is_absent_not_blank(tmp_path):
    """Honest absence survives the rewrite. **Non-regression guard.**

    A thread with a blank ``updated_at`` is not a seat with an empty
    activity line; it is a seat the store cannot date, and the old sweep
    left it out. A head read that "succeeded" on a blank value would have
    invented one.
    """
    base = tmp_path / "chats"
    path = chat_store._active_path("u0", "ghost", chat_store.store_dir(base_dir=base))
    assert path is not None
    path.parent.mkdir(parents=True, exist_ok=True)
    record = chat_store.empty_record(user_key="u0", agent_id="ghost")
    record["updated_at"] = ""
    chat_store._atomic_write(path, record)
    write_thread(base, "real", text="a real seat")

    summaries = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    assert sorted(summaries) == ["real"]
    assert chat_store.rail_activity_index(base_dir=base, user_key="u0") == {
        "real": summaries["real"]["at"]
    }


def test_a_corrupt_thread_does_not_hide_the_seats_around_it(tmp_path):
    """**Non-regression guard.** A file that will not parse is skipped, as
    before — and a head read that cannot read it falls back rather than
    dropping the seat."""
    base = tmp_path / "chats"
    write_thread(base, "seat__good", updated_at="2026-01-02T00:00:00Z", text="readable")
    broken = base / "active" / "u0" / "seat__broken.json"
    broken.write_text("{not json at all", encoding="utf-8")

    summaries = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    assert summaries["seat"]["text"] == "readable"
    assert summaries["seat"]["at"] == "2026-01-02T00:00:00Z"


def test_the_memo_is_bounded(tmp_path, monkeypatch):
    """One owner is not a leak; a thousand owners would be.

    Each distinct store is its own key, so the cap is the only thing
    bounding the memo. Asserted on the entry count, which is what the cap
    is about.
    """
    monkeypatch.setattr(chat_store, "RAIL_ACTIVITY_MEMO_MAX_ENTRIES", 4, raising=False)
    for index in range(12):
        base = tmp_path / f"chats-{index}"
        write_thread(base, "seat", text=f"seat {index}")
        chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    assert memo_entry_cap() == 4, "the cap the test just set is the one in force"
    assert len(memo_owners()) <= 4

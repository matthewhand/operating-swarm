"""Record and verify the CLI-session-notice corpus the frontend twin must agree with.

The divergence this exists to name
----------------------------------
``webui/frontend/src/lib/chatTranscript.ts`` is the browser twin of this module's
matchers, and a twin is only worth having if the two halves agree on what a
line *is*. They had drifted, and the drift was one-sided in the worst direction:

* ``_RECOVERED_SESSION_RE`` — the honest line a turn emits when its stored CLI
  session had gone — had no counterpart at all;
* ``_WORKSPACE_GONE_SESSION_RE``, added with the stale-workspace guard, had no
  counterpart either;
* the optional ``(?: on \\S+)?`` suffix, which every one of the five producers
  appends for a remote seat, was missing from all of the twin's patterns;
* ``is_new_cli_session_notice`` counted both recovery lines as *fresh* sessions
  and the twin's ``isNewCliSessionNoticeText`` did not.

So the lines the backend was writing went unrecognised in the browser. That is
not cosmetic: ``insertCliSessionNotice`` only places a notice as session chrome
— immediately before the reply it explains — when the line is recognised. An
unrecognised one is appended as an ordinary status row instead, and the operator
loses the single sentence that says why their seat stopped resuming.

How the two halves are held together
------------------------------------
A duplicated grammar is a duplicated *opinion* about it, and opinions drift. So
this file does not restate the grammar — it asks the matcher, once, what it does,
and the frontend consumes the answer:

    tests/fixtures/cli_session_notice_parity.json        <- the recorded answer
    tests/core/test_cli_session_notice_parity.py         <- this file, verifies it
    webui/frontend/src/lib/__tests__/cliSessionNoticeParity.test.ts

The verifier is what keeps the record honest. If a pattern here changes, the
record stops matching and this test fails naming the lines that moved; if the
TypeScript twin changes, the vitest file fails against the same record.

Three assertions, because a record alone is only half a claim
------------------------------------------------------------
1. The record matches what the matchers say today (re-derived, never transcribed
   by hand — a transcription is exactly the second source of truth that caused
   the divergence).
2. The record lists every line in :data:`CORPUS`, in that order — so a line
   cannot be added or dropped without stating why it belongs here.
3. Every line the real producers emit is in :data:`CORPUS`. Without this the
   corpus could drift into a set of hand-written shapes that no backend code
   ever writes, and the parity would be green against copy nobody ships.

To re-record after an intentional change to a pattern::

    SWARM_WRITE_CLI_SESSION_NOTICE_PARITY=1 uv run pytest tests/core/test_cli_session_notice_parity.py
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from swarm.core.chat_transcript import (
    is_cli_session_notice,
    is_new_cli_session_notice,
)
from swarm.core.cli_session_error import (
    forked_native_session_notice_text,
    missing_session_notice_text,
    workspace_gone_notice_text,
)
from swarm.core.cli_sessions import session_notice_text

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "cli_session_notice_parity.json"
WRITE_ENV = "SWARM_WRITE_CLI_SESSION_NOTICE_PARITY"

#: The CLI name every corpus line is written against. Must equal the fixture's
#: ``cli`` so a corpus line can be attributed to a producer below.
CLI = "echo"

#: A remote seat's label. Opaque and non-resolving on purpose — the corpus pins
#: the *shape* of the ``on <label>`` suffix, not any deployment's topology.
HOST = "remote"

#: ``(line, why)``. Positives first so the two directions read in order: what
#: must match, then what must not.
CORPUS: tuple[tuple[str, str], ...] = (
    ("Started a new echo session.", "the common case, verbatim from the producer"),
    (
        "Started a new echo session on remote.",
        "remote seat: every producer appends the `on <label>` suffix",
    ),
    ("Started a new echo session", "the trailing period is optional"),
    ("Started a new echo-cli session.", "the CLI name may carry punctuation"),
    ("Resumed echo session.", "chrome, but not a *fresh* session"),
    ("Resumed echo session on remote.", "resume with the suffix"),
    (
        "The previous echo session was gone; started a new echo session.",
        "recovered from a lost stored session",
    ),
    (
        "The previous echo session was gone; started a new echo session on remote.",
        "recovered, remote seat",
    ),
    (
        "The previous echo session's workspace is gone; started a new echo session.",
        "stale-workspace guard: the directory was deleted, so no resume was tried",
    ),
    (
        "The previous echo session's workspace is gone; started a new echo session on remote.",
        "stale-workspace guard, remote seat",
    ),
    (
        "The previous echo session workspace is gone; started a new echo session.",
        "apostrophe-less shape the pattern accepts; no producer emits it, and "
        "pinning it is what stops the twin quietly dropping it",
    ),
    (
        "The live echo session on this thread is busy; started a separate echo session.",
        "fork guard: the thread's native session is held by a live process, so "
        "the turn started a separate one instead of resuming concurrently",
    ),
    (
        "The live echo session on this thread is busy; started a separate echo session on remote.",
        "fork guard, remote seat",
    ),
    (
        "THE LIVE ECHO SESSION ON THIS THREAD IS BUSY; STARTED A SEPARATE ECHO SESSION.",
        "fork guard: both matchers ignore case",
    ),
    (
        "The live echo session is busy; started a separate echo session.",
        "no `on this thread` clause: the guard's line always carries it, and "
        "pinning the shorter shape stops a looser regex from adopting it",
    ),
    (
        "THE PREVIOUS ECHO SESSION WAS GONE; STARTED A NEW ECHO SESSION.",
        "both matchers ignore case",
    ),
    (
        "Started a new grok session (antigravity → grok). No prior context to carry from antigravity.",
        "the dropdown hop notice — a different predicate (hopNoticeCovers) "
        "covers it, and it is not a session-notice line",
    ),
    (
        "The previous build cache was gone; started a new build.",
        "prose that merely contains `was gone`",
    ),
    ("The previous echo session was gone", "truncated: no second clause"),
    (
        "The previous echo session was gone; started a new echo session on a remote host with a long name.",
        "`on <label>` takes one run, not a phrase",
    ),
    (
        "I checked and the previous echo session was gone; started a new echo session.",
        "leading prose: the match is anchored at the start",
    ),
    (
        "The previous echo session was gone; started a new echo session. Also, the sandbox was reset.",
        "trailing prose: anchored at the end",
    ),
    (
        "The previous echo session workspace was gone; started a new echo session.",
        "tense: `workspace was gone` is not the guard's line",
    ),
    (
        "The previous echo session's workspace is missing; started a new echo session.",
        "the guard says `is gone`",
    ),
    ("Started a new echo session for the second time.", "trailing prose on a new-session line"),
    ("Resumed the previous echo session.", "not the resume form"),
    (
        "The repo I was reading was gone, so I regenerated the index.",
        "ordinary assistant prose containing `was gone` — the case that would "
        "otherwise promote unrelated assistant text into a fake turn",
    ),
    ("", "nothing at all"),
    ("   ", "whitespace trims to nothing"),
)


def _recorded() -> dict:
    return {
        "cli": CLI,
        "lines": [
            {
                "text": text,
                "is_cli_session_notice": is_cli_session_notice(text),
                "is_new_cli_session_notice": is_new_cli_session_notice(text),
            }
            for text, _why in CORPUS
        ],
    }


def _write() -> None:
    FIXTURE.write_text(json.dumps(_recorded(), indent=2, ensure_ascii=False) + "\n")


def test_the_record_matches_the_matchers():
    if os.environ.get(WRITE_ENV):
        _write()
    record = json.loads(FIXTURE.read_text())
    assert record["cli"] == CLI
    recorded = record["lines"]
    expected = _recorded()["lines"]
    drift = [
        (got["text"], got["is_cli_session_notice"], got["is_new_cli_session_notice"], want)
        for got, want in zip(recorded, expected, strict=True)
        if got != want
    ]
    assert not drift, (
        "the CLI session notice record no longer says what the matchers say. "
        "Either a pattern in swarm/core/chat_transcript.py changed, or the twin "
        "in webui/frontend/src/lib/chatTranscript.ts is now the one that is "
        f"wrong. Re-record with: {WRITE_ENV}=1 uv run pytest "
        "tests/core/test_cli_session_notice_parity.py\n"
        f"drifted: {drift!r}"
    )


def test_the_record_covers_exactly_the_corpus_in_order():
    """Every line earns its place; nothing is here without a stated reason."""
    record = json.loads(FIXTURE.read_text())
    assert [row["text"] for row in record["lines"]] == [text for text, _ in CORPUS]
    for text, why in CORPUS:
        assert why.strip(), f"corpus line without a stated reason: {text!r}"


def test_every_line_a_producer_emits_is_in_the_corpus():
    """Closes producers → corpus, so parity is never green against unshipped copy.

    Subset direction only: the corpus deliberately holds lines no producer
    writes (the near-miss prose, the optional-period form), but it may not be
    missing one that it does.
    """
    produced = {
        session_notice_text(CLI, resumed=False),
        session_notice_text(CLI, resumed=False, host=HOST),
        session_notice_text(CLI, resumed=True),
        session_notice_text(CLI, resumed=True, host=HOST),
        missing_session_notice_text(CLI),
        missing_session_notice_text(CLI, host=HOST),
        workspace_gone_notice_text(CLI),
        workspace_gone_notice_text(CLI, host=HOST),
        forked_native_session_notice_text(CLI),
        forked_native_session_notice_text(CLI, host=HOST),
    }
    absent = sorted(produced - {text for text, _ in CORPUS})
    assert not absent, (
        f"the backend writes {absent!r} but the corpus does not pin them, so "
        "the frontend twin is free to keep disagreeing about real copy. Add "
        "them to CORPUS and re-record the fixture."
    )


def test_both_recovery_lines_are_recognised_as_session_chrome():
    """The two lines whose absence from the twin was the defect."""
    for text in (
        missing_session_notice_text(CLI),
        workspace_gone_notice_text(CLI),
        forked_native_session_notice_text(CLI),
    ):
        assert is_cli_session_notice(text), text
        assert is_new_cli_session_notice(text), text


def test_the_fork_line_is_not_read_as_a_resume():
    """A fork announces a new session; nothing was resumed.

    Pinned because the transcript reorders a notice relative to the reply it
    explains using exactly these two predicates, and a fork line that answered
    ``is_new_cli_session_notice`` False would be dropped from the fresh-session
    path while still counting as chrome.
    """
    forked = forked_native_session_notice_text(CLI)
    assert is_new_cli_session_notice(forked) is True
    assert is_cli_session_notice(forked) is True
    assert "Resumed" not in forked


def test_prose_that_merely_looks_like_a_notice_is_not_one():
    for text in (
        "The repo I was reading was gone, so I regenerated the index.",
        "The previous build cache was gone; started a new build.",
        "I checked and the previous echo session was gone; started a new echo session.",
        "The previous echo session was gone; started a new echo session. Also, the sandbox was reset.",
    ):
        assert not is_cli_session_notice(text), text
        assert not is_new_cli_session_notice(text), text

"""CLI session ids — owned by the CLI, tracked next to the chat thread.

API / Django conversation ids are Swarm-owned. Remote harnesses keep the
remote's session. This module stores only the **CLI's** session id so the
next send can pass ``--resume`` / ``--session`` / ``exec resume`` and the
CLI restores its own context.

Ids are persisted on the chat thread's own JSON record (``cli_sessions``),
keyed by CLI name — one id per (thread, CLI), never one per agent, so two
unrelated conversations in the same seat cannot resume each other's session.
Nothing here stores secrets, API keys, or env dumps.

The **workspace** an id was minted in is persisted next to it
(``cli_session_workspaces``), because a CLI session is not only an id: for
most harnesses the directory it ran in *is* part of where the session lives,
so replaying an id whose workspace has since been deleted fails on every
subsequent turn. See :func:`session_workspace_missing` for the proactive
check and :func:`is_resume_failure_text` for the reactive backstop.
"""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any

from swarm.core import chat_store
from swarm.core.cli_adapter import CliResult

logger = logging.getLogger(__name__)

SESSION_TOKEN = "{session_id}"

# Tracked ACP close tasks so a running loop does not drop them (or hide errors).
_ACP_CLOSE_TASKS: set[Any] = set()

# Id-shaped tokens only. Reject assignments, whitespace, and common secret prefixes.
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_SECRET_PREFIX = re.compile(
    r"^(?i:sk-|gsk_|xai-|AIza|ghp_|github_pat_|xox[baprs]-|Bearer )"
)

# Default JSON paths tried after any per-CLI list (Claude often uses session_id
# even when parse is json:.result).
DEFAULT_SESSION_ID_PATHS = (
    ".session_id",
    ".sessionId",
    ".thread_id",
    ".conversation_id",
    ".session.id",
    ".session",
)

# "no conversation" matches Claude's "No conversation found with session ID".
# The bare phrase "conversation found" also matches ordinary replies
# ("The conversation found the regression") and is not a needle.
_RESUME_FAILURE_NEEDLES = (
    "no conversation",
    "session not found",
    "unknown session",
    "invalid session",
    "expired session",
    "cannot resume",
    "failed to resume",
    "no such session",
    "unable to resume",
    "resume failed",
)

# Nouns that make a message *about a session* rather than about anything else.
# Deliberately generic: a harness is free to call the thing it restores a
# session, a conversation, or a thread, and none of those words is a promise
# about how the rest of the sentence is worded.
_SESSION_NOUNS = ("session", "conversation", "thread", "resume", "conversation_id")

# Absolute-path-shaped tokens: a leading separator, then anything that is not
# whitespace or a character a path would not contain inside an error message.
# Both quote styles are excluded so ``'/a/b'`` and ``"/a/b"`` both resolve to
# the bare path rather than a path with a quote glued to one end.
_PATH_IN_TEXT_RE = re.compile(r"""(?<![\w.\-])((?:[A-Za-z]:[\\/]|/)[^\s'"()<>,;\]]+)""")

# Shortest path worth testing: a bare ``/`` is not a vanished workspace, and a
# single-character path is noise. Long enough to require a real segment.
_MIN_VANISHED_PATH_LEN = 2

# The one gap in the structural rule: a harness that reports the loss without
# printing the path leaves nothing to ``stat``. Covered here as two small
# vocabularies rather than a list of sentences — a fixed list of phrasings only
# covers the ones somebody already pasted in, whereas "names a directory" AND
# "says it is gone" is the grammar the message is actually built from. Still
# gated on a session noun, so a directory complaint from any other subsystem
# cannot match on its own.
_DIRECTORY_NOUNS = ("directory", "workspace", "folder", "project dir", "cwd")
_LOST_PHRASES = (
    "no longer exists",
    "does not exist",
    "doesn't exist",
    "no such",
    "was removed",
    "has been removed",
    "was deleted",
    "has been deleted",
    "is missing",
    "has been moved",
    "was moved",
)


def _names_a_session(text: str) -> bool:
    return any(noun in text for noun in _SESSION_NOUNS)


def vanished_path_in_text(text: str) -> str | None:
    """First absolute path in *text* that does not exist, or ``None``.

    This is the structural half of the classifier. A harness that reports
    ``Session "x" belongs to a directory that no longer exists (/p/q)`` says
    nothing any fixed needle list can pin down, but the *path* it names is a
    fact about the filesystem rather than a phrase: if the directory it quotes
    is gone, the message is about a vanished workspace whatever the words
    around it are. That is what makes the check survive a harness rewording
    itself — see :func:`is_resume_failure_text`.
    """
    for candidate in _PATH_IN_TEXT_RE.findall(text or ""):
        # Strip trailing sentence punctuation the regex cannot exclude,
        # e.g. ``(/p/q).`` or ``(/p/q,``.
        cleaned = candidate.rstrip(".:!]")
        if len(cleaned) < _MIN_VANISHED_PATH_LEN:
            continue
        try:
            if not Path(cleaned).expanduser().exists():
                return cleaned
        except (OSError, ValueError):
            # Undecodable / over-long / permission-denied: not evidence.
            continue
    return None


def sanitize_cli_session_id(raw: Any) -> str | None:
    """Return a storeable CLI session id, or None if it looks unsafe / secret.

    Rejects leading ``-`` (``--help``) and leading ``.`` (``.``, ``..``) so
    an id cannot become a flag or a path hop. Mid-id dashes stay valid for
    UUIDs.
    """
    if raw is None:
        return None
    if isinstance(raw, (bool, dict, list)):
        return None
    text = str(raw).strip()
    if not text or len(text) > 128:
        return None
    if text.startswith("-") or text.startswith("."):
        return None
    if any(ch in text for ch in ("=", " ", "\n", "\t", "/", "\\")):
        return None
    if _SECRET_PREFIX.match(text):
        return None
    if not _SESSION_ID_RE.match(text):
        return None
    return text


def _iter_json_blobs(stdout: str, *, loads=json.loads):
    text = (stdout or "").strip()
    if not text:
        return
    try:
        yield loads(text)
        return
    except json.JSONDecodeError:
        pass
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            yield loads(line)
        except json.JSONDecodeError:
            continue


def extract_session_id(stdout: str, paths: list[str] | None = None) -> str | None:
    """Best-effort session id from JSON or JSONL stdout. Last match wins."""
    from swarm.core.cli_adapter import _extract_json_path

    ordered: list[str] = []
    for path in list(paths or []) + list(DEFAULT_SESSION_ID_PATHS):
        if path and path not in ordered:
            ordered.append(path)
    found: str | None = None
    for blob in _iter_json_blobs(stdout):
        items = blob if isinstance(blob, list) else [blob]
        for item in items:
            if not isinstance(item, dict):
                continue
            for path in ordered:
                try:
                    value = _extract_json_path(item, path)
                except (KeyError, IndexError, TypeError, ValueError):
                    continue
                sid = sanitize_cli_session_id(value)
                if sid:
                    found = sid
    return found


def extract_exact_session_id(stdout: str, paths: list[str] | None = None) -> str | None:
    """Return the sole valid identity across structured provider output."""
    from swarm.core.cli_adapter import _extract_json_path

    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("Duplicate field in native continuation output.")
            result[key] = value
        return result

    def load_unique(text):
        return json.loads(text, object_pairs_hook=unique_object)

    paths = paths or DEFAULT_SESSION_ID_PATHS
    container_paths = {path for path in paths if any(other.startswith(path + ".") for other in paths)}
    identities: set[str] = set()
    try:
        for blob in _iter_json_blobs(stdout, loads=load_unique):
            for item in blob if isinstance(blob, list) else [blob]:
                if not isinstance(item, dict):
                    continue
                for path in paths:
                    try:
                        value = _extract_json_path(item, path)
                    except (KeyError, IndexError, TypeError, ValueError):
                        continue
                    if value is None or (path in container_paths and isinstance(value, dict)):
                        continue
                    if not isinstance(value, str) or sanitize_cli_session_id(value) != value:
                        return None
                    identities.add(value)
    except ValueError:
        return None
    return identities.pop() if len(identities) == 1 else None


def is_resume_failure_text(text: str) -> bool:
    """True when error copy looks like a missing/expired CLI session.

    Two independent signals, because either alone is too narrow:

    1. the needle list — the wording harnesses have actually been observed to
       use for a pruned or unknown session;
    2. **structure** — the message names a session *and* quotes an absolute
       path that is not there. A workspace that has been deleted takes the
       session with it, and harnesses describe that in their own words
       ("belongs to a directory that no longer exists", "working directory
       was removed", "no such directory"). Nothing about the phrasing is
       load-bearing; the missing directory is.

    (2) is what generalises to a harness nobody has read the source of. Its
    one gap is a harness that reports the failure *without naming a path* —
    nothing on the wire to key off. :func:`session_workspace_missing` covers
    that case by checking the directory Swarm itself recorded, with no error
    text involved at all.

    **``text`` is case-folded for the vocabulary rules only.** The structural
    rule hands the path to the filesystem, and a filesystem path is
    case-sensitive on every platform Swarm runs on that is not a Mac: fold it
    and a directory with an upper-case letter in its name can never be found, so
    every session-shaped message that quoted one would come back as a vanished
    workspace — the seat would drop a live session id and tell the operator
    their session was gone. Callers must therefore pass the message as printed.
    """
    blob = (text or "").lower()
    if any(needle in blob for needle in _RESUME_FAILURE_NEEDLES):
        return True
    if not _names_a_session(blob):
        return False
    # Second shape of the same class, for a harness that says it lost the
    # directory without printing it. Three-way conjunction, not a phrase list.
    if any(noun in blob for noun in _DIRECTORY_NOUNS) and any(
        phrase in blob for phrase in _LOST_PHRASES
    ):
        return True
    # Deliberately ``text``, not ``blob`` — see the note above.
    return vanished_path_in_text(text or "") is not None


def session_workspace_missing(recorded_workspace: str | None) -> bool:
    """True when a stored session's workspace directory is no longer there.

    The **proactive** half of the guard, and the one that needs no error text.
    A CLI session id Swarm recorded is only meaningful inside the directory it
    was minted in; Swarm knows that directory because Swarm created it and
    stored it next to the id. When it has been deleted — most often because it
    was an auto-minted per-run workspace, which is removed when the run ends —
    the id cannot be resumed, and discovering that by replaying it produces the
    failed turn the operator has to interpret by hand.

    A blank record is **not** missing. Threads written before the workspace was
    stored have nothing to compare, so they keep today's behaviour and fall
    through to :func:`is_resume_failure_text`.

    Only harnesses that declare their sessions workspace-scoped should call
    this; see :func:`swarm.core.cli_catalog.session_workspace_scoped`.
    """
    text = str(recorded_workspace or "").strip()
    if not text:
        return False
    try:
        return not Path(text).expanduser().is_dir()
    except (OSError, ValueError):
        # An undecodable or over-long path is not evidence of deletion.
        return False


def is_resume_failure(result: CliResult) -> bool:
    """True when a resumed CLI run looks like a missing/expired session."""
    if result.ok:
        return False
    blob = f"{result.error or ''} {result.stderr or ''} {result.text or ''}"
    return is_resume_failure_text(blob)


def resolve_thread(
    params: dict[str, Any] | None, *, default_agent: str
) -> tuple[str, str] | None:
    """``(user_key, agent_id)`` for the chat thread, or None if unknown.

    Prefer the websocket identity (``user_key`` + ``agent``). API callers can
    pass ``conversation_id`` / ``thread`` and we persist under ``_api``.
    """
    params = params or {}
    user_key = str(params.get("user_key") or "").strip()
    agent = str(
        params.get("agent") or params.get("agent_id") or default_agent or ""
    ).strip()
    conversation_id = str(
        params.get("conversation_id") or params.get("thread") or ""
    ).strip()
    if user_key and agent:
        return user_key, chat_store.normalize_agent_id(agent)
    if conversation_id:
        return "_api", chat_store.normalize_agent_id(conversation_id)
    return None


def thread_session_id(
    user_key: str,
    agent_id: str,
    conversation_id: str = "",
    base_dir: Path | None = None,
) -> str:
    """The ``chat_store`` session stem that holds this thread's transcript.

    Thin alias for :func:`chat_store.session_stem_for_conversation`, which is
    now the single copy of the file-layout rule. This module used to re-derive
    it here and ``chat_repository._session_id_for`` derived it again, and the
    two copies had drifted: this one honoured a layout already on disk, that
    one only predicted. A CLI id written to the file the transcript is *not*
    in is invisible to the next turn, which then starts a fresh host session
    every follow-up — and the same drift is what made the metadata
    read below answer with the agent's default file.
    """
    return chat_store.session_stem_for_conversation(
        user_key, agent_id, conversation_id, base_dir=base_dir
    )


def get_cli_session(
    user_key: str,
    agent_id: str,
    cli_name: str,
    *,
    conversation_id: str = "",
    session_id: str = "",
    base_dir: Path | None = None,
) -> str | None:
    """Stored CLI session id for this chat thread + CLI, or None."""
    # Read the conversation's OWN record first. A conversation-scoped
    # lookup alone is not enough: it scans the agent's files newest-first, and
    # ``_iso`` only has second resolution, so which file answers is a coin
    # flip whenever an id was written to the wrong one.
    stem = session_id or thread_session_id(
        user_key, agent_id, conversation_id, base_dir=base_dir
    )
    record = None
    if stem:
        record = chat_store.load(
            user_key, agent_id, session_id=stem, base_dir=base_dir
        )
    if not record:
        record = chat_store.load(
            user_key,
            agent_id,
            conversation_id=conversation_id,
            session_id=session_id,
            base_dir=base_dir,
        )
    if not record:
        return None
    sessions = chat_store.normalize_cli_sessions(record.get("cli_sessions"))
    return sessions.get(chat_store.normalize_agent_id(cli_name))


def _load_thread_record(
    user_key: str,
    agent_id: str,
    conversation_id: str,
    session_id: str,
    base_dir: Path | None,
) -> dict[str, Any]:
    """The thread's own record, resolved the one way both readers resolve it.

    ``get_cli_session`` and ``get_cli_session_workspace`` must not drift apart
    on *which file* answers — a workspace read from a different file than the id
    it belongs to is a guess about a guess. One loader, two callers.
    """
    stem = session_id or thread_session_id(
        user_key, agent_id, conversation_id, base_dir=base_dir
    )
    record = None
    if stem:
        record = chat_store.load(
            user_key, agent_id, session_id=stem, base_dir=base_dir
        )
    if not record:
        record = chat_store.load(
            user_key,
            agent_id,
            conversation_id=conversation_id,
            session_id=session_id,
            base_dir=base_dir,
        )
    return record or {}


def get_cli_session_workspace(
    user_key: str,
    agent_id: str,
    cli_name: str,
    *,
    conversation_id: str = "",
    session_id: str = "",
    base_dir: Path | None = None,
) -> str | None:
    """Workspace directory recorded for this thread's CLI session, or None.

    ``None`` for a thread that never recorded one — the value
    :func:`session_workspace_missing` treats as "no evidence", not "gone".
    """
    record = _load_thread_record(
        user_key, agent_id, conversation_id, session_id, base_dir
    )
    if not record:
        return None
    workspaces = chat_store.normalize_cli_session_workspaces(
        record.get("cli_session_workspaces")
    )
    return workspaces.get(chat_store.normalize_agent_id(cli_name))


def put_cli_session(
    user_key: str,
    agent_id: str,
    cli_name: str,
    session_id: str | None,
    *,
    conversation_id: str = "",
    workdir: str | None = None,
    base_dir: Path | None = None,
) -> str | None:
    """Write or clear one CLI session id on the thread. Returns the stored id.

    ``workdir`` records the directory this id was minted in, so the next turn
    can tell a live session from one whose workspace has been deleted
    (:func:`session_workspace_missing`). It is recorded **with** the id and
    cleared **with** it: a workspace left behind by a cleared id would make a
    fresh session look like it belongs to a directory that no longer exists.

    A blank ``workdir`` writes no workspace rather than an empty string, so
    "not recorded" stays distinguishable from "recorded as nothing" on read.
    """
    sid = sanitize_cli_session_id(session_id)
    # Land the id on the record that owns THIS thread. Writing it to
    # the agent's default file instead leaves the conversation's own record
    # without a ``cli_sessions`` key, so the next turn reads nothing and starts
    # a fresh host session.
    #
    # The load below is scoped to the thread's own stem. There is deliberately
    # **no** fallback to the agent's default file, and no "hydrate the caller's
    # conversation from Django" fallback either: both of those read a
    # *different* conversation's turns and then, because this used to pass
    # those turns to ``chat_store.save(..., mirror_db=True)``, published them
    # under the caller's conversation id. One ``put_cli_session(conversation_id=B)``
    # then replaced B's canonical ``ChatMessage`` rows with A's content
    # (repro A), and it ran on *every successful CLI turn*.
    #
    # This is a metadata write. ``messages=None`` keeps the file's existing
    # transcript and skips the Django mirror; ``mirror_db=False`` makes that
    # unconditional, so a metadata write can never be a database write no
    # matter which code path reaches it later.
    stem = thread_session_id(user_key, agent_id, conversation_id, base_dir=base_dir)
    record = None
    if stem:
        record = chat_store.load(user_key, agent_id, session_id=stem, base_dir=base_dir)
    if record is None:
        record = chat_store.load(
            user_key,
            agent_id,
            conversation_id=conversation_id,
            base_dir=base_dir,
        )
    sessions = chat_store.normalize_cli_sessions((record or {}).get("cli_sessions"))
    workspaces = chat_store.normalize_cli_session_workspaces(
        (record or {}).get("cli_session_workspaces")
    )
    key = chat_store.normalize_agent_id(cli_name)
    if sid:
        sessions[key] = sid
        # A recorded workspace always belongs to the id being stored now. A
        # caller that persists an id without a workdir (an API write, a test)
        # therefore drops the previous workspace rather than leaving a
        # directory on record that the new id never ran in.
        if workdir:
            workspaces[key] = str(workdir)
        else:
            workspaces.pop(key, None)
    else:
        sessions.pop(key, None)
        workspaces.pop(key, None)
    chat_store.save(
        user_key,
        agent_id,
        None,
        conversation_id=conversation_id
        or (record or {}).get("conversation_id")
        or "",
        session_id=stem,
        cli_sessions=sessions,
        cli_session_workspaces=workspaces,
        base_dir=base_dir,
        mirror_db=False,
    )
    return sid


def clear_cli_session(
    user_key: str,
    agent_id: str,
    cli_name: str,
    *,
    conversation_id: str = "",
    base_dir: Path | None = None,
) -> None:
    put_cli_session(
        user_key,
        agent_id,
        cli_name,
        None,
        conversation_id=conversation_id,
        base_dir=base_dir,
    )
    try:
        import asyncio

        from swarm.core.acp_adapter import close_conversation_session

        async def _close() -> None:
            await close_conversation_session(
                conversation_id, cli_name,
                user_key=user_key, seat_id=chat_store.normalize_agent_id(agent_id),
            )

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            asyncio.run(_close())
        else:
            task = loop.create_task(_close())
            _ACP_CLOSE_TASKS.add(task)

            def _done(done: Any) -> None:
                _ACP_CLOSE_TASKS.discard(done)
                exc = done.exception() if not done.cancelled() else None
                if exc is not None:
                    logger.debug(
                        "ACP session close after clear_cli_session failed",
                        exc_info=exc,
                    )

            task.add_done_callback(_done)
    except Exception:
        logger.debug("ACP session close after clear_cli_session failed", exc_info=True)


def session_notice_text(cli_name: str, *, resumed: bool, host: str | None = None) -> str:
    """Honest user-facing line. Never claims restore unless we actually resumed.

    Remote/headless runs append ``on host:port`` when ``host`` is set.
    """
    suffix = f" on {host}" if str(host or "").strip() else ""
    if resumed:
        return f"Resumed {cli_name} session{suffix}."
    return f"Started a new {cli_name} session{suffix}."

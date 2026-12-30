"""REQ-167 — CLI agent Folder as process cwd (Phase 1 of workspace binding).

A user-configured Folder is an explicit working directory. It is not remapped
under the workspaces root (that would be a silent wrong cwd). Blank / unset
is not the Django process CWD: callers mint a marked per-run temp under
``SWARM_WORKSPACES_DIR`` (see ``resolve_workdir`` / REQ-171C-1).

**#2364 — a Section may carry a default Folder.** A seat filed into a Section
whose stored ``folder`` is set runs in that directory *when nothing more
specific says otherwise*. Precedence is in :func:`lookup_agent_folder`, and it
is a default chain rather than an override chain: an explicit per-request folder
and the seat's own stored Folder both beat it. Only CLI seats have a Folder at
all (:func:`resolve_agent_folder` is only ever reached from the CLI paths), so
the default is inert for the other seat kinds rather than a no-op special case.
"""

from __future__ import annotations

import logging
import re
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

from swarm.core.agent_sections import is_unassigned_section

FOLDER_COMMENT_RE = re.compile(r"^# Folder:\s*(.+)\s*$", re.MULTILINE)

# Mirror the SPA format check (Add-agent / manage Folder field).
INVALID_FOLDER_CHARS_RE = re.compile(r'[\0*?"<>|\r\n]')


class AgentFolderError(ValueError):
    """Configured Folder cannot be used as cwd. Message is user-visible."""


def folder_from_blueprint_code(code: str | None) -> str:
    """Parse ``# Folder: <path>`` from custom-blueprint source, or ``""``."""
    if not code:
        return ""
    match = FOLDER_COMMENT_RE.search(str(code))
    if not match:
        return ""
    return match.group(1).strip()


def raw_folder_from_params(params: dict[str, Any] | None) -> str:
    """``params.folder`` when set; blank otherwise.

    ``workdir`` / ``cwd`` stay on the confined per-request path. Folder is the
    agent-bound working directory and must not be remapped.
    """
    if not params:
        return ""
    raw = params.get("folder")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return ""


def lookup_agent_folder(
    agent_id: str | None,
    params: dict[str, Any] | None = None,
    principal: str | None = None,
) -> str:
    """First non-blank Folder: request params, agent settings, Section, blueprint.

    The order is the whole contract of #2364, and it is a *default* chain —
    every step down it can only supply a value the steps above did not:

    1. the request's explicit ``params.folder`` (what the operator typed at
       send time, and what a native Gemini/Codex resume pins),
    2. the seat's own stored Folder,
    3. the Folder of the Section the seat is filed into (#2364),
    4. a ``# Folder:`` comment on the seat's custom blueprint.

    So a Section folder is *defaulted to*, never imposed: it cannot move a seat
    whose own Folder is set, and it cannot override a per-request folder. Steps
    1 and 2 are checked before any preferences row is read, so the common
    case costs no database hit at all.

    ``principal`` names whose preferences row owns the sections, and it must be
    a value the server vouched for (``preference_identity(request)``) — never a
    client-supplied string, because the row it picks supplies a cwd and is
    therefore an authorization decision. Callers with no request in hand (a
    blueprint turn, a session select from a non-HTTP path) pass nothing, and
    :func:`~swarm.core.user_preferences.section_folder_principal` then answers
    the single-operator row only when ``ENABLE_API_AUTH`` is off. With auth
    enabled and no trusted principal this step yields no folder at all rather
    than falling back to the admin row, which would hand an authenticated
    tenant another principal's section folders.
    """
    raw = raw_folder_from_params(params)
    if raw:
        return raw
    agent = (agent_id or "").strip()
    if not agent:
        return ""
    try:
        from swarm.core.agent_settings import get_settings

        stored = get_settings(agent).get("folder")
        if isinstance(stored, str) and stored.strip():
            return stored.strip()
    except (ImportError, OSError, KeyError, AttributeError):
        pass
    # #2364: the seat's Section default. Never guesses — a missing row, an
    # unreadable row, a seat filed nowhere, and a caller that could not name
    # a trusted principal are all "". The resolved principal is kept for the
    # file-store fallback below: that read must use the same owner, not the
    # primary operator's row.
    #
    # The read below is the *strict* one: "no row" and "" are ordinary
    # defaults, but an unexpected database failure (DatabaseError /
    # OperationalError) is not a default chain rung — it surfaces here and
    # ends the lookup, because continuing onto the blueprint comment or the
    # global ``agent_sections.json`` would promote a broken read into a wrong
    # directory that an exception already in flight says nothing about.
    resolved_principal = ""
    try:
        from swarm.core.user_preferences import (
            SectionFolderReadError,
            strict_section_folder_for_agent,
        )

        resolved_principal = _trusted_section_principal(principal)
        # An explicit principal cannot mint trust or conflict with the bound
        # identity. Do not retry as an unnamed lookup later in this function.
        if principal and not resolved_principal:
            return ""
        section_folder = strict_section_folder_for_agent(resolved_principal, agent)
        if section_folder:
            return section_folder
    except SectionFolderReadError:
        # Do not turn a failed database read into a successful empty cwd.
        # Callers must abort before creating a workspace or launching a CLI.
        raise
    except Exception as exc:
        raise SectionFolderReadError(
            "Section folder preference resolution unavailable"
        ) from exc
    try:
        from swarm.views.blueprint_library_views import get_user_blueprint_library

        lib = get_user_blueprint_library()
        for item in lib.get("custom") or []:
            if not isinstance(item, dict):
                continue
            if str(item.get("id") or "") != agent:
                continue
            comment = folder_from_blueprint_code(item.get("code"))
            if comment:
                return comment
    except (ImportError, OSError, KeyError, AttributeError):
        pass
    try:
        inherited = lookup_section_folder_for_agent(
            agent, principal=resolved_principal
        )
        if inherited:
            return inherited
    except SectionFolderReadError:
        raise
    except Exception:
        pass
    return ""


_SECTION_PRINCIPAL: ContextVar[str | None] = ContextVar("section_folder_principal", default=None)


def _trusted_section_principal(explicit: str | None = None) -> str:
    """Use only the request-bound identity, never unverified caller strings.

    A view/consumer binds the verified principal. Explicit values are accepted
    solely as cross-checks against that binding. Without a binding, an
    authenticated request cannot choose an owner. Auth-disabled single-operator
    installs retain their historical operator row.
    """
    from django.conf import settings as django_settings

    from swarm.core.user_preferences import section_folder_principal

    bound = _SECTION_PRINCIPAL.get()
    named = str(explicit or "").strip()
    if bound:
        return bound if not named or named == bound else ""
    if bool(getattr(django_settings, "ENABLE_API_AUTH", True)):
        return ""
    operator = section_folder_principal(None)
    return operator if not named or named == operator else ""


@contextmanager
def bind_section_principal(principal: str | None) -> Iterator[None]:
    """Resolve inherited section folders against ``principal``'s rail layout.

    The rail layout is stored per principal. Without a binding the primary
    operator's layout answers, which is wrong for any other signed-in user.
    The binding is never read from request params: those are client-controlled.
    """
    token = _SECTION_PRINCIPAL.set((principal or "").strip() or None)
    try:
        yield
    finally:
        _SECTION_PRINCIPAL.reset(token)


def _folder_from_sections_state(state: Any, agent: str) -> str:
    """The folder of the section ``agent`` belongs to in one store's layout, or ``""``."""
    if not isinstance(state, dict):
        return ""
    membership = state.get("membership")
    sections = state.get("sections")
    if not isinstance(membership, dict) or not isinstance(sections, list):
        return ""
    section_id = str(membership.get(agent) or "").strip()
    if is_unassigned_section(section_id):
        return ""
    for sec in sections:
        if isinstance(sec, dict) and str(sec.get("id") or "").strip() == section_id and not sec.get("archived"):
            folder = sec.get("folder")
            if isinstance(folder, str) and folder.strip():
                return folder.strip()
    return ""


def lookup_section_folder_for_agent(
    agent_id: str | None,
    principal: str | None = None,
) -> str:
    """Folder assigned to the section containing ``agent_id``, or ``""``.

    Two stores hold a rail layout and nothing keeps them in step: the WebUI
    writes the per-principal ``UserPreference`` bag, Chief-of-Staff tools write
    ``agent_sections.json``. The resolved principal's layout is asked before
    the file, so an old file cannot shadow what that caller's rail shows.

    The server's stored layouts are the only sources here: a request
    ``rail_sections``/``section_talk`` snapshot is client-controlled and
    therefore never selects an inherited section cwd — not even to fill in a
    blank stored layout. (An explicit ``params.folder`` is a separate,
    earlier-rung contract and is unaffected.)

    ``principal`` must be a value the server vouched for. An empty
    ``principal`` is a resolved "no row" and does not fall through to the
    primary operator. The file store is global, not per-principal, so it is
    consulted only when the caller is the single principal that owns it:
    with auth disabled that is the primary operator, and with auth enabled it
    is never consulted. A missing row is an ordinary "no folder"; an
    unexpected database failure ends the lookup without the file fallback.
    """
    agent = (agent_id or "").strip()
    if not agent:
        return ""

    who = _trusted_section_principal(principal)
    if who:
        try:
            from swarm.core.user_preferences import (
                SectionFolderReadError,
                strict_section_folder_for_agent,
            )

            folder = strict_section_folder_for_agent(who, agent)
            if folder:
                return folder
        except SectionFolderReadError:
            raise
        except Exception as exc:
            raise SectionFolderReadError(
                "Section folder preference resolution unavailable"
            ) from exc

    if not _sections_file_fallback_allowed(who):
        return ""

    try:
        from swarm.core.agent_sections import load_sections

        folder = _folder_from_sections_state(load_sections(), agent)
        if folder:
            return folder
    except (ImportError, OSError, KeyError, AttributeError):
        pass

    return ""


def _sections_file_fallback_allowed(resolved_principal: str) -> bool:
    """May this caller read the global ``agent_sections.json`` layout?

    The file is one installation-wide store, not a per-principal one, so
    answering it amounts to handing out the operator's section folders. With
    ``ENABLE_API_AUTH`` on there is no trusted caller that may be assumed to
    be that operator, so the answer is always no — a bound tenant and an
    unbound caller both fail closed. With auth off there is exactly one
    operator, and the fallback stays available to it as before.
    """
    if not resolved_principal:
        # No resolved principal is not permission to guess one. Fail closed.
        return False
    try:
        from django.conf import settings as django_settings

        if bool(getattr(django_settings, "ENABLE_API_AUTH", False)):
            return False
    except Exception:
        # Settings unavailable: a missing question is not permission to guess.
        return False
    try:
        from swarm.core.user_preferences import primary_operator_principal

        return resolved_principal == primary_operator_principal()
    except Exception:
        return False


def resolve_agent_folder(raw: str | None) -> str | None:
    """Resolve a user-configured Folder as process cwd.

    * Blank / ``None`` → ``None`` (caller mints a confined per-run temp).
    * Set → expanduser and resolve; must exist and be a directory.
    * Does not join under the workspaces root.
    """
    if raw is None or not str(raw).strip():
        return None
    text = str(raw).strip()
    if INVALID_FOLDER_CHARS_RE.search(text):
        raise AgentFolderError(
            f"Folder {text!r} is not a valid directory path."
        )
    # Another user's ~name is never this operator's folder. Check the raw
    # text: on Windows expanduser() invents a path for an unknown account,
    # and an account whose home already exists must be refused too.
    if text.startswith("~") and text != "~" and not text.startswith(("~/", "~\\")):
        raise AgentFolderError(
            f"Folder {text!r} could not be resolved: user home directory does not exist."
        )
    try:
        path = Path(text).expanduser()
        if not path.is_absolute():
            raise AgentFolderError(
                f"Folder {text!r} must be an absolute path."
            )
        resolved = path.resolve()
    except (OSError, RuntimeError) as exc:
        raise AgentFolderError(f"Folder {text!r} could not be resolved: {exc}") from exc
    if not resolved.exists():
        # A bound folder that was an auto-minted per-run workspace
        # (`<workspaces>/run-<hex>`) has been cleaned up. Resuming a session
        # must not hard-fail on it — fall back to unset so the caller mints a
        # fresh confined run dir. A user dir that merely *looks* like run-<hex>
        # but lives elsewhere still errors (see workdir AUTO_RUN_MARKER note).
        try:
            from swarm.core.workdir import get_workspaces_dir, looks_like_auto_run_name

            if looks_like_auto_run_name(resolved.name) and resolved.is_relative_to(
                get_workspaces_dir()
            ):
                return None
        except (ImportError, OSError, ValueError):
            pass
        raise AgentFolderError(
            f"Folder {text!r} does not exist. Set a real directory or clear Folder."
        )
    if not resolved.is_dir():
        raise AgentFolderError(f"Folder {text!r} is not a directory.")
    return str(resolved)


def resolve_session_cwd(
    agent_id: str | None = None,
    params: dict[str, Any] | None = None,
    raw: str | None = None,
    principal: str | None = None,
) -> str | None:
    """Folder cwd for CLI session start / attach, or ``None`` when unset.

    Resolving happens per session start, which is the whole of the "new sessions
    only" rule: the Section default is read when a cwd is chosen, so a seat moved
    between sections gets the new default at its next start while a session that
    is already running keeps the directory its process was started in.
    """
    text = raw if raw is not None and str(raw).strip() else lookup_agent_folder(
        agent_id, params, principal=principal
    )
    return resolve_agent_folder(text or None)


# Across event loops, cap *pending* sync ORM lookups as well as the shared
# asgiref thread count. A timed-out running DB query retains its slot until
# the backend returns; an abandoned queued query releases its slot immediately.
_ASYNC_SECTION_CWD_SLOTS = threading.BoundedSemaphore(8)


async def resolve_session_cwd_async(
    agent_id: str | None = None,
    params: dict[str, Any] | None = None,
    raw: str | None = None,
    principal: str | None = None,
    *,
    deadline: float = 10.0,
) -> str | None:
    """Nonblocking bounded-queue and caller deadline for a sync Django lookup.

    Cancellation never creates a workspace nor authorizes CLI dispatch. An
    already running database query may continue after the caller times out.
    """
    import asyncio

    from asgiref.sync import sync_to_async

    from swarm.core.user_preferences import SectionFolderReadError

    if not _ASYNC_SECTION_CWD_SLOTS.acquire(blocking=False):
        raise SectionFolderReadError("Section folder lookup capacity exhausted")

    lock = threading.Lock()
    state = {"started": False, "abandoned": False, "released": False}

    def release_once():
        if not state["released"]:
            state["released"] = True
            _ASYNC_SECTION_CWD_SLOTS.release()

    def fetch():
        with lock:
            if state["abandoned"]:
                release_once()
                return None
            state["started"] = True
        try:
            return resolve_session_cwd(
                agent_id=agent_id, params=params, raw=raw, principal=principal
            )
        finally:
            with lock:
                release_once()

    try:
        return await asyncio.wait_for(
            sync_to_async(fetch, thread_sensitive=True)(), timeout=deadline
        )
    except BaseException as exc:
        with lock:
            state["abandoned"] = True
            if not state["started"]:
                release_once()
        if isinstance(exc, TimeoutError):
            raise SectionFolderReadError("Section folder lookup timed out") from exc
        raise


from dataclasses import dataclass


@dataclass(frozen=True)
class FolderStatusProbe:
    """Read-only probe of a folder's existence, directory type, and git status (#2452)."""

    path: str
    exists: bool
    is_dir: bool
    is_git_repo: bool
    git_branch: str | None = None
    is_dirty: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "path": self.path,
            "exists": self.exists,
            "is_dir": self.is_dir,
            "is_git_repo": self.is_git_repo,
            "git_branch": self.git_branch,
            "is_dirty": self.is_dirty,
        }


def probe_folder_status(folder_path: str | None) -> FolderStatusProbe:
    """Non-blocking read-only check of folder existence and git worktree status (#2452)."""
    clean = (folder_path or "").strip()
    if not clean:
        return FolderStatusProbe(path="", exists=False, is_dir=False, is_git_repo=False)
    try:
        p = Path(clean).expanduser()
        if not p.exists():
            return FolderStatusProbe(path=clean, exists=False, is_dir=False, is_git_repo=False)
        if not p.is_dir():
            return FolderStatusProbe(path=clean, exists=True, is_dir=False, is_git_repo=False)
    except (OSError, ValueError):
        return FolderStatusProbe(path=clean, exists=False, is_dir=False, is_git_repo=False)

    is_git = False
    branch: str | None = None
    is_dirty = False
    git_target = p / ".git"
    if git_target.exists():
        is_git = True
        try:
            import subprocess

            proc = subprocess.run(
                ["git", "-C", str(p), "status", "--porcelain", "-b"],
                timeout=1.5,
                capture_output=True,
                text=True,
            )
            if proc.returncode == 0:
                lines = proc.stdout.splitlines()
                if lines and lines[0].startswith("## "):
                    header = lines[0][3:].strip()
                    branch = header.split("...")[0].strip()
                if len(lines) > 1:
                    is_dirty = True
        except Exception:
            pass

    return FolderStatusProbe(
        path=clean,
        exists=True,
        is_dir=True,
        is_git_repo=is_git,
        git_branch=branch,
        is_dirty=is_dirty,
    )


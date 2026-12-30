"""VCS identity for a seat's working folder — where the work lives.

A folder path answers "which directory". It does not answer "which repo" or
"which branch", which are the two facts an operator actually asks about when
they look at a seat. :func:`read_git_identity` is the single read that turns a
folder into ``owner/repo`` plus a ref.

The credential hazard is why this is its own module. A git remote is the one
string in this system that routinely carries an operator's token:
``https://user:ghp_xxx@github.com/org/repo`` is a working configuration, not a
mistake, and some setups put the token in the path or the query. Every remote
reaches a caller through :func:`sanitize_remote_url`, which keeps the host and
the path and discards the rest — the raw string never leaves this module.

``origin`` is preferred over ``upstream`` deliberately. ``upstream``
conventionally names the canonical project a fork was derived from, which is a
*different place* from the one the work lives in; on a fork checkout it is the
wrong answer. "First remote alphabetically" is not a decision — it picks ``fork``
over ``origin`` half the time and is a coin flip the rest.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
from dataclasses import dataclass
from urllib.parse import urlsplit

# These git calls decorate a label; they are never load-bearing for a turn. A
# hung or enormous repo must not be able to stall the request that wants a name.
GIT_TIMEOUT_SECONDS = 2.0

# `git@host:path` (and bare `host:path`). No scheme, so `urlsplit` has nothing to
# strip the inline user from — it sees the whole thing as a path.
_SCP_LIKE = re.compile(r"^(?:(?P<user>[^/@]+)@)?(?P<host>[A-Za-z0-9._-]+):(?P<path>[^/].*)$")

# A repository name with or without git's trailing `.git`. Both name the same
# repository; the badge shows the name a person would type.
_GIT_SUFFIX = re.compile(r"\.git$", re.IGNORECASE)

_HOSTLIKE = re.compile(r"^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$")

_WHITESPACE = re.compile(r"\s")

# The host is dropped only for github: `owner/repo` is unambiguous there, and it
# is the overwhelmingly dominant forge. Everywhere else it is kept, because
# gitlab.com/org/repo and github.com/org/repo are different repositories and must
# not read identically in a badge.
_BARE_HOSTS = frozenset({"github.com", "www.github.com"})


@dataclass(frozen=True)
class GitIdentity:
    """What a folder resolves to in version control. Every field may be blank.

    ``branch`` and ``detached_sha`` are mutually exclusive: a detached HEAD has
    no branch, so exactly one of them carries the ref.
    """

    repo: str = ""
    remote: str = ""
    branch: str = ""
    detached_sha: str = ""

    @property
    def ref(self) -> str:
        """The branch, or the short sha for a detached HEAD."""
        return self.branch or self.detached_sha

    def to_payload(self) -> dict[str, str]:
        """The wire shape. `remote` is the SANITIZED string, not the input."""
        return {
            "repo": self.repo,
            "remote": self.remote,
            "branch": self.branch,
            "detached_sha": self.detached_sha,
        }

    def to_payload_json(self) -> str:
        """``to_payload`` as JSON — the value a log line or a cache can hold."""
        return json.dumps(self.to_payload(), sort_keys=True)


def _split_remote(url: str | None) -> tuple[str, str]:
    """`(host, path)` for a git remote. Credentials never appear in either half.

    `has_host` is encoded by the host being non-empty, which is why the scp and
    scheme-less branches below are kept apart from the operator-typed
    `owner/repo` case rather than folded together.
    """
    raw = str(url or "").strip()
    if not raw:
        return "", ""
    if "://" in raw:
        try:
            parts = urlsplit(raw)
        except ValueError:
            return "", ""
        if raw.startswith(":"):
            # An empty scheme (`://…`) is not a remote. Parsing it anyway would
            # hand a bare colon back as though it named something.
            return "", ""
        # `parts.hostname` is the host with userinfo AND port already removed —
        # it is the field to read, never `parts.netloc`.
        return (parts.hostname or "").lower(), parts.path.strip("/")
    if raw.count(":") == 1 and (scp := _SCP_LIKE.match(raw)):
        # `git@host:path` carries its user inline and has no scheme, so
        # `urlsplit` reads the whole string as a path. The user is dropped here
        # and never reassembled.
        return scp.group("host").lower(), scp.group("path").strip("/")
    # No scheme and no scp colon: either an operator-typed `owner/repo`, or a
    # SANITIZED remote from `sanitize_remote_url` (`host/owner/repo`) whose
    # scheme is gone. A dot in the first segment separates them, because a github
    # org or user name is `[A-Za-z0-9-]` only and cannot contain one. Without this
    # rule the sanitized form re-parses as owner=`github.com`, and
    # `remote_repo_slug` would answer `github.com/org` for the repo it had just
    # reduced to `org/repo`.
    if raw.startswith(":") or _WHITESPACE.search(raw):
        return "", ""
    bare = raw.strip("/")
    head, slash, tail = bare.partition("/")
    if slash and _HOSTLIKE.match(head):
        return head.lower(), tail
    return "", bare


def sanitize_remote_url(url: str | None) -> str:
    """`host/path` for a git remote, or `''` when the input is not usable.

    Drops userinfo (username, password, token), port, query and fragment. The
    return value is the ONLY form of a remote this codebase stores, renders or
    transmits — so a token cannot be sitting in a cache or a log waiting for a
    later render to leak it.
    """
    host, path = _split_remote(url)
    if not host and not path:
        return ""
    return f"{host}/{path}" if host and path else host or path


def remote_repo_slug(url: str | None) -> str:
    """`owner/repo` for a github remote, `host/owner/repo` elsewhere, `''` if none.

    Trailing segments (`/tree/main`) and git's `.git` suffix are dropped: the
    repository is the first two segments, and a badge names repositories. An
    operator-typed `owner/repo` has no host, so it passes straight through.
    """
    host, path = _split_remote(url)
    if not path:
        # A bare host names no repository.
        return ""
    segments = [seg for seg in path.split("/") if seg]
    if not segments:
        return ""
    if len(segments) == 1:
        name = _GIT_SUFFIX.sub("", segments[0])
        if not name:
            return ""
        return f"{host}/{name}" if host and host not in _BARE_HOSTS else name
    owner, name = segments[0], _GIT_SUFFIX.sub("", segments[1])
    if not owner or not name:
        return ""
    slug = f"{owner}/{name}"
    if host and host not in _BARE_HOSTS:
        # The host is kept off github only, where `owner/repo` is already
        # unambiguous and github is the dominant forge. Keeping it elsewhere is
        # what stops `gitlab.com/org/repo` and `github.com/org/repo` — different
        # repositories — from reading identically in a badge.
        return f"{host}/{slug}"
    return slug


def _git(cwd: str, *args: str) -> str | None:
    """Run one git command in `cwd`; `None` on any failure. Never raises.

    The folder is operator-supplied and reaches git as a `-C` argument, never
    through a shell — a folder named `; rm -rf ~` is a path, not a command.
    """
    try:
        done = subprocess.run(  # noqa: S603 - fixed argv, no shell
            ["git", "-C", cwd, *args],
            capture_output=True,
            text=True,
            timeout=GIT_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0:
        return None
    return (done.stdout or "").strip()


def _remote_name(cwd: str) -> str:
    """The remote whose URL names this checkout: `origin`, else `upstream`,
    else the only configured remote.

    A repo with two or more remotes and neither `origin` nor `upstream` has no
    defensible answer, so it yields `''` and the caller falls back to the folder
    rather than picking one arbitrarily.
    """
    listed = (_git(cwd, "remote") or "").split()
    if not listed:
        return ""
    if "origin" in listed:
        return "origin"
    if "upstream" in listed:
        return "upstream"
    if len(listed) == 1:
        return listed[0]
    return ""


def _head_ref(cwd: str) -> tuple[str, str]:
    """`(branch, detached_sha)` — at most one is non-empty.

    A detached HEAD has no branch, and rendering the literal string `HEAD` would
    be a lie about a named ref. The short sha is the only truthful identifier, so
    that is what comes back instead.
    """
    abbrev = _git(cwd, "rev-parse", "--abbrev-ref", "HEAD") or ""
    if abbrev and abbrev != "HEAD":
        return abbrev, ""
    return "", _git(cwd, "rev-parse", "--short", "HEAD") or ""


def _is_checkout(path: str) -> bool:
    """Does `path` resolve to a checkout root?

    A linked worktree's `.git` is a FILE pointing at the parent repo's worktree
    dir, so both are checked. A worktree is a first-class answer here, not a
    degraded one: it has a real origin, a real branch and usually a generated
    directory name that means nothing to a human — which is precisely why the
    repo beats the folder.
    """
    try:
        dot = os.path.join(path, ".git")
        return os.path.isdir(dot) or os.path.isfile(dot)
    except OSError:
        return False


def read_git_identity(cwd: str | None) -> GitIdentity | None:
    """The VCS identity of `cwd`, or `None` when it is not a checkout.

    `None` means "no repo here" — a different fact from "a repo whose remote did
    not resolve", which is a blank-identity :class:`GitIdentity`.
    """
    path = str(cwd or "").strip()
    if not path or not os.path.isdir(path):
        return None
    if not _is_checkout(path):
        return None
    branch, detached_sha = _head_ref(path)
    remote = ""
    repo = ""
    name = _remote_name(path)
    if name:
        url = _git(path, "remote", "get-url", name) or ""
        if url:
            remote = sanitize_remote_url(url)
            repo = remote_repo_slug(url)
    return GitIdentity(repo=repo, remote=remote, branch=branch, detached_sha=detached_sha)

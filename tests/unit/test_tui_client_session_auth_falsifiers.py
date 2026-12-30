"""Falsifiers for the session credential: each mutation must make a test go red.

A passing suite proves the current code satisfies its tests. It does not prove
the tests can tell a correct implementation from a plausible one. Each case here
breaks exactly one property the suite claims, in the client's own source, and
asserts that the smallest suite which asserts that property fails. A mutation
that stays green is a hole in the tests, not a harmless edit — so the run fails
loudly rather than being reported as coverage.

Source files are restored byte-for-byte in ``finally`` and the restore itself is
asserted, so a mutation cannot survive a failing run and reach the candidate.

Measured cost: one subprocess-free pytest invocation per mutation against the
in-process unit file. No server, no suite, no network.
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
CLIENT = REPO_ROOT / "src" / "swarm" / "tui" / "client.py"
SESSION_AUTH = REPO_ROOT / "src" / "swarm" / "tui" / "session_auth.py"
UNIT_SUITE = "tests/unit/test_tui_client_session_auth.py"


def _replace(path: Path, old: str, new: str) -> None:
    text = path.read_text(encoding="utf-8")
    assert text.count(old) == 1, f"the mutation anchor is not unique in {path.name}: {old!r}"
    path.write_text(text.replace(old, new), encoding="utf-8")


def _apply_mutation(path: Path, anchor: str | list[tuple[str, str]], replacement: str) -> None:
    if isinstance(anchor, list):
        for old, new in anchor:
            _replace(path, old, new)
        return
    _replace(path, anchor, replacement)


#: ``(name, file, anchor, replacement)``. Each anchor appears exactly once, so a
#: mutation is a single precise edit and cannot silently rewrite a second site.
#: When a property is defended by two checks in series (pre-open lstat and
#: post-open fstat), ``anchor`` may hold a list of ``(old, new)`` pairs.
MUTATIONS: list[tuple[str, Path, str | list[tuple[str, str]], str]] = [
    (
        "both credentials sent at once",
        CLIENT,
        "        return Credential(session=session)",
        "        return Credential(token=resolve_token(), session=session)",
    ),
    (
        "a write carries no CSRF token",
        CLIENT,
        '        headers["X-CSRFToken"] = token',
        '        headers["X-CSRFToken"] = ""',
    ),
    (
        "a write carries no Referer",
        CLIENT,
        '        headers["Referer"] = f"{self._origin}/"',
        '        headers.pop("Referer", None)',
    ),
    (
        "the file's origin is not checked",
        CLIENT,
        "        if not same_origin(self._session.origin, self._origin):",
        "        if False:",
    ),
    (
        "a redirect is followed with the cookie attached",
        CLIENT,
        # The anchor is the last line of `_perform`'s own docstring followed by the
        # client construction, which is unique in the file. `_perform` gained a
        # `try:` around the request (a transport failure must become
        # `SwarmApiError` so it maps to a documented exit class), which
        # re-indented the client construction and left the previous two-line
        # anchor matching nothing. Anchoring on the function's identity rather
        # than on its indentation keeps the mutation's meaning — "this client
        # follows redirects" — independent of how deep the block is nested.
        "anyone can review.\n    \"\"\"\n    try:\n        with httpx.Client(timeout=timeout, follow_redirects=False) as client:",
        "anyone can review.\n    \"\"\"\n    try:\n        with httpx.Client(timeout=timeout, follow_redirects=True) as client:",
    ),
    (
        "the CSRF token is invented instead of asked for",
        CLIENT,
        "        token = _fetch_csrf_token(self._origin, self._cookie_header(), self._timeout)",
        '        token = "invented-csrf-token"',
    ),
    (
        "a group- or world-readable file is accepted",
        SESSION_AUTH,
        "    shared = _windows_dacl_grants_non_owner(sd, user_sid)"
        if sys.platform == "win32"
        else [
            ("    shared = stat.S_IMODE(mode) & 0o077", "    shared = 0"),
            (
                "        shared_now = stat.S_IMODE(current.st_mode) & 0o077",
                "        shared_now = 0",
            ),
        ],
        "    shared = False" if sys.platform == "win32" else "",
    ),
    *(
        []
        if sys.platform == "win32"
        else [
            (
                "the post-open fstat mode check is skipped",
                SESSION_AUTH,
                "        shared_now = stat.S_IMODE(current.st_mode) & 0o077",
                "        shared_now = 0",
            ),
        ]
    ),
    (
        "a symlinked file is followed",
        SESSION_AUTH,
        "    open_flags = _WIN32_FILE_FLAG_OPEN_REPARSE_POINT"
        if sys.platform == "win32"
        else '    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)',
        "    open_flags = 0"
        if sys.platform == "win32"
        else "    flags = os.O_RDONLY | getattr(os, 'O_CLOEXEC', 0)",
    ),
    (
        "an unusable file degrades to the token",
        SESSION_AUTH,
        "    path = resolve_session_file(explicit)\n    if path is None:\n        return None\n    return read_session_file(path)",
        "    path = resolve_session_file(explicit)\n    if path is None:\n        return None\n    try:\n        return read_session_file(path)\n    except SessionFileError:\n        return None",
    ),
    (
        "a cookie value may carry a header separator",
        SESSION_AUTH,
        '        if _COOKIE_VALUE_FORBIDDEN.search(raw_value):',
        "        if False:",
    ),
    (
        "an origin may carry a path",
        SESSION_AUTH,
        '        or parts.path not in ("", "/")',
        "        or False",
    ),
    (
        "an origin may carry a query",
        SESSION_AUTH,
        "        or parts.query",
        "        or False",
    ),
    (
        "an origin may carry a user name",
        SESSION_AUTH,
        "        or parts.username is not None",
        "        or False",
    ),
]


def _run(suite: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-m", "pytest", suite, "-q", "--no-cov", "-x"],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        timeout=900,
    )


@pytest.fixture(scope="module", autouse=True)
def _restore_everything():
    before = {path: path.read_bytes() for path in {CLIENT, SESSION_AUTH}}
    yield
    for path, original in before.items():
        assert path.read_bytes() == original, f"{path.name} was not restored byte-for-byte"


@pytest.mark.parametrize(
    "name, path, anchor, replacement",
    MUTATIONS,
    ids=[mutation[0] for mutation in MUTATIONS],
)
def test_the_suite_notices_when_this_property_is_broken(name, path, anchor, replacement):
    original = path.read_bytes()
    try:
        _apply_mutation(path, anchor, replacement)
        mutated = path.read_bytes()
        assert mutated != original, f"the mutation did not change {path.name}"
        result = _run(UNIT_SUITE)
    finally:
        path.write_bytes(original)
    assert result.returncode != 0, (
        f"the mutation {name!r} stayed green, so the suite does not actually "
        f"assert that property:\n{result.stdout[-1500:]}"
    )
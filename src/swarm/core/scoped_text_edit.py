"""Bounded exact-text edits for the explicitly scoped API host tools.

No shell, glob, regex, arbitrary patches, or file creation. A full-file
digest is required even when a model has only seen a capped source excerpt.
The target is opened without following any path-component links and replaced
atomically in its existing directory; advisory locking coordinates these
tools, and a final inode/content check rejects intervening changes. The parent
and temporary inode are revalidated too. External same-UID writers
that do not honor advisory locking can still race the final rename; this is
not a general filesystem CAS.
"""

from __future__ import annotations

import errno
import hashlib
import hmac
import os
import re
import secrets
import stat
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from pathlib import Path

from swarm.core.filesystem_toolset import (
    FilesystemError,
    FilesystemToolset,
    PermissionDenied,
)

try:
    import fcntl
except ImportError:  # No unsafe fallback on platforms without dirfd/flock.
    fcntl = None

MAX_EDIT_FILE_BYTES = 1_000_000
MAX_EDIT_TEXT_BYTES = 16_384


class TextEditConflict(FilesystemError):
    """Actionable rejection after verifying the caller's file scope."""


def edit_file_limit(fs: FilesystemToolset, raw: object = None) -> int:
    """Explicit separate whole-file processing cap; otherwise no widening."""
    if raw is None:
        return max(0, min(fs.max_read_bytes, fs.max_write_bytes, MAX_EDIT_FILE_BYTES))
    if isinstance(raw, bool) or not isinstance(raw, int) or raw <= 0:
        return 0
    return min(raw, MAX_EDIT_FILE_BYTES)


def _hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _signature(st: os.stat_result) -> tuple[int, ...]:
    return (
        st.st_dev,
        st.st_ino,
        st.st_mode,
        st.st_nlink,
        st.st_uid,
        st.st_gid,
        st.st_size,
        st.st_mtime_ns,
        st.st_ctime_ns,
    )


def _require_regular(st: os.stat_result) -> None:
    if (
        not stat.S_ISREG(st.st_mode)
        or st.st_nlink != 1
        or st.st_uid != os.geteuid()
        or st.st_mode & (stat.S_ISUID | stat.S_ISGID)
        or not st.st_mode & stat.S_IWUSR
    ):
        raise PermissionDenied("Unsafe or non-owner edit target.")


def _require_no_xattrs(fd: int) -> None:
    # Replacing an inode must not silently remove an ACL, label or xattr.
    # Files with extra metadata remain available through their existing flow,
    # but this small editor refuses them rather than guessing how to copy.
    if not hasattr(os, "listxattr"):
        raise PermissionDenied("File metadata cannot be verified on this platform.")
    try:
        attributes = os.listxattr(fd)
    except OSError as exc:
        if exc.errno not in (errno.ENOTSUP, errno.EOPNOTSUPP):
            raise
        attributes = []
    if attributes:
        raise PermissionDenied("An edit target with extended metadata is unsupported.")


def _require_directory(st: os.stat_result, *, private_ancestor: bool) -> bool:
    # A sticky, trusted directory (e.g. /tmp) protects its trusted-owned
    # children. An ordinary peer-writable ancestor does not. Once inside a
    # trusted non-traversable private directory, peers cannot reach following
    # entries merely because a checkout inherits group-writable modes.
    if (
        not stat.S_ISDIR(st.st_mode)
        or st.st_uid not in (0, os.geteuid())
        or (
            not private_ancestor
            and st.st_mode & (stat.S_IWGRP | stat.S_IWOTH)
            and not st.st_mode & stat.S_ISVTX
        )
    ):
        raise PermissionDenied("Peer-writable or untrusted edit directory.")
    return private_ancestor or not bool(st.st_mode & (stat.S_IXGRP | stat.S_IXOTH))


def _open_parent(requested: Path) -> int:
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    parent = os.open("/", flags)
    try:
        # "/" is the namespace anchor, not a movable ancestor. In an
        # unprivileged user namespace its host UID may be overflow-mapped.
        # Still reject a peer-writable namespace root.
        root_stat = os.fstat(parent)
        if root_stat.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
            raise PermissionDenied("Peer-writable namespace root.")
        private_ancestor = False
        for part in requested.parts[1:-1]:
            next_parent = os.open(part, flags, dir_fd=parent)
            os.close(parent)
            parent = next_parent
            private_ancestor = _require_directory(
                os.fstat(parent), private_ancestor=private_ancestor
            )
        return parent
    except BaseException:
        os.close(parent)
        raise


@contextmanager
def _opened(
    fs: FilesystemToolset, path: str, *, exclusive: bool
) -> Iterator[tuple[int, int, str]]:
    fs._require("readwrite")
    if (
        fcntl is None
        or not hasattr(os, "O_NOFOLLOW")
        or not hasattr(os, "O_DIRECTORY")
        or os.open not in os.supports_dir_fd
        or os.stat not in os.supports_dir_fd
    ):
        raise PermissionDenied(
            "Secure exact-text editing is unavailable on this platform."
        )
    requested = Path(path)
    if (
        not requested.is_absolute()
        or ".." in requested.parts
        or any(ord(c) < 32 or ord(c) == 127 for c in path)
    ):
        raise PermissionDenied("An absolute, non-traversing path is required.")
    resolved = fs._resolve(path)
    if requested != resolved or not requested.name:
        raise PermissionDenied("Links are not valid edit targets.")
    parent = _open_parent(requested)
    fd = None
    try:
        fd = os.open(
            requested.name,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
            dir_fd=parent,
        )
        _require_regular(os.fstat(fd))
        _require_no_xattrs(fd)
        try:
            fcntl.flock(
                fd, (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | fcntl.LOCK_NB
            )
        except BlockingIOError as exc:
            raise TextEditConflict("FILE_BUSY: retry after inspecting again") from exc
        yield parent, fd, requested.name
    finally:
        if fd is not None:
            os.close(fd)
        os.close(parent)


def _read_exact(fd: int, cap: int) -> tuple[bytes, os.stat_result]:
    before = os.fstat(fd)
    _require_regular(before)
    if cap <= 0 or before.st_size > cap:
        raise TextEditConflict("EDIT_FILE_TOO_LARGE")
    os.lseek(fd, 0, os.SEEK_SET)
    chunks = []
    remaining = cap + 1
    while remaining:
        part = os.read(fd, min(remaining, 65536))
        if not part:
            break
        chunks.append(part)
        remaining -= len(part)
    data = b"".join(chunks)
    after = os.fstat(fd)
    if _signature(before) != _signature(after) or len(data) != after.st_size:
        raise TextEditConflict("STALE_FILE: inspect again")
    if len(data) > cap:
        raise TextEditConflict("EDIT_FILE_TOO_LARGE")
    if b"\x00" in data:
        raise PermissionDenied("Binary edit target.")
    # Decode strictly, but operate on bytes to preserve line endings and BOM.
    data.decode("utf-8", "strict")
    return data, after


def _text(value: str, cap: int, *, allow_empty: bool) -> bytes:
    if not isinstance(value, str) or (not value and not allow_empty) or "\x00" in value:
        raise TextEditConflict("INVALID_EDIT_TEXT")
    data = value.encode("utf-8", "strict")
    if len(data) > min(cap, MAX_EDIT_TEXT_BYTES):
        raise TextEditConflict("EDIT_TEXT_TOO_LARGE")
    return data


def _match(data: bytes, old: bytes) -> tuple[int, int]:
    first = data.find(old)
    if first < 0:
        return first, 0
    # str.count misses overlapping occurrences (e.g. "aa" in "aaa").
    return first, 2 if data.find(old, first + 1) >= 0 else 1


def inspect_edit(fs: FilesystemToolset, path: str, old_text: str, *, cap: int) -> dict:
    try:
        old = _text(old_text, fs.max_read_bytes, allow_empty=False)
        with _opened(fs, path, exclusive=False) as (_, fd, _):
            data, _ = _read_exact(fd, cap)
            start, matches = _match(data, old)
            digest = _hash(data)
            result = {"sha256": digest, "bytes": len(data), "matches": matches}
            if matches == 1:
                result["line"] = data.count(b"\n", 0, start) + 1
    except (FilesystemError, OSError, ValueError):
        fs._audit(
            "inspect_edit", repr(path), False, "edit inspection denied or conflicted"
        )
        raise
    fs._audit("inspect_edit", repr(path), True, f"sha256={digest} matches={matches}")
    return result


def replace_text(
    fs: FilesystemToolset,
    path: str,
    expected_sha256: str,
    old_text: str,
    new_text: str,
    *,
    cap: int,
    authorize: Callable[[], bool] | None = None,
) -> dict:
    try:
        old = _text(old_text, fs.max_read_bytes, allow_empty=False)
        new = _text(new_text, fs.max_write_bytes, allow_empty=True)
        if not isinstance(expected_sha256, str) or not re.fullmatch(
            r"[0-9a-f]{64}", expected_sha256
        ):
            raise TextEditConflict("STALE_FILE: inspect again")
        with _opened(fs, path, exclusive=True) as (parent, fd, name):
            data, before = _read_exact(fd, cap)
            digest = _hash(data)
            if not hmac.compare_digest(digest, expected_sha256):
                raise TextEditConflict("STALE_FILE: inspect again")
            start, matches = _match(data, old)
            if matches != 1:
                raise TextEditConflict("OLD_TEXT_NOT_UNIQUE")
            if old == new:
                raise TextEditConflict("NO_CHANGE")
            updated = data[:start] + new + data[start + len(old) :]
            if len(updated) > cap:
                raise TextEditConflict("EDIT_FILE_TOO_LARGE")
            temp = ".oswarm-text-edit-" + secrets.token_hex(16)
            temp_fd = None
            committed = False
            try:
                temp_fd = os.open(
                    temp,
                    os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                    0o600,
                    dir_fd=parent,
                )
                with os.fdopen(temp_fd, "wb", closefd=False) as f:
                    f.write(updated)
                    f.flush()
                if os.fstat(temp_fd).st_gid != before.st_gid:
                    os.fchown(temp_fd, -1, before.st_gid)
                os.fchmod(temp_fd, stat.S_IMODE(before.st_mode))
                _require_no_xattrs(temp_fd)
                os.fsync(temp_fd)
                # Verify the original file remains the same named regular
                # inode and still has the expected content before replacing.
                current, current_st = _read_exact(fd, cap)
                _require_no_xattrs(fd)
                named = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if (
                    _signature(before) != _signature(current_st)
                    or _signature(before) != _signature(named)
                    or not hmac.compare_digest(_hash(current), digest)
                ):
                    raise TextEditConflict("STALE_FILE: inspect again")
                # The temp inode and the granted namespace must still be
                # the ones opened, not a peer-substituted entry or relocated
                # held directory. Reopen with the same no-follow traversal.
                temp_data, temp_st = _read_exact(temp_fd, cap)
                temp_named = os.stat(temp, dir_fd=parent, follow_symlinks=False)
                if (
                    _signature(temp_st) != _signature(temp_named)
                    or temp_data != updated
                    or stat.S_IMODE(temp_st.st_mode) != stat.S_IMODE(before.st_mode)
                    or temp_st.st_gid != before.st_gid
                ):
                    raise TextEditConflict("STALE_FILE: temporary entry changed")
                fresh_parent = _open_parent(Path(path))
                try:
                    held = os.fstat(parent)
                    fresh = os.fstat(fresh_parent)
                    if (held.st_dev, held.st_ino) != (fresh.st_dev, fresh.st_ino):
                        raise TextEditConflict("STALE_FILE: parent directory changed")
                    if authorize is not None and not authorize():
                        raise PermissionDenied("Edit authority was revoked.")
                    os.replace(temp, name, src_dir_fd=parent, dst_dir_fd=parent)
                    committed = True
                finally:
                    os.close(fresh_parent)
                # A directory-sync error is not an excuse to retry an already
                # committed replacement. Return its truthful durability state.
                try:
                    os.fsync(parent)
                    durable = True
                except OSError:
                    durable = False
            finally:
                if temp_fd is not None:
                    os.close(temp_fd)
                if not committed and temp_fd is not None:
                    with suppress(FileNotFoundError):
                        os.unlink(temp, dir_fd=parent)
    except (FilesystemError, OSError, ValueError):
        fs._audit("replace_text", repr(path), False, "edit denied or conflicted")
        raise
    new_digest = _hash(updated)
    fs._audit(
        "replace_text",
        repr(path),
        True,
        f"old_sha256={digest} sha256={new_digest} durable={durable}",
    )
    return {
        "old_sha256": digest,
        "sha256": new_digest,
        "replacements": 1,
        "bytes": len(updated),
        "durable": durable,
    }

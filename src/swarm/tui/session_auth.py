"""A browser session credential for the CLI's existing HTTP client.

Why this exists
---------------
Every ``/v1/*`` resource is owned by a signed-in Django user. The only
credential the CLI has ever carried is a static API token, and
``swarm.auth.StaticTokenAuthentication`` returns ``AnonymousUser`` for it, so a
token principal owns no conversation, no preference row keyed to a user and no
durable job receipt. The client's other resources answer a token fine; the
conversation-owned ones answer **403**, which is the product's existing
convention rather than a gap (``docs/AUTH.md`` §1, and A-081's "Rejected
alternatives").

This module is the *file* half of that fix: it turns a private file the
operator exported from a real login into a validated
:class:`SessionCredential`. It deliberately adds **no** authentication backend,
no new server route and no way to mint a session — the session is created by
Django's own login, and this only reads the cookie the login produced.

What it refuses, and why each refusal is here
---------------------------------------------
* **A symlink.** The path comes from the environment, so pointing it at
  ``~/.config/os/session.json -> /somewhere/else`` would read a file the
  operator did not choose. ``os.lstat`` rejects the link *and* ``O_NOFOLLOW``
  closes the gap between the check and the ``open``.
* **A group- or world-accessible file.** A cookie is a bearer credential: any
  reader is the owner. Mode ``0600`` is required, which is also what
  ``swarm.desktop.boot`` writes for the secrets it creates.
* **A file owned by somebody else**, so a shared account's readable copy is not
  silently used.
* **Anything that is not a regular file** — a directory, a device, a fifo.

Secrets never leave this module: no error message, log line or ``repr`` carries
a cookie value, and only the *path* is echoed, because a path is what the
operator needs in order to fix it.

Format
------
A single JSON object, so there is one shape to validate and one to document::

    {"origin": "https://os.example.internal",
     "cookies": {"sessionid": "<value>"}}

``origin`` is **required** and is the origin the export was taken from. The
client refuses to send the cookie anywhere else, so a file exported from one
deployment cannot be replayed against another by pointing ``--base-url``
somewhere new. ``csrftoken`` may be included; when it is absent the client
fetches one from the canonical CSRF endpoint instead. Extra cookies are carried
through as written (a deployment may rename the session cookie), but a cookie
whose name is not a valid cookie name, or whose value contains a character that
cannot appear in a header, is refused rather than escaped.
"""

from __future__ import annotations

import json
import os
import re
import stat
import sys
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote, urlsplit

from swarm.utils import win32_fs

#: The environment variable names the *file*. The path is not a secret; the
#: cookie inside it is, and that is why the file never appears in ``argv``.
SESSION_FILE_ENV = "SWARM_SESSION_FILE"

#: Django's default session cookie name. Accepted, not required: a deployment
#: may set ``SESSION_COOKIE_NAME``, and the file is allowed to name whatever its
#: own export wrote. What is required is that *some* cookie looks like a session
#: cookie, so a stray export of a ``csrftoken`` alone cannot be mistaken for one.
SESSION_COOKIE_PREFIX = "sessionid"

#: Django's CSRF cookie name. Optional in the file; see the module docstring.
CSRF_COOKIE = "csrftoken"

#: Refuse an absurd file rather than reading it into memory. A real export is a
#: few hundred bytes; this is a guard, not a size contract.
_MAX_BYTES = 64 * 1024

# RFC 6265 cookie-name is a token; a narrower practical set keeps control
# characters and separators out without needing to quote anything.
_COOKIE_NAME_RE = re.compile(r"^[A-Za-z0-9!#$%&'*+\-.^_`|~]{1,64}$")
# Anything that could break out of a ``Cookie:`` / ``X-CSRFToken:`` / ``Referer:``
# header value, or out of a log line. ``;`` and ``,`` separate cookies, and a raw
# CR/LF would be request splitting, so both are refused outright instead of
# stripped. Applied to the origin as a whole string, because the scheme's ``//``
# is legitimate and only the *parts* can decide whether a path was supplied.
_COOKIE_VALUE_FORBIDDEN = re.compile(r"[\x00-\x1f\x20\x7f;,]|[^\x00-\x7f]")
_HEADER_UNSAFE = re.compile(r"[\x00-\x20\x7f]|[^\x00-\x7f]")


class SessionFileError(ValueError):
    """The session file is unusable. Never carries the file's contents."""


@dataclass(frozen=True)
class SessionCredential:
    """One validated export: the origin it belongs to and its cookies.

    ``source`` is the *path*, kept for messages. It is the one field that is
    safe to print, and the only one the client ever echoes.
    """

    origin: str
    cookies: dict[str, str]
    csrf_token: str | None = None
    source: str = ""

    def cookie_header(self) -> str:
        """``name=value; name=value`` — every cookie, exactly as exported."""
        return "; ".join(f"{name}={value}" for name, value in self.cookies.items())

    def with_csrf_token(self, token: str) -> "SessionCredential":
        """The same credential carrying ``csrftoken``, added once."""
        if not isinstance(token, str) or not token or _COOKIE_VALUE_FORBIDDEN.search(token):
            raise SessionFileError("CSRF token contains characters forbidden in a cookie header.")
        if token == (self.csrf_token or "") and CSRF_COOKIE in self.cookies:
            return self
        merged = dict(self.cookies)
        merged[CSRF_COOKIE] = token
        return SessionCredential(
            origin=self.origin,
            cookies=merged,
            csrf_token=token,
            source=self.source,
        )


def normalise_origin(url: str) -> str:
    """``scheme://host[:port]`` for an absolute http(s) URL, or ``""``.

    Returns ``""`` for anything that is not an absolute http/https origin, so a
    caller compares two normalised values and treats two empty ones as equal
    without a special case leaking into the comparison.
    """
    parts = urlsplit(str(url or "").strip())
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        return ""
    host = (parts.hostname or "").lower()
    if not host:
        return ""
    port = parts.port
    default = 80 if scheme == "http" else 443
    netloc = host if port in (None, default) else f"{host}:{port}"
    return f"{scheme}://{netloc}"


def same_origin(left: str, right: str) -> bool:
    """Exact origin equality, scheme and port included.

    Same-origin and not merely same-host: a cookie scoped to an ``https://``
    deployment is not re-presented to that deployment's ``http://`` port, and a
    session for ``https://os:8002`` is not sent to ``https://os:8003``.
    """
    left_origin = normalise_origin(left)
    right_origin = normalise_origin(right)
    return bool(left_origin) and left_origin == right_origin


def resolve_session_file(explicit: str | os.PathLike[str] | None = None) -> Path | None:
    """``--session-file`` (nothing passes one today), then ``SWARM_SESSION_FILE``.

    Returns ``None`` when the variable is unset or empty, which is what keeps
    every existing token-only invocation byte-identical.
    """
    raw = explicit if explicit is not None else os.environ.get(SESSION_FILE_ENV, "")
    raw = str(raw or "").strip()
    if not raw:
        return None
    return Path(raw).expanduser()


_WIN32_GENERIC_READ = win32_fs.GENERIC_READ
_WIN32_GENERIC_WRITE = win32_fs.GENERIC_WRITE
_WIN32_READ_CONTROL = win32_fs.READ_CONTROL
_WIN32_WRITE_DAC = win32_fs.WRITE_DAC
_WIN32_WRITE_OWNER = win32_fs.WRITE_OWNER
_WIN32_FILE_SHARE_READ = win32_fs.FILE_SHARE_READ
_WIN32_FILE_SHARE_WRITE = win32_fs.FILE_SHARE_WRITE
_WIN32_FILE_SHARE_DELETE = win32_fs.FILE_SHARE_DELETE
_WIN32_CREATE_NEW = win32_fs.CREATE_NEW
_WIN32_CREATE_ALWAYS = win32_fs.CREATE_ALWAYS
_WIN32_OPEN_EXISTING = win32_fs.OPEN_EXISTING
_WIN32_FILE_ATTRIBUTE_DIRECTORY = win32_fs.FILE_ATTRIBUTE_DIRECTORY
_WIN32_FILE_ATTRIBUTE_NORMAL = win32_fs.FILE_ATTRIBUTE_NORMAL
_WIN32_FILE_ATTRIBUTE_REPARSE_POINT = win32_fs.FILE_ATTRIBUTE_REPARSE_POINT
_WIN32_FILE_FLAG_OPEN_REPARSE_POINT = win32_fs.FILE_FLAG_OPEN_REPARSE_POINT
_WIN32_FILE_FLAG_BACKUP_SEMANTICS = win32_fs.FILE_FLAG_BACKUP_SEMANTICS
_WIN32_FILE_TYPE_DISK = win32_fs.FILE_TYPE_DISK
_WIN32_SE_FILE_OBJECT = 1
_WIN32_OWNER_SECURITY_INFORMATION = 0x00000001
_WIN32_DACL_SECURITY_INFORMATION = 0x00000004
_WIN32_PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000
_WIN32_TOKEN_QUERY = 0x0008
_WIN32_TOKEN_USER = 1
_WIN32_ERROR_NO_TOKEN = 1008
_WIN32_ERROR_FILE_EXISTS = win32_fs.ERROR_FILE_EXISTS
_WIN32_ERROR_ALREADY_EXISTS = win32_fs.ERROR_ALREADY_EXISTS
_WIN32_ACL_SIZE_INFORMATION = 2
_WIN32_ACCESS_ALLOWED_ACE_TYPE = 0
_WIN32_ACCESS_DENIED_ACE_TYPE = 1
_WIN32_SDDL_REVISION_1 = 1


def _win32_apis():
    """Return 64-bit safe ``(kernel32, advapi32, ctypes)`` bindings."""
    kernel32, ctypes = win32_fs.load_kernel32()
    from ctypes import wintypes

    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)

    handle_t = wintypes.HANDLE
    dword_t = wintypes.DWORD
    bool_t = wintypes.BOOL
    void_p = ctypes.c_void_p

    advapi32.IsValidSid.argtypes = [void_p]
    advapi32.IsValidSid.restype = bool_t

    advapi32.OpenThreadToken.argtypes = [
        handle_t, dword_t, bool_t, ctypes.POINTER(handle_t),
    ]
    advapi32.OpenThreadToken.restype = bool_t
    advapi32.OpenProcessToken.argtypes = [
        handle_t, dword_t, ctypes.POINTER(handle_t),
    ]
    advapi32.OpenProcessToken.restype = bool_t
    advapi32.GetTokenInformation.argtypes = [
        handle_t, ctypes.c_int, void_p, dword_t, ctypes.POINTER(dword_t),
    ]
    advapi32.GetTokenInformation.restype = bool_t
    advapi32.GetLengthSid.argtypes = [void_p]
    advapi32.GetLengthSid.restype = dword_t
    advapi32.EqualSid.argtypes = [void_p, void_p]
    advapi32.EqualSid.restype = bool_t
    advapi32.GetSecurityInfo.argtypes = [
        handle_t,
        ctypes.c_int,
        dword_t,
        ctypes.POINTER(void_p),
        ctypes.POINTER(void_p),
        ctypes.POINTER(void_p),
        ctypes.POINTER(void_p),
        ctypes.POINTER(void_p),
    ]
    advapi32.GetSecurityInfo.restype = dword_t
    advapi32.SetSecurityInfo.argtypes = [
        handle_t, ctypes.c_int, dword_t, void_p, void_p, void_p, void_p,
    ]
    advapi32.SetSecurityInfo.restype = dword_t
    advapi32.GetSecurityDescriptorDacl.argtypes = [
        void_p,
        ctypes.POINTER(bool_t),
        ctypes.POINTER(void_p),
        ctypes.POINTER(bool_t),
    ]
    advapi32.GetSecurityDescriptorDacl.restype = bool_t
    advapi32.GetAclInformation.argtypes = [void_p, void_p, dword_t, ctypes.c_int]
    advapi32.GetAclInformation.restype = bool_t
    advapi32.GetAce.argtypes = [void_p, dword_t, ctypes.POINTER(void_p)]
    advapi32.GetAce.restype = bool_t
    advapi32.ConvertSidToStringSidW.argtypes = [
        void_p, ctypes.POINTER(wintypes.LPWSTR),
    ]
    advapi32.ConvertSidToStringSidW.restype = bool_t
    advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [
        wintypes.LPCWSTR, dword_t, ctypes.POINTER(void_p), ctypes.POINTER(dword_t),
    ]
    advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = bool_t

    return kernel32, advapi32, ctypes


def _windows_current_user_sid() -> bytes:
    """Raw SID bytes for the calling thread/process token user."""
    kernel32, advapi32, ctypes = _win32_apis()
    from ctypes import wintypes

    token = wintypes.HANDLE()
    opened = advapi32.OpenThreadToken(
        kernel32.GetCurrentThread(), _WIN32_TOKEN_QUERY, True, ctypes.byref(token)
    )
    if not opened:
        err = ctypes.get_last_error()
        if err != _WIN32_ERROR_NO_TOKEN:
            raise OSError(err, "OpenThreadToken failed")
        if not advapi32.OpenProcessToken(
            kernel32.GetCurrentProcess(), _WIN32_TOKEN_QUERY, ctypes.byref(token)
        ):
            raise OSError(ctypes.get_last_error(), "OpenProcessToken failed")
    try:
        needed = wintypes.DWORD(0)
        advapi32.GetTokenInformation(
            token, _WIN32_TOKEN_USER, None, 0, ctypes.byref(needed)
        )
        if not needed.value:
            raise OSError(ctypes.get_last_error(), "GetTokenInformation sizing failed")
        buf = ctypes.create_string_buffer(needed.value)
        if not advapi32.GetTokenInformation(
            token, _WIN32_TOKEN_USER, buf, needed.value, ctypes.byref(needed)
        ):
            raise OSError(ctypes.get_last_error(), "GetTokenInformation failed")
        # TOKEN_USER begins with SID_AND_ATTRIBUTES { PSID Sid; DWORD Attributes; }
        sid_ptr = ctypes.c_void_p.from_buffer(buf).value
        if not sid_ptr:
            raise OSError("TokenUser SID pointer was NULL")
        sid_len = advapi32.GetLengthSid(ctypes.c_void_p(sid_ptr))
        if not sid_len:
            raise OSError(ctypes.get_last_error(), "GetLengthSid failed")
        return ctypes.string_at(sid_ptr, sid_len)
    finally:
        kernel32.CloseHandle(token)


def _windows_sid_to_string(sid_bytes: bytes) -> str:
    kernel32, advapi32, ctypes = _win32_apis()
    from ctypes import wintypes

    sid_buf = ctypes.create_string_buffer(sid_bytes)
    ptr = wintypes.LPWSTR()
    if not advapi32.ConvertSidToStringSidW(sid_buf, ctypes.byref(ptr)):
        raise OSError(ctypes.get_last_error(), "ConvertSidToStringSidW failed")
    try:
        return ptr.value or ""
    finally:
        kernel32.LocalFree(ptr)


def _windows_dacl_grants_non_owner(security_descriptor: object, owner_sid: bytes) -> bool:
    """Return True if the DACL is missing/NULL/unreadable or allows any non-owner SID.

    Strict owner-only policy: NO exemptions for Everyone, Users, Authenticated
    Users, BUILTIN\\Administrators, NT AUTHORITY\\SYSTEM, or unknown ACE types.
    """
    _kernel32, advapi32, ctypes = _win32_apis()
    from ctypes import wintypes

    class _AclSizeInfo(ctypes.Structure):
        _fields_ = [
            ("AceCount", wintypes.DWORD),
            ("AclBytesInUse", wintypes.DWORD),
            ("AclBytesFree", wintypes.DWORD),
        ]

    class _AceHeader(ctypes.Structure):
        _fields_ = [
            ("AceType", ctypes.c_ubyte),
            ("AceFlags", ctypes.c_ubyte),
            ("AceSize", ctypes.c_ushort),
        ]

    present = wintypes.BOOL(0)
    defaulted = wintypes.BOOL(0)
    dacl = ctypes.c_void_p()
    if not advapi32.GetSecurityDescriptorDacl(
        security_descriptor,
        ctypes.byref(present),
        ctypes.byref(dacl),
        ctypes.byref(defaulted),
    ):
        return True
    if not present.value or not dacl.value:
        # Missing or NULL DACL means unrestricted access (fail closed).
        return True

    acl_info = _AclSizeInfo()
    if not advapi32.GetAclInformation(
        dacl,
        ctypes.byref(acl_info),
        ctypes.sizeof(acl_info),
        _WIN32_ACL_SIZE_INFORMATION,
    ):
        return True

    owner_buf = ctypes.create_string_buffer(owner_sid)
    for index in range(acl_info.AceCount):
        ace_ptr = ctypes.c_void_p()
        if not advapi32.GetAce(dacl, index, ctypes.byref(ace_ptr)) or not ace_ptr.value:
            return True
        header = _AceHeader.from_address(ace_ptr.value)
        if header.AceType == _WIN32_ACCESS_DENIED_ACE_TYPE:
            continue
        if header.AceType != _WIN32_ACCESS_ALLOWED_ACE_TYPE or header.AceSize < 16:
            return True
        ace_sid = ctypes.c_void_p(ace_ptr.value + 8)
        if not advapi32.IsValidSid(ace_sid):
            return True
        if not advapi32.EqualSid(ace_sid, owner_buf):
            return True
    return False


def _windows_owner_sd(sid_bytes: bytes, *, inheritable: bool = False):
    """Build a protected owner-only SECURITY_DESCRIPTOR (caller frees with LocalFree)."""
    _kernel32, advapi32, ctypes = _win32_apis()

    sid_str = _windows_sid_to_string(sid_bytes)
    ace_flags = "OICI" if inheritable else ""
    sddl = f"O:{sid_str}D:P(A;{ace_flags};FA;;;{sid_str})"
    sd = ctypes.c_void_p()
    if not advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
        sddl, _WIN32_SDDL_REVISION_1, ctypes.byref(sd), None
    ):
        raise OSError(
            ctypes.get_last_error(),
            "ConvertStringSecurityDescriptorToSecurityDescriptorW failed",
        )
    return sd


def _read_private_windows(path: Path, *, read_bytes: bool = True) -> bytes:
    """Handle-based, TOCTOU-free, strict owner-only read/check on Windows."""
    kernel32, advapi32, ctypes = _win32_apis()
    from ctypes import wintypes

    invalid_handle = ctypes.c_void_p(-1).value
    open_flags = _WIN32_FILE_FLAG_OPEN_REPARSE_POINT
    handle = kernel32.CreateFileW(
        str(path),
        (_WIN32_GENERIC_READ | _WIN32_READ_CONTROL) if read_bytes else _WIN32_READ_CONTROL,
        _WIN32_FILE_SHARE_READ | _WIN32_FILE_SHARE_WRITE | _WIN32_FILE_SHARE_DELETE,
        None,
        _WIN32_OPEN_EXISTING,
        open_flags,
        None,
    )
    if not handle or handle == invalid_handle:
        raise SessionFileError(
            f"{SESSION_FILE_ENV} names {path}, which could not be opened "
            f"(OSError {ctypes.get_last_error()})."
        )

    try:
        if kernel32.GetFileType(handle) != _WIN32_FILE_TYPE_DISK:
            raise SessionFileError(
                f"{SESSION_FILE_ENV} names {path}, which is not a regular file. A "
                "session credential must be a plain file."
            )
        try:
            file_info = win32_fs.get_handle_file_info(kernel32, handle, ctypes)
        except OSError:
            raise SessionFileError(
                f"{SESSION_FILE_ENV} names {path}, which could not be inspected "
                f"(OSError {ctypes.get_last_error()})."
            ) from None
        if file_info.dwFileAttributes & _WIN32_FILE_ATTRIBUTE_REPARSE_POINT:
            raise SessionFileError(
                f"{SESSION_FILE_ENV} names {path}, which is a symbolic link. Point "
                "it at the real file: a session path may not be a link."
            )
        if file_info.dwFileAttributes & _WIN32_FILE_ATTRIBUTE_DIRECTORY:
            raise SessionFileError(
                f"{SESSION_FILE_ENV} names {path}, which is not a regular file. A "
                "session credential must be a plain file."
            )

        try:
            user_sid = _windows_current_user_sid()
        except OSError as exc:
            raise SessionFileError(
                f"{SESSION_FILE_ENV} names {path}, which could not be verified "
                f"against the current user ({exc.__class__.__name__})."
            ) from None

        owner_ptr = ctypes.c_void_p()
        dacl_ptr = ctypes.c_void_p()
        sd = ctypes.c_void_p()
        status = advapi32.GetSecurityInfo(
            handle,
            _WIN32_SE_FILE_OBJECT,
            _WIN32_OWNER_SECURITY_INFORMATION | _WIN32_DACL_SECURITY_INFORMATION,
            ctypes.byref(owner_ptr),
            None,
            ctypes.byref(dacl_ptr),
            None,
            ctypes.byref(sd),
        )
        if status != 0 or not sd.value:
            raise SessionFileError(
                f"{SESSION_FILE_ENV} names {path}, whose permissions could not be "
                f"inspected (Win32 error {status})."
            )
        try:
            user_buf = ctypes.create_string_buffer(user_sid)
            if not owner_ptr.value or not advapi32.EqualSid(owner_ptr, user_buf):
                raise SessionFileError(
                    f"{SESSION_FILE_ENV} names {path}, which is owned by another user. "
                    "A session credential may only be read by the user it belongs to."
                )
            shared = _windows_dacl_grants_non_owner(sd, user_sid)
            if shared:
                raise SessionFileError(
                    f"{SESSION_FILE_ENV} names {path}, which is readable by other users "
                    "or lacks a strict owner-only ACL. A session cookie is a bearer "
                    f'credential: run `icacls "{path}" /inheritance:r '
                    '/grant:r "%USERNAME%:(R,W)"` (or recreate it with '
                    "`scripts/export_cli_session.py`)."
                )
        finally:
            kernel32.LocalFree(sd)

        if not read_bytes:
            return b""

        chunks: list[bytes] = []
        total = 0
        read_buf = ctypes.create_string_buffer(65536)
        bytes_read = wintypes.DWORD(0)
        limit = _MAX_BYTES + 1
        while total < limit:
            to_read = min(65536, limit - total)
            if not kernel32.ReadFile(
                handle, read_buf, to_read, ctypes.byref(bytes_read), None
            ):
                raise SessionFileError(
                    f"{SESSION_FILE_ENV} names {path}, which could not be read "
                    f"(OSError {ctypes.get_last_error()})."
                )
            if bytes_read.value == 0:
                break
            chunks.append(read_buf.raw[: bytes_read.value])
            total += bytes_read.value
        if total > _MAX_BYTES:
            raise SessionFileError(
                f"{SESSION_FILE_ENV} names {path}, which is too large "
                f"(exceeds {_MAX_BYTES} bytes)."
            )
        return b"".join(chunks)
    finally:
        kernel32.CloseHandle(handle)


def _read_private_posix(
    path: Path, mode: int, info: os.stat_result, *, read_bytes: bool = True
) -> bytes:
    """POSIX mode/owner/O_NOFOLLOW check and read."""
    shared = stat.S_IMODE(mode) & 0o077
    if shared:
        raise SessionFileError(
            f"{SESSION_FILE_ENV} names {path}, whose mode "
            f"0o{stat.S_IMODE(mode):03o} is readable by other users. A session "
            "cookie is a bearer credential: run `chmod 600` on it."
        )
    geteuid = getattr(os, "geteuid", None)
    if geteuid is not None and info.st_uid != geteuid():
        raise SessionFileError(
            f"{SESSION_FILE_ENV} names {path}, which is owned by another user. "
            "A session credential may only be read by the user it belongs to."
        )

    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        descriptor = os.open(path, flags)
    except OSError as exc:
        raise SessionFileError(
            f"{SESSION_FILE_ENV} names {path}, which could not be opened "
            f"({exc.__class__.__name__})."
        ) from None
    try:
        # lstat ran before the open. Re-check the descriptor so a file swapped
        # in between those calls cannot be read as this session.
        current = os.fstat(descriptor)
        if not stat.S_ISREG(current.st_mode):
            raise SessionFileError(
                f"{SESSION_FILE_ENV} names {path}, which is not a regular file. A "
                "session credential must be a plain file."
            )
        shared_now = stat.S_IMODE(current.st_mode) & 0o077
        if shared_now:
            raise SessionFileError(
                f"{SESSION_FILE_ENV} names {path}, whose mode "
                f"0o{stat.S_IMODE(current.st_mode):03o} is readable by other users. A session "
                "cookie is a bearer credential: run `chmod 600` on it."
            )
        if geteuid is not None and current.st_uid != geteuid():
            raise SessionFileError(
                f"{SESSION_FILE_ENV} names {path}, which is owned by another user. "
                "A session credential may only be read by the user it belongs to."
            )
        if not read_bytes:
            return b""
        chunks: list[bytes] = []
        total = 0
        limit = _MAX_BYTES + 1
        while total < limit:
            chunk = os.read(descriptor, min(65536, limit - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        if total > _MAX_BYTES:
            raise SessionFileError(
                f"{SESSION_FILE_ENV} names {path}, which is too large "
                f"(exceeds {_MAX_BYTES} bytes)."
            )
    except OSError as exc:
        raise SessionFileError(
            f"{SESSION_FILE_ENV} names {path}, which could not be read "
            f"({exc.__class__.__name__})."
        ) from None
    finally:
        os.close(descriptor)
    return b"".join(chunks)


def _read_private(path: Path, *, read_bytes: bool = True) -> bytes:
    """The file's bytes, or a refusal that names the path and the fix.

    POSIX checks mode and owner with ``lstat``, opens with ``O_NOFOLLOW``,
    then ``fstat``s the descriptor and refuses it unless that descriptor is
    still a regular file owned by the euid with no group or other bits.
    Windows opens with ``FILE_FLAG_OPEN_REPARSE_POINT`` and checks the open
    handle's owner SID and protected owner-only DACL via ``GetSecurityInfo``.
    """
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        raise SessionFileError(
            f"{SESSION_FILE_ENV} names {path}, which does not exist. Export a "
            "session from a real sign-in first (docs/AUTH.md, 'A CLI session "
            "credential')."
        ) from None
    except OSError as exc:
        raise SessionFileError(
            f"{SESSION_FILE_ENV} names {path}, which could not be inspected "
            f"({exc.__class__.__name__})."
        ) from None

    mode = info.st_mode
    if stat.S_ISLNK(mode):
        raise SessionFileError(
            f"{SESSION_FILE_ENV} names {path}, which is a symbolic link. Point "
            "it at the real file: a session path may not be a link."
        )
    if not stat.S_ISREG(mode):
        raise SessionFileError(
            f"{SESSION_FILE_ENV} names {path}, which is not a regular file. A "
            "session credential must be a plain file."
        )
    if sys.platform == "win32":
        return _read_private_windows(path, read_bytes=read_bytes)
    return _read_private_posix(path, mode, info, read_bytes=read_bytes)


def write_private_file(path: Path, payload: bytes, *, exclusive: bool = True) -> None:
    """Create a file readable only by the current user from the instant it exists.

    On POSIX uses ``os.open(..., 0o600)`` with ``O_EXCL`` when ``exclusive=True``,
    or ``O_NOFOLLOW`` + ``fchmod(0o600)`` when overwriting an existing file.
    On Windows attaches a protected owner-only SDDL DACL (``O:<sid>D:P(A;;FA;;;<sid>)``)
    directly to ``CreateFileW`` and reapplies it via ``SetSecurityInfo`` when
    overwriting an existing file (``CREATE_ALWAYS`` ignores ``lpSecurityAttributes``
    for existing files).
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    if sys.platform != "win32":
        flags = (
            os.O_WRONLY
            | os.O_CREAT
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_CLOEXEC", 0)
            | (os.O_EXCL if exclusive else os.O_TRUNC)
        )
        descriptor = os.open(path, flags, 0o600)
        try:
            os.fchmod(descriptor, 0o600)
            view = memoryview(payload)
            written = 0
            while written < len(view):
                written += os.write(descriptor, view[written:])
        finally:
            os.close(descriptor)
        return

    kernel32, advapi32, ctypes = _win32_apis()
    from ctypes import wintypes

    class _SecurityAttributes(ctypes.Structure):
        _fields_ = [
            ("nLength", wintypes.DWORD),
            ("lpSecurityDescriptor", ctypes.c_void_p),
            ("bInheritHandle", wintypes.BOOL),
        ]

    user_sid = _windows_current_user_sid()
    sd = _windows_owner_sd(user_sid)
    try:
        sa = _SecurityAttributes(
            nLength=ctypes.sizeof(_SecurityAttributes),
            lpSecurityDescriptor=sd.value,
            bInheritHandle=False,
        )
        disposition = _WIN32_CREATE_NEW if exclusive else _WIN32_CREATE_ALWAYS
        invalid_handle = ctypes.c_void_p(-1).value
        handle = kernel32.CreateFileW(
            str(path),
            _WIN32_GENERIC_WRITE | _WIN32_WRITE_DAC | _WIN32_WRITE_OWNER,
            0,
            ctypes.byref(sa),
            disposition,
            _WIN32_FILE_ATTRIBUTE_NORMAL | _WIN32_FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
        if not handle or handle == invalid_handle:
            err = ctypes.get_last_error()
            if err in (_WIN32_ERROR_FILE_EXISTS, _WIN32_ERROR_ALREADY_EXISTS):
                raise FileExistsError(err, f"File exists: {path}", str(path))
            raise OSError(err, f"CreateFileW failed for {path}")
        try:
            if not exclusive:
                info = win32_fs.get_handle_file_info(kernel32, handle, ctypes)
                if info.dwFileAttributes & _WIN32_FILE_ATTRIBUTE_REPARSE_POINT:
                    raise OSError(f"Refusing to overwrite reparse point: {path}")
                present = wintypes.BOOL(0)
                defaulted = wintypes.BOOL(0)
                dacl = ctypes.c_void_p()
                if (
                    not advapi32.GetSecurityDescriptorDacl(
                        sd, ctypes.byref(present), ctypes.byref(dacl), ctypes.byref(defaulted)
                    )
                    or not present.value
                    or not dacl.value
                ):
                    raise OSError("Could not extract protected DACL")
                user_buf = ctypes.create_string_buffer(user_sid)
                status = advapi32.SetSecurityInfo(
                    handle,
                    _WIN32_SE_FILE_OBJECT,
                    _WIN32_OWNER_SECURITY_INFORMATION
                    | _WIN32_DACL_SECURITY_INFORMATION
                    | _WIN32_PROTECTED_DACL_SECURITY_INFORMATION,
                    user_buf,
                    None,
                    dacl,
                    None,
                )
                if status != 0:
                    raise OSError(status, f"SetSecurityInfo failed for {path}")
            total = 0
            length = len(payload)
            written = wintypes.DWORD(0)
            while total < length:
                chunk = payload[total:]
                if not kernel32.WriteFile(
                    handle, chunk, len(chunk), ctypes.byref(written), None
                ):
                    raise OSError(ctypes.get_last_error(), f"WriteFile failed for {path}")
                total += written.value
        finally:
            kernel32.CloseHandle(handle)
    finally:
        kernel32.LocalFree(sd)


def restrict_file_to_owner(path: Path) -> None:
    """Apply strict owner-only permissions to an existing regular file."""
    if sys.platform != "win32":
        path.chmod(0o600)
        return

    kernel32, advapi32, ctypes = _win32_apis()
    from ctypes import wintypes

    user_sid = _windows_current_user_sid()
    sd = _windows_owner_sd(user_sid)
    try:
        present = wintypes.BOOL(0)
        defaulted = wintypes.BOOL(0)
        dacl = ctypes.c_void_p()
        if not advapi32.GetSecurityDescriptorDacl(
            sd, ctypes.byref(present), ctypes.byref(dacl), ctypes.byref(defaulted)
        ) or not present.value or not dacl.value:
            raise OSError("Could not extract protected DACL")

        invalid_handle = ctypes.c_void_p(-1).value
        handle = kernel32.CreateFileW(
            str(path),
            _WIN32_WRITE_DAC | _WIN32_WRITE_OWNER | _WIN32_READ_CONTROL,
            _WIN32_FILE_SHARE_READ | _WIN32_FILE_SHARE_WRITE | _WIN32_FILE_SHARE_DELETE,
            None,
            _WIN32_OPEN_EXISTING,
            _WIN32_FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
        if not handle or handle == invalid_handle:
            raise OSError(ctypes.get_last_error(), f"CreateFileW failed for {path}")
        try:
            info = win32_fs.get_handle_file_info(kernel32, handle, ctypes)
            if info.dwFileAttributes & _WIN32_FILE_ATTRIBUTE_REPARSE_POINT:
                raise OSError(f"Refusing to modify ACL on reparse point: {path}")

            user_buf = ctypes.create_string_buffer(user_sid)
            status = advapi32.SetSecurityInfo(
                handle,
                _WIN32_SE_FILE_OBJECT,
                _WIN32_OWNER_SECURITY_INFORMATION
                | _WIN32_DACL_SECURITY_INFORMATION
                | _WIN32_PROTECTED_DACL_SECURITY_INFORMATION,
                user_buf,
                None,
                dacl,
                None,
            )
            if status != 0:
                raise OSError(status, f"SetSecurityInfo failed for {path}")
        finally:
            kernel32.CloseHandle(handle)
    finally:
        kernel32.LocalFree(sd)


def is_private_to_owner(path: Path) -> bool:
    """True when ``path`` is a regular non-link file restricted strictly to the current user.

    Metadata-only: does not read file contents, so files larger than ``_MAX_BYTES``
    (e.g. activity logs or job ledgers) still verify cleanly.
    """
    try:
        _read_private(path, read_bytes=False)
    except SessionFileError:
        return False
    if sys.platform != "win32":
        return stat.S_IMODE(os.lstat(path).st_mode) == 0o600
    return True


def restrict_directory_to_owner(path: Path) -> None:
    """Apply strict owner-only permissions to an existing non-link directory."""
    if sys.platform != "win32":
        path.chmod(0o700)
        return

    kernel32, advapi32, ctypes = _win32_apis()
    from ctypes import wintypes

    user_sid = _windows_current_user_sid()
    sd = _windows_owner_sd(user_sid, inheritable=True)
    try:
        present = wintypes.BOOL(0)
        defaulted = wintypes.BOOL(0)
        dacl = ctypes.c_void_p()
        if (
            not advapi32.GetSecurityDescriptorDacl(
                sd, ctypes.byref(present), ctypes.byref(dacl), ctypes.byref(defaulted)
            )
            or not present.value
            or not dacl.value
        ):
            raise OSError("Could not extract protected directory DACL")

        invalid_handle = ctypes.c_void_p(-1).value
        handle = kernel32.CreateFileW(
            str(path),
            _WIN32_WRITE_DAC | _WIN32_WRITE_OWNER | _WIN32_READ_CONTROL,
            _WIN32_FILE_SHARE_READ | _WIN32_FILE_SHARE_WRITE | _WIN32_FILE_SHARE_DELETE,
            None,
            _WIN32_OPEN_EXISTING,
            _WIN32_FILE_FLAG_BACKUP_SEMANTICS | _WIN32_FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
        if not handle or handle == invalid_handle:
            raise OSError(ctypes.get_last_error(), f"CreateFileW failed for {path}")
        try:
            info = win32_fs.get_handle_file_info(kernel32, handle, ctypes)
            if info.dwFileAttributes & _WIN32_FILE_ATTRIBUTE_REPARSE_POINT:
                raise OSError(f"Refusing to modify ACL on reparse point: {path}")
            if not (info.dwFileAttributes & _WIN32_FILE_ATTRIBUTE_DIRECTORY):
                raise OSError(f"Path is not a directory: {path}")

            user_buf = ctypes.create_string_buffer(user_sid)
            status = advapi32.SetSecurityInfo(
                handle,
                _WIN32_SE_FILE_OBJECT,
                _WIN32_OWNER_SECURITY_INFORMATION
                | _WIN32_DACL_SECURITY_INFORMATION
                | _WIN32_PROTECTED_DACL_SECURITY_INFORMATION,
                user_buf,
                None,
                dacl,
                None,
            )
            if status != 0:
                raise OSError(status, f"SetSecurityInfo failed for {path}")
        finally:
            kernel32.CloseHandle(handle)
    finally:
        kernel32.LocalFree(sd)


def is_private_directory_to_owner(path: Path) -> bool:
    """True when ``path`` is a non-link directory restricted strictly to the current user."""
    try:
        info = os.lstat(path)
    except OSError:
        return False
    mode = info.st_mode
    if stat.S_ISLNK(mode) or not stat.S_ISDIR(mode):
        return False
    if sys.platform != "win32":
        if stat.S_IMODE(mode) & 0o077:
            return False
        geteuid = getattr(os, "geteuid", None)
        if geteuid is not None and info.st_uid != geteuid():
            return False
        return True

    try:
        kernel32, advapi32, ctypes = _win32_apis()
        from ctypes import wintypes

        invalid_handle = ctypes.c_void_p(-1).value
        handle = kernel32.CreateFileW(
            str(path),
            _WIN32_READ_CONTROL,
            _WIN32_FILE_SHARE_READ | _WIN32_FILE_SHARE_WRITE | _WIN32_FILE_SHARE_DELETE,
            None,
            _WIN32_OPEN_EXISTING,
            _WIN32_FILE_FLAG_BACKUP_SEMANTICS | _WIN32_FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
        if not handle or handle == invalid_handle:
            return False
        try:
            if kernel32.GetFileType(handle) != _WIN32_FILE_TYPE_DISK:
                return False

            file_info = win32_fs.get_handle_file_info(kernel32, handle, ctypes)
            if file_info.dwFileAttributes & _WIN32_FILE_ATTRIBUTE_REPARSE_POINT:
                return False
            if not (file_info.dwFileAttributes & _WIN32_FILE_ATTRIBUTE_DIRECTORY):
                return False

            user_sid = _windows_current_user_sid()
            owner_ptr = ctypes.c_void_p()
            dacl_ptr = ctypes.c_void_p()
            sd = ctypes.c_void_p()
            status = advapi32.GetSecurityInfo(
                handle,
                _WIN32_SE_FILE_OBJECT,
                _WIN32_OWNER_SECURITY_INFORMATION | _WIN32_DACL_SECURITY_INFORMATION,
                ctypes.byref(owner_ptr),
                None,
                ctypes.byref(dacl_ptr),
                None,
                ctypes.byref(sd),
            )
            if status != 0 or not sd.value:
                return False
            try:
                user_buf = ctypes.create_string_buffer(user_sid)
                if not owner_ptr.value or not advapi32.EqualSid(owner_ptr, user_buf):
                    return False
                return not _windows_dacl_grants_non_owner(sd, user_sid)
            finally:
                kernel32.LocalFree(sd)
        finally:
            kernel32.CloseHandle(handle)
    except OSError:
        return False


def _require_origin(value: object, path: Path) -> str:
    if not isinstance(value, str) or not value.strip():
        raise SessionFileError(
            f'{path} has no "origin". The export records the origin it was '
            'taken from, e.g. {"origin": "http://127.0.0.1:8000", "cookies": '
            '{"sessionid": "..."}}, so the cookie cannot be replayed at another '
            "deployment."
        )
    raw = value.strip()
    parts = urlsplit(raw)
    origin = normalise_origin(raw)
    if not origin:
        raise SessionFileError(
            f'{path} has an "origin" that is not an absolute http(s) origin.'
        )
    # The scheme's ``//`` is not a path, so the parts are judged rather than the
    # string: a bare origin carries no path, no query, no fragment and no
    # credentials, and nothing that would need escaping in a Referer header.
    # ``username`` covers the whole userinfo section — a password in a URL always
    # comes with a ``user:`` before it — so there is no second clause to keep in
    # step with the first.
    if (
        _HEADER_UNSAFE.search(raw)
        or parts.path not in ("", "/")
        or parts.query
        or parts.fragment
        or parts.username is not None
    ):
        raise SessionFileError(
            f'{path} has a malformed "origin". Give scheme, host and port only '
            "— no path, no query, no fragment, no credentials."
        )
    return origin


def _require_cookies(value: object, path: Path) -> dict[str, str]:
    if not isinstance(value, dict) or not value:
        raise SessionFileError(
            f'{path} has no "cookies" object, so it carries no session. Give '
            '{"sessionid": "<value>"} as exported from your sign-in.'
        )
    cookies: dict[str, str] = {}
    has_session = False
    for raw_name, raw_value in value.items():
        name = str(raw_name)
        if not _COOKIE_NAME_RE.match(name):
            raise SessionFileError(
                f"{path} has a cookie whose name is not a valid cookie name. "
                "Remove it and export the session again."
            )
        if not isinstance(raw_value, str) or not raw_value:
            raise SessionFileError(
                f"{path} has a cookie with an empty or non-textual value. "
                "Cookies are copied as text; nothing is encoded for you."
            )
        if _COOKIE_VALUE_FORBIDDEN.search(raw_value):
            raise SessionFileError(
                f"{path} has a cookie value containing a character that cannot "
                "appear in a cookie header. Copy the value exactly as the "
                "browser shows it."
            )
        cookies[name] = raw_value
        if name == SESSION_COOKIE_PREFIX or name.startswith(f"{SESSION_COOKIE_PREFIX}_"):
            has_session = True
    if not has_session:
        raise SessionFileError(
            f'{path} carries no "{SESSION_COOKIE_PREFIX}" cookie, so it is not '
            "a session credential. Export the session cookie from a real "
            "sign-in; a CSRF cookie alone cannot authenticate a request."
        )
    return cookies


def read_session_file(path: Path) -> SessionCredential:
    """Validate one private file into a :class:`SessionCredential`.

    Raises :class:`SessionFileError` — a ``ValueError`` — for every refusal, so
    the caller's credential resolver can treat "no session configured" and "the
    configured session is unusable" as two different, separately reported states.
    """
    raw = _read_private(path)
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise SessionFileError(f"{path} is not UTF-8 text.") from None
    try:
        document = json.loads(text)
    except ValueError:
        raise SessionFileError(
            f"{path} is not one JSON object. The export is "
            '{"origin": "...", "cookies": {"sessionid": "..."}}.'
        ) from None
    if not isinstance(document, dict):
        raise SessionFileError(f"{path} is not a JSON object.")
    origin = _require_origin(document.get("origin"), path)
    cookies = _require_cookies(document.get("cookies"), path)
    csrf_token = cookies.get(CSRF_COOKIE)
    if csrf_token is not None:
        try:
            decoded = unquote(csrf_token, errors="strict")
        except UnicodeDecodeError:
            raise SessionFileError(
                f"{path} has a cookie value containing a character that cannot "
                "appear in a cookie header. Copy the value exactly as the "
                "browser shows it."
            ) from None
        if _COOKIE_VALUE_FORBIDDEN.search(decoded):
            raise SessionFileError(
                f"{path} has a cookie value containing a character that cannot "
                "appear in a cookie header. Copy the value exactly as the "
                "browser shows it."
            )
        cookies[CSRF_COOKIE] = decoded
        csrf_token = decoded
    return SessionCredential(
        origin=origin, cookies=cookies, csrf_token=csrf_token, source=str(path)
    )


def load_session_credential(
    explicit: str | os.PathLike[str] | None = None,
) -> SessionCredential | None:
    """The configured session, or ``None`` when the variable is unset.

    A configured-but-unusable file raises :class:`SessionFileError` rather than
    degrading to the token credential: quietly falling back would authenticate
    as somebody else, which is the exact accident this mode exists to remove.
    """
    path = resolve_session_file(explicit)
    if path is None:
        return None
    return read_session_file(path)
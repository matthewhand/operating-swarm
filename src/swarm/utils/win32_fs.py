"""Shared 64-bit-safe Windows handle-based filesystem helpers.

Used by security-sensitive readers/writers (``swarm.tui.session_auth`` and
``swarm.core.music_provider``) to avoid ``lstat``-then-``open`` TOCTOU races,
reject reparse points, inspect hardlink counts, and resolve canonical paths
from an already-open handle without duplicating ctypes definitions.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

GENERIC_READ = 0x80000000
GENERIC_WRITE = 0x40000000
READ_CONTROL = 0x00020000
WRITE_DAC = 0x00040000
WRITE_OWNER = 0x00080000
FILE_SHARE_READ = 0x00000001
FILE_SHARE_WRITE = 0x00000002
FILE_SHARE_DELETE = 0x00000004
CREATE_NEW = 1
CREATE_ALWAYS = 2
OPEN_EXISTING = 3
FILE_ATTRIBUTE_DIRECTORY = 0x00000010
FILE_ATTRIBUTE_NORMAL = 0x00000080
FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400
FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
FILE_TYPE_DISK = 1
ERROR_FILE_EXISTS = 80
ERROR_ALREADY_EXISTS = 183
FILE_NAME_NORMALIZED = 0x0


def strip_extended_length_prefix(path: str) -> str:
    """Strip Windows ``\\\\?\\`` and ``\\\\?\\UNC\\`` verbatim prefixes."""
    if path.startswith("\\\\?\\UNC\\"):
        return "\\\\" + path[8:]
    if path.startswith("\\\\?\\"):
        return path[4:]
    return path


def load_kernel32():
    """Return 64-bit-safe ``(kernel32, ctypes)`` bindings for handle FS ops."""
    if sys.platform != "win32":
        raise RuntimeError("win32_fs handle helpers are Windows-only")
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    handle_t = wintypes.HANDLE
    dword_t = wintypes.DWORD
    bool_t = wintypes.BOOL
    void_p = ctypes.c_void_p

    kernel32.CreateFileW.argtypes = [
        wintypes.LPCWSTR, dword_t, dword_t, void_p, dword_t, dword_t, handle_t,
    ]
    kernel32.CreateFileW.restype = handle_t
    kernel32.CloseHandle.argtypes = [handle_t]
    kernel32.CloseHandle.restype = bool_t
    kernel32.GetFileType.argtypes = [handle_t]
    kernel32.GetFileType.restype = dword_t
    kernel32.GetFileInformationByHandle.argtypes = [handle_t, void_p]
    kernel32.GetFileInformationByHandle.restype = bool_t
    kernel32.GetFinalPathNameByHandleW.argtypes = [
        handle_t, wintypes.LPWSTR, dword_t, dword_t,
    ]
    kernel32.GetFinalPathNameByHandleW.restype = dword_t
    kernel32.ReadFile.argtypes = [
        handle_t, void_p, dword_t, ctypes.POINTER(dword_t), void_p,
    ]
    kernel32.ReadFile.restype = bool_t
    kernel32.WriteFile.argtypes = [
        handle_t, void_p, dword_t, ctypes.POINTER(dword_t), void_p,
    ]
    kernel32.WriteFile.restype = bool_t
    kernel32.GetCurrentThread.argtypes = []
    kernel32.GetCurrentThread.restype = handle_t
    kernel32.GetCurrentProcess.argtypes = []
    kernel32.GetCurrentProcess.restype = handle_t
    kernel32.LocalFree.argtypes = [void_p]
    kernel32.LocalFree.restype = void_p
    return kernel32, ctypes


def by_handle_file_info_type(ctypes_mod=None):
    """Return the ctypes ``BY_HANDLE_FILE_INFORMATION`` structure class."""
    import ctypes as _ctypes
    from ctypes import wintypes

    c = ctypes_mod or _ctypes

    class _ByHandleFileInfo(c.Structure):
        _fields_ = [
            ("dwFileAttributes", wintypes.DWORD),
            ("ftCreationTime", wintypes.FILETIME),
            ("ftLastAccessTime", wintypes.FILETIME),
            ("ftLastWriteTime", wintypes.FILETIME),
            ("dwVolumeSerialNumber", wintypes.DWORD),
            ("nFileSizeHigh", wintypes.DWORD),
            ("nFileSizeLow", wintypes.DWORD),
            ("nNumberOfLinks", wintypes.DWORD),
            ("nFileIndexHigh", wintypes.DWORD),
            ("nFileIndexLow", wintypes.DWORD),
        ]

    return _ByHandleFileInfo


def get_handle_file_info(kernel32, handle, ctypes_mod=None):
    """Query ``BY_HANDLE_FILE_INFORMATION`` for an open file/dir handle."""
    import ctypes as _ctypes

    c = ctypes_mod or _ctypes
    info = by_handle_file_info_type(c)()
    if not kernel32.GetFileInformationByHandle(handle, c.byref(info)):
        raise OSError(c.get_last_error(), "GetFileInformationByHandle failed")
    return info


def get_final_path_by_handle(kernel32, handle, ctypes_mod=None) -> str:
    """Return normalized final path (without ``\\\\?\\`` prefix) for *handle*."""
    import ctypes as _ctypes

    c = ctypes_mod or _ctypes
    buf_len = 512
    for _ in range(4):
        buf = c.create_unicode_buffer(buf_len)
        needed = kernel32.GetFinalPathNameByHandleW(
            handle, buf, buf_len, FILE_NAME_NORMALIZED
        )
        if needed == 0:
            raise OSError(c.get_last_error(), "GetFinalPathNameByHandleW failed")
        if needed < buf_len:
            return strip_extended_length_prefix(buf.value)
        buf_len = needed + 1
    raise OSError("GetFinalPathNameByHandleW path exceeded buffer growth limit")


def is_contained_in_dir(candidate_path: str | Path, root_dir: str | Path) -> bool:
    """Case-aware containment check: *candidate_path* lives directly inside *root_dir*."""
    norm_root = os.path.normcase(os.path.normpath(str(root_dir)))
    norm_cand = os.path.normcase(os.path.normpath(str(candidate_path)))
    try:
        if os.path.commonpath([norm_root, norm_cand]) != norm_root:
            return False
    except ValueError:
        return False
    return os.path.dirname(norm_cand) == norm_root

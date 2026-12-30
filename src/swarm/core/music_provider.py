"""Operator-gated music adapters; never follow provider-supplied media URLs."""
from __future__ import annotations

import base64
import binascii
import os
import re
import stat
import wave
from io import BytesIO

from swarm.core import music_mock
from swarm.core.music_jobs import MAX_AUDIO_BYTES, MusicJobError

NAME = re.compile(r"(?:hm|y2)_[A-Za-z0-9_-]{1,90}\.wav\Z")
ALIAS = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,63}\Z")
MAX_RESPONSE_BYTES = 4096
MODEL_ID = re.compile(r"[A-Za-z0-9_.-]{1,80}\Z")
MAX_INLINE_RESPONSE_BYTES = ((MAX_AUDIO_BYTES + 2) // 3) * 4 + 4096

def validate_provider(provider, *, environ=None):
    env = os.environ if environ is None else environ
    url = music_mock.base_url(provider.get("base_url"))
    # Must be an explicit exact host:port authorized by the operator, not just
    # user-configuration or RFC1918 membership (blocks arbitrary LAN SSRF).
    allowed = {item.strip().rstrip("/") for item in
               env.get("OSWARM_MUSIC_ALLOWED_ENDPOINTS", "").split(",") if item.strip()}
    if url not in allowed:
        raise MusicJobError("Provider endpoint is not operator-allowlisted", 403)
    if provider.get("kind") not in ("heartmula", "yue2", "ace_step"):
        raise MusicJobError("Unsupported music backend")
    if provider.get("kind") == "ace_step":
        model = provider.get("model")
        # An allowed server can host unrelated, costly models. Saving a profile
        # must not authorize loading them, even at an already allowed endpoint.
        allowed_models = {item.strip() for item in
            env.get("OSWARM_MUSIC_ALLOWED_AUDIOCPP_MODELS", "").split(",") if item.strip()}
        if not isinstance(model, str) or not MODEL_ID.fullmatch(model):
            raise MusicJobError("Choose a configured audio.cpp music model")
        if model not in allowed_models:
            raise MusicJobError("Music model is not operator-allowlisted", 403)
    alias = provider.get("credential_ref", "")
    if alias and not ALIAS.fullmatch(alias):
        raise MusicJobError("Credential reference must be an environment alias")
    return url

def _filename(payload):
    if not isinstance(payload, dict) or payload.get("ok") is not True:
        raise MusicJobError("Music provider did not return success")
    value = payload.get("url")
    if not isinstance(value, str) or not value.startswith("/files/music/"):
        raise MusicJobError("Provider must return a shared music filename")
    name = value[len("/files/music/"):]
    if not NAME.fullmatch(name):
        raise MusicJobError("Unsafe provider media filename")
    for key in ("audio_path", "path"):
        if key in payload and payload[key] != "/workspace/music/" + name:
            raise MusicJobError("Provider media path mismatch")
    return name

def _validate_wav(data, *, max_seconds=90):
    if (not isinstance(data, bytes) or not 44 <= len(data) <= MAX_AUDIO_BYTES or
            not data.startswith(b"RIFF") or data[8:12] != b"WAVE"):
        raise MusicJobError("Music output is not a bounded RIFF/WAVE file")
    if int.from_bytes(data[4:8], "little") != len(data) - 8:
        raise MusicJobError("Music WAV size does not match its header")
    try:
        with wave.open(BytesIO(data), "rb") as check:
            frames, rate = check.getnframes(), check.getframerate()
            channels, width = check.getnchannels(), check.getsampwidth()
            if (channels not in (1, 2) or not 8000 <= rate <= 96000 or
                    width not in (1, 2, 3, 4) or not 0 < frames <= rate * max_seconds):
                raise MusicJobError("Unsupported music WAV properties")
            if len(check.readframes(frames)) != frames * channels * width:
                raise MusicJobError("Music WAV frames are truncated")
    except (wave.Error, EOFError) as exc:
        raise MusicJobError("Malformed music WAV data") from exc
    return data

def _inline_wav(payload, *, duration):
    # audio.cpp /v1/tasks/run returns audio as inline base64 WAV. Filesystem
    # paths, named outputs and URLs are not part of this adapter's contract.
    encoded = payload.get("audio") if isinstance(payload, dict) else None
    if not isinstance(encoded, str) or len(encoded) > ((MAX_AUDIO_BYTES + 2) // 3) * 4:
        raise MusicJobError("Music provider did not return bounded inline audio")
    try:
        data = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise MusicJobError("Malformed inline music audio") from exc
    return _validate_wav(data, max_seconds=duration + 1)

def _read_bounded_wav(root, name):
    # No URL fetch, redirects, symlink or arbitrary relative/absolute path.
    if not isinstance(root, str) or not os.path.isabs(root) or not NAME.fullmatch(name):
        raise MusicJobError("Operator music output root is not configured")
    if os.name == "nt":
        # Windows lacks dir_fd / O_NOFOLLOW; open via CreateFileW with
        # FILE_FLAG_OPEN_REPARSE_POINT and verify handle attributes, hardlink
        # count, and canonical final path on the open handle (no TOCTOU).
        import msvcrt
        from swarm.utils import win32_fs

        try:
            real_root = os.path.realpath(root)
            candidate = os.path.join(real_root, name)
            kernel32, ctypes = win32_fs.load_kernel32()
            invalid_handle = ctypes.c_void_p(-1).value
            handle = kernel32.CreateFileW(
                candidate,
                win32_fs.GENERIC_READ,
                win32_fs.FILE_SHARE_READ,
                None,
                win32_fs.OPEN_EXISTING,
                win32_fs.FILE_FLAG_OPEN_REPARSE_POINT,
                None,
            )
            if not handle or handle == invalid_handle:
                raise MusicJobError("Music output file could not be opened")
            transferred = False
            try:
                if kernel32.GetFileType(handle) != win32_fs.FILE_TYPE_DISK:
                    raise MusicJobError("Music output is not a bounded regular WAV file")
                info = win32_fs.get_handle_file_info(kernel32, handle, ctypes)
                if info.dwFileAttributes & win32_fs.FILE_ATTRIBUTE_REPARSE_POINT:
                    raise MusicJobError("Music output reparse point is not allowed")
                if info.dwFileAttributes & win32_fs.FILE_ATTRIBUTE_DIRECTORY:
                    raise MusicJobError("Music output is not a bounded regular WAV file")
                if info.nNumberOfLinks != 1:
                    raise MusicJobError("Music output hardlink is not allowed")
                final_path = win32_fs.get_final_path_by_handle(kernel32, handle, ctypes)
                if not win32_fs.is_contained_in_dir(final_path, real_root):
                    raise MusicJobError("Music output escapes operator output root")
                file_size = (info.nFileSizeHigh << 32) | info.nFileSizeLow
                if not (44 <= file_size <= MAX_AUDIO_BYTES):
                    raise MusicJobError("Music output is not a bounded regular WAV file")
                fd = msvcrt.open_osfhandle(int(handle), os.O_RDONLY)
                transferred = True
                try:
                    with os.fdopen(fd, "rb", closefd=False) as fobj:
                        data = fobj.read(MAX_AUDIO_BYTES + 1)
                finally:
                    os.close(fd)
            finally:
                if not transferred:
                    kernel32.CloseHandle(handle)
        except MusicJobError:
            raise
        except OSError as exc:
            raise MusicJobError("Music output could not be read") from exc
        if len(data) != file_size or len(data) > MAX_AUDIO_BYTES:
            raise MusicJobError("Music output size changed")
        return _validate_wav(data)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        directory = os.open(root, flags | getattr(os, "O_DIRECTORY", 0))
    except OSError as exc:
        raise MusicJobError("Operator music output root could not be opened") from exc
    try:
        try:
            fd = os.open(name, flags | getattr(os, "O_NONBLOCK", 0), dir_fd=directory)
        except OSError as exc:
            raise MusicJobError("Music output file could not be opened") from exc
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or not (44 <= info.st_size <= MAX_AUDIO_BYTES):
                raise MusicJobError("Music output is not a bounded regular WAV file")
            if info.st_nlink != 1:
                raise MusicJobError("Music output hardlink is not allowed")
            with os.fdopen(fd, "rb", closefd=False) as handle:
                data = handle.read(MAX_AUDIO_BYTES + 1)
            if len(data) != info.st_size or len(data) > MAX_AUDIO_BYTES:
                raise MusicJobError("Music output size changed")
            return _validate_wav(data)
        except MusicJobError:
            raise
        except OSError as exc:
            raise MusicJobError("Music output could not be read") from exc
        finally:
            os.close(fd)
    finally:
        os.close(directory)

def generate(provider, prompt, *, duration=10, environ=None, session_factory=None):
    """Explicit worker-only entry. Injectable HTTP transport; no implicit contact."""
    env = os.environ if environ is None else environ
    if (env.get("OSWARM_MUSIC_REAL_ENABLED") != "1" or
            env.get("OSWARM_MUSIC_WORKER_APPROVED") != "1"):
        raise MusicJobError("Live music generation is not operator-approved", 403)
    url = validate_provider(provider, environ=env)
    inline = provider.get("kind") == "ace_step"
    root = env.get("OSWARM_MUSIC_SHARED_OUTPUT_DIR", "")
    if not inline and not root:
        raise MusicJobError("Operator music output directory is not configured", 403)
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 2300:
        raise MusicJobError("Invalid music prompt")
    if type(duration) is not int or not (1 <= duration <= 15):
        raise MusicJobError("Duration exceeds approved pilot budget")
    route = "/v1/tasks/run" if inline else "/music"
    request = {"model": provider["model"], "request": {
        "task_route": "text2music", "text": prompt, "duration_seconds": duration,
    }} if inline else {"prompt": prompt, "duration": duration}
    response_limit = MAX_INLINE_RESPONSE_BYTES if inline else MAX_RESPONSE_BYTES
    if session_factory is None:
        import requests
        session_factory = requests.Session
    session = session_factory()
    try:
        # Prevent HTTP_PROXY, cookies, environment .netrc and redirects.
        session.trust_env = False
        headers = {"Accept": "application/json", "Content-Type": "application/json"}
        alias = provider.get("credential_ref") or ""
        if alias:
            if not ALIAS.fullmatch(alias):
                raise MusicJobError("Invalid credential alias")
            secret = env.get("OSWARM_MUSIC_CRED_" + alias.upper())
            if not secret:
                raise MusicJobError("Missing server-side music credential", 403)
            headers["Authorization"] = "Bearer " + secret
        response = session.post(url + route, json=request,
            headers=headers, timeout=(3, 1200), allow_redirects=False, stream=True)
        try:
            if response.status_code != 200:
                # Deliberately do not copy model stderr, provider URLs or secrets.
                raise MusicJobError("Music worker refused or failed the request")
            content = bytearray()
            for piece in response.iter_content(chunk_size=1024):
                content.extend(piece)
                if len(content) > response_limit:
                    raise MusicJobError("Oversized provider response")
            try:
                import json
                payload = json.loads(content)
            except (ValueError, UnicodeError) as exc:
                raise MusicJobError("Malformed provider response") from exc
        finally:
            response.close()
        return _inline_wav(payload, duration=duration) if inline else _read_bounded_wav(root, _filename(payload))
    finally:
        session.close()

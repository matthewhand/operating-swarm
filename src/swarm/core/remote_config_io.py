"""Read, lock and atomically replace a remote configuration file."""

from __future__ import annotations

import json
import logging
import os
import tempfile
from collections.abc import Callable
from contextlib import contextmanager
from functools import wraps
from pathlib import Path
from typing import Any

from filelock import FileLock, Timeout

logger = logging.getLogger(__name__)


class RemoteError(Exception):
    """Non-crash failure talking to a remote harness."""


def resolve_config_path(explicit: str | Path | None = None) -> Path:
    """Path we read/write remotes from. Prefers existing file, else XDG."""
    from swarm.core.config_loader import find_config_file
    from swarm.core.paths import get_user_config_dir_for_swarm

    if explicit:
        return Path(explicit).expanduser()
    found = find_config_file()
    if found:
        return found
    return get_user_config_dir_for_swarm() / "swarm_config.json"


def read_remote_config(path: Path, *, strict: bool) -> tuple[dict[str, Any], Path]:
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data, path
            if strict:
                raise RemoteError("Remote configuration must be a JSON object.")
        except (OSError, json.JSONDecodeError) as exc:
            if strict:
                raise RemoteError("Remote configuration could not be read.") from exc
            logger.warning("remotes: failed to read %s: %s", path, exc)
    return {}, path


@contextmanager
def lock_remote_config(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with FileLock(f"{path}.lock", timeout=5, mode=0o600):
            yield
    except Timeout as exc:
        raise RemoteError("Remote settings are busy. Try again.") from exc


def write_remote_config(path: Path, cfg: dict[str, Any]) -> None:
    # Publish only a complete file so readers outside the lock never see partial JSON.
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
        tmp = Path(handle.name)
        try:
            handle.write(json.dumps(cfg, indent=4) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
            mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
            tmp.chmod(mode)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


_COMPANY_STAMP_KEYS = ("company_id", "company_slug", "company_name", "model")


def merge_company_stamp(entry: dict[str, Any], extra: dict[str, Any] | None) -> None:
    """Copy a Company stamp onto a remote config entry. No other keys."""
    if not extra:
        return
    for key in _COMPANY_STAMP_KEYS:
        raw = extra.get(key)
        if isinstance(raw, str) and raw.strip():
            entry[key] = raw.strip()


def hermes_profile_key_reference(entry: object, placeholder_env_name: Callable[[str], str]) -> str:
    if not isinstance(entry, dict):
        return ""
    return str(entry.get("api_key_env") or "").strip() or placeholder_env_name(
        str(entry.get("api_key") or "")
    )


def locked_remote_config(write):
    @wraps(write)
    def locked(*args, **kwargs):
        path = resolve_config_path(kwargs.get("config_path")).resolve()
        with lock_remote_config(path):
            return write(*args, **{**kwargs, "config_path": path})
    return locked

"""Read-only verification of the Vite distribution, independent of provider code."""
import hashlib
import json
import re
from functools import lru_cache
from pathlib import Path

RECEIPT = "oswarm-build.json"


@lru_cache(maxsize=4096)
def _digest(path: Path, stat_key: tuple) -> str:
    # Invalidate on replacement and in-place changes without re-reading every
    # chunk on each tab's periodic poll.
    return hashlib.sha256(path.read_bytes()).hexdigest()


def dist_identity(directory, revision, frontend):
    if directory is None:
        return {"status": "unknown", "sha256": None, "files": 0}
    try:
        return _verify(directory, revision, frontend or {})
    except (OSError, ValueError, TypeError):
        return {"status": "mismatch", "sha256": None, "files": 0, "reason": "unreadable-dist"}


def _verify(directory, revision, frontend):
    digest = hashlib.sha256()
    payload = hashlib.sha256()
    paths = set()
    index = (directory / "index.html").read_bytes()
    tag = re.search(rb'name="oswarm-dist" content="([a-f0-9]{64})"', index)
    for path in sorted(directory.rglob("*"), key=lambda p: p.relative_to(directory).as_posix()):
        if path.is_symlink():
            raise ValueError("unexpected linked asset")
        name = path.relative_to(directory).as_posix()
        if name == RECEIPT or path.is_dir():
            continue
        stat = path.stat()
        sha = _digest(path, (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns))
        digest.update(name.encode() + b"\0" + sha.encode() + b"\0")
        if name == "index.html" and tag:
            sha = hashlib.sha256(index[:tag.start(1)] + b"pending" + index[tag.end(1):]).hexdigest()
        payload.update(name.encode() + b"\0" + sha.encode() + b"\0")
        paths.add(name)
    result = {"sha256": digest.hexdigest(), "files": len(paths), "status": "unknown"}
    marker = directory / RECEIPT
    if set(frontend.get("assets", [])) - paths:
        return dict(result, status="mismatch", reason="missing-entry")
    if not marker.exists():
        if b'oswarm-dist' in index:
            return dict(result, status="mismatch", reason="missing-receipt")
        return result
    receipt = json.loads(marker.read_bytes())
    result["payload"] = payload.hexdigest()
    if (not tag or not isinstance(receipt, dict) or receipt.get("files") != len(paths)
            or receipt.get("index") != hashlib.sha256(index).hexdigest()
            or receipt.get("payload") != result["payload"] or tag[1].decode() != result["payload"]):
        return dict(result, status="mismatch", reason="dist-content")
    stamp = receipt.get("revision")
    if not isinstance(stamp, str):
        raise ValueError("missing revision field")
    if not revision or not stamp:
        return result
    if stamp != revision:
        return dict(result, status="mismatch", reason="dist-revision")
    if not any(name.endswith(".js") for name in frontend.get("assets", [])):
        return dict(result, status="mismatch", reason="missing-entry")
    if not re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", revision):
        return result
    return dict(result, status="compatible")

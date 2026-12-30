"""One release identity for the checkout, the installed tree, and the bundle.

The settings response already carries ``source_revision`` and ``frontend``.
This module adds the lock digests and the installed-code digest to that same
snapshot, and classifies a browser tab against it. A mismatch blocks dispatch.
Unknown stays unknown: a missing revision is not a made-up SHA, and a missing
bundle hash is not a match.

The browser copy of the decision table lives in
``webui/frontend/src/lib/buildIdentity.ts``. Change both together.
"""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from typing import Any

from swarm.core.build_info import (
    distribution_version,
    frontend_dist,
    frontend_fingerprint,
    repo_root,
    source_revision,
)
from swarm.core.dist_identity import dist_identity

CONTRACT = "oswarm-build-identity/1"

#: Relative lockfiles that pin the two dependency sets a release is built from.
LOCK_FILES: tuple[str, ...] = ("uv.lock", "webui/frontend/package-lock.json")

_TREE_CACHE: dict[str, str] = {}


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _lock_record(root: Path | None, relative: str) -> dict[str, Any]:
    if root is None:
        return {"name": relative, "present": False, "sha256": None}
    path = root / relative
    if not path.is_file():
        return {"name": relative, "present": False, "sha256": None}
    return {"name": relative, "present": True, "sha256": _sha256_file(path)}


def _tree_sha256(tree: Path) -> str:
    """Digest of the Python sources under ``tree``, stable for one process.

    A running server does not rewrite its own sources. Caching the walk keeps
    a settings poll from re-reading the tree. Callers that pass a fresh
    directory get a fresh key.
    """
    key = str(tree.resolve())
    cached = _TREE_CACHE.get(key)
    if cached is not None:
        return cached
    digest = hashlib.sha256()
    files = sorted(
        path for path in tree.rglob("*.py") if "__pycache__" not in path.parts and path.is_file()
    )
    for path in files:
        relative = path.relative_to(tree).as_posix()
        digest.update(relative.encode("utf-8"))
        digest.update(b"\0")
        digest.update(_sha256_file(path).encode("ascii"))
        digest.update(b"\0")
    value = digest.hexdigest()
    _TREE_CACHE[key] = value
    return value


def _distribution_tree() -> Path | None:
    from importlib.util import find_spec

    spec = find_spec("swarm")
    origin = getattr(spec, "origin", None) if spec is not None else None
    if not origin or origin == "namespace":
        return None
    package = Path(origin).resolve().parent
    if package.is_dir() and (package / "__init__.py").is_file():
        return package
    return None


def installed_code_identity(root: Path | None = None) -> dict[str, Any]:
    """Digest of the code this process imported, and where that code lives."""
    base = root if root is not None else repo_root()
    if base is not None:
        tree = base / "src" / "swarm"
        if tree.is_dir():
            return {"sha256": _tree_sha256(tree), "origin": "checkout"}
    package = _distribution_tree()
    if package is not None:
        return {"sha256": _tree_sha256(package), "origin": "distribution"}
    return {"sha256": None, "origin": "unknown"}


def _same_revision(left: str | None, right: str | None) -> bool | None:
    """True, False, or None when either side is unknown.

    A short revision and the full token of the same commit compare equal.
    """
    if not isinstance(left, str) or not isinstance(right, str):
        return None
    a, b = left.strip().lower(), right.strip().lower()
    if not all(re.fullmatch(r"[0-9a-f]{7,64}", token) for token in (a, b)):
        return None
    if a == b:
        return True
    if len(a) >= 7 and len(b) >= 7 and (a.startswith(b) or b.startswith(a)):
        return True
    return False


def _embedded_manifest(root: Path | None) -> dict[str, Any] | None:
    if root is None:
        return None
    path = root / "release-manifest.json"
    try:
        raw = path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        return {"_unreadable": True}
    except OSError:
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {"_unreadable": True}
    return parsed if isinstance(parsed, dict) else {"_unreadable": True}


def _coherence(live: dict[str, Any], embedded: dict[str, Any] | None) -> dict[str, Any]:
    dist = live["dist"]
    if dist["status"] == "mismatch":
        return {"status": "mismatch", "reasons": [dist["reason"]]}
    if embedded is None:
        return {"status": "unknown", "reasons": ["no-embedded-manifest"]}
    if embedded.get("_unreadable"):
        return {"status": "unknown", "reasons": ["embedded-manifest-unreadable"]}
    reasons: list[str] = []
    same = _same_revision(live.get("source_revision_full"), embedded.get("source_revision_full") or embedded.get("source_revision"))
    if same is False:
        reasons.append("revision")
    live_frontend = (live.get("frontend") or {}).get("index_sha256")
    embedded_frontend = (embedded.get("frontend") or {}).get("index_sha256") if isinstance(embedded.get("frontend"), dict) else None
    if live_frontend and embedded_frontend and live_frontend != embedded_frontend:
        reasons.append("frontend")
    for key in ("dist", "installed_code"):
        expected = embedded.get(key)
        if isinstance(expected, dict) and expected.get("sha256") and expected["sha256"] != live[key]["sha256"]:
            reasons.append(key)
    live_locks = live.get("locks") or {}
    embedded_locks = embedded.get("locks") or {}
    if isinstance(embedded_locks, dict):
        for name, record in live_locks.items():
            other = embedded_locks.get(name)
            if not isinstance(record, dict) or not isinstance(other, dict):
                continue
            if other.get("present") and record.get("sha256") != other.get("sha256"):
                reasons.append(f"lock:{name}")
    if reasons:
        return {"status": "mismatch", "reasons": reasons}
    if same is None or dist["status"] != "compatible" or embedded.get("source_revision_full") != live["source_revision_full"]:
        return {"status": "unknown", "reasons": ["incomplete-evidence"]}
    return {"status": "compatible", "reasons": []}


def release_manifest(root: Path | None = None) -> dict[str, Any]:
    """Identity a release artifact and ``/v1/system/build/`` both serve."""
    base = root if root is not None else repo_root()
    full = source_revision(base, full=True)
    short = full[:12] if full else None
    locks = {name: _lock_record(base, name) for name in LOCK_FILES}
    frontend = frontend_fingerprint(base)
    body = {
        "contract": CONTRACT,
        "source_revision": short,
        "source_revision_full": full,
        "revision_state": "known" if full else "unknown",
        "locks": locks,
        "installed_code": installed_code_identity(base),
        "frontend": frontend,
        "dist": dist_identity(frontend_dist(base), full, frontend),
        "distribution_version": distribution_version(),
    }
    embedded = _embedded_manifest(base)
    body["coherence"] = _coherence(body, embedded)
    return body


def classify_client_identity(
    *,
    runtime: str,
    profile_available: bool,
    pending: bool = False,
    server_assets: list[str] | None = None,
    server_revision: str | None = None,
    client_assets: list[str] | None = None,
    client_revision: str | None = None,
) -> dict[str, Any]:
    """Decide whether this tab may dispatch to the connected backend.

    Development and test runtimes are source runs: a stale ``dist/`` on disk
    must not block the dev server. A production tab blocks only for a proven
    mismatch: a fingerprinted entry from ``index.html`` is missing in the
    document, or two known revisions disagree. Lazy chunks are modulepreloaded
    at runtime and are not listed in that file, so extra document assets are
    still the same bundle. An unavailable profile does not pretend to match
    and does not block, because a failed read is not evidence of an
    incompatible backend. The draft is always preserved.
    """
    preserve = {"preserve_draft": True}
    if runtime != "production":
        return {
            **preserve,
            "status": "compatible",
            "block_dispatch": False,
            "reason": "source-run",
            "remediation": "",
        }
    if not profile_available:
        if pending:
            return {
                **preserve,
                "status": "pending",
                "block_dispatch": True,
                "reason": "identity-pending",
                "remediation": (
                    "Checking which build this tab is connected to. "
                    "The unsent draft stays in the composer."
                ),
            }
        return {
            **preserve,
            "status": "unavailable",
            "block_dispatch": False,
            "reason": "build-profile-unavailable",
            "remediation": "Build identity is unavailable. Unsent text stays in the composer.",
        }
    server = sorted(server_assets or [])
    client = sorted(client_assets or [])
    same = _same_revision(server_revision, client_revision)
    if not server and same is not False:
        return {
            **preserve,
            "status": "unknown",
            "block_dispatch": False,
            "reason": "server-bundle-unknown",
            "remediation": "The backend has no built bundle fingerprint.",
        }
    if not set(server).issubset(client):
        return {
            **preserve,
            "status": "mismatch",
            "block_dispatch": True,
            "reason": "bundle-mismatch",
            "remediation": (
                "This tab is serving a different bundle than the backend. "
                "Reload to fetch the current bundle. The unsent draft stays "
                "in the composer until you reload."
            ),
        }
    if same is False:
        return {
            **preserve,
            "status": "mismatch",
            "block_dispatch": True,
            "reason": "mixed-revision",
            "remediation": (
                "This bundle was built from a different revision than the "
                "backend that answered. Reload after the matching bundle is "
                "served. The unsent draft stays in the composer."
            ),
        }
    if same is None:
        return {
            **preserve,
            "status": "unknown",
            "block_dispatch": False,
            "reason": "revision-unknown",
            "remediation": "Bundle assets match. The source revision is unknown.",
        }
    return {
        **preserve,
        "status": "compatible",
        "block_dispatch": False,
        "reason": "assets-match",
        "remediation": "",
    }

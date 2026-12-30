"""Runtime install-profile reporting.

The base install is deliberately barebones: most heavyweight integrations live
behind extras in ``pyproject.toml`` (``pip install '.[oauth]'`` and friends).
Extras are invisible at runtime, though — nothing records which profile a
process actually booted with. That turns a missing optional dependency into a
mystery ``ImportError`` deep in a request path.

This module answers the question instead. It probes for the marker module each
extra provides and reports which profiles are live, so a boot log or a
``/v1/system/build/`` response can be read without guessing.

Keep :data:`EXTRA_MARKERS` in step with ``[project.optional-dependencies]`` in
``pyproject.toml``. The probe uses :func:`importlib.util.find_spec` rather than
a real import, so reporting never executes (or pays the import cost of) the
thing it is reporting on.

It also answers *which* code answered: :func:`source_revision` reports the
revision of the checkout the process imported, and :func:`frontend_fingerprint`
reports the built bundle that checkout would serve. Both are on the existing
``/v1/system/build/`` response rather than on a second status endpoint, because
a review route needs the revision and the served bundle in the same place, and
two status sources drift.
"""

from __future__ import annotations

import hashlib
import os
import re
import sys
from importlib import metadata
from importlib.util import find_spec
from pathlib import Path

DISTRIBUTION_NAME = "os-core"

#: Characters of a revision worth showing. Long enough to be unambiguous in a
#: `git log`, short enough to read in a Settings panel.
REVISION_SHORT_LEN = 12

#: The built frontend's entry assets. Vite content-hashes these names, so the
#: file list is the fingerprint: it changes when the bundle changes and not
#: when it is merely rebuilt from the same sources.
_ASSET_RE = re.compile(r"""(?:src|href)=["'](?:/)?(assets/[\w.-]+\.(?:js|css))["']""")

_SHA_RE = re.compile(r"^[0-9a-f]{7,64}$")

#: extra name -> module that proves the extra was installed.
EXTRA_MARKERS: dict[str, str] = {
    "google": "googleapiclient",
    "vector": "qdrant_client",
    "tasks": "celery",
    "wsgi": "gunicorn",
    "scraping": "bs4",
    "build": "PyInstaller",
    "e2e": "playwright",
    "oauth": "social_django",
    "tui": "textual",
    "desktop": "webview",
    "memory": "mem0",
    "test": "pytest",
}

#: Startup requirements that are NOT optional. Tracked so a stripped install
#: can tell "wrong profile" apart from "broken image".
#:
#: Include anything whose absence breaks the boot or the *first request*:
#: whitenoise is a MIDDLEWARE entry, so a missing wheel does not fail
#: apps.populate() -- it 500s every request with no missing_required warning,
#: which is exactly the mystery ImportError this module exists to eliminate.
#: NOTE one-directional: find_spec only proves a distribution provides the
#: name, not that importing it works (psycopg2 can find_spec fine with a
#: missing libpq.so.5). psycopg2 is a config-dependent requirement -- it is
#: only imported on the Postgres path (core/database_config.py).
REQUIRED_MODULES: dict[str, str] = {
    "channels": "channels",  # websocket + ASGI routing (swarm.asgi)
    "daphne": "daphne",  # listed in INSTALLED_APPS for ASGI-aware runserver
    "agents": "agents",  # swarm.core.blueprint_base imports it at module scope
    "openai": "openai",
    "psycopg2": "psycopg2",
    "whitenoise": "whitenoise",  # MIDDLEWARE; fails per-request, not at boot
    "rest_framework": "rest_framework",  # INSTALLED_APPS
    "drf_spectacular": "drf_spectacular",  # INSTALLED_APPS
}


def _module_available(module: str) -> bool:
    """True if ``module`` is importable, without importing it."""
    try:
        spec = find_spec(module)
    except Exception:
        # ValueError: in sys.modules with __spec__ is None (test stubs).
        # ImportError: a parent package of a dotted name is missing.
        # Anything else is a third-party sys.meta_path finder misbehaving
        # (APM agents, coverage plugins). Broad on purpose: this is diagnostic
        # code called from an unwrapped API view, so it must never be the
        # thing that raises.
        return False
    # A namespace package (directory with no __init__.py) yields a truthy spec
    # with loader=None, which would report an extra as installed when it is
    # really just a stray directory on sys.path.
    if spec is None:
        return False
    return getattr(spec, "loader", None) is not None or spec.submodule_search_locations is None


def installed_extras() -> list[str]:
    """Sorted names of the extras whose marker module is present."""
    return sorted(name for name, module in EXTRA_MARKERS.items() if _module_available(module))


def missing_required() -> list[str]:
    """Sorted names of required modules that are absent.

    Should always be empty on a working install. A non-empty result means the
    image was built against a dependency set that does not match this code --
    for example ``pip install .`` after a dependency moved to an extra.
    """
    return sorted(name for name, module in REQUIRED_MODULES.items() if not _module_available(module))


def distribution_version() -> str | None:
    """Installed ``os-core`` version, or None when running from a source tree."""
    try:
        return metadata.version(DISTRIBUTION_NAME)
    except metadata.PackageNotFoundError:
        return None


def repo_root() -> Path | None:
    """The source checkout this module was imported from, if there is one.

    Identified by ``pyproject.toml`` beside ``src/swarm`` rather than by counting
    parents, so an installed (non-checkout) import reports ``None`` instead of a
    directory that happens to be the right number of levels up.
    """
    for parent in Path(__file__).resolve().parents:
        if (parent / "pyproject.toml").is_file() and (parent / "src" / "swarm").is_dir():
            return parent
    return None


def _git_dir(root: Path) -> Path | None:
    """``.git`` as a directory, or the gitdir a worktree's ``.git`` file names.

    A linked worktree has a *file* at ``.git``; reading only the directory form
    would report every worktree as having no revision, which is exactly the
    review case that needs one.
    """
    dot_git = root / ".git"
    if dot_git.is_dir():
        return dot_git
    if not dot_git.is_file():
        return None
    try:
        text = dot_git.read_text(encoding="utf-8", errors="ignore").strip()
    except OSError:
        return None
    if not text.startswith("gitdir:"):
        return None
    target = text.split(":", 1)[1].strip()
    if not target:
        return None
    candidate = Path(target)
    return candidate if candidate.is_absolute() else root / candidate


def _packed_ref(git_dir: Path, ref: str) -> str | None:
    """Resolve ``ref`` through ``packed-refs``, for a repo with no loose ref."""
    try:
        lines = (git_dir / "packed-refs").read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        return None
    for line in lines:
        if not line or line.startswith(("#", "^")):
            continue
        parts = line.split()
        if len(parts) == 2 and parts[1] == ref and _SHA_RE.match(parts[0]):
            return parts[0]
    return None


def _common_dir(git_dir: Path) -> Path:
    """Where refs live for this git dir.

    A linked worktree's git dir holds its own ``HEAD`` but keeps ``refs/`` and
    ``packed-refs`` in the *common* dir, named by its ``commondir`` file.
    Resolving a branch ref against the worktree git dir instead reports no
    revision for every branch checkout — which is most of them.
    """
    try:
        raw = (git_dir / "commondir").read_text(encoding="utf-8", errors="ignore").strip()
    except OSError:
        return git_dir
    if not raw:
        return git_dir
    candidate = Path(raw)
    return candidate if candidate.is_absolute() else git_dir / candidate


def _source_commit_file(root: Path) -> str | None:
    """Full revision stamped beside an exported tree that has no ``.git``.

    Packaged releases copy the tree without the git directory. The stamp is a
    single SHA token in ``source.commit`` at the tree root. Anything that is
    not a SHA is ignored so a partial write cannot become a revision.
    """
    try:
        text = (root / "source.commit").read_text(encoding="utf-8", errors="ignore").strip()
    except OSError:
        return None
    token = text.split()[0] if text else ""
    if not token or not _SHA_RE.match(token):
        return None
    return token


def source_revision(root: Path | None = None, *, full: bool = False) -> str | None:
    """Revision of the checkout running this process, or ``None``.

    A review route cannot be checked from a health response that says only
    "up": the revision has to come out of the process that answered. ``.git`` is
    read directly rather than by running ``git``, because a subprocess on every
    settings panel open is a dependency this report must not grow. An exported
    tree with no ``.git`` is identified by ``source.commit`` instead; unknown
    stays ``None`` rather than a placeholder SHA.

    The default return is the short form used by the settings row. ``full=True``
    returns the complete token for the release manifest.
    """
    base = root if root is not None else repo_root()
    if base is None:
        return None
    value: str | None = None
    git_dir = _git_dir(base)
    if git_dir is not None:
        try:
            head = (git_dir / "HEAD").read_text(encoding="utf-8", errors="ignore").strip()
        except OSError:
            head = ""
        value = head
        if head.startswith("ref:"):
            ref = head.split(":", 1)[1].strip()
            if not ref:
                value = None
            else:
                common = _common_dir(git_dir)
                try:
                    value = (common / ref).read_text(encoding="utf-8", errors="ignore").strip()
                except OSError:
                    value = _packed_ref(common, ref)
        if not value or not _SHA_RE.match(value):
            value = None
    if value is None:
        value = _source_commit_file(base)
    if not value:
        return None
    return value if full else value[:REVISION_SHORT_LEN]


def frontend_dist(root: Path | None = None) -> Path | None:
    """Use one absolute, prebuilt UI for both delivery and build reporting."""
    configured = os.environ.get("SWARM_FRONTEND_DIST", "").strip()
    if configured:
        directory = Path(configured)
        return directory if directory.is_absolute() and (directory / "index.html").is_file() else None
    base = root if root is not None else repo_root()
    if base is None:
        return None
    frontend = base / "webui" / "frontend"
    for candidate in (frontend / "dist", frontend / "build"):
        if (candidate / "index.html").is_file():
            return candidate
    return None


def frontend_fingerprint(root: Path | None = None) -> dict | None:
    """Fingerprint of the built frontend this checkout would serve.

    ``dist/index.html`` plus its content-hashed entry assets: that pair changes
    when the served bundle changes. ``None`` when nothing is built, which is the
    honest answer for a source run behind a dev server and must not be rendered
    as a revision.
    """
    directory = frontend_dist(root)
    if directory is None:
        return None
    index = directory / "index.html"
    try:
        raw = index.read_bytes()
    except OSError:
        return None
    text = raw.decode("utf-8", errors="ignore")
    return {
        "index_sha256": hashlib.sha256(raw).hexdigest()[:16],
        "assets": sorted({match.group(1) for match in _ASSET_RE.finditer(text)}),
    }


def build_profile() -> dict:
    """Machine-readable snapshot of the running install profile.

    ``manifest`` is the same snapshot's release identity (revision, lock
    digests, installed-code digest, served bundle). It stays on this response
    so a second status route cannot drift from it.
    """
    # Imported lazily: build_identity imports the probes above, and a
    # module-level import would cycle while this module is still loading.
    from swarm.core.build_identity import release_manifest

    return {
        "distribution": DISTRIBUTION_NAME,
        "version": distribution_version(),
        "python": ".".join(str(part) for part in sys.version_info[:3]),
        "extras": installed_extras(),
        "missing_required": missing_required(),
        "source_revision": source_revision(),
        "frontend": frontend_fingerprint(),
        "manifest": release_manifest(),
    }


def summary_line() -> str:
    """One-line human summary, suitable for a boot log."""
    version = distribution_version() or "source"
    extras = installed_extras()
    profile = f"{DISTRIBUTION_NAME} {version} (core only)" if not extras else f"{DISTRIBUTION_NAME} {version} +{'+'.join(extras)}"
    revision = source_revision()
    if revision:
        profile += f" @{revision}"
    missing = missing_required()
    if missing:
        profile += f" [MISSING REQUIRED: {', '.join(missing)}]"
    return profile

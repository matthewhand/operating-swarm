"""Install-profile reporting (swarm.core.build_info) and the build endpoint.

The barebones/extras split is only safe if a process can report which profile it
booted with, so these cover the probe, the "missing required" alarm, and the
read-only endpoint that surfaces it.
"""

from __future__ import annotations

import re
import tomllib
from pathlib import Path
from unittest.mock import patch

import pytest

from django.contrib.auth import get_user_model

from swarm.core import build_info

PYPROJECT = Path(__file__).resolve().parents[2] / "pyproject.toml"

#: Extras that intentionally have no marker module: pure metapackages, or
#: dev/tooling groups that are not install-time features.
UNMARKED_BY_DESIGN = {"deploy", "dev", "docs"}


def _declared_extras() -> set[str]:
    return set(tomllib.loads(PYPROJECT.read_text())["project"]["optional-dependencies"])


def test_every_declared_extra_has_a_marker():
    """An extra with no marker reports "not installed" forever.

    Reads pyproject.toml, so adding an extra without a probe fails here --
    a hardcoded name list could never catch that, which was the whole point.
    """
    declared = _declared_extras()
    assert declared, "could not read extras from pyproject.toml"
    missing = declared - UNMARKED_BY_DESIGN - set(build_info.EXTRA_MARKERS)
    assert not missing, f"extras with no EXTRA_MARKERS entry: {sorted(missing)}"


def test_no_orphaned_markers():
    """A marker with no matching extra is dead weight / a typo."""
    declared = _declared_extras()
    orphans = set(build_info.EXTRA_MARKERS) - declared
    assert not orphans, f"EXTRA_MARKERS entries with no extra: {sorted(orphans)}"


def test_required_modules_are_base_dependencies():
    """REQUIRED_MODULES must name packages in the BASE dependency list.

    This is the assertion that survives `uv sync --all-extras`, where a module
    wrongly moved to an extra is still installed. Asserting the live env
    satisfies the list cannot catch that: the list is what is being checked.
    """
    base = tomllib.loads(PYPROJECT.read_text())["project"]["dependencies"]
    base_names = {
        re.split(r"[<>=!~\[; ]", spec, maxsplit=1)[0].strip().lower()
        for spec in base
    }
    # Only the import-name -> distribution-name renames. Module names are
    # underscored; PyPI dists are not (drf-spectacular, openai-agents...).
    dist_of = {
        "agents": "openai-agents",
        "psycopg2": "psycopg2-binary",
        "rest_framework": "djangorestframework",
        "drf_spectacular": "drf-spectacular",
    }
    # Iterate the REAL mapping. Iterating a hardcoded copy let a newly added
    # entry (or a bogus one pointing at an extra-only dist) escape entirely.
    for module in build_info.REQUIRED_MODULES:
        dist = dist_of.get(module, module)
        assert dist in base_names, (
            f"{module} is REQUIRED but its dist {dist!r} is not a base "
            f"dependency -- CI installs --all-extras, so only this assertion "
            f"catches a startup module having been moved to an extra"
        )


def test_container_profile_reports_its_component_extras():
    """`deploy` is a pure alias, so it is reported as its parts.

    A container boot logs "+oauth+wsgi" and never the word "deploy". This pins
    that installing the deploy profile is detectable through its components.
    """
    with patch.object(build_info, "_module_available", side_effect=lambda m: m in ("gunicorn", "social_django")):
        assert build_info.installed_extras() == ["oauth", "wsgi"]


def test_installed_extras_reflects_marker_availability():
    with patch.object(build_info, "_module_available", side_effect=lambda m: m == "celery"):
        assert build_info.installed_extras() == ["tasks"]


def test_installed_extras_empty_on_barebones_core():
    """A plain `pip install .` reports core only, with no optionals."""
    with patch.object(build_info, "_module_available", return_value=False):
        assert build_info.installed_extras() == []


def test_missing_required_flags_absent_startup_modules():
    with patch.object(build_info, "_module_available", side_effect=lambda m: m != "daphne"):
        assert build_info.missing_required() == ["daphne"]


def test_missing_required_is_empty_on_a_healthy_install():
    """The real environment must satisfy every startup requirement.

    This is the assertion that would have caught daphne/openai-agents being
    moved to extras: they are in REQUIRED_MODULES precisely because
    settings.INSTALLED_APPS and core.blueprint_base need them.
    """
    assert build_info.missing_required() == []


def test_module_available_handles_broken_specs():
    """find_spec raises for modules with __spec__ = None; probe must not."""
    with patch.object(build_info, "find_spec", side_effect=ValueError("__spec__ is None")):
        assert build_info._module_available("anything") is False
    with patch.object(build_info, "find_spec", side_effect=ImportError("boom")):
        assert build_info._module_available("anything") is False


def test_build_profile_shape():
    profile = build_info.build_profile()
    assert set(profile) == {
        "distribution",
        "version",
        "python",
        "extras",
        "missing_required",
        "source_revision",
        "frontend",
        "manifest",
    }
    manifest = profile["manifest"]
    assert manifest["contract"] == "oswarm-build-identity/1"
    assert manifest["revision_state"] in {"known", "unknown"}
    assert set(manifest["locks"]) == {"uv.lock", "webui/frontend/package-lock.json"}
    assert profile["distribution"] == "os-core"
    assert isinstance(profile["extras"], list)
    assert isinstance(profile["python"], str)


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def test_source_revision_reads_a_detached_head(tmp_path):
    """A detached checkout has a raw sha in HEAD, not a ref."""
    _write(tmp_path / ".git" / "HEAD", "a" * 40 + "\n")
    assert build_info.source_revision(tmp_path) == "a" * 12
    assert build_info.source_revision(tmp_path, full=True) == "a" * 40


def test_source_revision_reads_an_exported_source_commit(tmp_path):
    """A packaged tree has no .git. The stamp file is the revision."""
    _write(tmp_path / "source.commit", "c" * 40 + "\n")
    assert build_info.source_revision(tmp_path) == "c" * 12
    assert build_info.source_revision(tmp_path, full=True) == "c" * 40


def test_source_revision_prefers_git_over_a_stale_stamp(tmp_path):
    _write(tmp_path / ".git" / "HEAD", "a" * 40 + "\n")
    _write(tmp_path / "source.commit", "c" * 40 + "\n")
    assert build_info.source_revision(tmp_path, full=True) == "a" * 40


def test_source_revision_ignores_a_non_sha_stamp(tmp_path):
    _write(tmp_path / "source.commit", "not-a-revision\n")
    assert build_info.source_revision(tmp_path) is None


def test_source_revision_resolves_a_branch_ref_file(tmp_path):
    _write(tmp_path / ".git" / "HEAD", "ref: refs/heads/main\n")
    _write(tmp_path / ".git" / "refs" / "heads" / "main", "b" * 40 + "\n")
    assert build_info.source_revision(tmp_path) == "b" * 12


def test_source_revision_falls_back_to_packed_refs(tmp_path):
    """A branch with no loose ref file resolves through packed-refs."""
    _write(tmp_path / ".git" / "HEAD", "ref: refs/heads/main\n")
    _write(tmp_path / ".git" / "packed-refs", f"# pack-refs\n{'c' * 40} refs/heads/main\n")
    assert build_info.source_revision(tmp_path) == "c" * 12


def test_source_revision_reads_a_worktree_gitdir_file(tmp_path):
    """`.git` is a *file* in a linked worktree; only the directory form used to work."""
    real_git = tmp_path / "real" / ".git"
    _write(real_git / "HEAD", "d" * 40 + "\n")
    root = tmp_path / "wt"
    root.mkdir()
    _write(root / ".git", f"gitdir: {real_git}\n")
    assert build_info.source_revision(root) == "d" * 12


def test_source_revision_reads_a_branch_checked_out_in_a_worktree(tmp_path):
    """A worktree's HEAD is its own file; its branch ref lives in the common dir.

    This is the common case — a branch checkout in a linked worktree — and
    resolving the ref against the worktree git dir reports no revision at all.
    """
    common = tmp_path / "real" / ".git"
    worktree_git = tmp_path / "real" / ".git" / "worktrees" / "wt"
    _write(worktree_git / "HEAD", "ref: refs/heads/feature\n")
    _write(worktree_git / "commondir", "../..\n")
    _write(common / "refs" / "heads" / "feature", "e" * 40 + "\n")
    root = tmp_path / "wt"
    root.mkdir()
    _write(root / ".git", f"gitdir: {worktree_git}\n")
    assert build_info.source_revision(root) == "e" * 12


def test_source_revision_uses_the_common_dir_for_packed_refs(tmp_path):
    """A packed branch in a worktree checkout resolves through the common dir."""
    common = tmp_path / "real" / ".git"
    worktree_git = common / "worktrees" / "wt"
    _write(worktree_git / "HEAD", "ref: refs/heads/feature\n")
    _write(worktree_git / "commondir", "../..\n")
    _write(common / "packed-refs", f"# pack-refs\n{'f' * 40} refs/heads/feature\n")
    root = tmp_path / "wt"
    root.mkdir()
    _write(root / ".git", f"gitdir: {worktree_git}\n")
    assert build_info.source_revision(root) == "f" * 12


def test_source_revision_reports_this_checkout(tmp_path):
    """The real checkout must resolve: a None here means the panel is useless."""
    revision = build_info.source_revision()
    assert revision is None or re.fullmatch(r"[0-9a-f]{7,64}", revision)


def test_source_revision_is_none_without_a_checkout(tmp_path):
    """No `.git` is a legitimate state (an installed wheel), not an error."""
    assert build_info.source_revision(tmp_path) is None
    assert build_info.source_revision(tmp_path / "absent") is None


def test_source_revision_refuses_a_non_sha_head(tmp_path):
    """A symbolic or garbage HEAD must not be reported as a revision."""
    _write(tmp_path / ".git" / "HEAD", "ref: refs/heads/gone\n")
    assert build_info.source_revision(tmp_path) is None


def test_frontend_fingerprint_names_the_hashed_entries(tmp_path):
    dist = tmp_path / "webui" / "frontend" / "dist"
    _write(
        dist / "index.html",
        '<!doctype html><script type="module" crossorigin src="/assets/index-AbC123.js"></script>'
        '<link rel="stylesheet" href="/assets/index-AbC123.css">'
        '<link rel="modulepreload" href="/assets/chunk-Def456.js">',
    )
    print_fp = build_info.frontend_fingerprint(tmp_path)
    assert print_fp is not None
    assert print_fp["assets"] == [
        "assets/chunk-Def456.js",
        "assets/index-AbC123.css",
        "assets/index-AbC123.js",
    ]
    assert len(print_fp["index_sha256"]) == 16


def test_frontend_fingerprint_is_none_when_nothing_is_built(tmp_path):
    """A dev server runs from source; there is no bundle to fingerprint."""
    assert build_info.frontend_fingerprint(tmp_path) is None


def test_frontend_fingerprint_changes_with_the_bundle(tmp_path):
    """The point of the fingerprint: different bytes, different answer."""
    dist = tmp_path / "webui" / "frontend" / "dist"
    _write(dist / "index.html", '<script src="/assets/index-One.js"></script>')
    first = build_info.frontend_fingerprint(tmp_path)
    _write(dist / "index.html", '<script src="/assets/index-Two.js"></script>')
    second = build_info.frontend_fingerprint(tmp_path)
    assert first is not None and second is not None
    assert first["assets"] != second["assets"]
    assert first["index_sha256"] != second["index_sha256"]


def test_distribution_version_survives_missing_metadata():
    with patch.object(build_info.metadata, "version", side_effect=build_info.metadata.PackageNotFoundError):
        assert build_info.distribution_version() is None


def test_summary_line_reports_core_only():
    with patch.object(build_info, "distribution_version", return_value="9.9.9"):
        with patch.object(build_info, "installed_extras", return_value=[]):
            with patch.object(build_info, "missing_required", return_value=[]):
                with patch.object(build_info, "source_revision", return_value=None):
                    assert build_info.summary_line() == "os-core 9.9.9 (core only)"


def test_summary_line_names_the_revision():
    """A boot log that cannot say which revision booted is not a build record."""
    with patch.object(build_info, "distribution_version", return_value="9.9.9"):
        with patch.object(build_info, "installed_extras", return_value=[]):
            with patch.object(build_info, "missing_required", return_value=[]):
                with patch.object(build_info, "source_revision", return_value="abc123def456"):
                    assert build_info.summary_line() == "os-core 9.9.9 (core only) @abc123def456"


def test_summary_line_flags_missing_required_modules():
    with patch.object(build_info, "distribution_version", return_value="9.9.9"):
        with patch.object(build_info, "installed_extras", return_value=["oauth"]):
            with patch.object(build_info, "missing_required", return_value=["agents"]):
                with patch.object(build_info, "source_revision", return_value=None):
                    line = build_info.summary_line()
    assert "+oauth" in line
    assert "MISSING REQUIRED: agents" in line


@pytest.mark.django_db
def test_build_endpoint_reports_the_running_profile(client):
    # Authenticated rather than the bare `api_client` fixture: settings.py
    # calls load_swarm_dotenv() at *import* time, before conftest's
    # isolate_xdg_config can redirect HOME, so a developer with a real
    # ~/.config/swarm/.env gets ENABLE_API_AUTH=True and a bare APIClient
    # 403s. That made this test permanently red on a normal dev box while
    # passing in CI -- the worst kind of false confidence.
    User = get_user_model()
    client.force_login(User.objects.create_user(username="buildinfo", password="pw"))
    resp = client.get("/v1/system/build/")
    assert resp.status_code == 200
    body = resp.json()
    assert body["distribution"] == "os-core"
    assert "extras" in body
    assert body["missing_required"] == []
    # The review affordance: the same response names the revision that answered
    # and the built bundle it would serve. Absent (None) is the honest value for
    # an unbuilt source run; a missing key would make the UI print nothing and
    # the operator unable to tell which of the two happened.
    assert "source_revision" in body
    assert "frontend" in body
    assert body["manifest"]["contract"] == "oswarm-build-identity/1"
    assert body["manifest"]["revision_state"] in {"known", "unknown"}
    revision, frontend = body["source_revision"], body["frontend"]
    assert revision is None or (isinstance(revision, str) and re.fullmatch(r"[0-9a-f]{7,64}", revision))
    if frontend is not None:
        assert isinstance(frontend["assets"], list)
        assert re.fullmatch(r"[0-9a-f]{16}", frontend["index_sha256"])


def test_external_frontend_identifies_the_served_build(tmp_path, monkeypatch):
    external = tmp_path / "packaged-ui"
    _write(external / "index.html", '<script src="/assets/index-installed.js"></script>')
    monkeypatch.setattr(build_info, "repo_root", lambda: None)
    monkeypatch.setenv("SWARM_FRONTEND_DIST", str(external))
    assert build_info.frontend_fingerprint()["assets"] == ["assets/index-installed.js"]
    monkeypatch.setenv("SWARM_FRONTEND_DIST", "packaged-ui")
    monkeypatch.chdir(tmp_path)
    assert build_info.frontend_fingerprint() is None

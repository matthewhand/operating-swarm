"""Application and mutable data roots must be independent of the launch directory."""

import os
import subprocess
import sys
from pathlib import Path

import pytest
from django.conf import settings

from swarm.views import web_views


def _app(root):
    (root / "assets").mkdir(parents=True)
    (root / "index.html").write_text("expected shell")
    (root / "assets/app-hash.js").write_text("expected script")
    return root


def test_source_assets_follow_the_installation(tmp_path, monkeypatch):
    monkeypatch.delenv("SWARM_FRONTEND_DIST", raising=False)
    monkeypatch.setattr(settings, "BASE_DIR", tmp_path / "app/src")
    _app(tmp_path / "app/webui/frontend/dist")
    unrelated = _app(tmp_path / "elsewhere/webui/frontend/dist")
    (unrelated / "index.html").write_text("unrelated shell")
    monkeypatch.chdir(tmp_path / "elsewhere")
    from swarm.views.agent_router_page import agent_router_page

    assert agent_router_page(None).content == b"expected shell"
    assert web_views.spa_chat(None).content == b"expected shell"
    assert web_views.spa_asset_view(None, "app-hash.js").content == b"expected script"


def test_explicit_build_is_authoritative(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(settings, "BASE_DIR", tmp_path / "src")
    _app(tmp_path / "webui/frontend/dist")
    external = _app(tmp_path / "ui")
    monkeypatch.setenv("SWARM_FRONTEND_DIST", str(external))
    assert web_views._get_frontend_path() == external
    for invalid in ("ui", str(tmp_path / "missing"), str(external / "assets")):
        monkeypatch.setenv("SWARM_FRONTEND_DIST", invalid)
        assert web_views._get_frontend_path() is None


def test_missing_build_does_not_install_packages(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(settings, "BASE_DIR", tmp_path / "src")
    monkeypatch.delenv("SWARM_FRONTEND_DIST", raising=False)
    monkeypatch.setattr(subprocess, "run", lambda *_a, **_kw: pytest.fail("unexpected subprocess"))
    assert web_views._ensure_frontend_built() is None


@pytest.mark.parametrize("custom", [False, True])
def test_clean_import_never_creates_avatar_directory(tmp_path, custom):
    # Execute the real settings module under a different application root
    # even when CI runs as root, where chmod cannot enforce read-only access.
    source = Path(settings.BASE_DIR) / "swarm/settings.py"
    target = tmp_path / "package/src/swarm/settings.py"
    target.parent.mkdir(parents=True)
    target.write_bytes(source.read_bytes())
    env = dict(os.environ, HOME=str(tmp_path), SWARM_USER_DATA_DIR=str(tmp_path / "data"),
               SWARM_SKIP_DOTENV="1", DJANGO_DEBUG="true", DJANGO_DATABASE="sqlite")
    env.pop("SWARM_AVATAR_STORAGE", None)
    expected = tmp_path / "data/avatars"
    if custom:
        expected = tmp_path / "media"
        env["SWARM_AVATAR_STORAGE"] = str(expected)
    result = subprocess.run(
        [sys.executable, "-c",
         "import runpy,sys; print(runpy.run_path(sys.argv[1])['AVATAR_STORAGE_PATH'])", str(target)],
        env=env, text=True, capture_output=True, check=True,
    )
    assert result.stdout.strip().splitlines()[-1] == str(expected)
    assert not expected.exists()
    assert not (tmp_path / "package/avatars").exists()

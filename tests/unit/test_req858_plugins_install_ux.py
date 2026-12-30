"""REQ-858 / #213 — Plugins/tools & skills install UX (TrueForge catalog pattern).

Retain the distinct no-HTML and secret-name authoring safeguard, plus the
release documentation contract. Add tools/skills navigation, scoped toggles,
search, drawer, install/fail/health and honest empty-state source assertions
were retired in favor of their mounted and functional tests:
PluginsPopup.test.tsx, PluginsPopup.agentScope516.test.tsx,
InstallCatalog.test.tsx and installCatalog.test.ts.
"""

from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
CATALOG = REPO / "webui" / "frontend" / "src" / "components" / "InstallCatalog.tsx"
LIB = REPO / "webui" / "frontend" / "src" / "lib" / "installCatalog.ts"
CSS = REPO / "webui" / "frontend" / "src" / "index.css"
FEATURE_STATUS = REPO / "FEATURE_STATUS.md"
CHANGELOG = REPO / "CHANGELOG.md"


def test_req858_env_names_only_and_no_html_injection():
    lib = LIB.read_text(encoding="utf-8")
    src = CATALOG.read_text(encoding="utf-8")
    assert "envNamesOnly" in lib
    assert "SECRETISH_RE" in lib
    assert "dangerouslySetInnerHTML" not in src
    assert "${" in lib
    css = CSS.read_text(encoding="utf-8")
    assert ".os-install-catalog" in css
    assert ".os-install-drawer" in css
    assert ".os-health-dot" in css


def test_req858_feature_status_and_changelog():
    status = FEATURE_STATUS.read_text(encoding="utf-8")
    log = CHANGELOG.read_text(encoding="utf-8")
    assert "REQ-858" in status
    assert "#213" in status
    assert "REQ-858" in log
    assert "#213" in log

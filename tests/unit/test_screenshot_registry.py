"""Public source contract: functional chrome/CSP assertions retained; screenshot registry tests are private evidence-only."""
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]

def test_spa_app_mobile_dock_omits_settings_tab():
    """SPA product chrome is left rail + chat; Settings is the gear sheet, not a nav eject."""
    app = (REPO / "webui" / "frontend" / "src" / "App.tsx").read_text(encoding="utf-8")
    header = (
        (REPO / "webui" / "frontend" / "src" / "pages" / "ChatPage.tsx").read_text(encoding="utf-8")
        + (REPO / "webui" / "frontend" / "src" / "features" / "chat" / "ChatHeader.tsx").read_text(encoding="utf-8")
    )
    sidebar = (REPO / "webui" / "frontend" / "src" / "components" / "AgentSidebar.tsx").read_text(encoding="utf-8")
    assert 'MobileTab href="/settings/"' not in app
    assert 'NavLink to="/"' not in app
    assert "MobileTab" not in app
    assert 'href="/settings/"' not in app
    # The gear is the rail-footer button on every viewport. The chat header
    # does not mount a second one, so a leftover label there is a second cog.
    assert 'aria-label="Open settings"' in sidebar
    assert "Open settings" not in header
    sheet = (
        (REPO / "webui" / "frontend" / "src" / "components" / "SettingsSheet.tsx").read_text(encoding="utf-8")
        + (
            REPO
            / "webui"
            / "frontend"
            / "src"
            / "components"
            / "settings"
            / "panes"
            / "RemotesCatalogPane.tsx"
        ).read_text(encoding="utf-8")
    )
    assert "modal-end" in sheet or 'placement="end"' in sheet
    # REQ-59: Remotes is an opt-in catalog, not a menu-dropdown of unused kinds.
    assert "Add remote" in sheet
    assert "menu-dropdown" not in sheet

def test_feature_status_mobile_dock_omits_settings():
    """FEATURE_STATUS must describe Grok rail + sheet Settings, not a catalog dock."""
    text = (REPO / "FEATURE_STATUS.md").read_text(encoding="utf-8")
    # Stale claim paired Settings into the five-tab dock list.
    assert "mobile dock Home·Chat + Django hrefs (Blueprints·Teams·Sessions·Settings)" not in text
    assert "no mobile five-tab dock" in text
    assert "Settings is desktop top-nav" not in text

def test_auth_summary_csp_has_no_style_residual():
    """AUTH.md overview must match prod CSP (no style-src unsafe-inline)."""
    text = (REPO / "docs" / "AUTH.md").read_text(encoding="utf-8")
    assert "style residual" not in text
    assert "style-src self; no unsafe-inline" in text or (
        "script-src/style-src self" in text and "no unsafe-inline" in text
    )

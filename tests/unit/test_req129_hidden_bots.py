"""Legacy template Hidden Bots contract; SPA behavior is covered by mounted AgentSidebar tests."""

from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
BASE_HTML = REPO_ROOT / "src" / "swarm" / "templates" / "base.html"
AGENT_SIDEBAR_JS = REPO_ROOT / "src" / "swarm" / "static" / "js" / "agent_sidebar.js"


def test_base_html_and_sidebar_js_updated_for_hidden_bots():
    html = BASE_HTML.read_text(encoding="utf-8")
    assert "Hidden Bots" in html
    assert "os-hidden-bots-row" in html

    js = AGENT_SIDEBAR_JS.read_text(encoding="utf-8")
    # Count updated cleanly without old parenthesis-wrapped style
    assert "String(hiddenTotal)" in js

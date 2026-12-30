"""REQ-862 — source lock for the Operating Swarm (OS) identity.

Spec of record: docs/qa/REQ-862-rebrand-swarm-bot.md
Issue: https://github.com/matthewhand/open-swarm-private/issues/252

Pins the locked names in the *shipped* chrome files so a later edit cannot
quietly restore Open Swarm / Swarm Bot / op-swarm-* as the product identity,
or drop the README hero tagline.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
PYPROJECT = REPO / "pyproject.toml"
PACKAGE_JSON = REPO / "webui" / "frontend" / "package.json"
INDEX_HTML = REPO / "webui" / "frontend" / "index.html"
BASE_HTML = REPO / "src" / "swarm" / "templates" / "base.html"
SWARM_CLI = REPO / "src" / "swarm" / "core" / "swarm_cli.py"
SWARM_API = REPO / "src" / "swarm" / "core" / "swarm_api.py"
README = REPO / "README.md"
HERO_SVG = REPO / "assets" / "brand" / "operating-swarm-hero-diagram.svg"
INDEX_CSS = REPO / "webui" / "frontend" / "src" / "index.css"
SPEC = REPO / "docs" / "qa" / "REQ-862-rebrand-swarm-bot.md"
UV_LOCK = REPO / "uv.lock"
SETTINGS_DASHBOARD = REPO / "src" / "swarm" / "templates" / "settings_dashboard.html"
SETTINGS_DASHBOARD_JS = REPO / "src" / "swarm" / "static" / "js" / "settings_dashboard.js"
LOGIN_HTML = REPO / "src" / "swarm" / "templates" / "account" / "login.html"
DJANGO_TEMPLATES = REPO / "src" / "swarm" / "templates"
SETTINGS_SHEET = REPO / "webui" / "frontend" / "src" / "components" / "SettingsSheet.tsx"
UPDATE_CHROME = REPO / "webui" / "frontend" / "src" / "components" / "UpdateChrome.tsx"
AGENT_ROUTER = REPO / "webui" / "frontend" / "src" / "pages" / "AgentRouterPage.tsx"
CLI_AGENTS_PANE = (
    REPO / "webui" / "frontend" / "src" / "components" / "CliAgentsSettingsPane.tsx"
)

LOCKED_COMPONENTS = (
    "os-core",
    "os-api",
    "os-webui",
    "os-cli",
    "os-adapter-hermes",
    "os-adapter-truforge",
    "os-peer",
)

TAGLINE = "Treat external harnesses and peer instances as one common abstraction."

CHROME = (PYPROJECT, PACKAGE_JSON, INDEX_HTML, BASE_HTML, SWARM_CLI, SWARM_API, README)


def _text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def test_req862_pyproject_is_os_core_not_a_component_named_operating_swarm():
    text = _text(PYPROJECT)
    assert 'name = "os-core"' in text
    assert "Operating Swarm" in text
    assert 'oswarm = "swarm.core.swarm_cli:app"' in text
    assert 'os-cli = "swarm.core.swarm_cli:app"' in text
    assert 'os = "swarm.core.swarm_cli:app"' in text
    assert 'os-api = "swarm.core.swarm_api:main"' in text
    assert "swarm-cli =" not in text
    assert "swarm-api =" not in text
    assert "[tool.hatch.build.targets.wheel]" in text
    assert 'packages = ["src/swarm"]' in text
    assert "op-swarm-" not in text
    assert 'name = "operating-swarm"' not in text
    assert 'name = "open-swarm"' not in text


def test_req862_uv_lock_editable_root_is_os_core():
    """CI runs ``uv lock --check``; the lockfile must match pyproject name."""
    text = _text(UV_LOCK)
    idx = text.index('source = { editable = "." }')
    window = text[max(0, idx - 80) : idx]
    assert 'name = "os-core"' in window
    assert 'name = "open-swarm"' not in window


def test_req862_frontend_package_is_os_webui():
    text = _text(PACKAGE_JSON)
    assert '"name": "os-webui"' in text
    assert "Operating Swarm" in text
    assert "open-swarm-webui" not in text
    assert "op-swarm-" not in text
    assert "operating-swarm-webui" not in text


def test_req862_html_titles_are_operating_swarm():
    assert "<title>Operating Swarm</title>" in _text(INDEX_HTML)
    assert "{% block title %}Operating Swarm{% endblock %}" in _text(BASE_HTML)


def test_req862_cli_and_api_banners_name_operating_swarm():
    cli = _text(SWARM_CLI)
    api = _text(SWARM_API)
    assert "Operating Swarm CLI (OS CLI)" in cli
    assert "Operating Swarm API (OS Server)" in api
    assert "Launching Operating Swarm API (OS Server)" in api
    assert "Swarm CLI tool" not in cli
    assert "Open Swarm OpenAI-compatible API server" not in api


def test_req862_readme_hero_title_tagline_and_diagram():
    """Identity lock, applied to the front door as it now reads.

    Replaced, and why: the exact H1 ``# Operating Swarm (OS)``, the old blockquote
    tagline, the requirement that the header embed
    ``assets/brand/operating-swarm-hero-diagram.svg``, the "not only a UI, wrapper,
    gateway, adapter, or supervisor" positioning, and the enumeration of seven
    ``os-*`` component names. The operator rewrote the front door: the short form
    lives in the first sentence, the tagline is a bold one-liner, the header
    carries the brand mark, and the positioning is positive. Forcing the old
    strings back would be prose written for a document that no longer exists.

    What is kept, because it is the actual identity contract: the README names
    the product, shows a brand asset that exists on disk, names the two commands
    a reader can run, and never says "Swarm Bot".

    Coverage gap, stated rather than hidden: the seven ``os-*`` component names
    are no longer asserted in the README, and no architecture document carries
    them either (measured: ``os-core``, ``os-webui``, ``os-adapter-hermes``,
    ``os-adapter-truforge`` and ``os-peer`` appear in neither the README,
    ``docs/architecture/seats-harnesses-personas.md``, ``docs/adr/005-kind-bases.md``
    nor ``docs/README.md``). Restoring that enumeration means adding prose the
    operator owns. Flagged in the delivery report.
    """
    text = _text(README)
    assert text.startswith("# Operating Swarm\n")
    header = text.split("## ", 1)[0]
    # The short form is stated once, in the opening sentence.
    assert "Operating Swarm (OS)" in header
    assert f"> {TAGLINE}" not in header, "the blockquote tagline was retired"
    assert "**Your agents, sessions and teams in one workspace.**" in header
    # The header image is a brand asset, and it exists.
    brand = re.search(r'<img src="(assets/brand/[^"]+)"', header)
    assert brand, "the README header must show a brand asset"
    assert (REPO / brand.group(1)).is_file(), f"{brand.group(1)} must exist"
    assert HERO_SVG.is_file(), "the architecture hero SVG stays shipped"
    for name in ("os-cli", "os-api"):
        assert name in text, f"README must name the runnable interface {name}"
    assert "Swarm Bot" not in text


def test_req862_chrome_has_no_swarm_bot_or_op_swarm_packages():
    for path in CHROME:
        blob = _text(path)
        assert "Swarm Bot" not in blob, f"{path.relative_to(REPO)} still says Swarm Bot"
        assert "op-swarm-" not in blob, f"{path.relative_to(REPO)} still uses op-swarm-*"


def test_req862_css_prefix_and_python_import_unchanged():
    css = _text(INDEX_CSS)
    assert ".os-agent-sidebar" in css
    cli = _text(SWARM_CLI)
    assert "import swarm" in cli
    assert "from swarm.core import paths" in cli


def test_req862_spec_doc_is_shipped():
    assert SPEC.is_file()
    text = _text(SPEC)
    assert "REQ-862" in text
    assert "os-core" in text
    assert "test_req862_operating_swarm_rebrand.py" in text


def test_req862_operator_chrome_no_longer_says_open_swarm():
    login = _text(LOGIN_HTML)
    assert '<h1 class="brand-name">Operating Swarm</h1>' in login
    assert "<title>Login &middot; Operating Swarm</title>" in login
    assert "Open Swarm" not in login

    dashboard = _text(SETTINGS_DASHBOARD)
    assert "{% block title %}Settings - Operating Swarm{% endblock %}" in dashboard
    assert "Configuration management for Operating Swarm (OS)" in dashboard
    assert "Open Swarm" not in dashboard

    dashboard_js = _text(SETTINGS_DASHBOARD_JS)
    assert "open-swarm-settings" not in dashboard_js
    assert "operating-swarm-settings" in dashboard_js

    leftover = [
        str(path.relative_to(REPO))
        for path in DJANGO_TEMPLATES.rglob("*.html")
        if "Open Swarm" in _text(path)
    ]
    assert leftover == [], f"Django templates still say Open Swarm: {leftover}"

    readme = _text(README)
    # Historical OpenAI Swarm lineage — not product chrome. Replaced: the exact
    # sentences "Operating Swarm began as **Open Swarm**", "extension of OpenAI"
    # and "(and nested Operating Swarm / OS instance)", which described a README
    # section this front door does not have. The property they protected is kept:
    # the README may name Open Swarm only as this project's own history.
    assert re.search(r"began as Open Swarm", readme), (
        "the OpenAI Swarm lineage is history, and history is stated as history"
    )
    assert "openai-agents" in readme

    sheet = _text(SETTINGS_SHEET)
    assert ">Operating Swarm</span>" in sheet
    assert "Open Swarm" not in sheet

    for path in (UPDATE_CHROME, AGENT_ROUTER, CLI_AGENTS_PANE):
        blob = _text(path)
        assert "Open Swarm" not in blob, f"{path.relative_to(REPO)} still says Open Swarm"
        assert "Operating Swarm" in blob

    # REQ-921's shipped SDK page is product chrome too — my own #540 template
    # had leaked the old name; the pin now guards it explicitly.
    assert "Open Swarm" not in _text(REPO / "src" / "swarm" / "templates" / "sdk_docs.html")

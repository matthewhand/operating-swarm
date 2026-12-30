"""Issue #163 — section internal-only talk (lock) source-lock.

Custom rail sections persist an internal-only flag. Locked members may
message only each other (team of one included). Unassigned is never
lockable. No secrets. No LiteLLM catalog. No Neon.
"""

from helpers.source_surface import chat_surface, sidebar_surface

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SECTIONS = REPO / "webui" / "frontend" / "src" / "lib" / "railSections.ts"
MENU = REPO / "webui" / "frontend" / "src" / "lib" / "railContextMenu.ts"
HEADER = REPO / "webui" / "frontend" / "src" / "components" / "RailSectionHeader.tsx"
RAIL_MENU = REPO / "webui" / "frontend" / "src" / "components" / "RailContextMenu.tsx"
SIDEBAR = REPO / "webui" / "frontend" / "src" / "components" / "AgentSidebar.tsx"
SIDEBAR_ROWS = SIDEBAR.parent / "sidebar" / "RailSections.tsx"
CHAT = REPO / "webui" / "frontend" / "src" / "pages" / "ChatPage.tsx"
CHAT_SEND = REPO / "webui" / "frontend" / "src" / "features" / "chat" / "useChatSend.ts"
MAILBOX = REPO / "src" / "swarm" / "core" / "agent_mailbox.py"
TALK = REPO / "src" / "swarm" / "core" / "section_talk.py"
DOCS = REPO / "docs" / "qa" / "ISSUE-163-section-internal-talk.md"
CHANGELOG = REPO / "CHANGELOG.md"
CI = REPO / ".github" / "workflows" / "issue163-section-talk.yml"

#: A committed token SHAPE, not a token PREFIX.
#:
#: This used to be a bare ``"ghp_" not in text``, which is not a secret guard —
#: it is a prefix check, and it went red on prose rather than on a credential:
#: ``badgeWorkspace.ts`` documents the redaction it performs by writing the
#: example ``https://user:ghp_xxx@github.com/org/repo``. A rule that fires on a
#: placeholder gets switched off rather than fixed, which is the same fate as a
#: test that keeps being called "pre-existing".
#:
#: The shapes are the ones this repo already uses for the same job, taken from
#: ``tests/contracts/repository/test_tracked_files_sanitization.py``: a GitHub classic PAT is
#: ``ghp_`` plus at least 20 payload characters, and a fine-grained PAT is
#: ``github_pat_`` plus at least 20. Nothing a real token looks like falls
#: through, and no redaction example, fixture or ellipsis does.
GITHUB_TOKEN_SHAPES = (
    re.compile(r"\bghp_[A-Za-z0-9]{20,}"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}"),
)


def _no_secrets(text: str) -> None:
    for pattern in GITHUB_TOKEN_SHAPES:
        assert not pattern.search(text), (
            f"{pattern.pattern} matched; a real GitHub token is committed"
        )


def test_docs_name_lock_and_team_of_one():
    text = DOCS.read_text(encoding="utf-8")
    assert "internal-only" in text
    assert "team of one" in text.lower() or "team of 1" in text.lower()
    assert "Fixes #163" in text or "issue #163" in text.lower() or "#163" in text
    assert ":8001" not in text
    _no_secrets(text)


def test_section_state_persists_internal_only():
    text = SECTIONS.read_text(encoding="utf-8")
    assert "internalOnly" in text
    assert "toggleSectionInternalOnly" in text
    assert "canSectionTalk" in text
    assert "railSectionsParam" in text
    assert "swarm_rail_sections" in text
    _no_secrets(text)


def test_section_chrome_has_lock_control():
    header = HEADER.read_text(encoding="utf-8")
    # #828: awareness-first framing — the control was renamed from a talk
    # "lock" to an awareness toggle (MessageSquare icons, awareness copy).
    assert "rail-section-awareness-toggle" in header
    assert "Inter-agent awareness" in header
    assert "Awareness off" in header
    assert "MessageSquareOff" in header
    menu = MENU.read_text(encoding="utf-8")
    assert "section-talk-lock" in menu
    # #828: awareness-first menu labels.
    assert "Enable inter-agent awareness" in menu
    assert "Isolate members" in menu
    rail = RAIL_MENU.read_text(encoding="utf-8")
    assert "'section-talk-lock'" in rail
    sidebar = sidebar_surface()
    assert "toggleSectionInternalOnly" in sidebar
    assert "data-internal-only" in sidebar
    _no_secrets(header + menu + rail + sidebar)


def test_mailbox_enforces_section_lock_from_params():
    talk = TALK.read_text(encoding="utf-8")
    assert "can_section_talk" in talk
    assert "section_internal_only" in talk
    mailbox = MAILBOX.read_text(encoding="utf-8")
    assert "rail_sections" in mailbox
    assert "ERROR_SECTION_LOCKED" in mailbox
    assert "filter_talk_targets" in mailbox
    chat = chat_surface()
    assert "railSectionsParam" in chat
    _no_secrets(talk + mailbox + chat)


def test_changelog_and_ci():
    log = CHANGELOG.read_text(encoding="utf-8")
    added = log.split("## [Unreleased]", 1)[1].split("Fixes #163", 1)[0]
    assert "internal-only" in added
    assert "Fixes #163" in log
    ci = CI.read_text(encoding="utf-8")
    assert "issue163" in ci.lower() or "163" in ci
    assert "pytest" in ci
    assert "vitest" in ci
    assert ":8001" not in ci
    _no_secrets(ci)

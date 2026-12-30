from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
CHAT_TIME_TS = REPO_ROOT / "webui" / "frontend" / "src" / "lib" / "chatTime.ts"
SIDEBAR_TSX = REPO_ROOT / "webui" / "frontend" / "src" / "components" / "AgentSidebar.tsx"


def test_chat_time_exports_preview_snippet_helpers():
    """chatTime.ts must export selectLatestMessage and truncateSnippet for REQ-177."""
    content = CHAT_TIME_TS.read_text(encoding="utf-8")
    assert "export function selectLatestMessage(" in content
    assert "export function truncateSnippet(" in content
    assert "export const PREVIEW_SNIPPET_MAX_CHARS = 100" in content
    assert "role === 'assistant'" in content
    assert "role === 'user'" in content


# chatTimePreview.test.ts asserts the public event after a real cache write.
# railPreviewScope.test.ts exercises account-bound writes and stale callbacks.

def test_sidebar_listens_to_agent_chat_sessions_event():
    """AgentSidebar.tsx must listen to AGENT_CHAT_SESSIONS_EVENT for live updates."""
    content = SIDEBAR_TSX.read_text(encoding="utf-8")
    assert "AGENT_CHAT_SESSIONS_EVENT" in content
    assert "window.addEventListener(AGENT_CHAT_SESSIONS_EVENT, onChange)" in content


# REQ-177's fourth assertion used to live here, and it did not survive its own
# premise. It read the pane's publish key out of ChatPage.tsx as a substring of
# a call expression (`putAgentChatSession(activeChatAgentId`), which is the
# source-text pattern `AGENTS.md` forbids: it passes on a comment, and it broke
# on renaming a local — so it was measuring the spelling, not the behaviour.
#
# What it meant to protect is real and is now asserted behaviourally, in the
# language that can actually observe it: `ChatPage.sessionIsolation.test.tsx`
# drives the mounted pane, sends a turn, and reads the published transcript
# back through `getRowLastMessage` — the same reader the rail uses — for two
# sessions of one seat. That test is what caught the original defect (a session's
# reply published under the seat), and it goes red if the pane stops publishing
# the active thread at all.
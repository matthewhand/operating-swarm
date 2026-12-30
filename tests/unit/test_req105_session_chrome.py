"""REQ-105 architectural boundary, not duplicated rendered UI assertions.

Mounted AgentSidebar, SessionPicker/providerScope, railContextMenu and
agentSessions tests cover action visibility, actual selection, exact GET/POST
routes, provider-scoped rows, no picker fetch and denied-history no-fallback.
The sole remaining source-level guard is intentionally retained: a future
new request-producing import or endpoint must not give this Django-only
session client access to native provider history. This property is broader
than the currently exercised public methods.
"""
import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SESSIONS = REPO / "webui" / "frontend" / "src" / "lib" / "agentSessions.ts"
CLI_SESSIONS_MODULE = "cliSessions"


def test_django_session_client_only_talks_to_the_django_sessions_endpoint():
    """The Django row lister talks to exactly one endpoint — exhaustively.

    The old assertion was::

        assert "provider" not in src.lower() or "does not browse CLI provider" in src

    It could not fail, and worse, it was satisfied by its own documentation.
    ``"provider" not in src.lower()`` is ``False`` — the module's own header
    comment contains the word — so ``or`` handed the decision to
    ``"does not browse CLI provider" in src``, and that sentence is *literally
    the docstring at the top of the file*. The assertion was checking that the
    promise is written down, not that the code keeps it. Deleting the whole
    CLI session browser from this module, or adding a call to it, would have
    left it green.

    The property is real, so it is asserted by enumerating every URL literal
    the module can issue and pinning the set. A new endpoint anywhere in the
    file — a CLI session list, a remote thread list — fails this.
    """
    src = SESSIONS.read_text(encoding="utf-8")

    # Every ``/v1/...`` string the module can send. An exhaustive enumeration,
    # not a spot check: adding a second endpoint is what makes this fail.
    endpoints = sorted(set(re.findall(r"[\`'\"](/v1/[^\`'\"]*)", src)))
    assert endpoints == ["/v1/agents/${encodeURIComponent(agent)}/sessions/"], (
        "agentSessions.ts may only read/write the Django agent-sessions rows; "
        f"found other endpoints: {endpoints}"
    )

    # And the reason that set matters: the module that browses a CLI provider's
    # own sessions is not among its imports.
    imports = re.findall(r"from\s+'([^']+)'", src)
    assert CLI_SESSIONS_MODULE not in " ".join(imports), (
        f"agentSessions.ts imports {CLI_SESSIONS_MODULE}, the CLI provider "
        f"session browser. imports={imports}"
    )
    assert sorted(imports) == [
        "./agentChat",
        "./api",
        "./chatTime",
        "./scaleOutSessions",
    ], (
        "agentSessions.ts gained an import; every new module is a new way to "
        f"reach a store it does not own. imports={sorted(imports)}"
    )

    # The behavioural half of this contract lives in the SPA suite and is
    # stronger than any source pin, so cite it rather than duplicate it:
    # webui/frontend/src/lib/__tests__/agentSessions.test.ts asserts the exact
    # request URL for both the list (`fetchAgentSessions`) and the create
    # (`createAgentSession`, with body { new: true, empty: true }). What it
    # does not cover is a *third* function added later -- that is the gap the
    # enumeration above closes.

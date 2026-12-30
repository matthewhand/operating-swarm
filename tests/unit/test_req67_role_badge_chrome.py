"""REQ-67: role chrome is the badge only — no row fill/border.

The badge half of REQ-67 is not asserted in this file and used to be. It was
asserted by asking whether the row's own ``className`` template spelled
``os-agent-role-badge`` next to the role class, which stopped being true for a
reason no substring can express: the badge is ``RoleBadgeIcon``, and that
component owns the base class and joins the caller's classes onto it. So the
class list is assembled in two places and exists in neither of them as text.

Both halves of the requirement are still enforced, on the rendered element,
where the class list actually is:
``webui/frontend/src/components/__tests__/RoleBadgeClassAssembly.test.tsx``
asserts that the badge carries the component's base classes, the row's role
colour class and its layout class, and that the row itself carries no role
class at all — the property the test below is about.
"""

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SPA_CSS = REPO / "webui" / "frontend" / "src" / "index.css"
DJANGO_CSS = REPO / "src" / "swarm" / "static" / "css" / "rest_mode_style.css"
SIDEBAR_JS = REPO / "src" / "swarm" / "static" / "js" / "agent_sidebar.js"
SIDEBAR_TSX = REPO / "webui" / "frontend" / "src" / "components" / "AgentSidebar.tsx"

ROLE_ROW_CLASS = re.compile(
    r"os-agent-row--(?:support|gate|skeptic|cos|chief_of_staff)|"
    r"os-agent-role-(?:support|gate|skeptic|chief_of_staff)"
)


def test_css_has_no_role_row_fill_or_border():
    for css in (SPA_CSS.read_text(encoding="utf-8"), DJANGO_CSS.read_text(encoding="utf-8")):
        assert ".os-agent-row--support" not in css
        assert ".os-agent-row--gate" not in css
        assert ".os-agent-row--skeptic" not in css
        assert ".os-agent-row--cos" not in css
        assert ".os-agent-row.os-agent-role-" not in css
        assert ".os-agent-item.os-agent-role-" not in css
        assert '.os-agent-item[data-role=' not in css
        assert ".os-agent-dot[data-role=" not in css
        assert ".os-agent-role-badge[data-role=\"support\"]" in css
        assert ".os-agent-role-badge[data-role=\"gate\"]" in css
        assert ".os-agent-role-badge[data-role=\"skeptic\"]" in css
        assert ".os-agent-role-badge[data-role=\"chief_of_staff\"]" in css
        assert ".os-agent-role-badge[data-role=\"suggestions\"]" in css
        assert ".os-agent-role-badge[data-role=\"engineer\"]" in css
        assert ".os-agent-row--engineer" not in css
        # Selected / hover / hidden / working stay — those are not role colours.
        assert ".os-agent-row:hover" in css or ".os-agent-item:hover" in css


def test_spa_rows_do_not_apply_role_fill_classes():
    """No role fill class reaches the agent ROW's own class list.

    Scoped to the row, which is what the name says and what the CSS half of this
    file checks. The badge's own class list is not checkable from here — see the
    module docstring.
    """
    # #856 slice G: the row markup moved verbatim into sidebar/rowsRender.tsx.
    tsx = "\n".join(
        p.read_text(encoding="utf-8")
        for p in (SIDEBAR_TSX, SIDEBAR_TSX.parent / "sidebar" / "rowsRender.tsx")
    )
    assert "os-agent-row--${role}" not in tsx
    assert "os-agent-row--cos" not in tsx
    row_class = re.search(r"const className = `os-agent-row[^`]+`", tsx)
    assert row_class, "expected agent row className template"
    assert not ROLE_ROW_CLASS.search(row_class.group(0))


def test_django_sidebar_does_not_stamp_role_class_on_the_row():
    js = SIDEBAR_JS.read_text(encoding="utf-8")
    assert 'link.className += " os-agent-role-"' not in js
    assert 'badge.className = "os-agent-role-badge"' in js
    assert 'badge.setAttribute("data-role", role)' in js
    assert 'dot.setAttribute("data-role"' not in js

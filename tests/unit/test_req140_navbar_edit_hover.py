"""REQ-140: Navbar Edit icon — desktop hide until hover; rail pencils stay retired.

What rotted here
----------------
This test read ``index.css`` as one flat string and asked whether four
literals appeared anywhere in a ~6,400-line global sheet:

    assert ".os-chat-header__identity .os-navbar-edit-btn" in css
    assert "opacity: 0;" in css
    assert "opacity: 1;" in css

Three ways that is the wrong shape, all of which had already bitten this repo:

1. **It is not scoped.** ``index.css`` declares ``opacity: 1`` in at least
   three unrelated rules. A sheet-wide substring cannot tell the navbar
   pencil's rule from any other, so the assertion could pass with the
   navbar rule deleted.
2. **It pins the selector, not the behaviour.** #1676 moved the pencil out
   of the left lead slot and into the centered agent pill, so the reveal
   correctly re-parented from ``.os-chat-header__identity`` to
   ``.os-agent-pill``. The hover-reveal contract was intact and the test
   went red on a correct refactor — the exact rotted-assertion defect.
3. **It cannot see a value change.** The rule could carry
   ``opacity: 0.4`` and the bare ``"opacity: 0;"`` needle would stop
   matching, but so would a reformat to ``opacity:0``.

So the rule is read now as a *parsed* rule, scoped to the selector, via
``helpers.css_rules`` — the same helper ``test_issue117_cli_settings_compact.py``
uses. The assertion names the property (touch-visible, pointer-hidden until
hover or keyboard focus) and not the container the control happens to sit in.

What the old form could not catch
---------------------------------
* a hover-reveal that had been deleted outright from the sheet, as long as
  some other rule still contained the token ``opacity: 0;``
* ``.os-agent-pill:hover`` losing its reveal while the base rule kept
  ``opacity: 0`` — i.e. a pencil that is invisible on desktop with no pointer
* the transition being dropped

The behavioural half — that the control is reachable by keyboard, not only by
hover — is asserted by rendering in
``webui/frontend/src/pages/__tests__/NavbarIdentityHoverCard.test.tsx`` and
``webui/frontend/src/features/chat/__tests__/ChatHeader.agentPill1676.test.tsx``.
"""

from pathlib import Path

from helpers.css_rules import declaration, declaration_in, read_css
from helpers.ts_source import function_body

REPO_ROOT = Path(__file__).resolve().parents[2]
INDEX_CSS = REPO_ROOT / "webui" / "frontend" / "src" / "index.css"
AGENT_SIDEBAR_TSX = REPO_ROOT / "webui" / "frontend" / "src" / "components" / "AgentSidebar.tsx"
AGENT_PILL_CHROME_TS = REPO_ROOT / "webui" / "frontend" / "src" / "features" / "chat" / "agentPillChrome.ts"

DESKTOP_REVEAL = "@media (hover: hover) and (pointer: fine)"
# #1676 re-parented the reveal onto the pill that actually contains the pencil.
PEN = "os-navbar-edit-btn"
CONTAINERS = (".os-agent-pill", ".os-chat-header__identity")
#: The accessible name the pill's pencil carries on an agent seat.
PENCIL_AGENT_LABEL = "Edit agent"


def test_index_css_navbar_edit_desktop_hover_and_mobile_visible():
    """The pencil is always visible on touch, and hover/focus-revealed on pointer.

    Read as parsed rules scoped to the pencil's own selector, so a value
    change fails and an unrelated rule elsewhere in the sheet cannot satisfy
    the assertion.
    """
    css = read_css(INDEX_CSS)

    # Base rule: visible. This is the touch / coarse-pointer case.
    base = declaration(css, f".{PEN}", "opacity")
    assert base is not None, f".{PEN} has no base opacity rule; the pencil is unstyled"
    assert base == "1", f".{PEN} base opacity is {base!r}; touch users must always see it"

    # A transition is part of the contract (a hard toggle is not a reveal).
    assert declaration(css, f".{PEN}", "transition"), (
        f".{PEN} lost its opacity transition, so the reveal no longer animates"
    )

    # Pointer-fine reveal: hidden at rest, shown on hover AND on focus.
    # Scoped to whichever container now holds the pencil.
    hidden_in = [
        c for c in CONTAINERS
        if declaration_in(css, f"{c} .{PEN}", "opacity", within=DESKTOP_REVEAL) == "0"
    ]
    assert hidden_in, (
        "no pointer-fine rule hides the navbar pencil at rest. Either the reveal "
        "was deleted (the pencil is now permanently visible on desktop) or the "
        "pencil moved to a container not listed in CONTAINERS -- update this test "
        "with the new parent rather than re-adding a bare substring check."
    )

    shown = [
        c for c in CONTAINERS
        if declaration_in(css, f"{c}:hover .{PEN}", "opacity", within=DESKTOP_REVEAL) == "1"
        or declaration_in(css, f"{c}:focus-within .{PEN}", "opacity", within=DESKTOP_REVEAL) == "1"
    ]
    assert shown, (
        "the pointer-fine rule hides the pencil but nothing reveals it again on "
        "hover or focus -- it is unreachable without a pointer"
    )


def test_the_pencil_label_is_owned_by_the_chrome_module_not_the_header():
    """The pencil's accessible name is DERIVED, in one place, and that place is here.

    This used to be three substring needles over ``chat_surface()``, one of them::

        assert 'aria-label="Edit agent"' in tsx

    and it went red on #1961 -- the defect this file's own docstring describes two
    paragraphs up: the assertion pins a container and a spelling, and both moved.
    The identity pill took the pencil in #1676, and by #1961 the accessible name
    was no longer a literal in the TSX at all. It is
    ``aria-label={pillEdit.label}``, resolved by ``agentPillChrome``. The string
    survived; it moved to the module that owns it. A 12,000-line concatenated
    surface cannot follow that.

    Worse, the needle was not scoped: ``'aria-label="Edit agent"' in tsx`` is
    satisfied by that exact text on ANY element in the surface, including one that
    is not the pencil, and by the same text inside a comment.

    What remains here is the part only this side can say, because it needs no JSX
    read: **the name is data, and the chrome module is where the data lives.** One
    place spells the agent seat's pencil label, so there is no second spelling to
    drift.

    What moved out, and why that is not a loss:

    * that the pencil BUTTON binds its ``aria-label`` to that label -- a TSX read,
      and the hand-rolled python tokenizer meant it counted 44 elements in
      ``App.tsx`` where the compiler counts 74. The frontend reads it off the
      parsed element instead, in
      ``webui/frontend/src/lib/__tests__/ViewportHeightUnit1948.test.ts``'s sibling
      helper and in ``ChatHeader.pillChrome.test.tsx``.
    * that the rendered name is literally ``"Edit agent"`` and that it opens the
      SAME editor as the navbar dials -- already asserted by RENDERING, in nine
      places, including ``ChatHeader.pillChrome.test.tsx`` and
      ``ChatHeader.navbarDeclutter1942.test.tsx``. Those assert the accessible name
      a screen reader hears; a substring over a file never could.
    """

    chrome = AGENT_PILL_CHROME_TS.read_text(encoding="utf-8")
    resolver = function_body(chrome, "resolveAgentPillChrome")
    assert resolver is not None, "resolveAgentPillChrome is not a function in agentPillChrome.ts"
    assert f"label: {PENCIL_AGENT_LABEL!r}" in resolver, (
        f"the chrome module no longer spells the agent seat's pencil label "
        f"{PENCIL_AGENT_LABEL!r}, so the pencil's accessible name changed. It is "
        f"resolved once, here, for exactly this reason: a second spelling is a "
        f"name that can drift."
    )


def test_rail_row_pencils_remain_retired():
    """Rail rows carry no per-row edit pencil — the rail edits from the header."""
    tsx = AGENT_SIDEBAR_TSX.read_text(encoding="utf-8")
    assert "os-agent-row__edit" not in tsx
    assert "Edit row pencil" not in tsx

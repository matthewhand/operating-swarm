"""Navbar workspace/folder/branch subtitle under the agent name (#65)."""

from pathlib import Path

from helpers.css_rules import declaration, declarations, read_css, rule
from helpers.source_surface import chat_surface
from helpers.ts_source import exported_string, function_body

REPO_ROOT = Path(__file__).resolve().parents[2]
INDEX_CSS = REPO_ROOT / "webui" / "frontend" / "src" / "index.css"
WORKSPACE_TS = REPO_ROOT / "webui" / "frontend" / "src" / "lib" / "agentWorkspace.ts"


def test_workspace_renders_in_agent_settings_instead_of_the_identity_pill():
    tsx = chat_surface()
    workspace = INDEX_CSS.parent / "features" / "chat" / "workspace" / "ChatWorkspace.tsx"
    header = INDEX_CSS.parent / "features" / "chat" / "ChatHeader.tsx"
    assert "folder={workspaceSubtitleAccessible}" in tsx
    assert "os-navbar-workspace-subtitle" not in header.read_text(encoding="utf-8")
    panel = workspace.read_text(encoding="utf-8")
    assert "<dt>Workspace</dt>" in panel
    assert "<dd>{folder}</dd>" in panel


def test_name_label_is_shrinkable_and_faded_not_hard_truncated():
    """The #255 contract: the name FADES at the right edge, it is not clipped.

    This used to be pinned as the literal class string
    ``"os-navbar-identity-label min-w-0 flex-1"``, which is the canonical
    rotted assertion: it broke on #1715's deliberate swap of ``flex-1`` for
    ``w-full`` (a pre-existing red on main, not a regression from any change
    here) while the behaviour it was proxying — "the label may shrink, and the
    card's width governs it" — stayed intact, and it could not see a *wrong*
    flex value at all, only a differently spelled right one.

    So the claim is now made on the two facts themselves, read from the
    brace-matched rule that sets them:

    * the flex shorthand's SHRINK factor is at least 1, so a long name may
      give way inside the card rather than pushing the controls off the band;
    * the label fills the card's cross axis, so it is not a content-width
      sliver the mask would cut to nothing.

    Both are numbers, so re-tuning them is a deliberate change rather than a
    lucky string match. The rendered class list is owned by the DOM suite
    (``ChatPage.navbarResponsive.test.tsx``), which can actually see it.
    """
    css = read_css(INDEX_CSS)

    label = declarations(rule(css, ".os-navbar-identity-label"))
    assert label.get("min-width") == "0", "a label that cannot shrink overflows the card"
    # `truncate` is Tailwind's hard-clip; the fade mask is the #255 behaviour, so
    # the ellipsis/overflow pair must not be declared on the label itself.
    assert "text-overflow" not in label
    assert "white-space" in label and label["white-space"] == "nowrap"

    card_label = declarations(
        rule(css, ".os-navbar-identity-card .os-navbar-identity-label")
    )
    # `flex: <grow> <shrink> <basis>` — the shorthand #1715 introduced.
    flex = card_label.get("flex", "")
    parts = flex.split()
    assert len(parts) == 3, f"expected a flex shorthand, got {flex!r}"
    shrink = parts[1]
    assert shrink != "0", f"the name may not shrink: {flex!r}"
    assert card_label.get("width") == "100%", (
        "the label must fill the card's cross axis; #1715 dropped flex-grow for "
        "exactly this reason"
    )


def test_subtitle_css_truncates_with_ellipsis_and_keeps_name_fade():
    css = read_css(INDEX_CSS)
    assert ".os-navbar-identity-subtitle" in css
    # The SUBTITLE is the row that ellipsises; the label above it fades.
    assert declaration(css, ".os-navbar-identity-subtitle", "text-overflow") == "ellipsis"
    # The fade is ATTRIBUTE-gated: the identity observer sets
    # `data-truncated="true"` only when scrollWidth exceeds clientWidth, so a
    # label that fits is not faded at its right edge. The old check was a bare
    # `assert "mask-image: linear-gradient(...)" in css`, which could not tell
    # this rule from any other rule carrying the same gradient — and would have
    # passed on an unconditional mask, which is the regression.
    fade = "linear-gradient(to right, black calc(100% - 1.5rem), transparent 100%)"
    truncated = ".os-navbar-identity-label[data-truncated='true']"
    assert declaration(css, truncated, "mask-image") == fade
    assert (
        declaration(css, truncated, "-webkit-mask-image") == fade
    ), "Safari needs the prefixed mask or the name hard-edges there"
    assert (
        declaration(css, ".os-navbar-identity-label", "mask-image") is None
    ), "an unconditional mask fades a name that fits; the gate must stay"


def test_subtitle_formatter_joins_identity_and_branch_with_the_separator():
    """The subtitle is `<identity> — <branch>`, read from the parts, not a copy.

    This used to be::

        assert "${path} — branch: ${branch}" in src

    which asserts on a line of source text, and #1900 decomposed that line into
    named parts — ``formatWorkspaceIdentityFull()`` for the identity half,
    ``formatBranchSuffix()`` for the branch half, joined by
    ``BADGE_LABEL_SEPARATOR``. The COMPOSED output did not change: the suite's
    behavioural test still pins ``acme/app — branch: main`` for this formatter
    (``webui/frontend/src/lib/__tests__/agentWorkspace.test.ts``). Only the
    template literal that spelled it out stopped existing, and the needle had no
    way to follow a string that moved to the constant that owns it.

    So the claim is made on the parts:

    * the separator's VALUE is the em dash with a space either side — read from
      the declaration, so a rename or a reformat cannot change it and a changed
      separator does;
    * the formatter's OWN BODY composes an identity and a branch through that
      constant. Scoped to the function, because a file-wide substring is
      satisfied by any other function in a 400-line module.

    What was dropped, and why it is not a loss: the literal spelling
    ``${path} — branch: ${branch}`` named two specific halves that no longer
    exist as variables (``path``, ``branch``). Naming the halves is now the job
    of the two `*()` functions the body is asserted to call, and the rendering is
    the job of the vitest behavioural pin cited above.
    """
    src = WORKSPACE_TS.read_text(encoding="utf-8")

    assert exported_string(src, "BADGE_LABEL_SEPARATOR") == " — ", (
        "the navbar subtitle no longer joins its halves with an em dash; a caller "
        "cannot tell where one segment ends and the next begins"
    )

    body = function_body(src, "formatNavbarWorkspaceSubtitle")
    assert body is not None, "formatNavbarWorkspaceSubtitle is not a function in agentWorkspace.ts"
    for callee, why in (
        ("formatWorkspaceIdentityFull", "the repository/folder half"),
        ("formatBranchSuffix", "the branch or detached-sha half"),
        ("BADGE_LABEL_SEPARATOR", "the join between them"),
    ):
        assert callee in body, f"the formatter no longer composes {why} ({callee})"
    assert "navbarWorkspaceSubtitle" in src, (
        "the per-agent accessor that ChatPage renders is gone; the subtitle is "
        "now composed from navbarWorkspaceSubtitleParts"
    )

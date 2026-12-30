"""#1911 — the issue tracker is a named Feedback row, present at every rail width.

The unique stylesheet, layout and declaration checks of the #1911 contract.
Previously redundant footer placement, idle update rendering and labelled
Feedback button source tests now live exclusively in the mounted test suite. The other two halves are
``webui/frontend/src/components/__tests__/RailFeedbackItem1911.test.tsx`` (the
rendered contract: destination, accessible name, tab stop, footer position) and
``webui/frontend/scripts/measure-rail-feedback-1911.mjs`` (the real-renderer
geometry).

Why this file is not a duplicate of the vitest half
---------------------------------------------------
**jsdom never applies ``index.css``.** A vitest render can prove the Feedback row
exists, is named, and opens the right URL; it cannot see that its label is hidden
in the compact rail, that the footer's focus ring is drawn, or that the row's
position leaves the recycle bin's drag reserve honest. Those are the declarations
this file reads, through :mod:`helpers.css_rules`, so the sheet has a backend
guard of its own.

What the issue asked for, and what was actually there
-----------------------------------------------------
"At the bottom of the left sidepane, promote the small circled-i control into a
first-class Feedback menu/nav item (friendly label + icon, like a speech-bubble
Feedback chip)."

The control existed; the promotion had not happened. It was a 20x20 icon-only
button in the hostname row's right end -- the rail's smallest hit target, under
the 24px minimum -- behind ``{!isAvatarOnly ? <UpdateChrome /> : null}`` and a
``.os-agent-sidebar--avatar-only [data-testid="rail-update-chrome"] { display:
none }`` rule. So it was absent from the two narrowest bands outright, which is
success criterion 2 failing today, and it had no name at any width, which is
criterion 4 failing today.

The hierarchy change, and what it cost
--------------------------------------
Promoting it means the footer gains a row. The rail's footer is a fixed block at
the bottom of a pane that does not scroll, so one more row is taken from the
agent list above it: **+30.39px at the avatar-only detent and +32px at every
other detent at 100% text (+45.59px / +48px at 150%)**, measured by the harness
in the same page against the same stylesheet with and without the row.

What lost its place is the **idle state of the update chrome**: the permanent
circled-i that occupied a slot sized, spaced and coloured for an alarm. It cost
the operator nothing to lose -- the destination moved to a named row with a
24px-clearing target -- and it bought the rail a control that exists at every
width. The two states that slot was actually built for (this tab's SPA is behind
the backend; a newer release exists) keep it, in the same place, unchanged.

Nothing else was demoted. The recycle bin's cluster reserve is untouched
because the Feedback row sits BELOW the ``draggingId`` ternary rather than
inside it -- which is the one placement decision in this change with teeth,
and is asserted both structurally (here, positionally) and geometrically
(in the harness). #1942 once put the hostname row below Settings. The
hamburger footer reversed that: Feedback, the fleet link, and the hostname
row sit in the collapsible cluster, and Settings is the reserved last row
outside it.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from helpers.css_rules import (
    at_rule_blocks,
    declarations,
    read_css,
    rule_blocks,
)
from helpers.measure_registry import load_registry

REPO = Path(__file__).resolve().parents[2]
SRC = REPO / "webui/frontend/src"
SPA_CSS = SRC / "index.css"
SIDEBAR = SRC / "components/AgentSidebar.tsx"
FEEDBACK_TSX = SRC / "components/RailFeedbackItem.tsx"
UPDATE_CHROME_TSX = SRC / "components/UpdateChrome.tsx"
GITHUB_RELEASE_TS = SRC / "lib/githubRelease.ts"
FRONTEND = REPO / "webui/frontend"
HARNESS = FRONTEND / "scripts/measure-rail-feedback-1911.mjs"
PACKAGE_JSON = FRONTEND / "package.json"

#: The footer rows whose heights #574 pins together, and the class each label
#: span carries so the compact rail can drop the text.
FOOTER_LABELS = [
    ".os-teams-label",
    ".os-plugins-label",
    ".os-calendar-label",
    ".os-feedback-label",
    ".os-settings-label",
]


@pytest.fixture(scope="module")
def css() -> str:
    return read_css(SPA_CSS)


@pytest.fixture(scope="module")
def sidebar() -> str:
    return SIDEBAR.read_text(encoding="utf-8")


# ── 1. the stylesheet half jsdom cannot see ───────────────────────────


def test_the_feedback_label_drops_with_every_other_footer_label(css: str) -> None:
    """One rule, not five.

    #574: hiding a label span removes its line box, which is what used to make
    the footer jump as the rail crossed the avatar-only threshold, so the compact
    rule hides all of them together and the footer pins its row height instead. A
    footer row added later that misses the list is a row whose rail visibly
    reflows at the threshold, and that is invisible until an operator drags the
    rail across it.

    Read through the CSS helper rather than a needle: ``index.css`` is ~7,100
    lines and ``display: none`` on a footer label appears in several rules.
    """
    compact = ".os-agent-sidebar--avatar-only"
    for cls in FOOTER_LABELS:
        bodies = rule_blocks(css, f"{compact} {cls}")
        assert len(bodies) == 1, (
            f"{compact} {cls} matched {len(bodies)} rules; the compact label list "
            "is only a contract while every footer label lives in one of them"
        )
        assert declarations(bodies[0].body).get("display") == "none", (
            f"{cls} is not hidden in the compact rail — the label text cannot "
            "fit there and the row would grow instead"
        )

    # …and the compact rows keep their pinned height, which is what the label
    # hiding is protecting.
    pinned = rule_blocks(css, f"{compact} .os-rail-footer-btn")
    assert len(pinned) == 1
    assert declarations(pinned[0].body).get("height") == "2rem"


def test_the_footer_rows_have_a_drawn_focus_ring(css: str) -> None:
    """The footer's tab order became a navigation surface, so it needs a ring.

    Above the avatar-only line the footer rows had no focus state at all: only the
    compact rail's background tint existed. Promoting a bare glyph into a nav row
    turns a list of decorative-looking controls into something a keyboard user
    tabs through, and a focus indicator that is only the UA default is not one.
    """
    rings = rule_blocks(css, ".os-rail-footer-btn:focus-visible")
    assert len(rings) == 1, (
        f"expected one focus rule for the footer rows, found {len(rings)}"
    )
    decls = declarations(rings[0].body)
    assert decls.get("outline") == "2px solid var(--color-primary)", (
        "the focus ring must be a 2px primary outline — a theme token, so both "
        f"colour schemes get it, not a hard-coded colour ({decls.get('outline')!r})"
    )
    # `outline`, never `border` or a margin: the rows are `w-full`, so a border
    # would reflow the whole footer on every Tab.
    assert "border" not in decls
    assert "box-shadow" not in decls
    # A positive offset would paint the ring onto the divider, because at full
    # width the row's outer edge IS the rail's own edge.
    assert decls.get("outline-offset") == "-2px"
    assert "#" not in decls["outline"], "raw hex is not a theme token"


def test_the_feedback_row_declares_no_motion(css: str) -> None:
    """Reduced-motion, as an absence.

    A ``transition`` on the new row would owe the sheet a
    ``prefers-reduced-motion`` guard. Declaring none is cheaper and unambiguous,
    so it is asserted as an absence -- which also means a later flourish on this
    selector fails here rather than shipping unannounced.

    The reduced-motion mechanism is checked to exist, so this is a statement about
    THIS row rather than an accident of a sheet that never handles motion.
    """
    for selector in (".os-rail-feedback", ".os-rail-footer-btn"):
        for block in rule_blocks(css, selector):
            decls = declarations(block.body)
            assert "transition" not in decls, f"{selector} declares a transition"
            assert "animation" not in decls, f"{selector} declares an animation"

    reduced = [
        b for b in at_rule_blocks(css, "@media")
        if re.search(r"prefers-reduced-motion\s*:\s*reduce", b.prelude)
    ]
    assert reduced, (
        "the sheet has no prefers-reduced-motion block at all, so 'this row adds "
        "no motion' cannot be distinguished from 'this sheet ignores motion'"
    )
    for block in reduced:
        assert ".os-rail-feedback" not in block.body, (
            "the Feedback row is inside a reduced-motion block, which implies it "
            "declares motion somewhere and needs this guard"
        )


# ── 2. where the row sits, and what it must not disturb ──────────────


def test_the_update_chrome_still_sits_in_the_hostname_row(sidebar: str) -> None:
    """The chrome stays inside the hostname row, after the server icon.

    This change demotes the chrome's IDLE state, not the chrome. The two states
    that remain are about THIS deployment — this tab's SPA is behind the backend,
    a newer release exists — and they belong in the hostname row they refer to.
    The compact rail dropped the hostname text node; the server button's
    accessible name carries the hostname, and the chrome is the next sibling
    rather than a glyph inside that button.
    """
    row = sidebar.index("os-rail-hostname-row")
    server = sidebar.index('data-testid="rail-server-icon"')
    chrome = sidebar.index("<UpdateChrome />")
    button_close = sidebar.index("</button>", server)
    assert row < server < button_close < chrome, (
        "the update chrome left the hostname row or was painted on the server icon"
    )


def test_the_idle_branch_no_longer_opens_the_issues_url() -> None:
    """One control per destination, and the URL declared exactly once.

    Before this change the idle branch called ``openUrl(GITHUB_ISSUES_URL)`` here
    and the new Feedback row calls it there. Two call sites for one link is how a
    link rots: one gets a ``?template=bug`` prefix, one does not, and there is no
    longer a place you can look to find out. So this asserts the CALL SITE is
    gone from UpdateChrome, that the single declaration site is still
    ``lib/githubRelease.ts``, and that the Feedback row reads that constant rather
    than spelling the URL out.
    """
    chrome = strip_comments_agnostic(UPDATE_CHROME_TSX.read_text(encoding="utf-8"))
    assert "GITHUB_ISSUES_URL" not in chrome, (
        "UpdateChrome's CODE still references the issue-tracker URL; the idle "
        "branch is supposed to have handed that job to the Feedback row. Comments "
        "are stripped first, so naming the constant in prose to explain the "
        "handover does not satisfy this."
    )

    feedback = strip_comments_agnostic(FEEDBACK_TSX.read_text(encoding="utf-8"))
    assert re.search(
        r"import\s*\{[^}]*GITHUB_ISSUES_URL[^}]*\}\s*from\s*'\.\./lib/githubRelease'",
        feedback,
    ), (
        "the Feedback row does not import GITHUB_ISSUES_URL, so it must be "
        "spelling the tracker out somewhere, and there would then be two "
        "declarations of one destination"
    )
    assert "https://" not in feedback, (
        "the Feedback row contains a literal URL; the destination is declared in "
        "lib/githubRelease.ts and read from there"
    )

    # Exactly one declaration site across the whole frontend source tree, tests
    # excluded: the invariant that makes "reuse the existing destination"
    # checkable rather than aspirational.
    declarations_found = []
    for path in SRC.rglob("*.ts*"):
        if "__tests__" in path.parts:
            continue
        text = path.read_text(encoding="utf-8")
        for match in re.finditer(r"export const GITHUB_ISSUES_URL\s*=", text):
            declarations_found.append(path.relative_to(REPO).as_posix())
    assert declarations_found == ["webui/frontend/src/lib/githubRelease.ts"], (
        f"GITHUB_ISSUES_URL is declared in {declarations_found}; one destination "
        "needs one declaration site"
    )

    # …and it is still derived from the repo constant rather than hard-coded, so
    # a rebrand moves the Feedback row with everything else.
    release = strip_comments_agnostic(GITHUB_RELEASE_TS.read_text(encoding="utf-8"))
    declaration_line = re.search(
        r"export const GITHUB_ISSUES_URL\s*=\s*(.+)", release
    )
    assert declaration_line, "GITHUB_ISSUES_URL is no longer exported"
    assert "GITHUB_REPO" in declaration_line.group(1), (
        "the issues URL is no longer derived from GITHUB_REPO, so the Feedback row "
        "and the rest of the call-home can drift apart on a rebrand"
    )


# Measured layout gate registration and measurement coverage.

def test_the_measured_layout_gate_is_registered() -> None:
    """A harness nobody runs is a comment.

    jsdom returns a 0x0 box for every element, so a row's height, a glyph's
    optical centre and a hit target's smaller dimension are all indistinguishable
    from 0 under vitest. The real-renderer harness is the only thing that can see
    them, which makes its registration load-bearing rather than tidiness. The npm
    script is asserted too, for the same reason: a gate listed in ``package.json``
    but absent from ``measure:ci`` runs by hand, once, by whoever remembers.

    The registration is read by importing the registry rather than by grepping the
    runner, which is the correction and not a style change: the grep this replaces
    passes on a harness that is only a comment.
    """
    assert HARNESS.is_file(), (
        f"{HARNESS.name} is missing; jsdom cannot see a row's height, so without "
        "the real-renderer harness the cost this row charges the agent list is "
        "unmeasurable"
    )
    pkg = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))
    scripts = pkg.get("scripts", {})
    assert "measure:rail-feedback" in scripts, (
        "the harness has no npm script, so it cannot be run by name"
    )
    assert scripts["measure:rail-feedback"].endswith(HARNESS.name)

    gated = {entry["script"] for entry in load_registry()["gates"]}
    assert HARNESS.name in gated, (
        f"{HARNESS.name} is not an entry in the gate list that measure:ci runs, so CI never runs it"
    )


def test_the_harness_measures_both_text_scales_both_schemes_and_both_viewports() -> None:
    """Explicit coverage, because the device setting cannot provide it.

    ``font_scale`` provably does not reach web text on this platform (measured
    1.59994 = 16/10 before and after changing the OS scale), so large-text
    coverage has to exist in the harness. The rail is also the surface whose cost
    is felt at SHORT viewports first — the footer does not scroll, so every pixel
    it takes comes out of the agent list — so both viewport heights are pinned.
    """
    src = HARNESS.read_text(encoding="utf-8")
    for needle, why in (
        ("rootFontPx", "the harness must set a root font size to reproduce 150% text"),
        ("16", "the 100% text root"),
        ("24", "the 150% text root"),
        ("700", "a laptop viewport"),
        ("568", "the short-viewport case"),
        ("dist/assets", "the harness must read the built bundle"),
        ("MIN_HIT_TARGET", "the 24px target-size gate"),
        ("MAX_AXIS_DRIFT", "the compact rail's shared icon-axis gate"),
        ("clusterH", "the drag-time reserve must be measured against its cluster"),
    ):
        assert needle in src, f"the harness lost {needle!r} — {why}"

    # The two viewport heights must be two distinct numbers: a single height would
    # silently make the short-viewport claim vacuous.
    block = re.search(r"VIEWPORT_HEIGHTS\s*=\s*\[([^\]]*)\]", src)
    assert block, "the harness no longer names its viewport heights"
    heights = sorted(int(h) for h in re.findall(r"\d+", block.group(1)))
    assert heights == [568, 700], (
        f"the harness measures viewports {heights}; the short-viewport case is "
        "where a taller footer is felt first"
    )


def test_the_harness_reports_the_cost_rather_than_only_gating_it() -> None:
    """The cost of one more row has to be a number someone can read.

    This change charges the agent list 30–32px at 100% text. A gate that only
    printed PASS/FAIL would hide that, and the next person to add a footer row
    would add it blind. So the harness must measure the SAME footer twice — with
    and without the row, in the same page against the same stylesheet — and print
    both.
    """
    src = HARNESS.read_text(encoding="utf-8")
    assert re.search(r"withFeedback", src), (
        "the harness always renders the Feedback row, so it cannot report what "
        "the row costs"
    )
    assert re.search(r"\bbefore\b", src) and re.search(r"\bafter\b", src), (
        "the harness has no before/after pair of footer heights"
    )
    assert re.search(r"footerH", src), "the harness never reads the footer's height"


# ── 4. helpers ────────────────────────────────────────────────────────


def strip_comments_agnostic(text: str) -> str:
    """Comments out, via the CSS helper's sibling rules, for the TS reads.

    The python TS reader deliberately does not parse TSX (see
    ``tests/helpers/ts_source.py`` for the measurement behind that), so the two
    structural reads above are scoped and small on purpose: one function's render
    guard, one identifier's call site. Stripping comments is what stops either
    from being satisfied by prose — a file that only *talks* about returning null
    for idle does not return null for idle.
    """
    text = re.sub(r"/\*.*?\*/", " ", text, flags=re.S)
    text = re.sub(r"^\s*//[^\n]*$", " ", text, flags=re.M)
    return text
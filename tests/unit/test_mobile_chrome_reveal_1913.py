"""The transcript keeps its own overscroll, asserted from the stylesheet.

Why this half exists at all
---------------------------
``webui/frontend/src/features/chat/__tests__/MobileChromeOverscroll1913.test.ts``
asserts the same declarations in vitest. It is here because jsdom never applies
``index.css`` — every box in that environment is zero-sized and no stylesheet is
in the cascade — so the frontend suite is reading a *file*, and this suite reads
the *same file* through a second, independent parser. Two parsers, one claim.

The claim itself is a platform one. Chrome's URL bar is a scroll-linked
affordance of the DOCUMENT. Our shell is exactly the visual viewport
(``--os-viewport-h``), so the document does not scroll and the bar has nothing
to track — except when a gesture that starts inside the transcript runs off its
end. That is scroll chaining, the default ``overscroll-behavior: auto`` permits
it, and the app cannot veto it from script: the chain is a property of the
scroller that is actually at its edge.

Parsed, not grepped
-------------------
``index.css`` is ~8,300 lines and ``overscroll-behavior`` was already declared
four times in it before this one, so a substring assertion would be satisfied by
``.os-add-bot-menu__scroll``, by ``.os-capped-list``, or by the toast region's —
none of which is the transcript, and each of which would leave the phone
behaviour unchanged. Every read below goes through :func:`rule_bodies` /
:func:`declarations`, which brace-match the rule body and require the selector to
be a whole compound in its prelude.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "tests"))

from helpers.css_rules import (  # noqa: E402
    declaration,
    declaration_in,
    declarations,
    read_css,
    rule_bodies,
)

CSS_PATH = REPO / "webui" / "frontend" / "src" / "index.css"
TRANSCRIPT = ".os-chat-transcript"


@pytest.fixture(scope="module")
def css() -> str:
    return read_css(CSS_PATH)


# Base overscroll declaration assertions were retired: the actual
# measure-mobile-chrome-1913.mjs gate now independently verifies resolved
# block-axis containment with shown and retracted chrome, both themes and
# both text scales. Keep the distinct broad stylesheet and registration guards.

def test_no_transcript_rule_re_opens_the_chain(css: str) -> None:
    """Sweep every rule for the selector, not just the first.

    ``declaration()`` reads the first matching body. A later rule that re-opened
    overscroll — a media-scoped affordance, say — would beat it in the cascade
    while leaving the first-body read green.
    """
    bodies = rule_bodies(css, TRANSCRIPT)
    assert bodies, f"{TRANSCRIPT} has no rule in the stylesheet at all"
    reopened = [
        value
        for value in (declarations(body).get("overscroll-behavior") for body in bodies)
        if value is not None and "contain" not in value
    ]
    assert not reopened, (
        f"a {TRANSCRIPT} rule re-opens overscroll chaining: {reopened!r}"
    )


def test_no_viewport_unit_on_the_pane(css: str) -> None:
    """The chain fix must not become a way back in to the #1957 defect.

    The pane is sized by its flex parent. A ``vh``/``dvh``/``svh`` here would put
    the transcript's own bottom under Chrome's chrome again, one layer below the
    shell that was fixed.
    """
    offenders: list[str] = []
    for body in rule_bodies(css, TRANSCRIPT):
        props = declarations(body)
        for prop in ("height", "min-height", "max-height"):
            value = props.get(prop)
            if value is None:
                continue
            for unit in ("vh", "dvh", "svh", "lvh"):
                if unit in value.replace("(", " ").split():
                    offenders.append(f"{prop}: {value}")
    assert not offenders, (
        f"{TRANSCRIPT} is sized against a viewport unit {offenders!r}; the pane "
        "is sized by its flex parent"
    )


def test_no_smooth_scrolling_on_the_pane(css: str) -> None:
    """Smooth scrolling on the pane would make every reveal a race.

    Intermediate positions from the animation fire scroll events, and a position
    gate evaluated mid-animation flickers. The reveal band assumes the position
    it is handed is the resting one.
    """
    smooth = declaration(css, TRANSCRIPT, "scroll-behavior")
    assert smooth != "smooth", (
        f"{TRANSCRIPT} declares scroll-behavior: smooth, which fires scroll "
        "events from intermediate positions and makes the reveal band flicker"
    )


@pytest.mark.parametrize(
    "band",
    ["@media (max-width: 639px)", "@media (max-width: 48rem)"],
)
def test_no_mobile_scoped_reopen(css: str, band: str) -> None:
    """A mobile-scoped re-open is the failure that hides from a desktop test.

    The band logic is exercised at phone width and the stylesheet assertion is
    not, so a ``max-width`` block that re-opened overscroll would leave this
    suite green and leave the reported behaviour unchanged.
    """
    scoped = declaration_in(css, TRANSCRIPT, "overscroll-behavior", within=band)
    assert scoped is None or "contain" in scoped, (
        f"a mobile-scoped {TRANSCRIPT} rule re-opens overscroll chaining exactly "
        f"where the issue is about ({band}); found {scoped!r}"
    )


def test_the_measured_harness_is_a_registered_gate(css: str) -> None:
    """The Chromium half exists, is gated, and is invoked by name.

    The declarations above are read out of a *file*, which proves the intent. The
    property that matters on a phone is a resolved computed value in a real
    cascade, and that is what ``measure-mobile-chrome-1913.mjs`` reads — at 1.0x
    AND 1.5x text, because 1.5x is a mainstream Android accessibility setting
    and nothing upstream will ever run it.

    Asserted against the registry through Node, because a registration parked in
    a comment parses to nothing: ``rail-search-inset-1919`` sat in a JSDoc for
    hours while the test checking for its name passed. An import is not a
    substring, so an entry inside a comment cannot be an element of it.
    """
    sys.path.insert(0, str(REPO))
    from tests.helpers.measure_registry import load_registry

    registry = load_registry()
    registered = {entry["script"] for entry in registry["gates"]}
    assert "measure-mobile-chrome-1913.mjs" in registered, (
        "measure-mobile-chrome-1913.mjs is not in measureGates.mjs GATES, so "
        f"npm run measure:ci never runs it; gated now: {sorted(registered)}"
    )
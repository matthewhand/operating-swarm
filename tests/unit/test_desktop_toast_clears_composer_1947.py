"""#1947 — the desktop toast must not sit on the composer's send button.

The stylesheet half of
``webui/frontend/src/components/DaisyUI/__tests__/ToastComposerOverlap1947.test.tsx``
(DOM) and ``webui/frontend/scripts/measure-toast-composer-1947.mjs`` (real
renderer). This file exists because **jsdom never applies** ``index.css``: it has no
layout engine, no cascade over ``@media`` blocks, and no Tailwind layer, so a vitest
run cannot see a rule at all, let alone whether it wins one. Every read below goes
through :mod:`helpers.css_rules` rather than a substring needle, because
``index.css`` is ~7,100 lines and declares ``bottom``, ``max-height`` and
``min-width`` in dozens of unrelated rules.

What was wrong
--------------
The mobile tier was fixed for this. Desktop was not, and the harness that measured
it **printed** the overlap and exited 0 — a gate that reports a violation and then
passes is worse than no gate, because the green run is what everyone downstream
trusts. Measured at 1440x900 on the built stylesheet, with the dock 89px tall:

===================  ==========================================================
alert                ``y 774…884`` (``bottom-4``, i.e. 1rem off the viewport)
dock                 ``y 811…900``
overlap with the dock 28032px²
overlap with SEND    1296px²
hit tests on send    45 of 45 landed on the toast, none on the button
``page.click``       timed out; the sent counter went 0 → 0
===================  ==========================================================

So the failure was not merely that a toast covered a button. It was that the error
condition — the toast reads "Chat websocket unreachable" — removed the operator's
ability to send anything, which is the control the outage has to be recovered from.

What the fix is, and what this file pins
----------------------------------------
The bottom-anchored stack's vertical offset is bound to ``
--os-chat-dock-clearance`` — a MEASUREMENT of the dock's top edge against the
viewport bottom, published at runtime by ``publishDockClearance`` in
``lib/composerInset.ts`` and observed with a ``ResizeObserver``.

Measured, not assumed, and that distinction is the whole fix: the composer is not a
fixed height. It grows with attachments, with the send/stop swap, and with the text
scale, so any constant offset is a lie that holds until the operator attaches a
file. That is why the assertions below are about the *shape* of the declaration —
does it consult the measurement, is the fallback safe, is the ceiling against the
chrome — rather than about a pixel count, which would only ever pin one composer.

The last test pins the cross-language contract: the variable's NAME lives in a TS
module and is USED in the stylesheet, and nothing else in the tree would notice the
two drifting apart.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from helpers.css_rules import (
    at_rule_blocks,
    declaration,
    declarations,
    innermost_block,
    read_css,
    rule_blocks,
    rule_bodies,
    width_range,
)
from helpers.ts_source import exported_string

REPO = Path(__file__).resolve().parents[2]
SPA_CSS = REPO / "webui/frontend/src/index.css"
COMPOSER_INSET_TS = REPO / "webui/frontend/src/lib/composerInset.ts"

#: The desktop rule. Named once here for the same reason it is named once in the
#: vitest half: three spellings of one selector is three things that can drift.
BOTTOM_ANCHOR = ".os-toast-stack[data-toast-anchor^='bottom']"

#: The runtime-measured band, published by `publishDockClearance`.
CLEARANCE_VAR = "--os-chat-dock-clearance"

#: The mobile tier's own ceiling. The desktop rule must be its exact complement, or a
#: phone reads a desktop ceiling — see
#: `test_the_desktop_band_is_the_exact_complement_of_the_phone_band`.
MOBILE_CEILING_PX = 767


@pytest.fixture(scope="module")
def css() -> str:
    return read_css(SPA_CSS)


def desktop_anchor(css: str) -> tuple[dict[str, str], str]:
    """``(declarations, enclosing @media prelude)`` for the desktop bottom anchor.

    Returns empty rather than asserting, so a MISSING rule surfaces as an ordinary
    failure in each test that asks for it. Raising here instead would report six
    ERRORs and one FAILED, and a reader scanning a CI log for ``FAILED`` — which is
    how a red gate gets skimmed — would see one failure and miss the six.
    """
    blocks = rule_blocks(css, BOTTOM_ANCHOR)
    if not blocks:
        return {}, ""
    band = innermost_block(at_rule_blocks(css, "@media"), blocks[0].start)
    return declarations(blocks[0].body), band.prelude if band is not None else ""


def require_rule(decls: dict[str, str], prelude: str) -> None:
    """Fail with the reason the rule is unusable, not with a ``KeyError``."""
    assert decls, (
        f"index.css declares no {BOTTOM_ANCHOR}, so a bottom-anchored toast is still "
        "positioned from a constant and sits on the composer"
    )
    assert prelude, (
        f"{BOTTOM_ANCHOR} is not inside an @media block, so it also applies to phones"
    )


class TestTheDesktopBottomAnchorIsMeasured:
    """The vertical offset must come from the dock, not from a number."""

    def test_the_bottom_offset_consults_the_measured_dock_band(
        self, css: str
    ) -> None:
        decls, prelude = desktop_anchor(css)
        require_rule(decls, prelude)
        bottom = decls.get("bottom", "")
        assert bottom, f"the desktop bottom anchor declares no `bottom`, so it keeps `bottom-4`"
        assert CLEARANCE_VAR in bottom, (
            f"the desktop bottom anchor is `{bottom}`, which does not consult the "
            "dock's measured band — the composer is not a fixed height, so a constant "
            "offset puts the toast back on the send button as soon as a file is attached"
        )

    def test_the_bottom_offset_is_not_a_constant(
        self, css: str
    ) -> None:
        """The defect restated as a rule, so it cannot be reintroduced quietly."""
        decls, prelude = desktop_anchor(css)
        require_rule(decls, prelude)
        bottom = decls.get("bottom", "").strip()
        bare_length = re.fullmatch(r"[\d.]+(px|rem)", bottom) if bottom else None
        assert bare_length is None, (
            f"the desktop bottom anchor is the constant `{bottom}`. This is the "
            "measured defect: at 1440px it put a 110px alert 73px into the composer"
        )

    def test_the_bottom_offset_falls_back_to_the_old_gutter(
        self, css: str
    ) -> None:
        """A page with no composer has no band to clear, and must keep 1rem."""
        decls, prelude = desktop_anchor(css)
        require_rule(decls, prelude)
        bottom = decls.get("bottom", "")
        assert f"{CLEARANCE_VAR}, 0px" in bottom.replace("  ", " "), (
            f"`bottom: {bottom}` has no `0px` fallback. Without one the declaration is "
            "invalid at computed-value time on a page that has published nothing, and "
            "`bottom` computes to `auto`"
        )


class TestTheColumnCannotReachTheOtherEnd:
    """Clearing the composer must not push the toast onto the header instead."""

    def test_the_column_is_bounded_against_the_sticky_header(
        self, css: str
    ) -> None:
        decls, prelude = desktop_anchor(css)
        require_rule(decls, prelude)
        max_height = decls.get("max-height", "")
        assert max_height, (
            "the desktop bottom anchor has no `max-height`. The stack grows UPWARD from "
            "this `bottom`, so enough queued toasts walk up the screen and cover the "
            "sticky header — the same rule broken through the other edge"
        )
        assert CLEARANCE_VAR in max_height, (
            f"`max-height: {max_height}` does not account for the dock's band, so the "
            "ceiling is computed for a screen the composer is not drawn on"
        )
        assert "--os-top-chrome-h" in max_height, (
            f"`max-height: {max_height}` is not bounded against the sticky header"
        )

    def test_the_column_scrolls_rather_than_overflowing_its_ceiling(
        self, css: str
    ) -> None:
        decls, prelude = desktop_anchor(css)
        require_rule(decls, prelude)
        assert decls.get("overflow-y") == "auto", (
            f"`overflow-y: {decls.get('overflow-y')}` — a `max-height` with no clipping "
            "lets the toast column paint straight past its own ceiling"
        )


class TestThePhoneTierIsUntouched:
    """The desktop fix must not reach a 320px viewport."""

    def test_the_desktop_rule_is_excluded_from_the_phone_tier(
        self, css: str
    ) -> None:
        decls, prelude = desktop_anchor(css)
        require_rule(decls, prelude)
        bounds = width_range(prelude)
        assert bounds.get("min") == 768, (
            f"the desktop rule is gated on `{prelude}`, which has no 768px floor, so it "
            "applies to phones"
        )
        assert "max" not in bounds, (
            f"the desktop rule is gated on `{prelude}`, which also declares a ceiling, so "
            "it stops applying on wide desktops"
        )

    def test_the_desktop_band_is_the_exact_complement_of_the_phone_band(self, css: str) -> None:
        """Specificity, not source order, is why this matters.

        ``BOTTOM_ANCHOR`` carries (0,2,0) — a class plus an attribute selector — while
        the mobile tier's own ``.os-toast-stack`` rule carries (0,1,0). Left
        unscoped, the desktop rule would win *inside* ``max-width: 767px`` on
        specificity and hand a phone the desktop ``max-height``, re-introducing on the
        mobile tier the very ceiling the tier below owns. The two bands must not
        overlap by one pixel, and must not leave a gap either.
        """
        desktop_floor = width_range(
            innermost_block(at_rule_blocks(css, "@media"), rule_blocks(css, BOTTOM_ANCHOR)[0].start).prelude  # type: ignore[union-attr]
        )
        # The phone band is the one that actually contains `.os-toast-stack`, read out
        # of the sheet rather than trusted from a local copy — so re-tuning the tier's
        # bounds fails here instead of leaving this assertion comparing against a
        # stale number. Scanning every `@media` in a 7,100-line sheet for a
        # `max-width` finds a dozen unrelated bands and the first one is not this one.
        phone_ceiling = next(
            (
                width_range(band.prelude)["max"]
                for block in rule_blocks(css, ".os-toast-stack")
                for band in [innermost_block(at_rule_blocks(css, "@media"), block.start)]
                if band is not None and "max-width" in band.prelude
            ),
            None,
        )
        assert phone_ceiling == MOBILE_CEILING_PX, (
            f"the toast column's phone band no longer ends at {MOBILE_CEILING_PX}px (it "
            f"reads {phone_ceiling}); the desktop band's floor has to be re-derived "
            "from it"
        )
        assert desktop_floor["min"] == phone_ceiling + 1, (
            f"the desktop band starts at {desktop_floor['min']}px but the phone band ends "
            f"at {phone_ceiling}px: they overlap (a phone would read the desktop rule on "
            "specificity), or leave a gap the desktop anchor is unplaced in"
        )


class TestTheClearanceIsNotAStylesheetConstant:
    def test_the_sheet_declares_no_value_for_the_clearance(self, css: str) -> None:
        """A ``:root`` default would be the tempting wrong fix.

        Publishing a fallback token in the sheet is what "just add a variable" looks
        like, and it would make the anchor a constant again while every test still
        passed — the value would simply be a nicer-looking lie.
        """
        for body in rule_bodies(css, ":root"):
            assert CLEARANCE_VAR not in declarations(body), (
                f"index.css declares {CLEARANCE_VAR} in :root, so the desktop anchor is a "
                "constant and not a measurement of the composer"
            )

    def test_the_clearance_variable_name_matches_the_module_that_writes_it(
        self, css: str
    ) -> None:
        """The cross-language contract, which nothing else in the tree can see.

        The variable's NAME is a TS constant and its USE is in a stylesheet. Rename
        one and not the other and the result is a valid stylesheet that reads a
        variable nobody publishes — the desktop toast returns to its 1rem gutter, over
        the composer, with the DOM suite green because the rule still parses.
        """
        declared = exported_string(COMPOSER_INSET_TS, "DOCK_CLEARANCE_VAR")
        assert declared, (
            f"{COMPOSER_INSET_TS.name} exports no DOCK_CLEARANCE_VAR string literal, so "
            "the property the desktop anchor reads has no writer"
        )
        assert declared == CLEARANCE_VAR, (
            f"the module publishes `{declared}` but index.css reads `{CLEARANCE_VAR}` — "
            "the two have drifted apart"
        )
        assert CLEARANCE_VAR in css, (
            f"index.css never reads `{CLEARANCE_VAR}`, so publishing it measures nothing"
        )
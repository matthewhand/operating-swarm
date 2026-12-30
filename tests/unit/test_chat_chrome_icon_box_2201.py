"""The chat-header icon box must be self-sufficient — by fill OR by blur.

The defect this closes
----------------------
``measure:ci`` was 28/29 with exactly one red gate, ``chat-chrome``, and the gate
was wrong. ``#2201`` (``472539bb5``, the Agy chrome owner) replaced the top-right
icon box's translucent tint plus ``backdrop-filter`` with an OPAQUE fill on the
theme background, and migrated ``measure-navbar-edge-tint.mjs`` to match — where
a filter on that same box is now itself reported as a defect. ``chat-chrome`` was
not in that commit's file list, so its assertion kept requiring the mechanism
``#2201`` had removed:

    if (!idle.toolsBackdrop || idle.toolsBackdrop === 'none') fail(...)

Two harnesses in one ``GATES`` list, opposite verdicts about one element. The
build was correct and the gate was red, on every case, at every width, in both
themes.

Why these assertions and not just the migration
-----------------------------------------------
The obvious fix — delete the line, or invert it to demand the fill — is how a gate
stops guarding anything. The requirement underneath was always real: the glyphs
must never be composited over bare transcript scrolling under them. So the rule is
now stated without the technique, in the two forms that can achieve it (opaque, or
translucent-and-blurred), and this file pins all of:

* both ACCEPTED forms, so migrating the assertion did not quietly narrow it onto
  today's mechanism — the pre-``#2201`` shape must still pass, or "fixed" means
  "retargeted";
* every REJECTED form, including the two costumes (a 1% fill, a 1% fill *with* a
  blur) that a naive ``alpha > 0`` check waves through;
* the fail-closed path, because a gate that reports PASS because it could not
  measure is the exact failure mode this tree's measured-layout doctrine exists to
  eliminate;
* that both thresholds are real decisions — tested on both sides — rather than
  constants nothing ever exercises.

The percentage-alpha parser bug these found
-------------------------------------------
``measure-navbar-edge-tint.mjs``'s parser matched ``%`` OUTSIDE its capture
group, so ``slash[1]`` was always bare digits, ``includes('%')`` was always false,
and ``rgb(0 0 0 / 78%)`` parsed as alpha **78** — which any ``>= 0.95`` test then
reads as fully opaque. A 78%-transparent box reported as hiding everything behind
it, silently, in the one assertion built on the number. The parser is now
``scripts/measuredColour.mjs`` with the capture fixed, and the two cases below
(``78%`` accepted-with-blur, ``78%`` rejected-without) are the regression.

Why a pytest and not a vitest
-----------------------------
``iconBoxSelfSufficiency`` lives in ``webui/frontend/scripts/`` — outside the
vitest ``include`` glob (``src/**/*.{test,spec}.{ts,tsx}``), the same wall
``test_measure_gate_registry.py`` documents. It is also, deliberately, in a module
of its own: importing it from ``measure-chat-chrome.mjs`` would run that harness's
whole Chromium pass, so a test reaching for one exported function would measure
real layout as a side effect of collecting assertions. So it is driven through Node
against the shipped export, per ``helpers.node_module``.

Not asserted here
-----------------
Any geometry. Whether the box is actually opaque on a real page is
``measure-chat-chrome``'s job, in a real engine; this file only decides whether a
pair of read values is acceptable, which is the part with no numbers behind it.
"""

from __future__ import annotations

import pytest

from tests.helpers.node_module import NODE, call_module

RULE = "chatChromeIconBox.mjs"
PARSER = "measuredColour.mjs"

needs_node = pytest.mark.skipif(NODE is None, reason=f"node is required to import {RULE}")


def _verdict(background: str | None, backdrop: str | None) -> dict:
    """Ask the shipped rule about one measured pair, as JSON."""
    payload = call_module(
        "target.iconBoxSelfSufficiency("
        "{ background: %s }, %s)"
        % (
            "null" if background is None else repr(background),
            "undefined" if backdrop is None else repr(backdrop),
        ),
        module=RULE,
    )
    assert set(payload) == {"ok", "detail"}, f"unexpected verdict shape: {payload}"
    return payload


@needs_node
class TestBothAcceptedForms:
    """Widening the mechanism must not have narrowed the rule to one mechanism."""

    def test_the_shipped_opaque_fill_is_accepted(self):
        """``#2201``'s actual design: opaque on the theme background, no filter."""
        verdict = _verdict("rgb(22, 22, 22)", "none")
        assert verdict["ok"] is True, f"the shipped navbar was rejected: {verdict['detail']}"
        assert "opaque" in verdict["detail"]

    def test_the_opaque_fill_is_accepted_in_the_light_scheme_too(self):
        """One assertion for both themes, or the light navbar is ungated."""
        verdict = _verdict("rgb(255, 255, 255)", "none")
        assert verdict["ok"] is True, f"the light-scheme navbar was rejected: {verdict['detail']}"

    def test_the_pre_2201_translucent_plus_blur_shape_is_still_accepted(self):
        """The falsifier for "fixed" meaning "retargeted".

        ``#2121`` shipped a translucent box with a blur, and it was correct. If the
        migrated rule rejected it, the gate would have been narrowed onto whatever
        happens to ship today rather than on the requirement — and the next design
        change would put it straight back to red.
        """
        verdict = _verdict("rgba(0, 0, 0, 0.78)", "blur(8px)")
        assert verdict["ok"] is True, f"the pre-#2201 design was rejected: {verdict['detail']}"

    def test_a_percentage_alpha_plus_blur_is_accepted(self):
        """``rgb(0 0 0 / 78%)`` — the form the parser used to read as alpha 78."""
        verdict = _verdict("rgb(0 0 0 / 78%)", "blur(8px)")
        assert verdict["ok"] is True, f"a percentage-alpha fill was rejected: {verdict['detail']}"


@needs_node
class TestTheDefectIsStillCaught:
    """A migrated assertion that cannot fail guards nothing."""

    def test_an_empty_unfiltered_box_is_rejected(self):
        """The reported defect, and what the old line was reaching for."""
        verdict = _verdict("rgba(0, 0, 0, 0)", "none")
        assert verdict["ok"] is False, f"an empty icon box passed: {verdict['detail']}"

    def test_the_computed_value_for_no_background_is_rejected(self):
        """``transparent`` is what Chromium answers for a box with no fill."""
        verdict = _verdict("transparent", "none")
        assert verdict["ok"] is False, f"a box with no fill passed: {verdict['detail']}"

    def test_a_one_percent_fill_is_a_costume_not_a_fill(self):
        """1% alpha hides nothing; it darkens the transcript by one percent."""
        verdict = _verdict("rgb(0 0 0 / 0.01)", "none")
        assert verdict["ok"] is False, f"a 1% fill passed as a fill: {verdict['detail']}"

    def test_a_one_percent_fill_with_a_blur_is_still_a_costume(self):
        """The permissive branch's own hole, found by driving this file's cases.

        The first draft checked ``blurred && alpha > 0``, which accepts exactly
        this. The assertion looked reasonable, the intent was not honoured, and
        only asking the question produced the failure.
        """
        verdict = _verdict("rgb(0 0 0 / 0.01)", "blur(8px)")
        assert verdict["ok"] is False, f"a 1% fill with a blur passed: {verdict['detail']}"

    def test_a_half_transparent_unfiltered_box_is_rejected(self):
        """50% lets the transcript through, which is the defect at a larger dose."""
        verdict = _verdict("rgb(0 0 0 / 0.5)", "none")
        assert verdict["ok"] is False, f"a 50% unfiltered fill passed: {verdict['detail']}"

    def test_a_percentage_alpha_must_never_be_read_as_opaque(self):
        """The parser regression, stated as the number it corrupts.

        Before the fix this returned ``ok: true`` with a detail of
        ``opaque (alpha 78)`` — a 78%-transparent box reported as hiding
        everything behind it, which is the assertion's whole subject inverted.
        """
        verdict = _verdict("rgb(0 0 0 / 78%)", "none")
        assert verdict["ok"] is False, f"78% alpha read as opaque: {verdict['detail']}"
        # The reported ALPHA is the corrupted number, and it appears as the first
        # token of the detail. Reading it out of the background string instead
        # would pass while `alpha 78` was still being reported, since that string
        # contains "78" either way — which is why the check is anchored to the
        # detail's own prefix.
        reported = verdict["detail"].removeprefix("alpha ")
        assert reported.startswith("0.78"), (
            f"the detail reports alpha {reported!r}, not 0.78 — the percentage is still unscaled"
        )


@needs_node
class TestItFailsClosed:
    """A gate that cannot measure must not report PASS."""

    def test_an_unreadable_colour_is_rejected(self):
        """An unresolved token is not "no background"; it is an unanswered question."""
        verdict = _verdict("var(--color-base-100)", "none")
        assert verdict["ok"] is False, f"an unresolved colour passed: {verdict['detail']}"
        assert "could not read" in verdict["detail"]

    def test_a_missing_fill_object_is_rejected(self):
        """The probe found no icon box at all — that is not a pass either."""
        verdict = _verdict(None, "none")
        assert verdict["ok"] is False, f"a missing fill passed: {verdict['detail']}"

    def test_an_empty_filter_string_is_not_a_filter(self):
        """``''`` is falsy-but-present; reading it as a filter would be a guess."""
        verdict = _verdict("", "")
        assert verdict["ok"] is False, f"an empty filter string passed: {verdict['detail']}"

    def test_every_rejection_names_the_measured_values(self):
        """A failure has to say what was read, or it cannot be acted on."""
        detail = _verdict("rgba(0, 0, 0, 0)", "none")["detail"]
        assert "rgba(0, 0, 0, 0)" in detail, f"the failure omits the colour it measured: {detail}"


@needs_node
class TestTheThresholdsAreDecisions:
    """A threshold nothing tests either side of is a comment with a number in it."""

    def test_the_opaque_threshold_admits_just_above_and_refuses_just_below(self):
        under = _verdict("rgb(0 0 0 / 94.9%)", "none")
        over = _verdict("rgb(0 0 0 / 95.1%)", "none")
        assert under["ok"] is False, f"94.9% passed the opaque threshold: {under['detail']}"
        assert over["ok"] is True, f"95.1% failed the opaque threshold: {over['detail']}"

    def test_the_blurred_threshold_admits_at_the_line_and_refuses_just_under(self):
        at_floor = _verdict("rgb(0 0 0 / 30%)", "blur(8px)")
        under = _verdict("rgb(0 0 0 / 29%)", "blur(8px)")
        assert at_floor["ok"] is True, f"a fill exactly at the blurred floor was refused: {at_floor['detail']}"
        assert under["ok"] is False, f"29% with a blur passed the blurred floor: {under['detail']}"

    def test_the_blurred_floor_sits_strictly_below_the_opaque_threshold(self):
        """Otherwise one of the two branches is unreachable, silently."""
        thresholds = call_module(
            "({ opaque: target.OPAQUE_EPSILON, blurred: target.MIN_BLURRED_ALPHA })",
            module=RULE,
        )
        assert 0 < thresholds["blurred"] < thresholds["opaque"] < 1, (
            f"the thresholds do not form two live bands: {thresholds}"
        )

    def test_the_blurred_floor_is_far_below_the_design_that_used_it(self):
        """``#2121``'s box was 78%: migrating must not have narrowed to 30%."""
        thresholds = call_module("target.MIN_BLURRED_ALPHA", module=RULE)
        assert thresholds < 0.5, (
            f"the blurred floor is {thresholds}, high enough to reject a real translucent design"
        )


@needs_node
class TestTheSharedParser:
    """``measuredColour.mjs`` is now one owner for the number every such gate turns on."""

    @pytest.mark.parametrize(
        ("value", "expected"),
        [
            ("rgb(22, 22, 22)", 1.0),
            ("rgba(0, 0, 0, 0.78)", 0.78),
            ("rgb(0 0 0 / 78%)", 0.78),
            ("color(srgb 0 0 0 / 0.5)", 0.5),
            ("transparent", 0.0),
            ("#161616", 1.0),
        ],
    )
    def test_every_shape_chromium_reports(self, value: str, expected: float):
        got = call_module("target.colourAlpha(%r)" % value, module=PARSER)
        assert got is not None and abs(got - expected) < 1e-9, f"{value} parsed to {got}, not {expected}"

    def test_an_unrecognised_string_parses_to_null_rather_than_to_opaque(self):
        """``None`` is what makes the caller fail closed; ``1`` would make it pass."""
        assert call_module("target.parseColour('var(--x)')", module=PARSER) is None

    def test_a_percentage_alpha_below_the_floor_is_not_accepted_with_a_blur(self):
        """The parser fix and the rule, together — the case that was silently wrong."""
        assert _verdict("rgb(0 0 0 / 5%)", "blur(8px)")["ok"] is False

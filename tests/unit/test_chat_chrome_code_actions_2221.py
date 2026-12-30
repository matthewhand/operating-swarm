"""#2221's built-browser acceptance for the fenced code block's action pair — the
parts of it that have no geometry behind them.

What this file is, and what it is not
-------------------------------------
It is **not** a claim that the code block's controls are opaque. That is measured,
in a real engine, by ``measure-chat-chrome.mjs`` against a built asset — the run
that #2221's own "Not claimed" section said was missing. This file pins the two
pieces of that harness which are otherwise only reachable by launching Chromium,
and which are therefore the pieces most able to rot into a gate that reads as
covering something and does not:

1. **the case list** (``scripts/chatChromeCases.mjs``) — which element, at which
   widths, in which colour schemes. "Both schemes are covered" is the entire
   coverage claim of a per-scheme measurement, and while the list was a literal
   inside the harness it could only be believed: ``measure-chat-chrome.mjs`` runs
   its whole Chromium pass at import time, so nothing could import its constants
   without measuring layout as a side effect of collecting assertions. Same wall,
   same fix as ``chatChromeIconBox.mjs``.

2. **the compositor** (``compositeOverStack`` in ``scripts/measuredColour.mjs``) —
   the arithmetic that turns a nearest-first paint stack into the one colour a
   label is actually read against. It is the number the contrast assertion turns
   on, and a plausible wrong answer here is indistinguishable from a real design
   failure: read ``color(srgb 0.956863 …)`` as three 0..255 channels and a light
   scheme composites to black and reports as a total contrast failure.

The three compositor cases below are the ones that have already bitten, in this
harness and in its sibling, and they are the reason the function fails closed
instead of guessing.

Why pytest and not vitest
-------------------------
Both live in ``webui/frontend/scripts/`` — outside the vitest ``include`` glob
(``src/**/*.{test,spec}.{ts,tsx}``), the same wall ``test_measure_gate_registry.py``
and ``test_chat_chrome_icon_box_2201.py`` document. Driven through Node against the
shipped exports, per ``helpers.node_module``.

Measured alongside these, not here
---------------------------------
Real Chromium, both schemes, a code block rendered by ``ChatMessageBubble``:
``npm run measure:chat-chrome``. The receipt pins the built stylesheet's sha256,
and the falsifier mutates THOSE BYTES and re-serves them un-rebuilt.
"""

from __future__ import annotations

import pytest

from tests.helpers.node_module import NODE, call_module

CASES_MODULE = "chatChromeCases.mjs"
COLOUR_MODULE = "measuredColour.mjs"

needs_node = pytest.mark.skipif(
    NODE is None, reason=f"node is required to import {CASES_MODULE}/{COLOUR_MODULE}"
)


def _cases() -> list:
    return call_module("target.CASES", module=CASES_MODULE)


def _known_surfaces() -> list:
    return call_module("target.KNOWN_SURFACES", module=CASES_MODULE)


def _composite(stack: list):
    """Composite a paint stack through the shipped function.

    Returns the ``[r, g, b]`` triple, or ``None`` when a layer cannot be read.
    """
    return call_module(
        "target.compositeOverStack(%s)" % json_list(stack),
        module=COLOUR_MODULE,
    )


def json_list(values) -> str:
    import json

    return json.dumps(values)


@needs_node
class TestTheCaseListCoversBothSchemes:
    """A per-scheme measurement that runs one scheme measures one scheme."""

    def test_folder_bound_and_unset_states_cover_desktop_and_phone(self):
        cases = [case for case in _cases() if "pill" in case["surfaces"]]
        bound = {case["width"] for case in cases if "folder=bound" in case["query"]}
        unset = {case["width"] for case in cases if "folder=bound" not in case["query"]}
        assert bound == {375, 1400}
        assert unset == {375, 1400}

    def test_the_code_actions_pair_is_measured_in_both_colour_schemes(self):
        """The fill is ``var(--color-base-100)``, a PER-SCHEME token.

        Measured values, so one scheme is not a smaller version of the other: dark
        ``rgb(22, 22, 22)`` against ``rgb(230, 230, 230)`` at 14.50:1, light
        ``rgb(244, 244, 245)`` against ``rgb(26, 26, 26)`` at 15.83:1.
        """
        schemes = sorted(c.get("theme") for c in _cases() if "code-actions" in c["surfaces"])
        assert schemes == ["dark", "light"], f"the code pair is not measured in both schemes: {schemes}"

    def test_each_colour_scheme_is_its_own_case(self):
        """Not a loop over a scheme list.

        A loop reports failures as an index into an array, so the receipt that has
        to name the scheme is the one place the scheme is not written down.
        """
        code = [c for c in _cases() if "code-actions" in c["surfaces"]]
        assert len({c["label"] for c in code}) == len(code), "two cases share one label"
        for c in code:
            assert c.get("theme") in ("dark", "light"), f"{c['label']} names no scheme"

    def test_every_case_declares_a_surface_the_gate_knows(self):
        """Otherwise a typo skips that case's assertions and reports PASS.

        The harness checks this too, and fails the run on an unknown name. This is
        the same rule one layer down, where a case can be added without the harness
        being run at all.
        """
        known = set(_known_surfaces())
        for c in _cases():
            unknown = [s for s in c["surfaces"] if s not in known]
            assert not unknown, f"{c['label']} names no such surface: {unknown}"
            assert c["surfaces"], f"{c['label']} declares no surface, so it asserts nothing"

    def test_the_pill_cases_are_still_measured(self):
        """The #1719/#1724 cases, not replaced by the new ones.

        A gate that gains a surface by dropping another has traded coverage, and
        the surface scoping is exactly where that trade would hide.
        """
        cases = [c for c in _cases() if "pill" in c["surfaces"]]
        assert len(cases) == 5
        unset = [(c["query"], c["width"]) for c in cases if "folder=bound" not in c["query"]]
        assert sorted(unset) == [("role=none", 375), ("role=none", 1400), ("role=on", 1400)]


@needs_node
class TestTheCompositor:
    """The number a contrast assertion turns on, on both sides of its branches."""

    def test_an_opaque_fill_is_its_own_composite(self):
        """What ships today: the walk stops on the first opaque layer.

        This is the falsifier for a compositor that keeps accumulating. Everything
        behind an opaque fill is irrelevant, and folding it in anyway would report
        a colour no operator ever saw.
        """
        got = _composite(["rgb(22, 22, 22)", "rgb(255, 255, 255)", "rgb(0, 0, 0)"])
        assert got == [22, 22, 22], f"an opaque fill was composited with what is behind it: {got}"

    def test_a_translucent_fill_composites_onto_what_is_behind_it(self):
        """The #2221 falsifier arm, as arithmetic.

        ``rgb(0 0 0 / 0.8)`` over ``rgb(38, 38, 38)`` is ``rgb(8, 8, 8)`` —
        0*0.8 + 38*0.2 = 7.6, rounded. The first draft of the compositor carried
        only a colour triple and folded each layer onto it as though it were
        opaque, so this returned ``[38, 38, 38]``: the backdrop, unchanged, which
        is the one answer a translucent box can never have. Alpha has to
        accumulate.
        """
        got = _composite(["rgb(0 0 0 / 0.8)", "rgb(38, 38, 38)"])
        assert got == [8, 8, 8], f"a translucent fill did not land on its backdrop: {got}"

    def test_a_half_translucent_fill_averages_two_opaque_layers(self):
        """A second non-opaque layer, so the accumulation is walked twice."""
        got = _composite(["rgb(0 0 0 / 0.5)", "rgb(255, 255, 255)", "rgb(0, 0, 0)"])
        # 0.5 black over 0.5 white is 127.5, and the white layer is already opaque.
        assert got == [128, 128, 128], f"two translucent layers did not accumulate: {got}"

    def test_a_stack_that_never_opaques_lands_on_the_white_canvas(self):
        """Not a colour of its own, so the platform supplies one.

        Chromium's canvas is white; a stack that stops short of alpha 1 has nothing
        else behind it, and refusing here would refuse every page whose root
        element paints nothing.
        """
        got = _composite(["rgb(0 0 0 / 0.5)"])
        assert got == [128, 128, 128], f"a see-through stack did not finish on the canvas: {got}"

    def test_an_unreadable_layer_refuses_rather_than_guessing(self):
        """Fail closed.

        ``parseColour`` returns ``null`` for a literal ``oklch(…)``/``color-mix(…)``
        string. A compositor that treated that as opaque would turn "this harness
        could not measure the fill" into PASS — a protection gate green on the
        exact regression it exists to catch.
        """
        assert _composite(["oklch(0.2 0.01 20)", "rgb(255, 255, 255)"]) is None
        assert _composite(["color-mix(in srgb, #161616 80%, transparent)"]) is None

    def test_an_empty_or_missing_stack_refuses(self):
        """Nothing painted is not the same answer as something white."""
        assert _composite([]) is None

    def test_the_walk_stops_at_the_first_opaque_layer_and_does_not_refuse_on_what_is_behind_it(self):
        """An unreadable layer FURTHER DOWN cannot veto a settled composite.

        The opposite of the case above, and the one that decides where the refusal
        belongs: once a layer is opaque, what is behind it cannot reach the label,
        so refusing here would report a failure on a fill that is measurably
        opaque.
        """
        got = _composite(["rgb(244, 244, 245)", "oklch(0.9 0.02 250)"])
        assert got == [244, 244, 245], f"a settled composite was refused by what is behind it: {got}"


@needs_node
class TestTextContrast:
    def test_translucent_dark_text_composites_channels_before_luminance(self):
        stack = ["rgba(0, 0, 0, 0)", "color(srgb 0.956863 0.956863 0.960784 / 0.96)",
                 "rgb(244, 244, 245)"]
        foreground = "color(srgb 0.101961 0.101961 0.101961 / 0.82)"
        result = call_module(
            "target.contrastTextOnStack(%s, %s)" % (json_list(stack), json_list(foreground)),
            module=COLOUR_MODULE,
        )
        # Independent reference: composite sRGB channels first, then WCAG
        # luminance. Text paint rounds to rgb(65,65,65) over (244,244,245).
        def lum(rgb):
            linear = [((c / 255 + .055) / 1.055) ** 2.4 if c / 255 > .04045
                      else c / 255 / 12.92 for c in rgb]
            return sum(v * w for v, w in zip(linear, (.2126, .7152, .0722)))
        expected = (lum((244, 244, 245)) + .05) / (lum((65, 65, 65)) + .05)
        assert result == pytest.approx(expected, abs=.01)
        assert result >= 4.5

    def test_unreadable_foreground_or_background_never_passes(self):
        for stack, foreground in [
            (["rgb(244, 244, 245)"], "not-a-colour"),
            (["rgb(244, 244, 245)"], None),
            (["unresolved-paint"], "rgb(0, 0, 0)"),
        ]:
            assert call_module(
                "target.contrastTextOnStack(%s, %s)" % (json_list(stack), json_list(foreground)),
                module=COLOUR_MODULE,
            ) is None

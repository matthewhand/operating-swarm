"""Navbar fade, opaque control surface and retained measured-edge vocabulary.

Why a pytest file at all
------------------------
jsdom never applies ``index.css``. A vitest file can parse the sheet (the
frontend half does, in
``webui/frontend/src/features/chat/__tests__/NavbarEdgeTint2004.test.tsx``) but
it is running in a DOM with no cascade, no layout and no compositor, so nothing
in it can see what the band actually paints. This half parses the real sheet
with ``helpers.css_rules`` and does the colour arithmetic that decides whether
the cluster is legible — arithmetic no DOM assertion can do, because the answer
depends on a compositing model jsdom does not have.

What exists already, so this file does not re-litigate it
---------------------------------------------------------
The opaque control box and vertical band fade supersede the older glass tint,
as recorded in A-105. The edge-wash vocabulary remains declared. Its measured
extent assertions remain here; the control contrast arithmetic now uses the
actual opaque theme token, in both schemes and over both extreme backdrops.

The requirement this file exists to hold
----------------------------------------
"The deepened region is bounded by the cluster's measured extent, not a
hardcoded gradient stop."

So the assertions are about MEANING, read out of parsed rules:

* the ramp's interior stop positions are the two measured cluster properties,
  read as parsed gradient stops rather than as a substring
* NO interior stop is a bare percentage — the "guessed at 82%" failure
* the properties the gradient names are the properties the TypeScript module
  actually publishes, so a one-sided rename collapses the ramp to nothing and
  goes red here instead of silently rendering no tint at all
* the deep end's contrast is computed against the WORST backdrop the transcript
  can put behind the bar, in BOTH schemes, rather than against a flat swatch

No class-name assertion appears anywhere in this file. #1982 is the precedent
for why: a test that only checks a class is present passes on a div with no
styles at all.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from helpers.css_rules import (
    at_rule_blocks,
    declaration,
    declaration_in,
    declarations,
    read_css,
    rule,
    rule_bodies,
    unconditional_rule,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
INDEX_CSS = REPO_ROOT / "webui" / "frontend" / "src" / "index.css"
EXTENT_TS = REPO_ROOT / "webui" / "frontend" / "src" / "lib" / "navbarClusterExtent.ts"

BAND = ".os-chat-header"
CONTROLS = ".os-chat-header__controls"
SUPPORTS_GUARD = (
    "@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))"
)

#: The WCAG 2.1 AA floor for text. Cluster controls are icon glyphs paired with
#: accessible names, but a glyph at 4.5:1 is the difference between a control and
#: a decoration over a moving transcript.
AA_FLOOR = 4.5

#: Properties whose presence on an element makes it a stacking context, so a
#: descendant's ``z-index`` stops competing with anything outside it. Mirrors
#: ``STACKING_CONTEXT_TRIGGERS`` in the frontend helper of the same name; the
#: band is allowed exactly one of them and this is the list that says so.
#:
#: The vendored prefix is deliberately absent: ``-webkit-backdrop-filter`` is the
#: SAME property, and listing both would count one blur twice and make the
#: assertion below unreadable.
STACKING_CONTEXT_TRIGGERS = (
    "backdrop-filter",
    "filter",
    "transform",
    "perspective",
    "contain",
    "container-type",
    "will-change",
    "mask",
    "mix-blend-mode",
    "opacity",
)


@pytest.fixture(scope="module")
def css() -> str:
    return read_css(INDEX_CSS)


# --------------------------------------------------------------------------- #
# Gradient parsing. A stop is <colour> <position?>; the colour can itself
# contain spaces (color-mix, a var() with a comma fallback), so the split is at
# the LAST top-level space and only when the tail reads as a position.
# --------------------------------------------------------------------------- #


def _split_top_level(inner: str) -> list[str]:
    parts: list[str] = []
    depth = 0
    current = ""
    for char in inner:
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
        if char == "," and depth == 0:
            parts.append(current.strip())
            current = ""
            continue
        current += char
    if current.strip():
        parts.append(current.strip())
    return parts


_POSITION = re.compile(r"^(0|[\d.]+(?:%|px|rem|em|ch|vh|vw)|(?:var|calc|min|max|clamp)\(.*)$")


def _parse_stop(part: str) -> tuple[str, str | None]:
    for index in range(len(part) - 1, -1, -1):
        if part[index] != " ":
            continue
        tail = part[index + 1 :].strip()
        if _POSITION.match(tail):
            return part[:index].strip(), tail
    return part.strip(), None


def gradient_stops(value: str) -> list[tuple[str, str | None]]:
    """``[(colour, position), ...]`` for a ``linear-gradient(...)`` value."""
    open_at = value.find("(")
    assert open_at != -1, f"{value!r} is not a gradient"
    parts = _split_top_level(value[open_at + 1 : value.rfind(")")])
    is_line = len(parts) > 1 and re.match(
        r"^(to\s|left\b|right\b|top\b|bottom\b|[\d.]+(?:deg|turn|rad|grad))", parts[0]
    )
    return [_parse_stop(part) for part in (parts[1:] if is_line else parts)]


def edge_wash(css: str) -> str:
    value = declaration(css, ":root", "--os-navbar-edge-wash")
    assert value, "--os-navbar-edge-wash is not declared in :root"
    return value


def merged(selector: str) -> dict[str, str]:
    """Every declaration the sheet makes for ``selector``, in source order.

    ``declaration()`` reads only the FIRST body for a selector, and a repeated
    selector does not mean a repeated set of properties: ``[data-theme="light"]``
    appears several times and the light scheme's glass mix is declared in a LATER
    one. Reading the first would answer "the light scheme has no glass mix" —
    indistinguishable from the light scheme having none, and the wrong answer.
    """
    out: dict[str, str] = {}
    for body in rule_bodies(read_css(INDEX_CSS), selector):
        out.update(declarations(body))
    return out


# --------------------------------------------------------------------------- #
# 1. The deepened region is bounded by the cluster's MEASURED extent.
# --------------------------------------------------------------------------- #


def test_the_wash_is_a_left_to_right_ramp_so_the_deep_end_is_the_cluster_edge(css: str) -> None:
    wash = edge_wash(css)
    assert wash.startswith("linear-gradient("), wash
    assert "to right" in wash, wash


def test_the_ramp_is_bounded_by_both_measured_cluster_edges(css: str) -> None:
    stops = gradient_stops(edge_wash(css))

    # Four stops: clear at the band's left edge, clear at the cluster's left
    # edge, deep at the cluster's right edge, deep to the band's right edge.
    # Fewer means the tint arrives or leaves abruptly; more means the bar
    # carries a band the issue did not ask for.
    assert len(stops) == 4, f"the ramp is {len(stops)} stops: {stops}"

    assert stops[0] == ("transparent", "0"), stops[0]

    # The two interior positions ARE the measurement. This is the acceptance
    # criterion stated as meaning rather than as a number: a retyped stop cannot
    # satisfy it, because it has to name the published property.
    assert stops[1][1] is not None and "var(--os-navbar-cluster-inset" in stops[1][1], stops[1]
    assert stops[2][1] is not None and "var(--os-navbar-cluster-end" in stops[2][1], stops[2]

    # The deepest colour is reached AT the cluster's right edge, so the whole
    # cluster sits at or past the deep value rather than only its last pixel.
    # Swapping these is the difference between reinforcing the cluster and
    # reinforcing the padding beyond it.
    assert stops[2][0] == "var(--os-navbar-edge-tint)", stops[2]
    assert stops[3] == ("var(--os-navbar-edge-tint)", "100%"), stops[3]


def test_no_interior_stop_is_a_hardcoded_percentage(css: str) -> None:
    """The issue's own failure mode: "a stop guessed at 82%".

    The cluster is not a fixed width — pickers mount per seat kind, the #1942
    declutter rearranged the row, labels follow the locale and the text scale — so
    a percentage cannot bound it, and a wrong bound still renders. That is what
    makes it silent.
    """
    interior = gradient_stops(edge_wash(css))[1:-1]
    assert interior, "the ramp has interior stops to police"
    for colour, position in interior:
        assert position, f"{colour} has no position, so it lands wherever the parser puts it"
        assert "var(--os-navbar-cluster-" in position, (
            f"{position!r} is a guessed stop; the cluster's width changes with its pickers, "
            "its labels and the text scale, so a percentage cannot bound it"
        )
        assert not re.fullmatch(r"[\d.]+%", position), position


def test_the_wash_names_exactly_the_properties_the_measurement_publishes(css: str) -> None:
    """The silent no-op, closed.

    A gradient naming a property nothing writes resolves that ``var()`` to its
    fallback, the ramp collapses to a point, and the band renders with no edge
    tint at all — no error anywhere. Comparing the two sets is what turns that
    into a red test.
    """
    named = set(re.findall(r"var\(\s*(--os-navbar-cluster-[a-z-]+)", edge_wash(css)))
    assert named, "the ramp names the measurement at all"

    source = EXTENT_TS.read_text(encoding="utf-8")
    exported = set(re.findall(r"export const (\w*_VAR)\s*=\s*'(--os-navbar-cluster-[a-z-]+)'", source))
    published = {value for _, value in exported}
    assert published, f"no cluster properties are exported from {EXTENT_TS.name}"
    assert named == published, (
        f"the gradient reads {sorted(named)} but the measurement publishes {sorted(published)}"
    )


def test_an_unmeasured_band_shows_no_edge_tint_rather_than_a_wrong_one(css: str) -> None:
    """Both measured properties default to ``100%``, collapsing the ramp.

    So a band that was never measured — no JS, or a cluster with nothing in it —
    falls back to the plain #1701 tint, which is the legible floor, instead of
    reinforcing an arbitrary strip.
    """
    wash = edge_wash(css)
    for name in ("--os-navbar-cluster-inset", "--os-navbar-cluster-end"):
        assert f"{name}, 100%)" in wash, f"{name} has no 100% fallback: {wash}"


# --------------------------------------------------------------------------- #
# 2. The wash layers on the glass tint rather than replacing it.
#
# The band fades to clear; the control box is opaque in both themes. These
# assertions preserve those separate paint owners without restoring old glass.
# --------------------------------------------------------------------------- #

TOOLS = ".os-chat-header__tools"


def tools_declarations(css: str) -> dict[str, str]:
    """The box's UNCONDITIONAL declarations.

    Not ``rule()``: this selector is also declared inside
    ``prefers-reduced-motion`` (which only cancels a transition) and inside the
    ``@supports not (backdrop-filter)`` fallback (which overwrites the tint it is
    a fallback for), so the first body answers "the box paints nothing" and a
    merged answer answers "the box is opaque". ``unconditional_rule`` asks the
    containment question instead.
    """
    return declarations(unconditional_rule(css, TOOLS))


def test_the_band_fades_to_clear_so_the_transcript_reads_through_it(css: str) -> None:
    band = declarations(rule(css, BAND))
    assert band.get("background") is None, band.get("background")
    assert band.get("background-color") is None, band.get("background-color")
    stops = gradient_stops(band.get("background-image", ""))
    assert stops[0] == ("var(--color-base-100)", "0%")
    assert stops[-1] == ("color-mix(in srgb, var(--color-base-100) 0%, transparent)", "100%")
    assert band.get("backdrop-filter") is None, band.get("backdrop-filter")
    assert band.get("-webkit-backdrop-filter") is None


def test_the_icon_cluster_is_opaque_without_backdrop_blur(css: str) -> None:
    tools = tools_declarations(css)
    assert tools, f"{TOOLS} declares no unconditional rule"
    assert tools["background"] == "var(--color-base-100)", tools.get("background")
    assert tools.get("backdrop-filter", "none") == "none"
    assert tools.get("-webkit-backdrop-filter", "none") == "none"
    assert float(tools.get("opacity", "1")) == 1


def test_the_opaque_cluster_needs_no_browser_dependent_fallback(css: str) -> None:
    assert not rule_bodies(css, SUPPORTS_GUARD)
    assert tools_declarations(css)["background"] == "var(--color-base-100)"
    assert declarations(rule(css, BAND)).get("background") is None


# --------------------------------------------------------------------------- #
# 3. No stacking regression. The band's descendants' ``z-index`` must keep
# competing with the transcript's rather than being trapped inside the band, and
# a stacking trigger on the band would trap every one of them identically.
# --------------------------------------------------------------------------- #


def test_the_band_creates_its_stacking_context_from_its_level_alone(css: str) -> None:
    band = declarations(rule(css, BAND))
    triggers = sorted(prop for prop in STACKING_CONTEXT_TRIGGERS if band.get(prop))
    assert triggers == [], (
        f"the band's stacking-context triggers are {triggers}; #1719/#1800 are this trap, "
        "and every trigger in the list reproduces it identically. The band paints no "
        "background, so nothing here needs a trigger any more"
    )
    assert band["position"] == "relative"
    assert band["z-index"] == "30"


def test_the_pill_is_still_a_peer_of_the_band_and_not_trapped_inside_it(css: str) -> None:
    """#1879's move: the badge is a sibling, so no descendant can be trapped."""
    layer = declarations(rule(css, ".os-chat-header__layer"))
    assert layer["position"] == "relative"
    assert "z-index" not in layer, "a level on the layer re-traps the pill (#1879)"


# --------------------------------------------------------------------------- #
# 4. Contrast, computed against the worst case behind the cluster.
# --------------------------------------------------------------------------- #


def _theme(name: str) -> dict[str, str]:
    """The daisyUI theme block named ``name``, merged across repeats."""
    merged: dict[str, str] = {}
    for block in at_rule_blocks(read_css(INDEX_CSS)):
        if "daisyui/theme" not in block.prelude:
            continue
        body_decls = declarations(block.body)
        if body_decls.get("name", "").strip('"') != name:
            continue
        merged.update(body_decls)
    assert merged, f"no daisyUI theme block named {name}"
    return merged


def _rgb(token: str) -> tuple[int, int, int]:
    match = re.fullmatch(r"#([0-9a-fA-F]{6})", token.strip())
    assert match, f"{token!r} is not a 6-digit hex token"
    value = int(match.group(1), 16)
    return (value >> 16) & 255, (value >> 8) & 255, value & 255


def _percent(value: str) -> float:
    match = re.fullmatch(r"([\d.]+)%", value.strip())
    assert match, f"{value!r} is not a percentage"
    return float(match.group(1)) / 100.0


def _linear(channel: float) -> float:
    ratio = channel / 255.0
    return ratio / 12.92 if ratio <= 0.04045 else ((ratio + 0.055) / 1.055) ** 2.4


def relative_luminance(rgb: tuple[int, int, int]) -> float:
    red, green, blue = (_linear(channel) for channel in rgb)
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue


def contrast_ratio(first: tuple[int, int, int], second: tuple[int, int, int]) -> float:
    high, low = sorted((relative_luminance(first), relative_luminance(second)), reverse=True)
    return (high + 0.05) / (low + 0.05)


def composite_over(
    top: tuple[int, int, int], alpha: float, backdrop: tuple[int, int, int]
) -> tuple[int, int, int]:
    """``color-mix``/alpha compositing, in the non-linear sRGB the browser uses."""
    bounded = max(0.0, min(1.0, alpha))
    return tuple(
        int(round(bounded * top[index] + (1 - bounded) * backdrop[index])) for index in range(3)
    )


def edge_tint_alpha(css: str) -> float:
    tint = declaration(css, ":root", "--os-navbar-edge-tint") or ""
    assert tint.startswith("color-mix("), tint
    assert "var(--color-base-100)" in tint, tint
    assert "transparent" in tint, tint
    match = re.search(r"var\(--color-base-100\)\s+([\d.]+%)", tint)
    assert match, f"no mix percentage in {tint!r}"
    return _percent(match.group(1))


#: The worst backdrop the transcript can put behind the navbar, per scheme.
#:
#: The band's controls paint ``--color-base-content``, which is the BRIGHTEST
#: thing in a dark transcript and the DARKEST thing in a light one — so in both
#: schemes the worst case is base-content, not the page background. The absolute
#: channel extremes are here too, because a pasted image can be pure white or
#: pure black and no amount of theme discipline stops that.
#:
#: `--color-base-100` on its own is deliberately NOT the worst case, which is the
#: mistake a flat-swatch assertion makes: it composites to a surface that looks
#: fine in isolation and loses the cluster the moment real text passes under it.
WORST_BACKDROPS: dict[str, tuple[str, ...]] = {
    "dark": ("base-content", "#ffffff"),
    "light": ("base-content", "#000000"),
}


@pytest.mark.parametrize("theme", sorted(WORST_BACKDROPS))
def test_the_cluster_stays_legible_over_the_worst_backdrop(css: str, theme: str) -> None:
    """Computed contrast for the deep end, both schemes, worst backdrop.

    The opaque box must retain full alpha; the ratio floor is unchanged.
    """
    tokens = _theme(theme)
    base = _rgb(tokens["--color-base-100"])
    content = _rgb(tokens["--color-base-content"])

    tools = tools_declarations(css)
    assert tools["background"] == "var(--color-base-100)"
    assert float(tools.get("opacity", "1")) == 1
    deep_alpha = 1.0

    worst: tuple[float, str] | None = None
    for label in WORST_BACKDROPS[theme]:
        backdrop = content if label == "base-content" else _rgb(label)
        composited = composite_over(base, deep_alpha, backdrop)
        ratio = contrast_ratio(content, composited)
        if worst is None or ratio < worst[0]:
            worst = (ratio, label)

    assert worst is not None
    ratio, label = worst
    assert ratio >= AA_FLOOR, (
        f"{theme}: the cluster's --color-base-content sits at {ratio:.2f}:1 over "
        f"{label}, which is under the {AA_FLOOR}:1 floor. The deep end composites "
        f"{deep_alpha:.3f} of base-100 over the backdrop, and the controls are "
        "transparent ghosts, so the composited surface IS their background."
    )


@pytest.mark.parametrize("theme", sorted(WORST_BACKDROPS))
def test_the_deep_end_is_legible_at_both_schemes_reported(css: str, theme: str) -> None:
    """The numbers themselves, so a regression shows the figure it replaced.

    Not a threshold test — the floor is asserted above. This prints what the
    worst case actually resolves to, which is the number a reviewer wants when the
    tint is retuned.
    """
    tokens = _theme(theme)
    base = _rgb(tokens["--color-base-100"])
    content = _rgb(tokens["--color-base-content"])
    assert tools_declarations(css)["background"] == "var(--color-base-100)"
    deep_alpha = 1.0

    figures = {}
    for label in WORST_BACKDROPS[theme]:
        backdrop = content if label == "base-content" else _rgb(label)
        composited = composite_over(base, deep_alpha, backdrop)
        figures[label] = f"{label} {contrast_ratio(content, composited):.2f}:1 over rgb{composited}"
    print(f"\n#2004 {theme}: deep end alpha {deep_alpha:.4f} — " + "; ".join(figures.values()))
    assert len(figures) == len(WORST_BACKDROPS[theme])


# --------------------------------------------------------------------------- #
# 5. The minifier class of bug, and theme tokens over literals.
# --------------------------------------------------------------------------- #


def test_nothing_this_ticket_adds_uses_the_alpha_shorthand_lightningcss_cannot_minify(
    css: str,
) -> None:
    """``var(--token/NN)`` sat broken on main with only the build able to see it.

    Six declarations in that spelling went out broken and came back hours later,
    because ``npm test`` and ``npm run type-check`` both pass over it. The spelling
    that survives is ``color-mix(in srgb, var(--token) NN%, transparent)``, which
    the codebase already uses. Scoped to what this ticket adds: a sheet-wide scan
    would pass on some unrelated rule's copy of the mistake.
    """
    scoped = [declaration(css, ":root", name) or "" for name in ("--os-navbar-edge-tint", "--os-navbar-edge-wash")]
    scoped.append(declarations(rule(css, BAND)).get("background-image", ""))
    for value in scoped:
        assert not re.search(r"var\(\s*--[\w-]+\s*/", value), value


def test_nothing_this_ticket_adds_writes_a_raw_hex(css: str) -> None:
    scoped = [declaration(css, ":root", name) or "" for name in ("--os-navbar-edge-tint", "--os-navbar-edge-wash")]
    scoped.append(declarations(rule(css, BAND)).get("background-image", ""))
    for value in scoped:
        assert not re.search(r"#[0-9a-fA-F]{3,8}\b", value), f"{value!r} should be a theme token"


# --------------------------------------------------------------------------- #
# 6. Accessibility the tint must not cost anything.
# --------------------------------------------------------------------------- #


def test_the_cluster_keeps_its_hit_target_floor(css: str) -> None:
    """The tint adds a background layer; it must not cost a control its size.

    Scoped to the cluster's own rules rather than the whole sheet, because
    ``min-height: 44px`` appears in several bands and a sheet-wide needle cannot
    tell the cluster's from a neighbour's.
    """
    target_rules = [
        declarations(body)
        for body in rule_bodies(css, f"{CONTROLS} :is(button, a)")
        if "min-width" in declarations(body)
    ]
    assert target_rules, f"{CONTROLS} :is(button, a) declares no hit-target floor"
    for target in target_rules:
        for axis in ("min-width", "min-height"):
            assert float(re.sub(r"[^0-9.]", "", target[axis])) >= 24, f"{axis}={target[axis]}"


def test_the_tint_leaves_the_cluster_s_focus_ring_rule_alone(css: str) -> None:
    """The ring must survive the change — and see the note on what this does NOT claim.

    ``.os-chat-header__controls :is(button, a):focus-visible`` is the only rule
    that puts a ring on this cluster, and it lives INSIDE
    ``@media (max-width: 639px)``. At desktop widths it therefore never applies,
    and daisyUI's ``.btn-ghost`` leaves ``outline-style: none``: a Tab-reached
    navbar control computes ``outline: none 2px``. Verified in Chromium against
    ``origin/main`` with this ticket's CSS reverted, in both schemes.

    That is a real accessibility defect, and it belongs to the cluster's chrome
    rather than to a background tint. So this test asserts the part that IS this
    ticket's responsibility — the rule is still declared, and still carries its
    offset — and it does not assert that the ring is visible at desktop widths,
    because it is not. Asserting that would make this suite a promise the product
    does not keep, and would put the fix in a diff that has nothing to do with it.
    """
    ring = declarations(rule(css, f"{CONTROLS} :is(button, a):focus-visible"))
    assert ring.get("outline"), "the cluster's focus-ring rule is gone"
    assert ring.get("outline-offset") is not None, (
        "an outline with no offset can be clipped by the band, so the rule that "
        "draws it has to keep its offset"
    )


def test_reduced_motion_still_cancels_the_bands_only_transition(css: str) -> None:
    reduced = [
        declarations(body)
        for body in rule_bodies(css, BAND)
        if declarations(body).get("transition") == "none"
    ]
    assert reduced, "a prefers-reduced-motion block must still cancel the band's transition"


def test_the_tint_adds_no_animation(css: str) -> None:
    """Nothing here moves, so nothing here can be an ungoverned animation."""
    band = declarations(rule(css, BAND))
    assert band.get("animation") in (None, "none"), band.get("animation")
    wash = edge_wash(css)
    assert "animation" not in wash and "steps(" not in wash

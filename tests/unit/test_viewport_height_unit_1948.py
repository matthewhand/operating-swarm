"""#1948 — the app shell must size against the VISIBLE viewport, not ``100vh``.

The bug, measured in real Chrome on a real Android phone:

===========================  =========
``scrollHeight``             593
``visualViewport.height``    536.9
``#root > div``              592.889px  <- it asked for ``height: 100vh``
``scrollTo(0, 400)``         ``scrollY`` 56  <- 56px is Chrome's own toolbar
===========================  =========

The composer (document y 528..576) had **9px visible at first paint**, and the
DOCUMENT scrolled rather than the transcript scroller. ``vh`` is the LARGE
viewport on mobile Chrome — it excludes neither the collapsing toolbar nor the
URL bar — so the shell came out ~56px taller than the screen. ``dvh`` tracks the
visual viewport instead.

Why this file exists at all
--------------------------
**jsdom never applies ``index.css``.** The frontend half of this fix
(``webui/frontend/src/lib/__tests__/ViewportHeightUnit1948.test.ts``) asserts
the same declarations, but nothing in a vitest run would notice if someone edited
``index.css`` and broke the cascade: the React tests would still mount a div with
the right shape. So the *stylesheet* read is duplicated here, on the same parsed
helper (:mod:`tests.helpers.css_rules`), the way
``tests/unit/test_req94_fav_grid.py`` duplicates it.

The *TSX* read used to be duplicated here too, and no longer is. It had to be a
hand-rolled tokenizer: there is no TypeScript parser in the python environment and
the backend CI job installs no node. One was written, and then measured against the
compiler, and it counted 44 elements in ``App.tsx`` where the compiler counts 74 --
with no error raised. ``tests/helpers/ts_source.py`` records the measurement. A
twin that reports the wrong structure is worse than no twin at all, so the app-root
claim now lives only on the frontend, read off the parsed element's CLASS LIST
instead of off a regex over the file. Both halves use a real parser now; before,
one of them used a regex and called it a twin.

Why this file must not assert a computed style
----------------------------------------------
``100vh`` is precisely the property jsdom stubs, and it stubs it to something
convenient. A computed-style assertion would read ``height: 100vh`` and PASS —
that is the bug, not the fix. Every assertion below is about the DECLARATION.

Why there is no substring needle
-------------------------------
``index.css`` is ~7,400 lines and declares ``height`` in dozens of rules, so
``assert "100vh" not in css`` is not a needle problem here (it forbids rather
than looks for) — but ``assert "height: var(--os-viewport-h)" in css`` would be,
because that literal could sit under any of them. Every positive assertion goes
through :func:`declaration` / :func:`declaration_in`, which brace-match the rule
body and normalise whitespace.
"""

from __future__ import annotations

import re
from pathlib import Path

from helpers.css_rules import declaration, declaration_in, declarations, read_css, rule_bodies, selectors

REPO = Path(__file__).resolve().parents[2]
SPA_CSS = REPO / "webui/frontend/src/index.css"
SPA_SRC = REPO / "webui/frontend/src"

#: The feature query that gates the dynamic unit. A capability query, never a
#: width query: the token must apply at every viewport size.
SUPPORTS_DVH = "@supports (height: 100dvh)"

_COMMENT = re.compile(r"/\*.*?\*/|//[^\n]*", re.S)
#: ``h-screen``/``min-h-screen`` compile to ``height: 100vh``/``min-height:
#: 100vh``, and Tailwind v4.1 emits no ``--height-screen`` token to re-point.
#: ``min-h-screen`` is the same defect, not a softer one: a floor at the large
#: viewport still leaves the document taller than the screen.
_FULL_HEIGHT_CLASS = re.compile(
    r"(?<![\w-])(?:min-h-screen|h-screen|(?:min-)?h-\[[^\]\"']*100vh[^\]\"']*\])(?![\w-])"
)
#: A bare ``vh`` denominator of 100 or more — i.e. something claiming to be the
#: whole screen. Under 100 is a cap (a size choice); at 100 it is this bug.
_FULL_HEIGHT_UNIT = re.compile(r"(?:^|[^a-z0-9-])(\d+(?:\.\d+)?)vh\b")
_TSX_VIEWPORT_UNIT = re.compile(r"(?:min-)?(?:max-)?h-\[(\d+(?:\.\d+)?)vh\]")


def _strip_comments(source: str) -> str:
    """Drop comments, so prose *about* the bug is not read as a declaration.

    ``selectors()`` would otherwise report a comment as the prelude of the rule
    that follows it, and every ``100vh`` in this fix's explanation would look
    like a live declaration.
    """
    return _COMMENT.sub(" ", source)


def _source_files() -> list[str]:
    """Every non-test ``.ts``/``.tsx`` under the SPA ``src/``, path-relative.

    Test files are excluded: they legitimately quote the utilities under
    discussion. Proof pages are NOT excluded — ``App.tsx`` mounts them by
    pathname in ``ProofOrShell``, so they are reachable, not dead code.
    """
    out: list[str] = []
    for path in sorted(SPA_SRC.rglob("*")):
        if not path.is_file() or path.suffix not in {".ts", ".tsx"}:
            continue
        parts = set(path.relative_to(SPA_SRC).parts)
        if "__tests__" in parts or path.stem.endswith((".test", ".spec")):
            continue
        out.append(str(path.relative_to(SPA_SRC)))
    return out


def _css() -> str:
    return _strip_comments(read_css(SPA_CSS))


def test_the_token_is_the_dynamic_viewport_not_the_large_one():
    """``--os-viewport-h`` must resolve to ``dvh``, behind a capability query."""
    assert declaration_in(_css(), ":root", "--os-viewport-h", within=SUPPORTS_DVH) == "100dvh"


def test_the_fallback_is_the_small_viewport_never_vh():
    """``svh`` is the only fallback that fails safe.

    ``100vh`` is the trap: a ``vh`` fallback hands the bug straight back to
    precisely the engines that need the fix. ``lvh`` is ``vh`` renamed — the
    large viewport, chrome collapsed. ``svh`` is the smallest viewport (chrome
    fully expanded), so an engine without ``dvh`` gets a shell a little SHORTER
    than the screen: slack at the bottom, composer reachable. ``vh``/``lvh``
    fail the other way, pushing the composer off the bottom edge and putting
    the document in charge of scrolling.
    """
    declared = [
        declarations(body).get("--os-viewport-h")
        for body in rule_bodies(_css(), ":root")
    ]
    assert [value for value in declared if value is not None] == ["100svh", "100dvh"], (
        "the token's declaration ladder changed; exactly two rungs are expected, "
        "and the first must be `svh`, never `vh`"
    )


def test_the_app_root_resolves_through_the_token():
    css = _css()
    assert declaration(css, ".os-app-viewport", "height") == "var(--os-viewport-h)"
    assert declaration(css, ".os-app-viewport-min", "min-height") == "var(--os-viewport-h)"


def test_no_full_height_vh_unit_survives_in_the_stylesheet():
    """The class, not the line.

    The sheet carried three ``calc(100vh - …)`` overlay caps; each was a bottom
    edge measured against the large viewport and so, on a phone, out of reach.
    A denominator BELOW 100 is a cap and is left alone — ``max-height:
    min(36rem, 70vh)`` sizes a surface to less than the screen.
    """
    live = [value for value in _FULL_HEIGHT_UNIT.findall(_css()) if float(value) >= 100]
    assert not live, f"the stylesheet still declares a full-height viewport: {live}"


def test_every_overlay_cap_and_daisyui_sheet_reads_the_token():
    """daisyUI measures its own sheets off ``100vh``; the override must win.

    ``.modal-end``/``.modal-start`` are ``height: 100vh`` outright — a docked
    settings sheet taller than the phone — and ``.modal-box`` caps at
    ``max-height: 100vh``, so its footer lands under the browser chrome. Same
    large-viewport mistake, from a dependency we do not edit.

    The cascade half of that claim (does the unlayered override actually beat
    ``@layer daisyui``?) is not visible in the source and is measured in a real
    engine by ``webui/frontend/scripts/measure-viewport-height.mjs``.
    """
    css = _css()
    for selector, prop in (
        (".os-app-viewport", "height"),
        (".os-app-viewport-min", "min-height"),
        (".modal-box", "max-height"),
        (".modal-start .modal-box", "height"),
        (".modal-end .modal-box", "height"),
    ):
        value = declaration(css, selector, prop)
        assert value == "var(--os-viewport-h)", f"{selector} does not read the token ({value!r})"
    # These keep a `rem` term, so the value is a `min()`/`calc()` AROUND the
    # token rather than the token itself — assert the term, not the whole value.
    for selector, prop in (
        (".os-search-palette", "height"),
        (".os-search-palette--workspace", "height"),
        (".os-templates-gallery", "max-height"),
    ):
        value = declaration(css, selector, prop)
        assert value, f"{selector} declares no {prop}"
        assert "var(--os-viewport-h)" in value, f"{selector} is not sized off the dynamic viewport"
        assert not re.search(r"(?:^|[^a-z0-9-])\d+vh\b", value), f"{selector} mixes in a bare viewport unit"


def test_the_token_is_never_scoped_to_a_width():
    """Desktop must be untouched by construction.

    On a browser with no dynamic viewport UI, ``vh``, ``svh``, ``lvh`` and
    ``dvh`` are the SAME length (CSS Values 4 §6.1.2), so an unconditional rule
    is identical in effect to the ``100vh`` it replaced there. The one way to
    break that is to hide the token behind a ``@media``, so this walks every
    rule and every at-rule rather than searching for ``@media`` near the top.
    """
    css = _css()
    owners = {
        prelude
        for prelude in selectors(css)
        if not prelude.startswith("@")
        and any(declarations(body).get("--os-viewport-h") is not None for body in rule_bodies(css, prelude))
    }
    assert owners == {":root"}, f"--os-viewport-h is declared outside :root ({sorted(owners)})"
    for at_rule in (prelude for prelude in selectors(css) if prelude.startswith("@")):
        if at_rule == SUPPORTS_DVH:
            continue
        # Every other at-rule in a 7,400-line sheet is legitimately a width
        # query; what must not happen is the token being gated behind one.
        assert (
            declaration_in(css, ":root", "--os-viewport-h", within=at_rule) is None
        ), f"--os-viewport-h is gated behind {at_rule}"


# The app-root half of this fix moved out of python. See the note below.


def test_no_shipped_source_file_claims_a_full_screen_viewport_height():
    """The class guard, not the line.

    A new ``h-screen`` in a component is a reintroduction of the bug on whatever
    surface it lands, and the blast radius of the original was every page at
    once, so the guard scans the whole SPA source tree rather than the
    components touched so far.

    Two spellings count. ``h-screen``/``min-h-screen`` compile to
    ``height: 100vh``/``min-height: 100vh`` — verified against the real build,
    and not overridable, because Tailwind v4.1 emits no ``--height-screen``
    token to re-point. ``min-h-screen`` is the same defect, not a softer one: a
    floor at the large viewport still leaves the document taller than the
    screen. And an arbitrary value at or above 100 is the same defect written
    out. Below 100 it is a cap — ``h-[90vh]`` sizes a modal to less than the
    screen, which is a per-surface size choice rather than a layout that claims
    to BE the screen, and two of those live in files other lanes own.
    ``TeamComposer.tsx`` and ``overlays/TeamsSheet.tsx`` are in the scan on
    purpose: they are off-limits to edit here, not off-limits to audit.
    """
    offenders = []
    for name in _source_files():
        source = _strip_comments((SPA_SRC / name).read_text(encoding="utf-8"))
        if _FULL_HEIGHT_CLASS.search(source):
            offenders.append(f"{name}: h-screen/min-h-screen")
        offenders.extend(
            f"{name}: h-[{value}vh]"
            for value in _TSX_VIEWPORT_UNIT.findall(source)
            if float(value) >= 100
        )
    assert not offenders, f"a surface claims a full-screen viewport height: {offenders}"


def test_the_tsx_overlay_caps_read_the_token():
    """``100vh`` in a Tailwind arbitrary value is the same mistake, in a TSX file.

    Both of these are ceilings on a scroll region, so a ``vh`` ceiling means the
    region extends past the bottom of a phone.
    """
    for name in ("components/RailContextMenu.tsx", "components/TeamEditor.tsx"):
        source = _strip_comments((SPA_SRC / name).read_text(encoding="utf-8"))
        assert re.search(
            r"max-h-\[calc\(var\(--os-viewport-h\)-[0-9a-z]+\)\]", source
        ), f"{name} declares no max-h-[calc(var(--os-viewport-h)-...)] cap"
        assert "100vh" not in source, f"{name} still carries a 100vh ceiling"
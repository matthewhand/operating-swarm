"""REQ-804: inline chat markdown follows light/dark theme tokens (Fixes #804).

What changed, and why this file is not only a substring check any more
--------------------------------------------------------------------
This test used to pin the inline-code ink to a bright red in ``:root`` and a
darker red in ``[data-theme="light"]``. That premise is superseded: code is now
grey-on-grey, derived from the theme's own ``base-content`` ink and a
``base-300``/``base-200`` surface, and the old assertions are replaced rather
than deleted — they now ask the same question against the replacement, and ask
it of *declarations* instead of text.

A substring assertion over a stylesheet is satisfied by a comment, so it cannot
tell the code's palette from the prose describing it, and this file's own
comments are where the interesting claims live. The helpers below therefore
split the stylesheet into rules, keep each declaration with the selector that
declares it, substitute ``var()`` the way the engine does — on the element that
*declares* a custom property, which is what makes a nested ``data-theme`` scope
resolve its own scheme — evaluate ``color-mix()`` as sRGB arithmetic, and return
numbers a contrast ratio can be computed from.

This is arithmetic over parsed declarations. It is not a layout engine and not a
browser reading ``getComputedStyle`` off the built stylesheet; that is
``npm run measure:ci`` and the delivery report's measured values, and neither is
substituted for by anything asserted here.
"""

from __future__ import annotations

import math
import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
INDEX_CSS = REPO_ROOT / "webui" / "frontend" / "src" / "index.css"
BUBBLE = REPO_ROOT / "webui" / "frontend" / "src" / "components" / "ChatMessageBubble.tsx"
AGENT_BUBBLE = (
    REPO_ROOT / "webui" / "frontend" / "src" / "components" / "AgentChat" / "AgentMessageBubble.tsx"
)
MARKDOWN = REPO_ROOT / "webui" / "frontend" / "src" / "lib" / "markdown.ts"
HTML_SAFE = REPO_ROOT / "webui" / "frontend" / "src" / "lib" / "htmlSafe.ts"
THEME_TS = REPO_ROOT / "webui" / "frontend" / "src" / "lib" / "theme.ts"

#: WCAG AA for normal-size text. Inline code, fence text and a Python comment
#: are all normal-size here, so this is the floor every one of them clears.
AA_NORMAL_TEXT = 4.5


def _css() -> str:
    return INDEX_CSS.read_text(encoding="utf-8")


def _markdown_css(css: str) -> str:
    start = css.index("/* REQ-804: in-bubble markdown")
    end = css.index("/* Large dashboard action cards", start)
    return css[start:end]


def _chrome_css(css: str) -> str:
    start = css.index("/* REQ-804: in-bubble chrome")
    return css[start:]


# --------------------------------------------------------------------------
# Parsing
# --------------------------------------------------------------------------

_COMMENT = re.compile(r"/\*.*?\*/", re.S)


def _strip_comments(source: str) -> str:
    """Remove comments, so a ``/* … */`` cannot be read as a declaration."""
    return _COMMENT.sub(" ", source)


def _split_declarations(body: str) -> dict[str, str]:
    """Split on top-level ``;`` so a ``color-mix()`` survives in one piece."""
    parts: list[str] = []
    depth = 0
    start = 0
    for index, char in enumerate(body):
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
        elif char == ";" and depth == 0:
            parts.append(body[start:index])
            start = index + 1
    parts.append(body[start:])
    decls: dict[str, str] = {}
    for part in parts:
        name, sep, value = part.partition(":")
        name = name.strip()
        value = value.strip()
        if sep and name and value:
            decls[name] = value
    return decls


def _parse_rules(source: str) -> list[tuple[list[str], dict[str, str], list[str]]]:
    """Every rule as ``(selectors, declarations, enclosing at-rule preludes)``.

    ``@plugin "daisyui/theme" { name: "dark"; … }`` has no selector, so it is
    reported as the synthetic selector ``daisyui-theme:dark`` — the theme's base
    colours still have to be reachable by name for a test to talk about them.
    """
    text = _strip_comments(source)
    rules: list[tuple[list[str], dict[str, str], list[str]]] = []
    stack: list[tuple[str, int, list[str]]] = []
    prelude_start = 0
    for index, char in enumerate(text):
        if char == "{":
            prelude = " ".join(text[prelude_start:index].split())
            stack.append((prelude, index + 1, [frame[0] for frame in stack]))
            prelude_start = index + 1
        elif char == "}" and stack:
            prelude, body_start, context = stack.pop()
            body = text[body_start:index]
            prelude_start = index + 1
            if prelude.startswith('@plugin "daisyui/theme"'):
                name = re.search(r'name:\s*"([^"]+)"', body)
                inner = body[body.index(";") + 1 :] if ";" in body else ""
                rules.append(
                    ([f"daisyui-theme:{name.group(1) if name else 'unknown'}"], _split_declarations(inner), context)
                )
            elif not prelude.startswith("@"):
                selectors = [" ".join(part.split()) for part in prelude.split(",") if part.strip()]
                if selectors:
                    rules.append((selectors, _split_declarations(body), context))
    return rules


def _declarations(rules, selector: str) -> dict[str, str] | None:
    """Declarations `selector` sets across every rule that lists it."""
    found: dict[str, str] = {}
    seen = False
    for selectors, decls, _context in rules:
        if selector in selectors:
            found.update(decls)
            seen = True
    return found if seen else None


def _scopes_declaring(source: str, prefixes: tuple[str, ...]) -> list[str]:
    """Selectors that declare any custom property starting with `prefixes`."""
    scopes: list[str] = []
    for selectors, decls, _context in _parse_rules(source):
        if not any(prop.startswith(prefixes) for prop in decls):
            continue
        for selector in selectors:
            if selector not in scopes:
                scopes.append(selector)
    return sorted(scopes)


# --------------------------------------------------------------------------
# Resolution and colour arithmetic
# --------------------------------------------------------------------------

_VAR = re.compile(r"var\(\s*(--[a-zA-Z0-9-]+)\s*(?:,([^()]*(?:\([^()]*\)[^()]*)*))?\)")


def _substitute(value: str, variables: dict[str, str], seen: frozenset[str] = frozenset()) -> str:
    """Resolve `var()` in `value` against already-resolved custom properties."""

    def replace(match: re.Match[str]) -> str:
        name, fallback = match.group(1), match.group(2)
        if name in seen:
            raise AssertionError(f"cyclic custom property {name} in {value}")
        if name in variables:
            return _substitute(variables[name], variables, seen | {name})
        if fallback is None:
            raise AssertionError(f"undeclared custom property {name} in {value}")
        return fallback.strip()

    return _VAR.sub(replace, value)


def _rgb_literal(literal: str) -> tuple[float, float, float]:
    literal = literal.strip()
    hex_match = re.fullmatch(r"#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})", literal)
    if hex_match:
        digits = hex_match.group(1)
        if len(digits) == 3:
            digits = "".join(char * 2 for char in digits)
        return (
            int(digits[0:2], 16),
            int(digits[2:4], 16),
            int(digits[4:6], 16),
        )
    fn = re.match(r"rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)", literal, re.I)
    if fn:
        return (float(fn.group(1)), float(fn.group(2)), float(fn.group(3)))
    raise AssertionError(f"not an opaque sRGB literal: {literal}")


def _resolve_rgb(value: str, variables: dict[str, str]) -> tuple[float, float, float]:
    """Resolve a value to sRGB, evaluating `var()` and `color-mix(in srgb, …)`.

    Anything unrecognised raises rather than guessing: a silent fallback would
    let a palette value this file does not understand read as one it does.
    """
    resolved = _substitute(value.strip(), variables)
    mix = re.fullmatch(r"color-mix\(\s*in srgb\s*,(.*)\)", resolved, re.I | re.S)
    if mix:
        parts: list[str] = []
        depth = 0
        start = 0
        for index, char in enumerate(mix.group(1)):
            if char == "(":
                depth += 1
            elif char == ")":
                depth -= 1
            elif char == "," and depth == 0:
                parts.append(mix.group(1)[start:index])
                start = index + 1
        parts.append(mix.group(1)[start:])

        def read(part: str) -> tuple[tuple[float, float, float], float | None]:
            pct = re.fullmatch(r"(.*?)\s+([\d.]+)%", part.strip(), re.S)
            if pct:
                return _resolve_rgb(pct.group(1), variables), float(pct.group(2)) / 100
            return _resolve_rgb(part, variables), None

        (first, first_weight), (second, second_weight) = read(parts[0]), read(parts[1])
        wa = first_weight if first_weight is not None else 1 - (second_weight or 0)
        wb = second_weight if second_weight is not None else 1 - wa
        total = wa + wb
        return tuple(
            (first[channel] * wa + second[channel] * wb) / total for channel in range(3)
        )  # type: ignore[return-value]
    return _rgb_literal(resolved)


def _luminance(rgb: tuple[float, float, float]) -> float:
    def channel(value: float) -> float:
        c = value / 255
        return c / 12.92 if c <= 0.04045 else math.pow((c + 0.055) / 1.055, 2.4)

    r, g, b = (channel(value) for value in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def _contrast(first: tuple[float, float, float], second: tuple[float, float, float]) -> float:
    lighter, darker = sorted((_luminance(first), _luminance(second)), reverse=True)
    return (lighter + 0.05) / (darker + 0.05)


def _is_grey(rgb: tuple[float, float, float]) -> bool:
    """True when the channels agree closely enough to read as one grey.

    Not "exactly equal", because the theme's own light neutrals are not exactly
    equal: ``--color-base-300`` is ``#d4d4d8`` and ``--color-base-200`` is
    ``#e8e8ea`` — four units of cool cast each — and the surface is a mix of
    them. The budget is therefore the theme's own spread, which a colour with a
    real hue in it (the bright red this replaced spread 169 channels) misses by
    a wide margin.
    """
    return round(max(rgb) - min(rgb), 2) <= 4


_SCOPE_SELECTORS = {
    "dark": (":root", "html", "[data-theme]", '[data-theme="dark"]'),
    "light": (":root", "html", "[data-theme]", '[data-theme="light"]'),
}


def _resolve_scope(rules, root_scheme: str, nested_scheme: str | None = None) -> dict[str, str]:
    """Custom properties in scope for an element, resolved as the engine resolves them.

    With `nested_scheme`, the element carries its own ``data-theme`` while the
    root keeps `root_scheme` — the shape ``App.tsx`` mounts. Two things happen
    there and both matter:

    * the element gets the nested scheme's own base colours, exactly as the
      theme plugin emits them for that scheme; and
    * it inherits the parent's already-substituted custom properties, so a
      palette declared only in ``:root`` arrives already resolved against the
      root scheme.

    The second is the defect this signature makes measurable: only a palette that
    re-declares itself in the nested scope resolves the nested scheme.
    """
    def theme_block(scheme: str) -> dict[str, str]:
        for selectors, decls, _context in rules:
            if selectors and selectors[0] == f"daisyui-theme:{scheme}":
                return dict(decls)
        raise AssertionError(f"no daisyui theme block named {scheme}")

    def apply(variables: dict[str, str], selectors) -> dict[str, str]:
        """One element's custom properties: cascade first, then resolve together.

        All declarations that match this element are collected before any of them
        is substituted, because a custom property on an element can reference a
        sibling custom property on the SAME element and declaration order within
        the block is irrelevant to that. Resolving them one at a time in source
        order would invent an "undeclared property" failure out of nothing.
        """
        own: dict[str, str] = {}
        for rule_selectors, decls, _context in rules:
            if any(selector in selectors for selector in rule_selectors):
                own.update(decls)
        resolved: dict[str, str] = {}

        def resolve_one(prop: str, seen: frozenset[str]) -> str:
            if prop in resolved:
                return resolved[prop]
            if prop in seen:
                raise AssertionError(f"cyclic custom property {prop}")
            raw = own[prop] if prop in own else variables.get(prop)
            if raw is None:
                raise AssertionError(f"undeclared custom property {prop}")

            def replace(match: re.Match[str]) -> str:
                name, fallback = match.group(1), match.group(2)
                if name in own:
                    return resolve_one(name, seen | {prop})
                if name in variables:
                    return variables[name]
                if fallback is None:
                    raise AssertionError(f"undeclared custom property {name} in {raw}")
                return _VAR.sub(replace, fallback.strip())

            resolved[prop] = _VAR.sub(replace, raw)
            return resolved[prop]

        for prop in own:
            resolve_one(prop, frozenset())
        return {**variables, **resolved}

    root = apply(theme_block(root_scheme), _SCOPE_SELECTORS[root_scheme])
    if nested_scheme is None:
        return root
    return apply(
        {**root, **theme_block(nested_scheme)},
        _SCOPE_SELECTORS[nested_scheme],
    )


def _rule_colour(variables: dict[str, str], selector: str, prop: str) -> tuple[float, float, float]:
    decls = _declarations(_parse_rules(_css()), selector)
    assert decls is not None, f"{selector} must exist"
    assert prop in decls, f"{selector} must declare {prop}"
    return _resolve_rgb(decls[prop], variables)


# --------------------------------------------------------------------------
# Tests
# --------------------------------------------------------------------------


def test_theme_module_still_resolves_light_dark_system():
    ts = THEME_TS.read_text(encoding="utf-8")
    assert "resolveTheme" in ts
    assert "subscribeSystemTheme" in ts
    assert "'system'" in ts


def test_index_css_reuses_grok_tokens_with_theme_derived_code_ink():
    css = _css()
    rules = _parse_rules(css)

    # The #464 chrome tokens keep their names and their values.
    assert _declarations(rules, ":root") is not None
    assert _declarations(rules, ":root")["--os-grok-link"] == "#4194eb"
    assert _declarations(rules, '[data-theme="light"]')["--os-grok-link"] == "var(--color-primary)"

    # The obsolete premise: inline code carried a bright red in `:root` and a
    # darker red in the light scope. The replacement is one reference to the
    # theme's own ink, declared in every theme scope — so a literal here, or a
    # second owner, is the old behaviour returning.
    owners = [
        selector
        for selector in _scopes_declaring(css, ("--os-grok-code-inline",))
    ]
    assert owners == [":root", "[data-theme]"]
    for selector in owners:
        assert _declarations(rules, selector)["--os-grok-code-inline"] == "var(--color-base-content)"

    # Inline code and the fence share the surface token, so "one palette" is a
    # fact about the declarations rather than a coincidence between two rules.
    for selector in (":root", "[data-theme]"):
        decls = _declarations(rules, selector)
        surface = " ".join(decls["--os-code-surface"].split())
        assert surface.startswith("color-mix(") and "in srgb" in surface, surface
        assert "--color-base-300" in surface and "--color-base-200" in surface
        assert "#" not in surface, "a raw palette literal in the product stylesheet"
        muted = " ".join(decls["--os-code-muted-ink"].split())
        assert "--color-base-content" in muted
        assert "--os-code-surface" in muted
        assert "--color-error" not in muted


def test_chat_markdown_uses_theme_tokens_not_bare_black_white():
    md_css = _markdown_css(_css())
    for needle in (
        ".chat-md a",
        ".os-chat-md a",
        "var(--os-grok-link",
        ".chat-md code:not(pre code)",
        "var(--os-grok-code-inline",
        ".chat-md pre",
        "var(--os-code-surface)",
        ".chat-md blockquote",
        ".chat-md table",
        ".chat-md th",
        ".chat-md hr",
    ):
        assert needle in md_css, needle
    lowered = md_css.lower()
    assert "#fff" not in lowered
    assert "#ffffff" not in lowered
    assert "#000" not in lowered
    assert "#000000" not in lowered
    css = _css()
    assert "#101218" not in css
    assert "#d6deeb" not in css


def test_no_code_rule_reaches_for_the_error_hue_in_either_scheme():
    css = _css()
    rules = _parse_rules(css)
    code_selectors = (
        ".chat-md code:not(pre code)",
        ".os-chat-md code:not(pre code)",
        ".chat-md pre",
        ".os-chat-md pre",
        ".os-code",
        ".os-code-python",
        ".chat-md pre code",
        ".os-chat-md pre code",
        ".os-py-kw",
        ".os-py-str",
        ".os-py-cmt",
        ".os-py-com",
        ".os-py-num",
        ".os-py-fn",
        ".os-py-dec",
        ".os-py-bi",
    )
    for selector in code_selectors:
        decls = _declarations(rules, selector)
        assert decls is not None, f"{selector} must exist"
        for prop, value in decls.items():
            assert "--color-error" not in value, f"{selector} {{ {prop} }}"
            assert not re.match(r"#f[0-9a-f]{2,5}$", value.strip(), re.I), f"{selector} {{ {prop} }}"
    # The per-scheme light copy of the Python highlight is gone with the palette
    # it belonged to: a hue there survives every token rewrite above.
    assert not [
        scope
        for scope in _scopes_declaring(css, ("--os-code-", "--os-grok-code-inline"))
        if scope.startswith('[data-theme="light"] .os-py')
    ]
    assert not re.search(r'\[data-theme="light"\]\s*\.os-py-', css)


def test_resolved_code_palette_is_grey_on_grey_and_clears_aa_in_both_schemes():
    rules = _parse_rules(_css())
    measured: list[str] = []
    for scheme in ("dark", "light"):
        variables = _resolve_scope(rules, scheme)
        ink = _resolve_rgb(variables["--os-grok-code-inline"], variables)
        surface = _resolve_rgb(variables["--os-code-surface"], variables)
        fence_surface = _rule_colour(variables, ".os-code", "background")
        fence_ink = _rule_colour(variables, ".chat-md pre code", "color")
        pre_ink = _rule_colour(variables, ".chat-md pre", "color")
        comment_ink = _rule_colour(variables, ".os-py-com", "color")

        for label, fg, bg in (
            ("inline code", ink, surface),
            ("fence", fence_ink, fence_surface),
            ("fence pre", pre_ink, fence_surface),
            ("python comment", comment_ink, fence_surface),
        ):
            ratio = _contrast(fg, bg)
            line = (
                f"{scheme} {label}: rgb({round(fg[0])}, {round(fg[1])}, {round(fg[2])}) "
                f"on rgb({round(bg[0])}, {round(bg[1])}, {round(bg[2])}) = {ratio:.2f}:1"
            )
            measured.append(line)
            assert _is_grey(fg), f"{line} — ink must be grey"
            assert _is_grey(bg), f"{line} — surface must be grey"
            assert ratio >= AA_NORMAL_TEXT, f"{line} — needs {AA_NORMAL_TEXT}:1"

        assert ink == pre_ink == fence_ink
        assert surface == fence_surface
        assert comment_ink != fence_ink
    assert len(measured) == 8, measured


def test_a_nested_light_scope_resolves_light_greys_under_a_dark_root():
    rules = _parse_rules(_css())
    dark_root = _resolve_scope(rules, "dark")
    root_light = _resolve_scope(rules, "light")
    nested_light = _resolve_scope(rules, "dark", nested_scheme="light")

    for prop in ("--os-code-surface", "--os-code-muted-ink", "--os-grok-code-inline"):
        nested_value = _resolve_rgb(nested_light[prop], nested_light)
        assert nested_value == _resolve_rgb(root_light[prop], root_light), (
            f"{prop} in a nested light scope resolved from the dark root"
        )
        assert nested_value != _resolve_rgb(dark_root[prop], dark_root), f"{prop} is scheme-blind"

    surface = _resolve_rgb(nested_light["--os-code-surface"], nested_light)
    ink = _resolve_rgb(nested_light["--os-grok-code-inline"], nested_light)
    comment = _resolve_rgb(nested_light["--os-code-muted-ink"], nested_light)
    assert _is_grey(surface) and _is_grey(ink)
    # Grey on grey means dark ink on a light surface; a stale dark-scope value
    # would be pale ink on a dark surface, i.e. ink lighter than its surface.
    assert ink[0] < surface[0]
    assert _contrast(ink, surface) >= AA_NORMAL_TEXT
    assert _contrast(comment, surface) >= AA_NORMAL_TEXT


def test_the_fence_pins_its_own_code_child_so_descendants_cannot_recolour_it():
    rules = _parse_rules(_css())
    # `:not(pre code)` deliberately excludes the fence's `code` child from the
    # inline rule, so without this rule the fence text is whatever a descendant
    # rule happens to say. The declaration has to exist, not merely be named.
    for selector in (".chat-md pre code", ".os-chat-md pre code"):
        decls = _declarations(rules, selector)
        assert decls is not None, f"{selector} must exist"
        assert "color" in decls and "background" in decls
    for scheme in ("dark", "light"):
        variables = _resolve_scope(rules, scheme)
        assert _rule_colour(variables, ".chat-md pre code", "color") == _rule_colour(
            variables, ".chat-md pre", "color"
        )
        assert _rule_colour(variables, ".os-chat-md pre code", "color") == _rule_colour(
            variables, ".chat-md pre", "color"
        )


def test_generated_python_highlight_keeps_its_font_emphasis():
    rules = _parse_rules(_css())
    # The hues are gone. Keywords stay heavier than the fence's inherited weight.
    # The self-hosted face uses 600 for that emphasis; italic still marks comments.
    assert _declarations(rules, ".os-py-kw")["font-weight"] == "600"
    assert _declarations(rules, ".os-py-cmt")["font-style"] == "italic"
    assert _declarations(rules, ".os-py-com")["font-style"] == "italic"


def test_code_palette_has_exactly_one_unconditioned_scope():
    css = _css()
    rules = _parse_rules(css)
    owners = _scopes_declaring(css, ("--os-code-",))
    assert owners == [":root", "[data-theme]"]
    # The palette must not be conditioned on a media query or a feature query:
    # a scope the tests cannot see is a scope nobody checked.
    for selectors, decls, context in rules:
        if any(prop.startswith("--os-code-") for prop in decls):
            assert context == [], f"{selectors} sits inside {context}"
    for selector in owners:
        assert _declarations(rules, selector) is not None


def test_in_bubble_chrome_uses_daisyui_tokens():
    css = _css()
    assert ".os-chat-status" in css
    assert "var(--color-base-content)" in css
    chrome = _chrome_css(css)
    for needle in (
        ".os-handoff-chip",
        ".os-briefing-popover",
        ".os-question-card",
        ".os-question-choice",
        ".os-suggestion-chip",
        ".os-attach-chip",
        ".os-chat-gap",
        ".os-chat-new",
        "var(--color-base-content)",
    ):
        assert needle in css, needle
    lowered = chrome.lower()
    assert "#fff" not in lowered
    assert "#000" not in lowered


def test_bubbles_still_render_safe_markdown():
    bubble = BUBBLE.read_text(encoding="utf-8")
    agent = AGENT_BUBBLE.read_text(encoding="utf-8")
    md = MARKDOWN.read_text(encoding="utf-8")
    html_safe = HTML_SAFE.read_text(encoding="utf-8")
    assert "renderSafeMarkdown" in bubble
    assert 'data-testid="chat-md"' in bubble
    assert "chat-md" in bubble
    assert "chat-md" in agent
    assert "os-chat-md" in agent
    assert "renderSafeMarkdown" in md
    assert "TABLE" in html_safe
    assert "BLOCKQUOTE" in html_safe
    assert "HR" in html_safe

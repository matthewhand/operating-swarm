"""The gold star-in-ring badge: token, scope, and what jsdom cannot see.

Why this file exists
--------------------
``webui/frontend/src/components/__tests__/RoleBadgeIconOverride2060.test.tsx``
asserts the primary badge's glyph is a *composition* — a stroked ring beside a
filled star — and that the role word is still a direct text child of the badge.
Both of those are structure, and structure is what jsdom is good at.

Three things in this change are not structure, and jsdom applies no stylesheet at
all, so nothing rendered in it can see them:

1. **The gold is a token with one value per colour scheme.** A glyph that reads
   only on the light scheme fails the dark one, and the failure is invisible in a
   test that never computes a colour. So: declared in both schemes, with values
   that differ, and no bare hex where the token is applied.
2. **Role colour reaches the badge and nothing else** (``AGENTS.md`` §3). The gold
   is a role colour, so the same rule that governs ``--os-role-primary`` governs
   it, and it is asked here the same way: which rules in the sheet actually APPLY
   the token as a colour. Declaring the token is not painting a rail row, and
   treating those two as the same thing is what made the existing proof report a
   row for a declaration.
3. **The star is legible at the smallest badge size, and the ring does not
   swallow it.** That is a geometry question about two shapes at 8.6px, and the
   answer is in ``scripts/measure-role-badge-gold-2060.mjs`` driving Chromium.
   This file does not guess at it; it asserts the harness is registered and says
   which claims it owns, so a harness that stops running cannot read as one that
   passed.

What is deliberately not here
-----------------------------
No assertion on a literal in ``roleIcons.tsx``, and no class-name assertion. A
glyph's path data is geometry, and geometry is measured — in the browser, against
the compiled cascade, by the harness above.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from helpers.css_rules import declarations, read_css, rule_blocks
from helpers.measure_registry import load_registry

REPO = Path(__file__).resolve().parents[2]
FRONTEND = REPO / "webui" / "frontend"
SPA_CSS = FRONTEND / "src/index.css"
REGISTRY = FRONTEND / "scripts/measureGates.mjs"
HARNESS = FRONTEND / "scripts/measure-role-badge-gold-2060.mjs"
PACKAGE_JSON = FRONTEND / "package.json"

#: The token the star-in-ring is inked with. Named here once so a rename is a
#: deliberate edit to this file rather than a set of greps that find nothing.
GOLD_TOKEN = "--os-role-badge-gold"

#: The sibling token that anchors WHICH block a scope is. Both scheme blocks
#: declare it, and the gold has to live beside it: `index.css` has several rules
#: whose selector list merely CONTAINS `[data-theme="light"]` — including the
#: grouped `html[data-theme="light"], html[data-theme="light"] body { … }` at the
#: top of the file — and taking the first block that mentions the scope reads that
#: one's single `background-color` and concludes the gold is missing from the
#: light scheme. Which block answers "where are the light token overrides" is a
#: question about content, so it is asked about content.
ANCHOR_TOKEN = "--os-role-primary"

#: The element role colour is confined to (``AGENTS.md`` §3).
BADGE_SELECTOR = ".os-agent-role-badge"

#: Every subject a rule may have and still be painting the badge. `data-role-icon`
#: is on the badge, and the composed glyph's parts are inside it.
BADGE_SUBJECT = re.compile(
    r"^\.os-agent-role-badge(\[[^\]]+\])?(?:\s+[a-z-]*path)?$|^svg$|^\.os-role-badge"
)


@pytest.fixture(scope="module")
def css() -> str:
    return read_css(SPA_CSS)


def _scope_block(sheet: str, selector: str) -> str:
    """The ONE block for `selector` that declares the sibling role token.

    Exactly one, or the assertion says so: a sheet with two light override blocks
    is a sheet where "which one is the light scheme's" is a question with two
    answers, and a test that silently picks the first has stopped asking it.
    """
    candidates = [
        block.body for block in rule_blocks(sheet, selector) if ANCHOR_TOKEN in declarations(block.body)
    ]
    assert len(candidates) == 1, (
        f"expected exactly one {selector} block declaring {ANCHOR_TOKEN}, found "
        f"{len(candidates)}. The token overrides for a colour scheme belong in one place; "
        "a second block is a second answer to 'what does this scheme set'."
    )
    return candidates[0]


def _token_value(sheet: str, scope_selector: str, token: str) -> str:
    decls = declarations(_scope_block(sheet, scope_selector))
    assert token in decls, (
        f"{token} is not declared in {scope_selector}. A colour that exists in one "
        "colour scheme only fails in the other, and the failure is invisible until "
        "somebody looks at that scheme."
    )
    return decls[token]


class TestGoldIsATokenInBothSchemes:
    """One hue, two lightnesses — because the schemes do not share a budget."""

    def test_both_schemes_declare_the_gold(self, css: str):
        dark = _token_value(css, ":root", GOLD_TOKEN)
        light = _token_value(css, '[data-theme="light"]', GOLD_TOKEN)
        assert dark.startswith("#") and light.startswith("#"), (
            f"the gold must be a hex VALUE under a token, not an expression: "
            f"dark={dark!r} light={light!r}"
        )

    def test_the_two_schemes_are_different_colours(self, css: str):
        dark = _token_value(css, ":root", GOLD_TOKEN)
        light = _token_value(css, '[data-theme="light"]', GOLD_TOKEN)
        assert dark.lower() != light.lower(), (
            "one colour cannot serve both schemes: a gold that reads on the light "
            "rail is invisible on the dark one, and vice versa"
        )

    def test_the_dark_value_is_the_bright_one_and_the_light_value_is_the_deep_one(
        self, css: str
    ):
        """The ORDER is the claim, not the hues.

        ``AGENTS.md``'s existing role palette works the same way and the CSS says
        so: the dark set is light-on-dark and the light set is dark-on-light. A
        gold that inverted that would be a gold nobody can see.
        """

        def luminance(value: str) -> float:
            raw = value.lstrip("#")
            channels = [int(raw[i : i + 2], 16) / 255 for i in (0, 2, 4)]

            def lin(c: float) -> float:
                return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

            return 0.2126 * lin(channels[0]) + 0.7152 * lin(channels[1]) + 0.0722 * lin(channels[2])

        dark = _token_value(css, ":root", GOLD_TOKEN)
        light = _token_value(css, '[data-theme="light"]', GOLD_TOKEN)
        assert luminance(dark) > 0.3, f"{dark} is not a light-on-dark ink"
        assert luminance(light) < 0.1, f"{light} is not a dark-on-light ink"


class TestRoleColourReachesTheBadgeAndNothingElse:
    """``AGENTS.md`` §3, asked of the new token the way the old one is asked of the old."""

    def _appliers(self, sheet: str) -> list[tuple[str, str]]:
        """Every rule whose body applies the gold AS A COLOUR, as (prelude, body).

        The prelude is read from the block's own range rather than from a greedy
        ``[^{}]+`` sweep from the top of the file, which would swallow the leading
        comment block and make the selector unrecognisable.
        """
        out: list[tuple[str, str]] = []
        for match in re.finditer(r"(?m)^[ \t]*([^\n{}]+)\{([^}]*)\}", sheet):
            prelude, body = match.group(1).strip(), match.group(2)
            if f"color: var({GOLD_TOKEN})" in body.replace("\n", " "):
                out.append((prelude, body))
        return out

    def test_something_actually_applies_it(self, css: str):
        assert self._appliers(css), (
            f"no rule applies {GOLD_TOKEN} as a colour. The token would be "
            "declared in both schemes and reach nothing, which is the shape a dead "
            "token takes."
        )

    def test_only_the_badge_applies_it(self, css: str):
        offenders = []
        for prelude, body in self._appliers(css):
            for subject in prelude.split(","):
                subject = subject.strip()
                if not BADGE_SUBJECT.match(subject):
                    offenders.append(subject)
        assert not offenders, (
            f"role colour reached a subject that is not the badge: {offenders}. "
            "A rail row carrying role fill or a left border is the specific defect "
            "AGENTS.md forbids, and it is invisible in the rail because the row's "
            "own colour wins at equal specificity."
        )

    def test_the_applier_declares_no_raw_hex(self, css: str):
        for prelude, body in self._appliers(css):
            colour = declarations(body).get("color", "")
            assert not re.fullmatch(r"#[0-9a-fA-F]{3,8}", colour), (
                f"{prelude} applies a literal {colour}; the gold is a token so the "
                "two schemes are declared once each"
            )


class TestTheHarnessOwnsTheGeometryHalf:
    """The claims jsdom cannot make are registered, reachable, and named."""

    def test_the_gold_harness_is_registered_as_a_gate(self):
        """An entry inside a comment is not an element of the array.

        This is read by IMPORTING the registry rather than by grepping it, so the
        failure mode that has cost this repository hours twice — a registration
        that parses to nothing while every text-based check passes on the comment
        — is not expressible here.
        """
        gates = {entry["script"]: entry for entry in load_registry()["gates"]}
        assert HARNESS.name in gates, (
            f"{HARNESS.name} is not in GATES. A harness that is not registered is a "
            "harness nobody is asking about, which is indistinguishable from a "
            "harness that passes."
        )
        assert gates[HARNESS.name]["name"], "the registration needs a name to report under"

    def test_the_harness_reports_a_verdict_word(self):
        """``measureGateOutcome`` decides PASS/FAIL from the WORD, not the exit status.

        A harness that prints neither is filed as ``NO MEASUREMENT`` whatever it
        exits with, so a gate can pass while having said nothing.

        The escapes are resolved first, because that is what the runtime does
        before ``classifyGate`` ever sees the bytes. A harness writes
        ``console.error('\\nFAIL')``, so in the SOURCE the character before ``FAIL``
        is an ``n`` and ``\\bFAIL\\b`` does not fire between them — an assertion
        written the obvious way therefore fails on a harness that reports a verdict
        perfectly, which is the same class of bug as a needle that matches a
        comment.
        """
        printed = HARNESS.read_text(encoding="utf-8").replace("\\n", "\n")
        assert re.search(r"\bPASS\b", printed), "the harness never prints a verdict"
        assert re.search(r"\bFAIL\b", printed), "the harness never prints a verdict"
        assert "process.exitCode = 1" in printed, (
            "a measured failure must set a non-zero exit code, or measure:ci reads "
            "it as a pass"
        )

    def test_the_harness_sweeps_both_themes_at_both_text_scales(self):
        """The point of the change is legibility, and legibility has two axes.

        Read out of the harness's own case table rather than restated here: a
        second copy of the list in this file would be a second thing to keep in
        step with the harness, and this file's job is to notice when the harness
        stops sweeping rather than to duplicate what it sweeps.
        """
        source = HARNESS.read_text(encoding="utf-8")
        cases = re.search(r"const CASES = \[(.*?)\]", source, re.S)
        assert cases, "the harness declares no case table"
        body = cases.group(1)
        themes = set(re.findall(r"theme:\s*'([^']+)'", body))
        scales = set(re.findall(r"rootPx:\s*(\d+)", body))
        assert themes == {"light", "dark"}, f"themes swept: {sorted(themes)}"
        assert scales == {"16", "24"}, (
            f"root sizes swept: {sorted(scales)} — 1.5x text is emulated with a 24px "
            "root because font_scale provably does not reach web text on device"
        )

    def test_the_harness_is_runnable_by_name(self):
        pkg = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))
        measure = [cmd for key, cmd in pkg.get("scripts", {}).items() if key.startswith("measure:")]
        assert any(cmd.endswith(HARNESS.name) for cmd in measure), (
            f"no `npm run measure:*` script runs {HARNESS.name}; 'run by hand' has to "
            "be a command and not a memory"
        )

    @pytest.mark.skipif(shutil.which("node") is None, reason="node is required")
    def test_the_registry_module_itself_still_parses(self):
        proc = subprocess.run(
            ["node", str(REGISTRY)],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
            cwd=str(FRONTEND),
        )
        assert proc.returncode == 0, proc.stderr
        payload = json.loads(proc.stdout)
        assert payload["gates"], "the gate list parsed to nothing"
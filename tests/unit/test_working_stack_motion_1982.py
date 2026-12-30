"""The busy-seat rail motion must be a real animation, not a class name (#1982).

``os-agent-row--working-stack`` / ``os-fav-tile--working-stack`` are applied by
``webui/frontend/src/components/sidebar/rowsRender.tsx`` and
``RailSections.tsx`` from the live working registry, and the only thing that
makes a seat *move* is a rule hanging an animation off that class. The two were
checked apart and never met: the rules named ``.os-stacked-avatar--stacked``, a
class only ``components/AvatarStack.tsx`` emits, while every seat that carries
the busy class renders ``GroupAvatar`` or a bare ``AgentAvatar``. The class was
applied, the rule never matched, and a team row on a live fan-out was
pixel-identical to an idle one.

The tests that passed over that did so by asserting ``classList.contains(...)``,
which a div with no styles at all satisfies. So the contract asserted here is
the one a stylesheet can actually break:

* a rule under the busy class declares an ``animation``,
* the ``@keyframes`` block it names is **declared**, and
* that block declares **two or more distinct ``transform`` values**, so it moves.

The last one is what jsdom cannot see and a browser would not report either.
The browser is the only thing that knows whether a keyframe interpolates, so
this asserts against the parsed stops instead — which is also why the frontend
half of this gate lives in
``webui/frontend/src/components/__tests__/seatFaceMotion.ts`` and the reason it
exists at all. A vitest-only assertion would cover nothing: jsdom never loads
``index.css``. This module is the half that runs with no node_modules present.

Reduced motion is a contract here too, and not ``animation: none`` and nothing
else: the preference asks for no motion, not for no state, and a working seat
with no affordance at all reads as broken rather than busy. Same call the avatar
eye indicator makes in ``webui/frontend/src/components/AgentAvatarEyes.tsx``,
which keeps its dots in place and stops moving them.

Reads go through ``tests/helpers/css_rules.py``, which brace-matches a rule body
and rejects a prefix match, so a reformat is not a failure while a dead
selector is. ``index.css`` is ~7,100 lines; a literal needle there is the rotted
assertion this repo keeps replacing.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from helpers.css_rules import (  # noqa: E402
    at_rule_blocks,
    declaration_in,
    declarations,
    read_css,
    rule,
    rule_blocks,
    rule_bodies,
)

INDEX_CSS = Path(__file__).resolve().parents[2] / "webui/frontend/src/index.css"

REDUCED_MOTION = "@media (prefers-reduced-motion: reduce)"

#: Applied by the rail. The classes the rules must hang motion off are read
#: from the rendered DOM by the frontend half; these two are the ones a team
#: row, a remote row and a pinned tile render inside a busy seat, and they are
#: named here so a rule that targets neither is a failure rather than a silence.
BUSY_SLOTS = (".os-team-face", ".os-fav-tile__face")

BUSY_CLASSES = (".os-agent-row--working-stack", ".os-fav-tile--working-stack")

#: The absence gate ``lib/motionPreference.ts`` mirrors onto the root. It is the
#: unset default, so it belongs on the reduced-motion cancellation and nowhere
#: on the breath that should keep playing.
_AVATAR_MOTION_GATE = "html:not([data-avatar-motion='always'])"

_COMMENT = re.compile(r"/\*[\s\S]*?\*/")


def _css() -> str:
    return read_css(INDEX_CSS)


def _busy_preludes(css: str) -> list[str]:
    """Every top-level rule prelude that mentions a busy-seat class.

    Comments are stripped first so a rule documented in prose cannot be read as
    a rule, which is the whole point of parsing rather than grepping.
    """
    flat = _COMMENT.sub(" ", css)
    out: list[str] = []
    for match in re.finditer(r"([^{}]+)\{", flat):
        prelude = match.group(1).strip()
        if any(cls in prelude for cls in BUSY_CLASSES):
            out.append(prelude)
    return out


def _busy_slot(css: str, slot: str) -> str | None:
    """``slot`` when a busy-seat rule names it as a descendant, else ``None``.

    The grouped prelude is ``… .os-team-face, … .os-fav-tile__face``, so the
    lookup is by compound, not by whole-selector text: the two selectors are
    separate rules and either can be the one that dies.
    """
    for prelude in _busy_preludes(css):
        compounds = prelude.replace(",", " ").split()
        if slot in compounds and any(cls in compounds for cls in BUSY_CLASSES):
            return slot
    return None


def _animation_of(css: str, slot: str) -> str:
    """The seat's motion declaration, skipping the reduced-motion cancellation.

    ``rule_bodies`` returns source order, so the base rule is reached before the
    media block that cancels it; asking for the first non-``none`` value keeps
    the two apart without parsing the cascade.
    """
    for body in rule_bodies(css, slot):
        value = declarations(body).get("animation")
        if value and value.strip() != "none":
            return value
    return ""


def _keyframes_name(animation: str) -> str | None:
    """The keyframes block an ``animation`` shorthand names, or ``None``.

    Takes the declaration VALUE, which is what ``declarations()`` hands back. An
    ``animation`` shorthand leads with the name; ``none`` is the cancellation,
    not a block.
    """
    match = re.match(r"\s*([A-Za-z_][\w-]*)", animation)
    if not match:
        return None
    return None if match.group(1) == "none" else match.group(1)


def test_the_busy_seat_classes_are_still_used_by_the_sheet() -> None:
    """A guard, not the fix.

    If this fails, the rail stopped applying the class and every assertion below
    is answering a question about nothing. It passed while the rules were dead,
    which is exactly why it cannot stand alone.
    """
    preludes = _busy_preludes(_css())
    assert preludes, (
        "no rule in index.css mentions "
        f"{BUSY_CLASSES} — a seat with a worker running animates nothing"
    )


def test_every_rendered_busy_slot_has_a_declared_animation() -> None:
    """The seat's face slot must be animated by a keyframes block that exists.

    ``animation: none`` does not count, and neither does an ``animation`` naming
    a keyframes block the sheet never declares: the browser drops such a rule
    silently, so a rule left pointing at a deleted block is a seat that does not
    move and no test that only reads the name would ever say so.
    """
    css = _css()
    missing: list[str] = []
    for slot in BUSY_SLOTS:
        selector = _busy_slot(css, slot)
        if selector is None:
            missing.append(f"{slot}: no busy-seat rule targets it")
            continue
        animation = _animation_of(css, selector)
        name = _keyframes_name(animation)
        if name is None:
            missing.append(f"{slot}: {selector} declares no animation")
        elif not rule(css, f"@keyframes {name}"):
            missing.append(f"{slot}: names @keyframes {name}, which is not declared")
    assert not missing, "; ".join(missing)


def test_the_busy_seat_keyframes_actually_move() -> None:
    """A keyframes block with one transform is a still frame animated forever.

    This is the assertion that goes red when the stops are flattened, and it is
    the one a renderer would be needed for otherwise: nothing in jsdom, and
    nothing in a `classList` check, can tell a moving keyframe from a still one.
    The browser is the only thing that knows, so the stops are read instead.
    """
    css = _css()
    names: set[str] = set()
    for slot in BUSY_SLOTS:
        resolved = _busy_slot(css, slot)
        if resolved is None:
            continue
        name = _keyframes_name(_animation_of(css, resolved))
        if name:
            names.add(name)
    assert names, "no busy-seat slot declares a keyframes animation"
    for name in sorted(names):
        body = rule(css, f"@keyframes {name}")
        assert body, f"@keyframes {name} is named but not declared"
        transforms = re.findall(r"transform:\s*([^;}]+)", body)
        assert transforms, f"@keyframes {name} declares no transform, so nothing moves"
        assert len({t.strip() for t in transforms}) >= 2, (
            f"@keyframes {name} declares one transform ({transforms[0].strip()!r}) — "
            "the browser would animate a still frame forever"
        )


def _compounds_targeting(prelude: str, slot: str) -> list[str]:
    """Selector compounds in ``prelude`` that name ``slot`` under a busy class.

    Comments are removed first. The block comment above the breath quotes the
    gate and both slot names, and ``rule_blocks`` keeps that comment in the
    prelude because it sits between the previous ``}`` and the selector. Left
    in, the prose would count as a gate. A grouped prelude is split on
    commas so one slot cannot borrow the other compound's gate.
    """
    text = _COMMENT.sub(" ", prelude)
    found: list[str] = []
    for part in text.split(","):
        compound = re.sub(r"\s+", " ", part).strip()
        if not compound:
            continue
        parts = compound.split(" ")
        if slot in parts and any(cls in parts for cls in BUSY_CLASSES):
            found.append(compound)
    return found


def _inside_reduced_motion(css: str, offset: int) -> bool:
    for block in at_rule_blocks(css, "@media"):
        if not (block.start < offset < block.end):
            continue
        flat = re.sub(r"\s+", "", block.prelude).lower()
        if "prefers-reduced-motion:reduce" in flat:
            return True
    return False


def _avatar_motion_gate_failures(css: str) -> list[str]:
    """Each busy slot's breath is ungated; its reduced-motion cancel wears the gate.

    The breath is the rule whose ``animation`` is not ``none``. The cancellation
    is the rule inside ``prefers-reduced-motion: reduce`` whose ``animation`` is
    ``none``. Partitioning every prelude into "mentions the attribute" and
    "does not" stays green when those two rules swap gates: the breath is
    silenced for the unset default, and both partitions are still non-empty.
    """
    failures: list[str] = []
    saw_breath: set[str] = set()
    saw_cancel: set[str] = set()
    for slot in BUSY_SLOTS:
        for block in rule_blocks(css, slot):
            compounds = _compounds_targeting(block.prelude, slot)
            if not compounds:
                continue
            animation = declarations(block.body).get("animation", "").strip()
            reduced = _inside_reduced_motion(css, block.start)
            for compound in compounds:
                wears = compound.split(" ", 1)[0] == _AVATAR_MOTION_GATE
                if reduced and animation == "none":
                    saw_cancel.add(slot)
                    if not wears:
                        failures.append(
                            f"{slot}: reduced-motion cancellation does not wear "
                            f"{_AVATAR_MOTION_GATE}: {compound}"
                        )
                elif animation and animation != "none":
                    saw_breath.add(slot)
                    if wears or "data-avatar-motion" in compound:
                        failures.append(
                            f"{slot}: enabling breath wears the avatar-motion "
                            f"gate: {compound}"
                        )
    for slot in BUSY_SLOTS:
        if slot not in saw_breath:
            failures.append(f"{slot}: no ungated enabling breath")
        if slot not in saw_cancel:
            failures.append(f"{slot}: no gated reduced-motion cancellation")
    return failures


def test_the_busy_motion_sits_behind_the_avatar_motion_gate() -> None:
    """The reduced-motion cancellation wears the avatar-motion gate.

    ``lib/motionPreference.ts`` is the single source of truth for avatar motion
    and mirrors the operator's opt-in onto the root as
    ``data-avatar-motion="always"``.

    The enabling breath must not wear that gate: the attribute is the unset
    default, so gating the breath silences a working seat for everyone who did
    not save ``system``. The reduced-motion cancellation is the only place the
    gate belongs. Each slot is checked on its own compound, against the rule
    whose ``animation`` is the breath and the rule whose ``animation`` is
    ``none`` inside ``prefers-reduced-motion``.
    """
    failures = _avatar_motion_gate_failures(_css())
    assert not failures, "; ".join(failures)


def test_reduced_motion_stops_the_busy_seat_motion() -> None:
    """The motion has to stop, or the preference is a lie."""
    css = _css()
    for slot in BUSY_SLOTS:
        selector = _busy_slot(css, slot)
        assert selector is not None, f"{slot}: no busy-seat rule targets it"
        assert (
            declaration_in(css, slot, "animation", within=REDUCED_MOTION) == "none"
        ), f"prefers-reduced-motion does not stop the motion on {slot}"


def test_reduced_motion_keeps_a_static_busy_mark() -> None:
    """No motion, but still a state.

    ``prefers-reduced-motion`` asks for no motion, not for no state. Cancelling
    the animation and leaving nothing behind makes a busy seat read as broken —
    the same reason the avatar eye indicator keeps its dots in place.
    """
    css = _css()
    for slot in BUSY_SLOTS:
        assert declaration_in(css, slot, "animation", within=REDUCED_MOTION) == "none"
        still = [
            prop
            for prop in ("box-shadow", "outline", "background-color", "border")
            if declaration_in(css, slot, prop, within=REDUCED_MOTION)
        ]
        assert still, (
            f"under prefers-reduced-motion {slot} has no animation and nothing "
            "else either — a working seat would read as broken rather than busy"
        )


def test_no_busy_seat_rule_targets_the_stacked_avatar_widget() -> None:
    """The regression itself, pinned by name.

    ``.os-stacked-avatar--stacked`` is emitted only by ``components/AvatarStack.tsx``
    and only on the scale-out path inside an agent row. No team row, remote row
    or pinned tile renders it, so a rule naming it under a busy-seat class is
    dead by construction — which is what this file's other tests failed to see.
    """
    offenders = [
        prelude
        for prelude in _busy_preludes(_css())
        if ".os-stacked-avatar" in prelude
    ]
    assert not offenders, (
        "these busy-seat rules target the stacked-avatar widget, which no "
        f"busy seat renders: {offenders}"
    )


def test_the_busy_seat_rules_use_theme_tokens_only() -> None:
    """AGENTS.md §3: theme tokens, never a raw hex."""
    css = _css()
    offenders = [
        f"{slot}: {declaration_in(css, slot, 'box-shadow', within=REDUCED_MOTION)}"
        for slot in BUSY_SLOTS
        if (
            (value := declaration_in(css, slot, "box-shadow", within=REDUCED_MOTION))
            and re.search(r"#[0-9a-fA-F]{3,8}\b", value)
        )
    ]
    assert not offenders, f"raw colour literal in the busy-seat ring: {offenders}"


def test_the_file_still_parses() -> None:
    """The append must not be able to clobber a neighbour's block."""
    text = _css()
    assert text.count("{") == text.count("}"), "unbalanced braces in index.css"
    assert text.rstrip().endswith("}")
    assert ".os-agent-row" in text
    assert _COMMENT.sub(" ", text).count("@keyframes") > 0
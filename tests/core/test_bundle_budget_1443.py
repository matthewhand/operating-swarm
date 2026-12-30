"""#1443 — production SPA bundle budget is a hard build gate."""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[2]
FRONTEND = REPO / "webui" / "frontend"
PACKAGE = FRONTEND / "package.json"
BUDGET = FRONTEND / "bundle-budget.json"
SCRIPT = FRONTEND / "scripts" / "bundle-budget.mjs"
WORKFLOWS = REPO / ".github" / "workflows"
POSE = FRONTEND / "src" / "lib" / "robot3d" / "posePlayer.ts"
AVATAR = FRONTEND / "src" / "components" / "Robot3DAvatar.tsx"
# Value import, side-effect import, dynamic import(), and require()/require.resolve().
# Whitespace is optional. Block and line comments may sit between the keyword and
# the specifier (including `@vite-ignore`). Grouping parens count:
# import(('three')), import(/* @vite-ignore */ ('three')).
# Opening and closing quotes must match.
# The gap is atomic. Without `?>` the engine may re-enter the loop and re-split what
# it already matched, and every re-splitting is a branch it must explore before it can
# reject the match: N whitespace characters have 2**(N-1) ways to be partitioned into
# `\s+` runs, and N block comments have 2**(N-1) ways to be grouped, because
# `[\s\S]*?\*/` can end at any later `*/`. This repository writes prose in its source
# and writes comments in it too, so both shapes are one keystroke away:
# `webui/frontend/src/lib/agentModelDefault.ts` carries a markdown table row with 34
# spaces after `from`, which made a single `search()` on that one 6.7 kB file outrun
# pytest's 600s hang guard on its own. An atomic group commits each iteration, so the
# loop has one way through instead of 2**(N-1).
# test_three_gap_agrees_with_the_shipped_pattern_on_well_formed_gaps pins the strings it
# still accepts; test_three_gap_stops_swallowing_code_inside_a_comment pins the one class
# it stops accepting; test_three_gap_cannot_be_re_entered pins the cost.
# Keep in sync with THREE_SPEC in webui/frontend/src/lib/__tests__/bundleBudget1443.test.ts.
_GAP = r"""(?>\s+|/\*[\s\S]*?\*/|//[^\n\r]*)*"""
_SPEC = r"""three(?:/[^'"`]*)?"""
# Call paren, then any extra grouping parens before the specifier.
_OPEN = rf"""\({_GAP}(?:\({_GAP})*"""
_THREE_SPEC = re.compile(
    rf"""(?:\bfrom{_GAP}(['"`]){_SPEC}\1"""
    rf"""|\bimport{_GAP}{_OPEN}(['"`]){_SPEC}\2"""
    rf"""|\bimport{_GAP}(['"`]){_SPEC}\3"""
    rf"""|\brequire{_GAP}(?:\.{_GAP}resolve{_GAP})?{_OPEN}(['"`]){_SPEC}\4)"""
)
# The shipped gap, kept ONLY as the oracle for the equivalence test below. It accepts
# the same strings and costs 2**(N-1) in a run of N whitespace characters or a chain of
# N block comments, so it must never be handed anything larger than the short shapes
# `_gap_shapes` builds.
_SHIPPED_GAP = r"""(?:\s+|/\*[\s\S]*?\*/|//[^\n\r]*)*"""
_SHIPPED_OPEN = rf"""\({_SHIPPED_GAP}(?:\({_SHIPPED_GAP})*"""
_SHIPPED_THREE_SPEC = re.compile(
    rf"""(?:\bfrom{_SHIPPED_GAP}(['"`]){_SPEC}\1"""
    rf"""|\bimport{_SHIPPED_GAP}{_SHIPPED_OPEN}(['"`]){_SPEC}\2"""
    rf"""|\bimport{_SHIPPED_GAP}(['"`]){_SPEC}\3"""
    rf"""|\brequire{_SHIPPED_GAP}(?:\.{_SHIPPED_GAP}resolve{_SHIPPED_GAP})?{_SHIPPED_OPEN}(['"`]){_SPEC}\4)"""
)


def test_package_json_build_runs_the_budget_gate():
    data = json.loads(PACKAGE.read_text(encoding="utf-8"))
    scripts = data["scripts"]
    assert scripts["build"] == "vite build && node scripts/bundle-budget.mjs"
    assert scripts["build:demo"] == "vite build --mode demo && node scripts/bundle-budget.mjs"
    assert scripts["check:bundle"] == "node scripts/bundle-budget.mjs"
    assert "sk-" not in PACKAGE.read_text(encoding="utf-8")


def test_checked_in_budget_has_positive_limits():
    data = json.loads(BUDGET.read_text(encoding="utf-8"))
    assert data["issue"] == 1443
    for key in ("initialJsGzipBytes", "initialCssGzipBytes", "anyJsGzipBytes"):
        assert isinstance(data[key], int) and data[key] > 0
    assert "WebGLRenderer" in data["forbidInInitialJs"]
    # First-load JS is ~503 KiB gzip today; the budget is a ceiling, not a
    # shrink ticket. Keep it above the current size and below 1 MiB gzip.
    assert 500_000 <= data["initialJsGzipBytes"] <= 1_000_000


def test_no_new_pull_request_workflow_for_the_budget():
    """Actions minutes stay on the existing vitest / tsc-ratchet jobs (#250)."""
    extra = []
    for path in sorted(WORKFLOWS.glob("*.yml")):
        if "bundle" not in path.name.lower() and "budget" not in path.name.lower():
            continue
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        on = data.get("on") or data.get(True) or {}
        keys = {on} if isinstance(on, str) else set(on) if isinstance(on, list) else set(on)
        if "pull_request" in keys or "push" in keys:
            extra.append(path.name)
    assert extra == []


def test_three_import_pattern_catches_dynamic_and_subpath():
    assert _THREE_SPEC.search("import * as THREE from 'three'")
    assert _THREE_SPEC.search('from "three/addons/controls/OrbitControls.js"')
    assert _THREE_SPEC.search("const t = await import('three')")
    assert _THREE_SPEC.search("import 'three'")
    assert _THREE_SPEC.search('import "three/addons/controls/OrbitControls.js"')
    assert _THREE_SPEC.search("import(/* @vite-ignore */ 'three')")
    assert _THREE_SPEC.search("require('three')")
    assert _THREE_SPEC.search("await import(`three`)")
    assert _THREE_SPEC.search("import('../lib/robot3d/posePlayer')") is None
    assert _THREE_SPEC.search("import('three-stdlib')") is None
    assert _THREE_SPEC.search("from 'not-three'") is None
    assert _THREE_SPEC.search('from "three\'') is None
    # #1540 still missed a missing space, a comment between tokens, and require.resolve.
    for sample in (
        'import"three"',
        "import'three'",
        "import`three`",
        'import{WebGLRenderer}from"three"',
        "import /* side */ 'three'",
        "import // side\n'three'",
        "import(// @vite-ignore\n  'three')",
        "import /* c */ ('three')",
        "require.resolve('three')",
        "import('three/build/three.core.js')",
        'from"three"',
        "import/*c*/'three'",
        "import(('three'))",
        "import(/* @vite-ignore */ ('three'))",
        "import((('three/webgpu')))",
        "require(('three'))",
        "require.resolve(('three'))",
    ):
        assert _THREE_SPEC.search(sample), sample
    for sample in (
        'import"three-stdlib"',
        "require.resolve('three-stdlib')",
        "important('three')",
        "requires('three')",
        "import /* 'three' */ 'react'",
        "import('three.js')",
        "import('./three-player')",
        "import { three } from 'react'",
        "import(('three-stdlib'))",
        "import(get('three'))",
        "require.resolve(path.join('three'))",
    ):
        assert _THREE_SPEC.search(sample) is None, sample


def _gap_shapes() -> list[str]:
    """Keyword x gap x paren x quote x specifier shapes, gaps built the way code writes them.

    Comment bodies carry no `(`, `)`, `*/` or quote, because a gap that has to jump
    across one of those is not a gap -- that is the single class the atomic gap stops
    accepting, and `test_three_gap_stops_swallowing_code_inside_a_comment` says so
    explicitly rather than leaving it buried in a comparison. Whitespace runs are capped
    at three characters and comment chains at four, which is already four partitions
    each and keeps the oracle, which costs 2**(N-1), instant.
    """
    keywords = {
        # `from` and `export` have no call form in the pattern, so they get no parens;
        # putting a paren behind them is the same "swallow code" shape as below.
        "import": ["", "(", "((", " ( /* c */ ", "(( /*a*/ /*b*/ ", "(\n  /* c */\n  "],
        "from": [""],
        "export": [""],
        "require": ["", "(", "((", " ( /* c */ ", "(\n  /* c */\n  "],
        "require.resolve": ["", "(", "((", " ( /* c */ "],
    }
    gaps = [
        "",
        " ",
        "  ",
        " \t ",
        "\n",
        " \n ",
        "/*c*/",
        " /* c */ ",
        "// c\n ",
        "/*a*/ /*b*/ ",
        "/*a*/ /*b*/ /*c*/ /*d*/ ",
        "//a\n //b\n ",
        " /*a*/\t//b\n /*c*/ ",
        "/*a*//*b*//*c*//*d*/",
        "/* @vite-ignore */",
        " /* eslint-disable-next-line */ ",
    ]
    quotes = ["'", '"', "`"]
    specs = ["three", "three/addons/x.js", "'three'", "three-stdlib", "react", "./local"]
    return [
        f"{kw}{gap}{op}{q}{spec}{q}"
        for kw, opens in keywords.items()
        for gap in gaps
        for op in opens
        for q in quotes
        for spec in specs
    ]


def test_three_gap_agrees_with_the_shipped_pattern_on_well_formed_gaps():
    """`_GAP` is atomic now, for cost. Prove the set of strings it accepts did not move
    with it, by running both patterns over every keyword/gap/paren/quote/specifier shape
    and comparing verdicts.

    The verdict counts are asserted as well: two patterns that agreed by both always
    matching, or both always missing, would pass the comparison while proving nothing.
    """
    hits = misses = 0
    for shape in _gap_shapes():
        assert bool(_THREE_SPEC.search(shape)) == bool(_SHIPPED_THREE_SPEC.search(shape)), shape
        hits += bool(_THREE_SPEC.search(shape))
        misses += not _THREE_SPEC.search(shape)
    assert hits and misses, (hits, misses)


def test_three_gap_stops_swallowing_code_inside_a_comment():
    """The one behaviour change, named rather than buried.

    `\\*\\*[\\s\\S]*?\\*/` can close at any *later* `*/`, so the shipped gap could match a
    shape whose gap had to swallow `)` and a second comment whole -- and that is the same
    freedom that makes it 2**(N-1). Committing each iteration gives that up. No import
    statement needs it: between `from`/`import`/`require` and its specifier there is
    whitespace and comments, and parens only in the `import(...)` form, which `_OPEN`
    spells out. Asserted here so the narrowing is visible instead of inferred.
    """
    swallow = "import( /*a*/ /*b*/ ) ( /*c*/ 'three'"
    assert _SHIPPED_THREE_SPEC.search(swallow)
    assert _THREE_SPEC.search(swallow) is None
    # The paren-only forms, which are what an import actually writes, are unaffected.
    assert _THREE_SPEC.search("import /*a*/ /*b*/ ( /*c*/ 'three')")
    assert _THREE_SPEC.search("import /*a*/ ( /*b*/ /*c*/ 'three')")
    assert _THREE_SPEC.search("import( /*a*/ /*b*/ /*c*/ 'three')")


# Whitespace and comments are separate blowups and the gap has to close both, so the
# probes are separate too. Each is bounded by the assertion below rather than by a
# timeout, so a regression is a failure with a number on it. The counts are chosen so
# the shipped gap costs seconds on each: 30 spaces was 21.98s, 25 comment segments 3.89s.
_GAP_COST_PROBES = {
    "whitespace": "from" + " " * 30 + "|",
    "block comments": "import(" + "/* c */ " * 25 + "x",
}


@pytest.mark.parametrize("shape", sorted(_GAP_COST_PROBES))
def test_three_gap_cannot_be_re_entered(shape):
    r"""Cost, not semantics: a run the gap already matched must not be re-partitioned.

    `agentModelDefault.ts` has a markdown table row 34 spaces after `from`, and
    `[\s\S]*?\*/` can close at any later `*/`, so a chain of comments is the same
    hazard. Under the shipped gap the two probes cost 21.98s and 3.89s; when the gap
    is atomic they cost single-digit microseconds, so the 0.25s bound has ~3e4x of
    headroom and a loaded host cannot turn a microsecond into 250 ms.
    """
    probe = _GAP_COST_PROBES[shape]
    started = time.perf_counter()
    assert _THREE_SPEC.search(probe) is None
    elapsed = time.perf_counter() - started
    assert elapsed < 0.25, f"{elapsed:.3f}s to reject a {len(probe)}-char {shape} probe"


def test_three_gap_still_matches_through_an_atomic_iteration():
    """The atomic group commits each iteration, so prove a match can still span one."""
    assert _THREE_SPEC.search("import/* a *//* b */ 'three'")
    assert _THREE_SPEC.search("import   // @vite-ignore\n   ('three')")
    assert _THREE_SPEC.search("require.resolve /* x */ (('three'))")
    assert _THREE_SPEC.search("import/* 'three' */ 'react'") is None


def _three_import_hits(src: Path) -> list[str]:
    """Source files under `src` that name the `three` package, repo-relative to `src`.

    Deliberately a function of its argument, re-walked on every call: a tree
    inventory captured once at import time cannot see a file that a later test
    creates, which would turn this guard into a test of its own snapshot.
    """
    hits = []
    for path in src.rglob("*.ts*"):
        if "__tests__" in path.parts:
            continue
        text = path.read_text(encoding="utf-8")
        if _THREE_SPEC.search(text):
            hits.append(path.relative_to(src).as_posix())
    return hits


def test_three_stays_on_the_lazy_pose_player():
    pose = POSE.read_text(encoding="utf-8")
    avatar = AVATAR.read_text(encoding="utf-8")
    assert _THREE_SPEC.search(pose)
    assert _THREE_SPEC.search(avatar) is None
    assert "import('../lib/robot3d/posePlayer')" in avatar

    assert _three_import_hits(FRONTEND / "src") == ["lib/robot3d/posePlayer.ts"]


def test_three_scan_sees_a_source_file_created_after_the_module_was_imported(tmp_path: Path):
    """The scan has no inventory to go stale, so a new offender is still an offender."""
    src = tmp_path / "src"
    (src / "lib").mkdir(parents=True)
    (src / "lib" / "clean.ts").write_text("export const a = 1\n", encoding="utf-8")
    assert _three_import_hits(src) == []

    offender = src / "lib" / "LateOffender.ts"
    offender.write_text("import * as THREE from 'three'\n", encoding="utf-8")
    assert _three_import_hits(src) == ["lib/LateOffender.ts"]
    # And the answer is recomputed, not memoised on the way that just passed.
    assert _three_import_hits(src) == ["lib/LateOffender.ts"]

    offender.unlink()
    assert _three_import_hits(src) == []


def _write_dist(root: Path, *, initial_js: str, extra_js: dict[str, str] | None = None) -> None:
    assets = root / "assets"
    assets.mkdir(parents=True)
    (root / "index.html").write_text(
        '<!DOCTYPE html><html><head>'
        '<script type="module" src="/assets/index.js"></script>'
        '<link rel="stylesheet" href="/assets/index.css">'
        "</head><body></body></html>\n",
        encoding="utf-8",
    )
    (assets / "index.js").write_text(initial_js, encoding="utf-8")
    (assets / "index.css").write_text("body{color:red}", encoding="utf-8")
    for name, body in (extra_js or {}).items():
        (assets / name).write_text(body, encoding="utf-8")


def _run_budget(dist: Path, budget: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["node", str(SCRIPT), "--dist", str(dist), "--budget", str(budget)],
        cwd=str(FRONTEND),
        capture_output=True,
        text=True,
        check=False,
        env={**os.environ, "SWARM_SKIP_DOTENV": "1"},
    )


def test_fixture_under_budget_passes(tmp_path: Path):
    dist = tmp_path / "dist"
    _write_dist(dist, initial_js='window.app="chat"', extra_js={"posePlayer.js": "class WebGLRenderer {}"})
    budget = tmp_path / "budget.json"
    budget.write_text(
        json.dumps(
            {
                "issue": 1443,
                "initialJsGzipBytes": 80,
                "initialCssGzipBytes": 80,
                "anyJsGzipBytes": 200,
                "forbidInInitialJs": ["WebGLRenderer"],
            }
        ),
        encoding="utf-8",
    )
    proc = _run_budget(dist, budget)
    assert proc.returncode == 0, proc.stderr or proc.stdout
    assert "bundle-budget: PASS" in proc.stdout


def test_fixture_over_budget_fails(tmp_path: Path):
    dist = tmp_path / "dist"
    _write_dist(dist, initial_js=os.urandom(400).decode("latin1"))
    budget = tmp_path / "budget.json"
    budget.write_text(
        json.dumps(
            {
                "issue": 1443,
                "initialJsGzipBytes": 80,
                "initialCssGzipBytes": 80,
                "anyJsGzipBytes": 200,
                "forbidInInitialJs": ["WebGLRenderer"],
            }
        ),
        encoding="utf-8",
    )
    proc = _run_budget(dist, budget)
    assert proc.returncode == 1
    out = (proc.stderr or "") + (proc.stdout or "")
    assert "bundle-budget: FAIL" in out
    assert "initial JS gzip" in out


def test_three_fingerprint_in_initial_js_fails(tmp_path: Path):
    dist = tmp_path / "dist"
    _write_dist(dist, initial_js="function WebGLRenderer(){}")
    budget = tmp_path / "budget.json"
    budget.write_text(
        json.dumps(
            {
                "issue": 1443,
                "initialJsGzipBytes": 5000,
                "initialCssGzipBytes": 80,
                "anyJsGzipBytes": 5000,
                "forbidInInitialJs": ["WebGLRenderer"],
            }
        ),
        encoding="utf-8",
    )
    proc = _run_budget(dist, budget)
    assert proc.returncode == 1
    out = (proc.stderr or "") + (proc.stdout or "")
    assert "WebGLRenderer" in out
    assert "ADR-008" in out


def _eager_settings_sheet_offenders(src: Path) -> list[tuple[Path, str]]:
    """Files under `src` that statically import `SettingsSheet`, with the line.

    Re-walked on every call for the same reason as `_three_import_hits`: there is
    no import-time inventory for a newly added eager import to hide behind.
    """
    offenders = []
    for path in src.rglob("*"):
        if path.suffix not in {".ts", ".tsx"}:
            continue
        if "__tests__" in path.parts or ".test." in path.name:
            continue
        if path.name == "SettingsSheet.tsx":
            continue
        text = path.read_text(encoding="utf-8")
        for line in text.splitlines():
            stripped = line.strip()
            if not stripped.startswith("import ") and not stripped.startswith("export "):
                continue
            if " from " not in stripped or "SettingsSheet" not in stripped:
                continue
            if "settings/kernel" in stripped:
                continue
            offenders.append((path, stripped))
    return offenders


def test_eager_graph_does_not_statically_import_settings_sheet():
    """A static import of SettingsSheet.tsx cancels the lazy boundary."""
    offenders = [
        f"{path.relative_to(REPO)}: {line}"
        for path, line in _eager_settings_sheet_offenders(FRONTEND / "src")
    ]
    assert offenders == []


def test_eager_settings_sheet_scan_sees_a_source_file_created_after_import(tmp_path: Path):
    """A second eager import added later is found, not swallowed by a cached walk."""
    src = tmp_path / "src"
    (src / "components").mkdir(parents=True)
    (src / "components" / "Navbar.tsx").write_text("export const Navbar = 1\n", encoding="utf-8")
    assert _eager_settings_sheet_offenders(src) == []

    offender = src / "components" / "AppShell.tsx"
    offender.write_text(
        "import SettingsSheet from './settings/SettingsSheet'\nexport const AppShell = 1\n",
        encoding="utf-8",
    )
    found = _eager_settings_sheet_offenders(src)
    assert [path.name for path, _ in found] == ["AppShell.tsx"]
    assert found[0][1] == "import SettingsSheet from './settings/SettingsSheet'"

    # The kernel re-export is the one eager reference the guard allows.
    offender.write_text(
        "export { default as SettingsSheet } from './settings/kernel/SettingsSheet'\n",
        encoding="utf-8",
    )
    assert _eager_settings_sheet_offenders(src) == []


def test_routines_delete_is_not_an_ineffective_dynamic_import():
    text = (FRONTEND / "src" / "components" / "RoutineEditorDialog.tsx").read_text(encoding="utf-8")
    assert "import('../lib/routines')" not in text
    assert "await import('../lib/routines')" not in text
    assert "deleteRoutine" in text


def test_main_chunk_minified_budget_fails_when_gzip_would_pass(tmp_path: Path):
    """#1443 acceptance is minified bytes, so a highly compressible chunk still fails."""
    dist = tmp_path / "dist"
    _write_dist(dist, initial_js="x" * 50_000)
    budget = tmp_path / "budget.json"
    budget.write_text(
        json.dumps(
            {
                "issue": 1443,
                "initialJsGzipBytes": 80_000,
                "initialCssGzipBytes": 80_000,
                "anyJsGzipBytes": 80_000,
                "mainChunkMinifiedBytes": 1_000,
                "forbidInInitialJs": ["WebGLRenderer"],
            }
        ),
        encoding="utf-8",
    )
    proc = _run_budget(dist, budget)
    assert proc.returncode == 1
    out = (proc.stderr or "") + (proc.stdout or "")
    assert "main chunk index.js minified 50000 exceeds budget 1000" in out


def test_vite_manual_chunks_and_dynamic_import_gate():
    vite = (FRONTEND / "vite.config.ts").read_text(encoding="utf-8")
    assert "manualChunks" in vite
    assert "INEFFECTIVE_DYNAMIC_IMPORT" in vite


def test_app_lazy_loads_proof_pages_from_proof_paths():
    app = (FRONTEND / "src" / "App.tsx").read_text(encoding="utf-8")
    assert "from './pages/proofPaths'" in app
    assert "lazy(() => import('./pages/EngineSwitchProof1324'))" in app
    assert "lazy(() => import('./pages/Ia1447Proof'))" in app
    assert "import EngineSwitchProof1324 from" not in app
    assert "import Ia1447Proof," not in app

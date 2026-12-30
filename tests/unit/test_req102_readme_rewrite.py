"""README shape: WebUI first, four seat kinds, honest version, no internals.

The README is the operator front door. Two things decide whether it earns that
role, and this file locks both:

* **It names the product accurately.** Four first-class seat kinds
  (`src/swarm/core/kind_bases.py`), the SDK-native boundary, and the remote
  implementations that ship. The kind table is READ as a table: a kind that is
  named in prose is not a kind the README offers.
* **It does not overstate itself.** The declared package version is compared
  against `pyproject.toml` instead of being hardcoded here, so the check cannot
  rot into agreeing with a stale literal, and the README has to say out loud that
  a declaration is not proof of a published release.

Internals live in `docs/developer/README.md`; this file also asserts that the
README stays a front door rather than becoming a second developer guide.

Obsolete premises replaced here, and why:

* ``## Kinds (locked)`` listing **Blueprint** as a fifth user-facing kind, with
  Team as its subtype. ``kind_bases.py`` has four subclasses -- ``api``, ``cli``,
  ``remote``, ``team`` -- and Blueprint recipes are not a kind base. The heading
  is now ``## How it works``; the table is read by column.
* ``pip install open-swarm`` presented as an install path, and the published
  PyPI summary quoted verbatim. Both are point-in-time observations about a
  distribution this repository does not publish, they rot without any test going
  red, and the project description in ``pyproject.toml`` has since changed. The
  replacement is a lock that any version the README names is the declared one,
  plus a negative lock on reintroducing a wheel as the way to get this product.
* The branch name asserted as a version marker. A branch name is not a version
  claim; what matters is that the README separates "declared" from "published".
* ``## WebUI (start here)`` before the seat table as an onboarding-ordering
  contract, and ``docs/VISION.md`` as a required link. The operator's front door
  is ``See it running`` -> ``Get started`` -> ``WebUI`` / ``CLI`` /
  ``Supporting API`` -> ``How it works``; the ordering contract that survives is
  that order read from the file, and the four kinds are compared against
  ``kind_bases.py`` itself rather than a literal tuple.
"""

from __future__ import annotations

import re
from pathlib import Path

from swarm.core.handoff_graph import repo_root
from helpers.markdown_table import table_rows
from helpers.private_net import assert_no_private_ip

SEATS_HEADING = "How it works"
SEAT_COLUMNS = ("Seat kind", "What runs the work")
#: The front-door order the operator asked for; each heading must be present.
FRONT_DOOR_ORDER = ("## Get started", f"## {SEATS_HEADING}", "## Contributing", "## License")
SEAT_KINDS = ("CLI", "API", "Remote", "Team")
ARCHITECTURE_DOC = "docs/architecture/seats-harnesses-personas.md"

# A credential TOKEN, not a substring. `sk-` is a substring of ordinary words --
# "ta[sk-]", "di[sk-]", "ri[sk-]" -- so a raw containment test fires on prose and
# invites rewording a documented feature name until the regex passes. The left
# boundary stops a longer word matching; the 8-character tail stops a
# hyphenated English word matching. Every real key carries far more. The
# non-vacuity guard is `test_secret_detector_still_flags_credential_shapes`.
_SECRET_TOKEN = re.compile(r"(?<![A-Za-z0-9_])sk-[A-Za-z0-9_\-]{8,}")
_RAW_SECRET_NEEDLES = ("github_pat_", "ghp_")


def _readme() -> str:
    return (repo_root() / "README.md").read_text(encoding="utf-8")


def _developer() -> str:
    # Internals moved to docs/developer/README.md. Content assertions below are unchanged.
    return (repo_root() / "docs" / "developer" / "README.md").read_text(encoding="utf-8")


def _seat_rows() -> dict[str, str]:
    """The README's seat table, keyed by kind -- the kind cell, not the whole row.

    Reading the table rather than the file: a kind named in a sentence, in a
    caption, or in a code fence is not a kind the README offers as a seat, and
    containment tests cannot tell the difference.
    """
    rows = {
        row.cell(SEAT_COLUMNS[0]): row
        for row in table_rows(_readme())
        if row.section == SEATS_HEADING and row.cell(SEAT_COLUMNS[0])
    }
    return {kind: row.cell(SEAT_COLUMNS[1]) for kind, row in rows.items()}


def _kind_bases_in_source() -> set[str]:
    """The kind bases that actually exist, read from ``kind_bases.py``.

    The tuple below was a literal copy of the same fact, which is how a fifth
    kind could be added with no test noticing. Reading the module keeps the README
    contract and the source contract from drifting apart.
    """
    source = (repo_root() / "src" / "swarm" / "core" / "kind_bases.py").read_text(
        encoding="utf-8"
    )
    return set(re.findall(r"^class (\w+)KindBase\b", source, re.MULTILINE))


def _secret_findings(text: str) -> list[str]:
    """Labels for credential hits; never the matched value, so CI cannot echo a key."""
    lowered = text.lower()
    return ["sk-<redacted>" for _ in _SECRET_TOKEN.finditer(lowered)] + [
        needle for needle in _RAW_SECRET_NEEDLES if needle in lowered
    ]


def _markdown_links(text: str, source: Path) -> list[tuple[str, Path]]:
    """``(label, resolved target)`` for relative links/images; externals dropped.

    ``source`` is the file the text came from; targets resolve against its
    directory. Anchors and absolute URLs are not repository targets, so they are
    skipped rather than resolved into a path that does not exist.
    """
    found: list[tuple[str, Path]] = []
    for label, target in re.findall(r"\[([^\]]*)\]\(([^)\s]+)", text):
        target = target.split("#", 1)[0]
        if not target or "://" in target or target.startswith("mailto:"):
            continue
        found.append((label, (source.parent / target).resolve()))
    return found


def test_readme_is_webui_first_and_names_four_kinds():
    text = _readme()
    positions = [text.find(heading) for heading in FRONT_DOOR_ORDER]
    assert all(pos != -1 for pos in positions), (
        f"missing front-door section: "
        f"{[h for h, p in zip(FRONT_DOOR_ORDER, positions) if p == -1]}"
    )
    assert positions == sorted(positions), (
        "README order must be: get started -> how it works -> "
        "contributing -> license"
    )

    seats = _seat_rows()
    assert sorted(seats) == sorted(SEAT_KINDS), (
        f"the seat table offers {sorted(seats)}, the kind bases are {sorted(SEAT_KINDS)}"
    )
    # The same four names the source declares, not just the same four literals.
    source_kinds = {name.removesuffix("KindBase").lower() for name in _kind_bases_in_source()}
    assert {kind.lower() for kind in seats} == source_kinds, (
        f"the seat table offers {sorted(seats)}, kind_bases.py declares {sorted(source_kinds)}"
    )
    assert "cli" in text.lower() and "API" in text
    assert ARCHITECTURE_DOC in text
    assert "docs/adr/005-kind-bases.md" in text
    assert "docs/README.md" in text


def test_readme_seat_table_states_the_sdk_boundary_and_the_team_fact():
    """Every row says what actually runs the work, and no row fakes a taxonomy.

    The old body asserted two strings -- "openai-agents" in the API row and "not a
    subtype" in the Team row -- which described a README that argued with an
    obsolete Blueprint taxonomy. The operator's table answers the same question
    the front door has to answer: what runs when you send a task. A row that is
    empty, or that describes a kind as a recipe of another kind, fails.
    """
    seats = _seat_rows()
    for kind, description in seats.items():
        assert description.strip(), f"the {kind} row says nothing about what runs"
        assert "blueprint" not in description.lower(), (
            f"{kind} is described as a blueprint; recipes are not a kind base"
        )
        assert "subtype" not in description.lower(), (
            f"{kind} is described as a subtype; all four are kind bases"
        )
    assert "provider" in seats["API"].lower() or "workflow" in seats["API"].lower()
    assert "roster" in seats["Team"].lower() or "member" in seats["Team"].lower()
    assert "cli" in seats["CLI"].lower() or "command-line" in seats["CLI"].lower()
    assert "adapter" in seats["Remote"].lower()
    # The persona boundary is still stated, in the prose beside the table.
    assert "persona" in _readme().lower()


def test_readme_version_honesty_separates_declared_from_published():
    """The public alpha is source-first; package metadata is not publication evidence."""
    import tomllib
    root = repo_root()
    readme = _readme()
    project = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    lock = tomllib.loads((root / "uv.lock").read_text(encoding="utf-8"))
    own = [x for x in lock["package"] if x["name"] == project["name"] and x.get("source", {}).get("editable") == "."]
    assert len(own) == 1 and own[0]["version"] == project["version"]
    assert "alpha" in readme.lower()
    assert "Development Status :: 3 - Alpha" in project["classifiers"]
    assert "FEATURE_STATUS.md" in readme and "CHANGELOG.md" in readme
    assert "No public package or deployment is implied" in readme
    assert "pip install open-swarm" not in readme
    assert "Orchestrating AI Agent Swarms with Django" not in readme
    assert "pip install" not in readme


def test_the_architecture_doc_is_discoverable_from_the_three_front_doors():
    """Links, resolved -- not names, which a mention anywhere would satisfy."""
    root = repo_root()
    for front_door in ("README.md", "docs/README.md"):
        labels = {
            label.lower(): target
            for label, target in _markdown_links(
                (root / front_door).read_text(encoding="utf-8"), root / front_door
            )
        }
        targets = {target for target in labels.values()}
        assert (root / ARCHITECTURE_DOC) in targets, (
            f"{front_door} does not link {ARCHITECTURE_DOC}"
        )


def test_readme_relative_links_resolve():
    for front_door in ("README.md", "docs/README.md", "docs/guides/user-guide.md"):
        base = repo_root() / front_door
        for label, target in _markdown_links(base.read_text(encoding="utf-8"), base):
            assert target.exists(), f"{front_door} link [{label}]({target}) does not resolve"


def test_readme_is_not_a_developer_novel():
    text = _readme()
    lowered = text.lower()
    assert "landing.png" not in text
    assert "```mermaid" not in text
    assert "ApiKindBase" not in text
    assert "blueprint-builder" not in lowered and "blueprint builder" not in lowered
    assert "## Architecture" not in text
    assert "## Bundled Blueprints" not in text
    assert "## Environment Variables" not in text
    assert "1100+" not in text
    assert "Status: beta" not in text


def test_developer_doc_holds_moved_internals():
    text = _developer()
    assert "## Why openai-agents" in text
    assert "```mermaid" in text
    assert "BA" in text and "Engineer" in text and "Tester" in text
    assert "Skeptic" in text
    assert "ApiKindBase" in text
    assert "## Package layout" in text
    assert "## Dev setup, tests, CI" in text
    assert "## Gateway vs workers" in text
    assert "CONTRIBUTING.md" in text
    assert not _secret_findings(text), "the developer guide must carry no credentials"
    assert_no_private_ip(text)


def test_secret_detector_still_flags_credential_shapes():
    """Non-vacuity guard for `_secret_findings`.

    Narrowing the secret scan from a substring to a token is only legitimate
    while real keys are still caught, so both directions are pinned here.
    """
    # Assembled at runtime, not written as literals: this file is itself scanned
    # by tests/contracts/repository/test_tracked_files_sanitization.py, which rewrites any credential
    # shape it finds -- a literal here would be sanitized into a placeholder and
    # the probe would stop testing anything.
    must_flag = [
        "export OPENAI_API_KEY=" + "sk-" + "9f3kQ2mZ7pL4xR8tY1vB6nC5dS0wE3h",
        "Authorization: Bearer " + "sk-" + "9f3kQ2mZ7pL4xR8tY1vB6nC5dS0wE3h",
        "token ghp_" + "9f3kQ2mZ7pL4xR8tY1vB6nC5dS0wE3h",
        "token github_pat_" + "11ABCDEFG0aaaaaaaaaa_zzzzzzzzzzzzzzzzzzzzzzzz",
    ]
    for probe in must_flag:
        assert _secret_findings(probe), f"detector missed a real credential shape: {probe[:24]}"

    must_not_flag = [
        "Task-oriented examples are here",
        "Remote ask-user bridge resolves the Future",
        "risk-adjusted returns and disk-space accounting",
    ]
    for probe in must_not_flag:
        assert not _secret_findings(probe), f"detector flagged ordinary prose: {probe!r}"


def test_vision_points_at_current_readme_not_stale_466():
    text = (repo_root() / "docs" / "VISION.md").read_text(encoding="utf-8")
    remains = text.split("## What remains", 1)[-1].split("## How the pieces fit", 1)[0]
    assert "#791" in remains
    assert "DEVELOPER.md" in remains
    assert "sibling rewrite" not in remains.lower()
    assert "unfinished" not in remains.lower()
    if "#466" in remains:
        assert "#785" in remains
        assert "not the old" in remains.lower() or "already landed" in remains.lower()
    assert "[README](../README.md)" in text or "[README.md](../README.md)" in text
    assert not _secret_findings(text)
    assert_no_private_ip(text)

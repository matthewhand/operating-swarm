"""REQ-156: openai-agents graphs live on the developer guide; README sells the boundary.

The README names the differentiator and links the developer guide and the
examples pack. The graph detail -- the forced circular diagram, the harness
diagrams, the kind-base templates -- stays in ``docs/developer/README.md``.

Obsolete premise replaced here: ``test_readme_kinds_lock_is_visible`` demanded a
``## Kinds (locked)`` section listing **Blueprint** as a first-class kind with
Team as its subtype, plus the "true inference" wording that separated the two.
``kind_bases.py`` has four subclasses -- ``api``, ``cli``, ``remote``, ``team``
-- Blueprint recipes are not a kind base, and Team is one of the four rather than
a subtype. The heading is now ``## How it works`` and the table is read by
column, so a kind has to appear in the row that offers it.

Second replacement, operator-requested front door: the README was reorganised
around ``## See it running`` and three separate interface sections (``## WebUI``,
``## CLI``, ``## Supporting API``). The persona/graph assertions that used to sit
here (BA/Engineer/Tester/Skeptic, ``## Why openai-agents``, ``#564``,
``docs/DEVELOPER.md``, ``docs/adr/005-kind-bases.md``) describe
``docs/developer/README.md``, which the sibling test above still asserts
unchanged. What stays here is the part that is actually the README's job: it
points at those documents, and it does not carry their internals itself.
"""

from __future__ import annotations

import re

from swarm.core.handoff_graph import repo_root
from helpers.markdown_table import table_rows
from helpers.private_net import assert_no_private_ip

SEATS_HEADING = "How it works"
SEAT_COLUMNS = ("Seat kind", "What runs the work")
INTERFACE_LINKS = ("docs/guides/user-guide.md", "docs/cli.md", "docs/REMOTE_HARNESSES.md")


def _readme() -> str:
    return (repo_root() / "README.md").read_text(encoding="utf-8")


def _seat_table() -> list[dict[str, str]]:
    return [
        {name: row.cell(name) for name in SEAT_COLUMNS}
        for row in table_rows(_readme())
        if row.section == SEATS_HEADING and row.cell(SEAT_COLUMNS[0])
    ]


def test_developer_doc_has_forced_circular_and_harness_diagrams():
    # Diagrams moved with the developer guide. The assertions below are unchanged.
    text = (repo_root() / "docs" / "developer" / "README.md").read_text(encoding="utf-8")
    assert "## Why openai-agents" in text
    assert "```mermaid" in text
    assert "BA" in text and "Engineer" in text and "Tester" in text
    assert "Skeptic" in text
    assert "API" in text and "CLI" in text and "Remote" in text
    assert "cannot inject" in text.lower() or "stay native" in text.lower()
    assert "005-kind-bases.md" in text
    assert "#564" in text or "REQ-156" in text
    assert "005-kind-bases.md" in text


def test_readme_sells_openai_agents_and_points_at_developer_doc():
    """The front door names the runtime it migrated to and hands the internals over.

    What moved out of this assertion, and why: the ``## Why openai-agents``
    heading, the BA/Engineer/Tester/Skeptic personas, ``#564`` and the
    ``docs/DEVELOPER.md`` / ``docs/adr/005-kind-bases.md`` paths are the developer
    guide's content, and ``test_developer_doc_has_forced_circular_and_harness_
    diagrams`` above still asserts every one of them there. Forcing them back into
    a front door is what made the README a second developer guide.
    """
    text = _readme()
    assert "openai-agents" in text
    assert "docs/developer/README.md" in text
    assert "docs/adr/005-kind-bases.md" in text
    assert "docs/PROVIDER_PLUGIN_CONTRACT.md" in text
    # The separation this test protects: internals stay in the developer guide.
    assert "```mermaid" not in text
    assert "ApiKindBase" not in text
    assert "Skeptic" not in text


def test_readme_seat_table_is_the_four_kind_contract():
    """The kind lock, read as a table, with the Blueprint row ruled out.

    The old assertion read ``**Blueprint**`` and ``subtype`` as substrings, which
    passed on the README's own claim that Team was a Blueprint subtype. Asserting
    the shape instead -- four rows, no fifth, Team declaring what it is -- makes
    the same requirement unpassable by decoration. The heading is the operator's
    ``## How it works``; ``## WebUI (start here)`` became the three separate
    interface sections the operator asked for.
    """
    rows = _seat_table()
    kinds = [row[SEAT_COLUMNS[0]] for row in rows]
    assert kinds == ["CLI", "API", "Remote", "Team"], (
        f"the seat table offers {kinds}; kind_bases.py has api, cli, remote, team"
    )
    assert "**Blueprint**" not in _readme()
    assert "## Kinds (locked)" not in _readme()
    assert "## Bundled Blueprints" not in _readme()
    assert "Blueprint-Builder" not in _readme()
    for link in INTERFACE_LINKS:
        assert link in _readme(), f"the concise front door must link {link}"
    assert "openai-agents" in _readme()
    assert "docs/adr/006-api-vs-blueprint-kinds.md" not in _readme()


def test_readme_version_honesty_and_history():
    """The source status is declared without claiming a public artifact."""
    import tomllib
    text = _readme()
    project = tomllib.loads((repo_root() / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    assert project["version"]
    assert "alpha" in text.lower()
    assert "Development Status :: 3 - Alpha" in project["classifiers"]
    assert "FEATURE_STATUS.md" in text and "CHANGELOG.md" in text
    assert "No public package or deployment is implied" in text
    assert "pip install open-swarm" not in text
    assert "Orchestrating AI Agent Swarms with Django" not in text


def test_public_quickstart_documents_real_compose_without_secrets():
    """Private historical demo seeds are not a dependency of the public source."""
    root = repo_root()
    text = _readme()
    compose = (root / "docker-compose.yml").read_text(encoding="utf-8")
    assert "cp .env.example .env" in text
    assert "docker compose up --build --detach --wait" in text
    assert "docker compose exec swarm python manage.py createsuperuser" in text
    assert re.search(r"^  swarm:", compose, re.MULTILINE)
    assert "127.0.0.1:8000:8000" in text
    assert not any(x in text.lower() for x in ("sk-", "github_pat_", "ghp_"))
    assert_no_private_ip(text)

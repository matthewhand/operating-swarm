"""The Admin seat has ONE identity surface, and the Support id is two namespaces.

#1824's residual criterion, re-derived on current source rather than inherited
from the triage's table. Three items were named there. This file states what is
actually true for each, and what would make it untrue.

What the triage got wrong, and why this file exists
----------------------------------------------------
The criterion was "``SUPPORT_AGENT_ID`` has one value across Python and
TypeScript". That was read off the *symbol name*. The two constants are in
different namespaces and a test already requires them to differ
(``webui/frontend/src/lib/__tests__/primaryRoleRename.test.ts``: ``'support'``
and ``not.toBe('starter-support')``). The frontend's is the
directory-discovered **blueprint** id; Python's is the durable **seat** id.
"Fixing" the divergence would rename a durable id that keys stored role
assignments and persisted chats. So the divergence is the contract, and the
guard that belongs here is one that keeps a future reader from flattening it.

The other two items were real, and are now closed:

* ``ADMIN_AGENT_ID`` was declared **twice** in Python with nothing enforcing
  agreement — and, measured, read by nothing at all outside its own
  ``ADMIN_AGENT_ALIASES``. One declaration now, in ``bootstrap_provider``.
* ``ADMIN_KICKSTART_CANNED`` / ``ADMIN_CONSUMER_IDS`` / ``is_admin_consumer()``
  / ``admin_kickstart()`` were an unserved second Admin surface: zero readers in
  ``src/`` and zero in ``tests/``. Deleted rather than wired, because standing
  them up would invent an Admin identity the brief forbids inventing.

Not asserted here
-----------------
``admin_agent_spec()`` still has no production reader. That is the one remaining
half of #1824 and it is tracked in the issue, not closed by this file. A test
that demanded its deletion would be a guess about product direction dressed as a
gate.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
PY_CORE = REPO / "src" / "swarm" / "core"
TS_SUPPORT = REPO / "webui" / "frontend" / "src" / "lib" / "supportAgent.ts"
TS_PRIMARY_RENAME_TEST = (
    REPO
    / "webui"
    / "frontend"
    / "src"
    / "lib"
    / "__tests__"
    / "primaryRoleRename.test.ts"
)


def _assignments(path: Path, name: str) -> list[int]:
    """Line numbers of module-level ``name = ...`` in a Python file.

    Parsed, not grepped: a substring check would also match the name inside a
    comment or a docstring, which is exactly the class of assertion that let the
    triage's count of "two declarations" stay a reading rather than a fact.
    """
    tree = ast.parse(path.read_text(encoding="utf-8"))
    return [
        node.lineno
        for node in tree.body
        if isinstance(node, (ast.Assign, ast.AnnAssign))
        and any(
            (isinstance(t, ast.Name) and t.id == name)
            or (isinstance(t, ast.Attribute) and t.attr == name)
            for t in (
                node.targets if isinstance(node, ast.Assign) else [node.target]
            )
        )
    ]


class TestAdminSeatIdHasExactlyOneDeclaration:
    def test_admin_agent_id_is_declared_once_in_the_whole_python_tree(self):
        found = {
            path.relative_to(REPO).as_posix(): _assignments(path, "ADMIN_AGENT_ID")
            for path in sorted(PY_CORE.rglob("*.py"))
            if _assignments(path, "ADMIN_AGENT_ID")
        }
        total = sum(len(v) for v in found.values())
        assert total == 1, f"ADMIN_AGENT_ID is declared {total} times: {found}"

    def test_the_survivor_is_the_one_bootstrap_provider_exports(self):
        from swarm.core.bootstrap_provider import ADMIN_AGENT_ID, ADMIN_AGENT_ALIASES

        assert ADMIN_AGENT_ID == "starter-admin"
        # It is not a decoration: the alias set it builds is what actually
        # resolves an operator's word to the seat.
        assert ADMIN_AGENT_ID in ADMIN_AGENT_ALIASES

    def test_support_agent_re_exports_the_same_object_not_a_copy(self):
        from swarm.core import bootstrap_provider, support_agent

        assert support_agent.ADMIN_AGENT_ID is bootstrap_provider.ADMIN_AGENT_ID

    def test_support_agent_does_not_redeclare_it(self):
        assert _assignments(PY_CORE / "support_agent.py", "ADMIN_AGENT_ID") == []


class TestTheDeadAdminSurfaceIsGone:
    DEAD = (
        "ADMIN_KICKSTART_CANNED",
        "ADMIN_CONSUMER_IDS",
        "is_admin_consumer",
        "admin_kickstart",
    )

    def test_none_of_them_are_declared_anywhere_in_the_python_tree(self):
        for name in self.DEAD:
            found = {
                path.relative_to(REPO).as_posix()
                for path in PY_CORE.rglob("*.py")
                if _assignments(path, name)
                or any(
                    isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
                    and n.name == name
                    for n in ast.walk(ast.parse(path.read_text(encoding="utf-8")))
                )
            }
            assert not found, f"{name} is back in {found}"

    def test_importing_one_of_them_fails_loudly(self):
        import swarm.core.support_journey as journey

        for name in self.DEAD:
            assert not hasattr(journey, name), f"support_journey still exposes {name}"

    def test_the_supported_chips_are_untouched_by_the_deletion(self):
        """The point of removing the Admin copy is that Support still ships."""
        from swarm.core.support_journey import (
            SUPPORT_KICKSTART_CANNED,
            SUPPORT_KICKSTART_CHIP_SUMMARY,
            support_kickstart,
        )

        assert support_kickstart() == list(SUPPORT_KICKSTART_CANNED)
        assert SUPPORT_KICKSTART_CHIP_SUMMARY == ", ".join(SUPPORT_KICKSTART_CANNED)


class TestSupportSeatIdAndSupportBlueprintIdAreDifferentNamespaces:
    """The divergence #1824 wanted closed is the contract, not the defect."""

    def test_python_holds_the_durable_seat_id(self):
        from swarm.core.agent_kind import STARTER_SUPPORT_RAIL_ID
        from swarm.core.support_agent import SUPPORT_AGENT_ID

        assert SUPPORT_AGENT_ID == "starter-support"
        assert STARTER_SUPPORT_RAIL_ID == SUPPORT_AGENT_ID

    def test_typescript_holds_the_blueprint_id_and_still_asserts_the_difference(self):
        source = TS_SUPPORT.read_text(encoding="utf-8")
        m = re.search(r"export const SUPPORT_AGENT_ID\s*=\s*'([^']+)'", source)
        assert m, "the frontend declaration moved; this guard must follow it"
        assert m.group(1) == "support"

        test_source = TS_PRIMARY_RENAME_TEST.read_text(encoding="utf-8")
        assert "expect(SUPPORT_AGENT_ID).not.toBe('starter-support')" in test_source, (
            "the frontend half of the namespace contract was removed. If the seat id "
            "and the blueprint id are genuinely meant to be one value now, that is a "
            "durable-id rename and it needs its own issue, not a deleted assertion."
        )

    def test_nothing_in_the_python_tree_claims_the_blueprint_id_is_the_seat_id(self):
        """A rename that flattens the two must fail here, not in production."""
        offenders = [
            path.relative_to(REPO).as_posix()
            for path in PY_CORE.rglob("*.py")
            if re.search(
                r"SUPPORT_AGENT_ID\s*(?::\s*str\s*)?=\s*[\"']support[\"']",
                path.read_text(encoding="utf-8"),
            )
        ]
        assert not offenders, (
            "the Support seat id was set to the blueprint id in "
            f"{offenders}; that renames a durable id"
        )
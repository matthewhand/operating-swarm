"""One seat vocabulary on the backend, and the frontend's contract with it.

The frontend used to declare the seat kinds four times over, and the copies
disagreed: the health ones omitted ``team``, so a team seat could not be handed
to the health store at all and a health check written against them silently
never fired for a team. Collapsing those to one definition is only durable if
the definition it points at is itself the single source — which is what these
tests pin.

What each assertion protects:

* ``SEAT_KINDS`` is derived from ``kind_bases``, not spelled out again, so a
  fifth kind base is a change to that module and this one follows it. A new
  ``KIND_*`` with no routing entry fails here instead of routing nowhere.
* ``SeatKind`` (the ``Literal`` the type checker sees) and ``SEAT_KINDS`` (the
  runtime tuple) name the same values in both directions. Deriving one from the
  other cannot be done in a ``Literal``, so it is asserted rather than assumed.
* ``blueprint`` is *not* a seat. It is the recipe label a catalog row
  publishes; the backend maps it onto ``api`` and refuses it as a routing kind.
  The frontend's ``SeatKindName`` adds exactly this one value to ``SeatKind``,
  and no other.
* ``seat_health.VALID_KINDS`` is a strict subset: some seats have no probe. A
  team roster has no address of its own to reach, so the probe endpoint answers
  ``unknown seat kind 'team'`` and the frontend must not send one. This is the
  gap the frontend's ``isProbeableSeatKind`` mirrors.
* **No module but the owner declares the vocabulary.** The four routing kinds
  belong to ``kind_bases`` and the ``blueprint`` catalog label to
  ``vanilla_seats``; every other module imports them. Two did not
  (``org_bot_library``, ``model_namespace``) and the assertions above could not
  see it, because they only compared the four modules this file already knew
  about. A drifting copy is invisible to a value comparison anyway — CPython
  interns ``"api"``, so ``module.KIND_API == kind_bases.KIND_API`` also holds
  for a hand-typed literal. So the sweep reads each production module's **AST**
  and fails on a module-scope ``KIND_*`` string whose values are drawn from the
  seat vocabulary; the value assertions after it then prove the import survived
  and reached a real consumer.
"""

from __future__ import annotations

import ast
from pathlib import Path
from typing import get_args

import pytest

import swarm
from swarm.core import (
    kind_bases,
    model_namespace,
    org_bot_library,
    seat_health,
    vanilla_seats,
)
from swarm.core.kind_bases import KIND_API, KIND_CLI, KIND_REMOTE, KIND_TEAM
from swarm.core.seat_kind import (
    SEAT_KIND_PARAM,
    SEAT_KINDS,
    SeatKind,
    normalize_seat_kind,
    seat_kind_from_stored,
)


def test_seat_kinds_are_the_kind_base_constants():
    """Derived, not restated — so a fifth kind base is a change to kind_bases."""
    assert SEAT_KINDS == (KIND_API, KIND_CLI, KIND_REMOTE, KIND_TEAM)
    assert set(SEAT_KINDS) == {
        kind_bases.KIND_API,
        kind_bases.KIND_CLI,
        kind_bases.KIND_REMOTE,
        kind_bases.KIND_TEAM,
    }


def test_the_literal_and_the_runtime_tuple_name_the_same_kinds():
    """A Literal cannot be derived from a tuple, so assert the agreement."""
    assert tuple(get_args(SeatKind)) == SEAT_KINDS
    assert len(set(SEAT_KINDS)) == len(SEAT_KINDS), "a duplicated kind is a routing bug"


def test_every_kind_base_has_a_routing_entry_and_a_search_param():
    """A kind base with no seat kind would be unroutable, and no type says so."""
    base_kinds = {
        value
        for name, value in vars(kind_bases).items()
        if name.startswith("KIND_") and isinstance(value, str)
    }
    assert base_kinds == set(SEAT_KINDS)
    assert set(SEAT_KIND_PARAM) == set(SEAT_KINDS)
    # The SPA reads these four params and nothing else.
    assert set(SEAT_KIND_PARAM.values()) == {"blueprint", "cli", "remote", "team"}


def test_blueprint_is_a_catalog_label_not_a_seat():
    """The one value the frontend adds to the seat vocabulary, for a reason."""
    assert normalize_seat_kind("blueprint") is None
    assert seat_kind_from_stored("blueprint") == "api"
    # The catalog publishes it as a row label alongside the four seat kinds.
    assert vanilla_seats.SEAT_OFFER_KINDS - frozenset(SEAT_KINDS) == frozenset(
        {vanilla_seats.KIND_BLUEPRINT}
    )
    assert normalize_seat_kind("design") is None


def test_probeable_kinds_are_a_strict_subset_and_exclude_team():
    """What the frontend's `isProbeableSeatKind` mirrors, and why team is out."""
    assert seat_health.VALID_KINDS == frozenset({"api", "cli", "remote"})
    assert seat_health.VALID_KINDS < set(SEAT_KINDS)
    assert "team" not in seat_health.VALID_KINDS
    verdict = seat_health.probe_seat("team", "office", force=True)
    assert verdict.state == seat_health.STATE_UNKNOWN
    assert "unknown seat kind" in verdict.reason


def test_a_team_seat_still_takes_a_real_turn_verdict():
    """Unprobeable is not unhealthable: the turn tier covers every seat kind."""
    seat_health.clear_cache()
    try:
        verdict = seat_health.note_turn_failure("team", "office", "member did not answer")
        assert verdict.state == seat_health.STATE_BROKEN
        assert seat_health.seat_state("team", "office") == seat_health.STATE_BROKEN
        seat_health.note_turn_success("team", "office")
        assert seat_health.seat_state("team", "office") == seat_health.STATE_OK
    finally:
        seat_health.clear_cache()


def test_a_probe_saying_unknown_never_overwrites_a_turn_verdict():
    """The frontend relies on this: `unknown` is absence of an answer."""
    seat_health.clear_cache()
    try:
        seat_health.note_turn_failure("team", "office", "member did not answer")
        rows = seat_health.probe_seats([{"kind": "team", "seat_id": "office"}], force=True)
        assert [row["state"] for row in rows] == [seat_health.STATE_UNKNOWN]
        assert seat_health.seat_state("team", "office") == seat_health.STATE_BROKEN
    finally:
        seat_health.clear_cache()


def _module_scope_kind_literals_from_source(source: str) -> dict[str, str]:
    """:func:`_module_scope_kind_literals` over a source string, for the control."""
    return _module_scope_kind_literals_from_tree(ast.parse(source))


def _module_scope_kind_literals_from_tree(tree: ast.Module) -> dict[str, str]:
    """Every module-scope ``KIND_*`` name bound to a plain string in ``tree``.

    Module scope only, and on the AST rather than the text: a mention inside a
    comment, a docstring or a function body is not a declaration, and reading the
    tree is what lets the sweep cover every production module instead of a
    hand-kept list of the ones somebody remembered.
    """
    declared: dict[str, str] = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant):
            targets = [t.id for t in node.targets if isinstance(t, ast.Name)]
            value = node.value.value
        elif (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and isinstance(node.value, ast.Constant)
        ):
            targets = [node.target.id]
            value = node.value.value
        else:
            continue
        if not isinstance(value, str):
            continue
        for name in targets:
            if name.startswith("KIND"):
                declared[name] = value
    return declared


def _module_scope_kind_literals(path: Path) -> dict[str, str]:
    """Read one production module off disk and hand its tree to the reader."""
    return _module_scope_kind_literals_from_tree(
        ast.parse(path.read_text(encoding="utf-8"))
    )


def _production_modules() -> list[Path]:
    """Every module under the installed ``swarm`` package, discovered not listed."""
    return sorted(Path(swarm.__file__).resolve().parent.rglob("*.py"))


def _is_seat_vocabulary_copy(declared: dict[str, str]) -> bool:
    """Does this module declare the seat vocabulary instead of importing it?

    Declares at least one ``KIND_*`` — the empty set is a subset of everything,
    so a module that declares nothing is not a copy — and every value it declares
    comes from the seat vocabulary. Exported so the control below exercises the
    same predicate the sweep does rather than a restatement of it.
    """
    if not declared:
        return False
    vocabulary = set(SEAT_KINDS) | {vanilla_seats.KIND_BLUEPRINT}
    return set(declared.values()) <= vocabulary


def test_only_the_owner_modules_declare_the_seat_kind_vocabulary():
    """The source-owner half of the guard.

    ``kind_bases`` declares the four routing kinds and ``vanilla_seats`` declares
    the ``blueprint`` catalog label; both files are resolved from the imported
    modules, so this cannot rot into a stale filename list. Any *other*
    production module whose module-scope ``KIND_*`` declarations draw only on
    that vocabulary is a second copy, and it is the failure the assertions above
    could not see: ``org_bot_library`` and ``model_namespace`` each carried one
    while every one of them stayed green.

    Drawing only on that vocabulary is what makes a declaration a copy. The other
    ``KIND_*`` constants in the tree — agent-memory record kinds, LLM route
    tiers, MCP plugin scope, the org policy fallback — each declare at least one
    value outside it, so they are different vocabularies that happen to share a
    name and are deliberately not flagged.
    """
    owners = {
        Path(kind_bases.__file__).resolve(),
        Path(vanilla_seats.__file__).resolve(),
    }
    offenders: list[str] = []
    for path in _production_modules():
        if path.resolve() in owners:
            continue
        declared = _module_scope_kind_literals(path)
        if _is_seat_vocabulary_copy(declared):
            offenders.append(f"{path.name}: {sorted(declared.items())}")
    assert not offenders, (
        "a module other than kind_bases/vanilla_seats declares the seat-kind "
        f"vocabulary: {offenders}"
    )


def test_the_sweep_recognises_a_declared_copy():
    """The sweep has to be able to fail, or the test above proves nothing.

    The same reader, over the shapes a copy actually takes: the four routing
    kinds, the single ``blueprint`` label, an annotated assignment, and the
    import that replaced them (which must contribute nothing). Without this, a
    bug in the reader — a missed node type, a scope that stops at module level —
    would leave the sweep silently green across the tree.
    """
    # (source, the values it declares, whether that is a copy of the vocabulary)
    cases = (
        # the four routing kinds, as model_namespace declared them
        (
            'KIND_API = "api"\nKIND_CLI = "cli"\n'
            'KIND_REMOTE = "remote"\nKIND_TEAM = "team"\n',
            set(SEAT_KINDS),
            True,
        ),
        # the single catalog label, as org_bot_library declared it
        ('KIND_BLUEPRINT = "blueprint"\n', {vanilla_seats.KIND_BLUEPRINT}, True),
        # an annotated assignment, the other way to spell a copy
        ('KIND_TEAM: str = "team"\n', {KIND_TEAM}, True),
        # the imports that replaced them, and a function-local: not declarations
        ("from swarm.core.vanilla_seats import KIND_BLUEPRINT\n", set(), False),
        ("def f():\n    KIND_API = 'api'\n", set(), False),
        # a different vocabulary that merely shares the name declares values
        # but is not a copy of the seat vocabulary
        ('KIND_LOCAL = "local"\nKIND_REMOTE = "remote"\n', {"local", "remote"}, False),
    )
    for source, expected_values, is_copy in cases:
        declared = _module_scope_kind_literals_from_source(source)
        assert set(declared.values()) == expected_values, source
        assert _is_seat_vocabulary_copy(declared) is is_copy, source


def test_the_org_library_and_the_routing_predicate_hold_the_owner_values():
    """The value half of the guard, for the two modules that re-declared.

    Equality here is necessary but not sufficient — CPython interns short string
    literals, so a hand-typed copy compares equal as well. That is why it sits
    beside the AST sweep rather than replacing it: the sweep says where the value
    came from, this says the import is still present and still the owner's.
    """
    assert org_bot_library.KIND_BLUEPRINT == vanilla_seats.KIND_BLUEPRINT
    assert (
        model_namespace.KIND_API,
        model_namespace.KIND_CLI,
        model_namespace.KIND_REMOTE,
        model_namespace.KIND_TEAM,
    ) == SEAT_KINDS


def test_the_owners_actually_reach_a_consumer():
    """A constant nobody reads would satisfy the two tests above on its own.

    ``normalize_provider_kind`` is the routing predicate every model-apply site
    calls, and ``normalize_bot`` is the org library's own validator, so both are
    driven here and checked against the owner's values — including the stored
    spellings that are not kinds (``blueprint``/``llm`` → api, ``herdr`` →
    remote), because those aliases are where a drifted copy would misroute.
    """
    for stored, expected in (
        ("api", KIND_API),
        ("llm", KIND_API),
        ("blueprint", KIND_API),
        ("CLI", KIND_CLI),
        ("remote", KIND_REMOTE),
        ("herdr", KIND_REMOTE),
        ("team", KIND_TEAM),
    ):
        assert model_namespace.normalize_provider_kind(stored) == expected, stored
    assert model_namespace.normalize_provider_kind("design") is None

    assert org_bot_library.BOT_KINDS == (
        KIND_API,
        KIND_CLI,
        vanilla_seats.KIND_BLUEPRINT,
    )
    blueprint_bot = org_bot_library.normalize_bot(
        {
            "id": "vocab-guard-blueprint",
            "name": "Guard",
            "kind": vanilla_seats.KIND_BLUEPRINT,
        }
    )
    assert blueprint_bot["kind"] == vanilla_seats.KIND_BLUEPRINT
    with pytest.raises(org_bot_library.OrgLibraryError) as excinfo:
        org_bot_library.normalize_bot(
            {"id": "vocab-guard-team", "name": "Guard", "kind": KIND_TEAM}
        )
    # The rejection publishes the vocabulary, so what an operator reads back
    # when a kind is refused is the owner's spelling.
    assert ", ".join(org_bot_library.BOT_KINDS) in str(excinfo.value)

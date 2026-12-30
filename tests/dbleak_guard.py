"""Assert that no user minted by a converted test file outlived that file.

Why this lives inside the target file rather than beside it
-----------------------------------------------------------
The first version of this guard was its own file, named to sort last, on the
reasoning that pytest collects in file order and there is no ordering plugin. That
reasoning is false for a whole-tree run, and not in some subtle way: collection
interleaves root-level files with subdirectory collectors, so on this tree
``tests/test_zzz_async_django_db_leak_probe.py`` is collected at position 836
while ``tests/test_asgi_routing.py`` it was meant to watch is at 1436. The guard
ran first, saw a clean database, and passed. ``tests/core/test_zzz_herdr_leak_probe.py``
has the same shape and the same problem.

Within a single module pytest collects in *definition* order, and that is stable.
So the observer is the last test in the file it watches, and it cannot be
positioned wrongly. The cost is that it is coupled to the file it observes; that
is visible, it is one call, and it is a much smaller failure mode than a guard
that is green because it ran too early.

What it asserts, and why "the tests pass" is not that
----------------------------------------------------
A test converted to ``transaction=True`` is green either way. It commits, it is
torn down, it passes, and its rows are gone -- but so are they if the conversion
is reverted, because the reverted version also passes. Only a later query over
the same table can see the difference, which is the entire content of this
module.

The usernames are read out of the target file by AST rather than copied here. A
copied list rots the first time a test is renamed, and a rotted list fails
*open*: it goes on asserting an empty result for names nobody mints. So the
extraction asserts it found something, and a change in how the file mints fails
loudly instead of passing because it looked at nothing.
"""

from __future__ import annotations

import ast
import pathlib

#: ORM calls that mint a row, sync or async. ``aget_or_create`` is here for the
#: same reason it is in ``scripts/audit_async_django_db.py``: it is a write, and a
#: regex that lists only the bare verbs calls it database-free.
_MINTING_CALLS = {"acreate", "aget_or_create", "acreate_user", "create", "get_or_create"}


def _helpers_that_mint(tree: ast.Module) -> set[str]:
    return {
        node.name
        for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and any(
            verb in ast.dump(node)
            for verb in ("acreate", "aget_or_create", "create_user", "aget_or_create_user")
        )
    }


def usernames_minted(relative: str) -> list[str]:
    """Every fixed username ``relative`` mints, whether inline or via a helper.

    Two shapes, because the two converted files differ and a guard that only
    understood one of them would report clean for the other:

    * ``await make_authenticated_headers("asgi-ws-connect")`` -- the write is one
      call away, so a scan of the call sites finds no ORM at all;
    * ``await User.objects.aget_or_create(username="consumer-ws-auth")`` -- inline.
    """
    path = pathlib.Path(__file__).resolve().parent.parent / relative
    tree = ast.parse(path.read_text(encoding="utf-8"))
    helpers = _helpers_that_mint(tree)
    names: set[str] = set()

    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        if isinstance(func, ast.Attribute) and func.attr in _MINTING_CALLS:
            for kw in node.keywords:
                if kw.arg == "username" and isinstance(kw.value, ast.Constant):
                    names.add(kw.value.value)
        elif isinstance(func, ast.Name) and func.id in helpers and node.args:
            first = node.args[0]
            if isinstance(first, ast.Constant) and isinstance(first.value, str):
                names.add(first.value)

    assert names, (
        f"{relative} mints no username this guard can see, so the guard is stale. "
        "Either the mint changed shape (update usernames_minted) or the tests "
        "stopped writing, in which case this guard has nothing left to observe "
        "and should be deleted rather than left passing on an empty set."
    )
    return sorted(names)


def assert_no_minted_user_survived(relative: str) -> None:
    """Fail if any username ``relative`` mints is still in ``auth_user``."""
    from django.contrib.auth.models import User

    usernames = usernames_minted(relative)
    survivors = sorted(
        User.objects.filter(username__in=usernames).values_list("username", flat=True)
    )
    assert not survivors, (
        f"{len(survivors)} of {len(usernames)} users minted by {relative} survived "
        f"it: {survivors}. An async test carrying a plain django_db marker commits "
        "for real, so its writes outlive it and every later test in the session "
        "sees the rows. These usernames are fixed, so a second run of the file "
        "against a reused database also collides on the unique index. Convert the "
        "plain markers to transaction=True; scripts/audit_async_django_db.py has "
        "the per-test classification."
    )

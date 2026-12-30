"""The acceptance test for this class, kept out of the gate and run by hand.

Not collected by the suite: ``pytest.ini``'s ``python_files`` matches
``tests.py test_*.py *_tests.py``, and this file is named ``manual_*``, so
``uv run pytest`` never sees it. It still gets ``tests/conftest.py``, so
``pytest tests/manual_asgi_routing_leak.py`` behaves like any other test.

    pytest tests/test_asgi_routing.py tests/manual_asgi_routing_leak.py

**It used to fail on purpose, and that is why the shape is this one.** While
``tests/test_asgi_routing.py`` carried plain markers, this file failed, and
nothing skipped it or marked it ``xfail``. The alternative -- writing the
assertion to match today's behaviour, "the users *do* survive" -- would have had
to be edited to say the opposite later, and that edit is the step that gets
skipped. Or dropping an ``xfail``, which is a deleted assertion wearing a
marker, and a deleted assertion is exactly how a real failure in this class got
called "pre-existing" all session. A file that is honest about failing until the
work lands is louder than either.

Now that the markers are ``transaction=True`` it passes, and it is worth keeping
for the opposite reason: it is the shortest possible demonstration that the
conversion is load-bearing. Put one plain marker back on any of the twelve and
this goes red again, which no amount of "the tests pass" can tell you -- a
converted test is green either way.

**Run it the way the command above does, and not as part of a whole-tree run.**
The two files are passed as explicit arguments, which is the only ordering in
this suite that is actually guaranteed. The first version of this guard was a
collected file named to sort last, on the reasoning that pytest collects in file
order; on a whole-tree run that file was collected at position 836 while
``tests/test_asgi_routing.py`` was at 1436, so it ran first, saw a clean
database, and passed. The guard that ships is now the last test *inside*
``tests/test_asgi_routing.py``, where collection order is definition order. This
file is the copy you can run in two seconds with nothing else in the session.

**What it measures.** ``tests/test_asgi_routing.py``'s async tests write nothing
inline; the ones that touch the database mint their user through one
module-level helper (``make_authenticated_headers``). A scan of the test bodies
for ``.create(`` finds nothing, so the file reads as clean, and running it leaks
nine users. The names are read out of that file rather than copied here, so this
cannot drift into checking usernames nobody mints.
"""

import ast
import pathlib

import pytest

TARGET = pathlib.Path("tests/test_asgi_routing.py")


def _usernames_the_file_mints() -> list[str]:
    """Every name passed to the session helper, read from the file itself."""
    text = TARGET.read_text(encoding="utf-8")
    tree = ast.parse(text)
    helper = next(
        node.name
        for node in tree.body
        if isinstance(node, ast.AsyncFunctionDef) and "authenticated_headers" in node.name
    )
    found = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == helper
            and node.args
            and isinstance(node.args[0], ast.Constant)
        ):
            found.append(node.args[0].value)
    assert found, f"no call to {helper}() found in {TARGET}; this check is stale"
    return found


@pytest.mark.django_db
def test_the_asgi_routing_users_are_not_in_the_database():
    from django.contrib.auth.models import User

    usernames = _usernames_the_file_mints()
    survivors = sorted(
        User.objects.filter(username__in=usernames).values_list("username", flat=True)
    )
    assert survivors == [], (
        f"{len(survivors)} of {len(usernames)} users minted by {TARGET} survived it: "
        f"{survivors}. Each is created by a module-level helper the test calls, so "
        "the write is invisible to a scan of the tests themselves -- which is why "
        "this file looked clean and was not. Convert the file's plain markers to "
        "transaction=True and this passes; see "
        "scripts/audit_async_django_db.py for the classification."
    )
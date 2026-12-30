"""The herdr status suite does not leave its users behind.

The isolation file proves the mechanism in general. This proves it for the file
being converted, so the conversion is not taken on the mechanism's word: the
users these tests mint have fixed usernames, which means a second run against
the same database would collide on the unique index, and a whole-tree run would
hand them to any later test that queries ``auth_user`` without a filter.

Ordered after ``test_herdr_status_ws_1729.py`` on purpose. pytest collects in file
order and there is no ordering plugin in this suite, so "runs after" is "the name
sorts after" -- which is why this file is named for the alphabet, and why the
assertions are about *those specific usernames* rather than about the happenings
of the test session.
"""

import pytest


@pytest.mark.django_db
def test_the_herdr_status_users_are_not_in_the_database():
    from django.contrib.auth.models import User

    usernames = [
        "herdr-status-ws",
        "herdr-status-ws-gone",
        "herdr-status-ws-boom",
        "herdr-status-ws-oneway",
        "herdr-status-mux-guard",
    ]
    survivors = sorted(
        User.objects.filter(username__in=usernames).values_list("username", flat=True)
    )
    assert survivors == [], (
        f"users minted by the herdr status websocket tests survived them: {survivors}. "
        "Those tests are async, and a plain django_db marker on an async def "
        "commits for real, so their writes outlived the test that made them. "
        "Their usernames are fixed, so a second run of that file against a reused "
        "database collides on the unique index -- and a whole-tree run hands the "
        "rows to any later test that counts users."
    )
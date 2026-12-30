"""What the removed marker in ``test_issue423_production_static.py`` was granting.

The four #423 tests drive a static-file GET: they read the filesystem and assert
on the response. They carried a plain ``@pytest.mark.django_db`` anyway, and on
an ``async def`` that marker's real effect is not "clean up after this test" --
it is "open an atomic block the test's writes miss, so anything this test writes
commits and survives." The marker's only observable effect on a test that never
touches the database is to *remove the refusal* that would have told us it never
needed one.

Both directions are here, so the classification is not taken on trust:

* ``test_an_unmarked_static_get_had_no_database_access_to_refuse`` -- the same
  ASGI static GET, with no marker. It passes, which means the request completed
  without the database, because an unmarked test that had tried would have been
  refused mid-request.
* the refusal itself is asserted in ``test_async_django_db_isolation.py``,
  because a passing unmarked test only means something if an unmarked test
  genuinely cannot reach the database.

What the marker *cost*, shown by giving an equivalent test a write: the row
survives. That is the same leak the conversion removes, in the shape it would
have taken here.
"""

import uuid

import pytest
from channels.testing import HttpCommunicator

from swarm.asgi import build_application

HOST_HEADERS = [(b"host", b"localhost")]


@pytest.mark.asyncio
async def test_an_unmarked_static_get_had_no_database_access_to_refuse():
    """The #423 request shape, with no marker at all."""
    communicator = HttpCommunicator(
        build_application(), "GET", "/static/css/operator.css", headers=HOST_HEADERS
    )
    await communicator.send_input({"type": "http.request", "body": b""})
    start = await communicator.receive_output(timeout=5)
    assert start["type"] == "http.response.start"
    assert start["status"] == 200


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_what_the_marker_granted_a_write_that_nothing_needed():
    """The marker's real effect, isolated: a write this test had no reason to make.

    Not here to assert that #423 writes anything -- it does not. Here because
    "the marker was unnecessary" and "the marker was harmless" are different
    claims, and only one of them is true.
    """
    from django.contrib.auth.models import User

    User.objects.create(username=f"unused-marker-probe-{uuid.uuid4().hex[:8]}")
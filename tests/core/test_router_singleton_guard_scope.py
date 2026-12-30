"""The one ordering that separates clearing the router cache from restoring it.

``conftest.py::isolate_agent_router_singleton`` sets the module global to
``None`` on setup and again on teardown. Its sibling module
(``test_router_singleton_guard.py``) pins the behaviour a reader cares about: no
test inherits another test's roster.

This module pins the *other* half, which is the half that turns out to be
invisible from there. Measured on 2026-10-04 at ``fbbab86f1``: rewriting the
fixture to snapshot-and-restore in ``finally`` and never clear at setup left
every test in the sibling module green. That is not a near miss. With the cached
value starting and ending as ``None``, restoring and clearing are the same
observation, so no test that only ever sees an empty cache can tell them apart —
and the sibling module's tests only ever see an empty cache, because each of its
tests drives the route itself.

The two implementations differ in exactly one situation: when the cache is
already populated *before* the function-scoped fixture's setup runs. pytest
sets up wider-scoped fixtures first, so a **module-scoped** fixture that builds
the blueprint reproduces that situation deterministically, and it is not a
contrived one — a suite-level or module-level fixture, or a cached blueprint
built during collection, would do it for real.

It has to live in its own module. A module-scoped fixture is set up once, and
only the *first* test in its module runs after it and before any later
function-scoped setup, so sharing a module with the ordered sibling tests would
put the discriminator in the wrong place.

The falsifier is mechanical: change the autouse fixture to restore-only and
``test_a_blueprint_cached_before_the_function_fixture_ran_is_not_inherited``
fails. It is recorded in
``lead-20261004T1537Z/gateF-router-guard-scope-falsifier.log``.
"""

from __future__ import annotations

import pytest


@pytest.fixture(scope="module")
def blueprint_cached_before_the_function_fixture():
    """Build the lazy singleton at module scope, before any test runs.

    This is the state a session-scoped or import-time cache would leave behind.
    The autouse function-scoped fixture is what has to deal with it.
    """
    from swarm.views import agent_router_views as views

    views.agent_router = views.get_agent_router_blueprint()
    assert views.agent_router is not None, "the builder returned nothing to cache"
    yield views.agent_router


@pytest.mark.django_db
def test_a_blueprint_cached_before_the_function_fixture_ran_is_not_inherited(
    blueprint_cached_before_the_function_fixture,
):
    """A cache that predates the fixture must not reach this test.

    Reaching this line means the autouse function-scoped fixture has already run
    its setup for this test. If that setup only snapshotted and restored, the
    blueprint the module-scoped fixture cached is still here.
    """
    from swarm.views import agent_router_views as views

    assert views.agent_router is None, (
        "the function-scoped fixture inherited a blueprint cached before it ran; "
        "it has to clear the cache, not restore it"
    )

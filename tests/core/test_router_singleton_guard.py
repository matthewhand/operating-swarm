"""The lazily built router blueprint belongs to one test, not to the process.

``GET /v1/agents/`` reads ``swarm.views.agent_router_views.agent_router``, a
process-global lazy singleton: ``get_agent_router_blueprint()`` builds an
``AgentRouterBlueprint`` the first time anything asks and hands the same object
to every later reader. The build decides, once and permanently for that process,
whether the ``router`` seat exists — ``_create_router_agent`` builds an OpenAI
model, its failure is caught, and without its provider configuration the seat silently
disappears from the rail.

That made the suite's verdict depend on collection order. Measured on 2026-10-04
at ``14d8eda17``: ``tests/test_agent_router.py::test_list_agents_endpoint``,
collected *after* ``tests/core/test_rail_role_from_either_owner_1771.py``,
failed ``assert 'router' in agents``; the same two files in the opposite order
passed 42/42. Two files answered that with private copies of the invalidation,
which left every other reader of the rail unprotected.

``conftest.py::isolate_agent_router_singleton`` is now the one owner. These
tests are its falsifier, in both directions:

* remove the fixture and ``test_the_next_test_does_not_inherit_that_build`` sees
  the ``router`` seat left behind by the test above it and fails;
* make the fixture restore the cached blueprint instead of clearing it and
  ``test_router_singleton_guard_scope.py`` fails.

The second bullet is not detectable from this file, and it was not detectable
from a fourth test here either. Measured on 2026-10-04 at ``fbbab86f1``: with the
fixture rewritten to restore-only — snapshot the cached blueprint in
``finally``, never clear it at setup — all three tests here stayed green, and so
did a fourth added here that deliberately leaves a real cached blueprint behind.
The reason is structural, not a near miss: every test in this module drives the
route itself, so the cache always starts as ``None``; restoring ``None`` and
clearing ``None`` are the same observation. The two implementations differ only
when something caches the blueprint *before* the fixture's setup, which needs a
wider-scoped fixture and therefore its own module. That is
``test_router_singleton_guard_scope.py``, and its receipt is
``lead-20261004T1537Z/gateF-router-guard-scope-falsifier.log``.

``test_a_previous_test_can_leave_a_cached_router_blueprint`` is kept for the
weaker but still necessary property: that ``GET /v1/agents/`` really does leave a
cached blueprint on that global. Without it the guard's premise is untested and
the whole file could pass against a version of the product that never cached
anything.

The first two tests read the public route rather than the module global, so what
is pinned is the roster an operator would see, not an implementation detail.
Their order matters and is pytest's default (definition order); under
``--order-seed`` they may run the other way round, which leaves the pin
vacuous-but-green rather than wrong.
"""

from __future__ import annotations

import pytest


@pytest.mark.django_db
def test_a_keyed_build_puts_the_router_seat_on_the_rail(client, monkeypatch):
    """The keyed half, so the next test has something real to leak."""
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-hermetic")
    monkeypatch.setenv("LITELLM_BASE_URL", "https://example.invalid/router/v1")
    monkeypatch.setenv("LITELLM_API_KEY", "sk-test-litellm-hermetic")
    monkeypatch.setenv("LITELLM_MODEL", "fixture-router-model")

    agents = client.get("/v1/agents/").json()["data"]["agents"]

    assert "researcher" in agents, "the rail did not build at all"
    assert "router" in agents, "a keyed build no longer registers the router seat"


@pytest.mark.django_db
def test_the_next_test_does_not_inherit_that_build(client, monkeypatch):
    """The keyless half, and the order dependency the guard exists to remove.

    Nothing here clears the cache: it asks the same route with no key and
    expects the roster that a keyless deployment serves. If the singleton were
    inherited, this would still see the ``router`` seat from the test above.
    """
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("LITELLM_BASE_URL", raising=False)
    monkeypatch.delenv("LITELLM_API_KEY", raising=False)

    agents = client.get("/v1/agents/").json()["data"]["agents"]

    assert "researcher" in agents, "a keyless rail is a real deployment, not an error"
    assert "router" not in agents, "this test inherited the previous test's keyed blueprint"


@pytest.mark.django_db
def test_a_previous_test_can_leave_a_cached_router_blueprint(client, monkeypatch):
    """Prove ``GET /v1/agents/`` really leaves a cached blueprint behind.

    Without this test the route-level premise is untested: if ``GET /v1/agents/``
    stopped caching, everything else here would still pass against a product
    that cannot leak. It is deliberately not the falsifier for restore-only
    semantics — that needs a cache which predates the fixture, and it lives in
    ``test_router_singleton_guard_scope.py``.
    """
    from swarm.views import agent_router_views as views

    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-hermetic")
    monkeypatch.setenv("LITELLM_BASE_URL", "https://example.invalid/router/v1")
    monkeypatch.setenv("LITELLM_API_KEY", "sk-test-litellm-hermetic")
    monkeypatch.setenv("LITELLM_MODEL", "fixture-router-model")
    client.get("/v1/agents/")

    assert views.agent_router is not None, (
        "the route cached nothing, so this test would leave no leak to detect"
    )


@pytest.mark.django_db
def test_no_test_starts_from_a_cached_router_blueprint():
    """The guard's own contract, independent of any other test's behaviour.

    Reaching this line means the autouse fixture has already run for this test,
    so the process global must be empty. The test above deliberately left a real
    cached blueprint there, so a guard that restores instead of clearing hands it
    straight back and this fails.
    """
    from swarm.views import agent_router_views as views

    assert views.agent_router is None, (
        "a cached router blueprint survived the fixture; this test inherited it"
    )

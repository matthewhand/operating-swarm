"""Fixtures for the /v1/responses integration family.

This family moved out of `tests/api` (#2091), whose `conftest.py` carries an
autouse env fixture plus `test_user`, `async_client` and
`authenticated_async_client`. Both halves of that are needed here, and neither
is re-declared speculatively:

* `async_client` — used by the request-lifecycle, async-control and
  session-continuity files.
* the autouse env — because `test_responses_reports_nonzero_token_usage` sits
  at module scope, outside the `_enable_test_mode` class fixture its sibling
  tests carry, so it has always depended on this env being set for the whole
  directory. That dependency was measured, not assumed: with the env absent the
  test still returns 200 but reports `input_tokens == 0`, because the chatbot
  blueprint stops using its deterministic stub and tries to build a real client.
  A green-looking 200 with zero usage is exactly the failure this preserves.

`test_user` and `authenticated_async_client` are not re-declared: no file in this
family asks for them, and `tests/api/conftest.py` keeps them for the files that
remain there. This is a family-local pair of fixtures, not a new shared support
tree.
"""

import pytest
from django.test import AsyncClient


@pytest.fixture(autouse=True)
def _responses_test_env(monkeypatch):
    """The suite-wide env this family inherited from ``tests/api``'s conftest.

    ``DJANGO_ALLOW_ASYNC_UNSAFE`` is already set for every test by the ``env``
    section of ``pytest.ini``; it is repeated here so this family does not
    silently depend on that block for its async ORM calls.
    """
    monkeypatch.setenv("DJANGO_ALLOW_ASYNC_UNSAFE", "true")
    monkeypatch.setenv("SWARM_TEST_MODE", "1")


@pytest.fixture()
async def async_client():
    """An async Django client for the routed /v1/responses surface."""
    return AsyncClient()
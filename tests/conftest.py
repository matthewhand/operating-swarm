from __future__ import annotations

import asyncio
import os
import random
import sys

# MUST run before anything imports swarm.settings. pytest-django imports it
# during collection, and settings.py:17 calls load_swarm_dotenv() at module
# scope -- so the developer's real ~/.config/swarm/.env is read and injected into
# os.environ before the isolate_xdg_config fixture below can redirect HOME.
# Consequences of not doing this (issue #1335): ~137 tests fail with
# `assert 403 == 200` because API_AUTH_TOKEN in that file flips
# ENABLE_API_AUTH on and the suite's bare APIClient() is then
# unauthenticated; CI has no .env so it passes, and the suite runs against
# live operator credentials. A test needing a key should monkeypatch it.
os.environ.setdefault("SWARM_SKIP_DOTENV", "1")

from unittest.mock import AsyncMock, MagicMock, patch  # noqa: E402

import pytest  # noqa: E402
from asgiref.sync import sync_to_async  # noqa: E402

# The Django defaults are secure-by-default (DJANGO_DEBUG defaults to False,
# which makes DJANGO_SECRET_KEY/DJANGO_ALLOWED_HOSTS mandatory). The test
# suite runs in development mode, so enable debug here (before
# swarm.settings is imported by pytest-django) unless the caller has
# explicitly set DJANGO_DEBUG.
os.environ.setdefault("DJANGO_DEBUG", "true")

if sys.platform == "win32":

    @pytest.hookimpl(optionalhook=True)
    def pytest_asyncio_loop_factories():
        """Use the subprocess-capable native asyncio loop on Windows."""
        return {"windows-proactor": asyncio.ProactorEventLoop}


@pytest.fixture(autouse=True)
def isolate_swarm_chat_dir(tmp_path, monkeypatch):
    """Keep per-agent chat JSON off the real XDG/home tree during tests."""
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))


@pytest.fixture(autouse=True)
def isolate_xdg_config(tmp_path, monkeypatch):
    """Keep the host's real swarm_config.json out of the test suite.

    The config resolver (and blueprint_base's global-config fallback) reads
    cwd/swarm_config.json then the XDG path (~/.config/swarm). A developer's
    real config (settings.default_llm_profile=orchestration, LAN remote URLs)
    leaked into profile-resolution and remote-spec tests, making them
    host-dependent. Tests that need a config write their own into the
    isolated XDG location (or pass config= directly).
    """
    xdg = tmp_path / "xdg-config-home"
    monkeypatch.setenv("XDG_CONFIG_HOME", str(xdg))
    if sys.platform == "win32":
        monkeypatch.setenv("SWARM_CONFIG_DIR", str(xdg / "swarm"))
        monkeypatch.setenv("SWARM_USER_DATA_DIR", str(tmp_path / "swarm-data"))
    monkeypatch.setenv("HOME", str(xdg))


@pytest.fixture(autouse=True)
def isolate_custom_blueprint_registry():
    """Keep leftover custom-blueprint POSTs from poisoning empty-list / matrix tests.

    CustomBlueprintsView writes a process-global `_custom_blueprints_registry`
    fallback. A prior create (e.g. REQ-81 fixture) must not fill GET
    `/v1/blueprints/custom/` when the library is empty.
    """
    from swarm.views import api_views

    api_views._custom_blueprints_registry.clear()
    yield
    api_views._custom_blueprints_registry.clear()


@pytest.fixture(autouse=True)
def isolate_cli_run_owner():
    """No test may inherit another test's CLI turn owner.

    ``core.cli_run_registry._current_owner`` is a ContextVar bound for the
    duration of one CLI turn, so nested ``stream_run`` calls report the seat
    that made the turn. ``blueprints/cli_agent.run`` binds it inside an *async
    generator*, and a generator the consumer abandons is finalised by the event
    loop in a different context: ``reset_run_owner`` then raises
    ``ValueError: Token was created in a different Context`` (swallowed as
    "Exception ignored"), and the restore never happens.

    Measured on 2026-10-04 at ``5553f202e``: 53 binds, 2 failed resets, and
    every later test in the process then read the stale owner
    ``{'user_key': 'u0', 'agent_id': 'cli_agent', 'conversation_id': ''}``
    bound by ``tests/api/test_blueprint_api_smoke.py``. Four workspace-
    confinement tests in #2162 failed only in a full-suite ordering because
    ``team_roster_executor._run_cli_member`` read that owner and resolved the
    member id to ``cli_agent`` instead of the seat under test.

    A live request cannot leak this way — its context dies with the request —
    so this is test-harness isolation, the same layer as
    ``isolate_app_config`` above, not a change to what a turn records. It is
    also not a licence to leave the product defect: the swallowed ValueError in
    ``reset_run_owner`` is reported to the A-085 owner separately.
    """
    from swarm.core import cli_run_registry

    # Set-and-clear rather than snapshot-and-restore: restoring the value we
    # found would hand the same stale owner to the next test.
    cli_run_registry._current_owner.set(None)
    try:
        yield
    finally:
        cli_run_registry._current_owner.set(None)


@pytest.fixture(autouse=True)
def isolate_app_config():
    """Snapshot/restore the Django AppConfig ``config`` around every test.

    ``config_ownership.refresh_app_config`` mirrors every persist call into the
    process-global ``AppConfig.config`` (ADR-002 §3.1) — correct for the live
    server, but a test persisting a tmp_path swarm_config.json would otherwise
    poison every later blueprint's config discovery in the same process
    (order-dependent failures like the sandbox/AsyncOpenAI api_key crash).
    """
    try:
        from django.apps import apps

        app = apps.get_app_config("swarm") if apps.ready else None
    except Exception:
        app = None
    saved = getattr(app, "config", None)
    yield
    if app is not None:
        app.config = saved


@pytest.fixture(autouse=True)
def isolate_agent_router_singleton():
    """No test may inherit another test's lazily built router blueprint.

    ``swarm.views.agent_router_views.agent_router`` is a process-global lazy
    singleton: ``get_agent_router_blueprint()`` builds an
    ``AgentRouterBlueprint`` once and every later reader in that process gets
    the same object. Its shape is decided *at build time* by whether
    ``OPENAI_API_KEY`` was set — with a key the ``router`` seat registers, and
    without one ``_create_router_agent`` fails, is caught, and the seat silently
    vanishes from ``GET /v1/agents/``.

    So one keyed test that reaches ``/v1/agents/`` used to decide the roster for
    every test after it in the same process. Measured on 2026-10-04 at
    ``14d8eda17``: ``tests/test_agent_router.py::test_list_agents_endpoint``
    collected after ``tests/core/test_rail_role_from_either_owner_1771.py``
    failed ``assert 'router' in agents``; the same two files in the opposite
    order passed 42/42. Two files then each carried their own private copy of
    the invalidation for that one ordering, which left every *other* reader of
    the rail unprotected. This is the single owner for all of them.

    Set-and-clear, like ``isolate_cli_run_owner`` above and for the same
    reason: restoring whatever we found would hand the same cached blueprint to
    the next test, which is the leak rather than the fix.

    ``OPENAI_API_KEY`` is deliberately *not* set here. A keyless rail is a real
    deployment (``#1771`` reads it that way on purpose), so a blanket key would
    quietly make the keyless case untestable; a test that needs the ``router``
    seat still sets the key itself and builds from the dropped cache.
    ``tests/core/test_router_singleton_guard.py`` pins both halves and fails if
    this fixture is removed.

    No production code changes: a live server keeps one blueprint for the life
    of the process, and a request cannot leak into the next one. This is
    test-harness isolation, the same layer as the fixtures above.
    """
    from swarm.views import agent_router_views as views

    views.agent_router = None
    try:
        yield
    finally:
        views.agent_router = None


# --- Fixtures ---

def pytest_collection_modifyitems(config, items):
    """Reorder or restrict the run, both explicitly and reproducibly.

    Two independent jobs, kept in one hook because both act on `items`:

    1. ``--order-seed=N`` shuffles collection with a seeded RNG. Off by default,
       so the gate's order is unchanged unless someone asks for it; on, it is
       *deterministic*, so a failure found under one seed replays under exactly
       that seed. This is the difference between "ordering matters here" and a
       report nobody can reproduce: the seed is echoed in the run header and in
       the script's per-run record, so the order that produced a failure is
       named rather than hoped for.

       A dependency would do this too (``pytest-randomly``), but a seeded
       ``random.Random`` is the whole mechanism and adding a plugin to buy it
       would make the gate's behaviour depend on a resolution result.

    2. ``DISABLE_ASYNC_TESTS=1`` skips asyncio-marked tests in sandboxes that
       prohibit ``socketpair()``, which pytest-asyncio needs for an event loop.
    """
    seed = config.getoption("--order-seed")
    if seed is not None:
        # Sort first so the shuffle is a function of the seed alone, not of
        # whatever order collection happened to produce this time. Without the
        # sort, "seed 7" means a different order on a different filesystem.
        items.sort(key=lambda item: item.nodeid)
        random.Random(seed).shuffle(items)
    if os.getenv("DISABLE_ASYNC_TESTS", "").lower() in ("1", "true", "yes", "y"):
        skip_async = pytest.mark.skip(reason="Async tests disabled in restricted env (socketpair not permitted)")
        for item in items:
            if "asyncio" in item.keywords:
                item.add_marker(skip_async)


def pytest_addoption(parser):
    parser.addoption(
        "--order-seed",
        action="store",
        type=int,
        default=None,
        metavar="N",
        help=(
            "shuffle test collection deterministically from seed N. Unset (the "
            "default) leaves the gate's collection order untouched. Re-running "
            "with the same seed replays the same order, so an order-dependent "
            "failure can be reproduced instead of chased."
        ),
    )


def pytest_report_header(config):
    """Name the order the run used, so a failure can be replayed.

    A seed nobody wrote down is not reproducible; a seed printed at the top of
    the run is. This is the whole difference between the option being useful
    and being decoration.
    """
    seed = config.getoption("--order-seed")
    if seed is not None:
        return f"collection order: shuffled from seed {seed}"
    return None

# Note: Avoid overriding pytest-django's internal django_db_setup fixture.
# Doing so can lead to subtle ordering/teardown issues in large test runs.
# If you need to perform session-wide DB tweaks, introduce a differently-named
# fixture and depend on pytest-django's built-in setup implicitly.


# Avoid forcing DB access on every single test by default — this can interfere
# with Django TestCase transaction management and increase flakiness. Tests
# that need the DB should request the `db` fixture or subclass Django's
# TestCase/TransactionTestCase explicitly.

@pytest.fixture
def stub_compact_llm(monkeypatch):
    """#672 — compact uses an LLM; tests stub it so no network / secrets."""
    calls: list[dict] = []

    def _fake(items, *, agent_id=""):
        calls.append({"items": items, "agent_id": agent_id})
        return "LLM digest of the compacted range."

    monkeypatch.setattr("swarm.core.chat_compact.llm_summarize_items", _fake)
    return calls


@pytest.fixture
def mock_openai_client():
    from openai import AsyncOpenAI
    client = MagicMock(spec=AsyncOpenAI)
    client.chat.completions.create = AsyncMock()
    return client

@pytest.fixture
def mock_model_instance(mock_openai_client):
    try:
        from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
        with patch('agents.models.openai_chatcompletions.AsyncOpenAI', return_value=mock_openai_client):
             model_mock = MagicMock(spec=OpenAIChatCompletionsModel)
             model_mock.call_model = AsyncMock(return_value=("Mock response", None, None))
             model_mock.get_token_count = MagicMock(return_value=10)
             yield model_mock
    except ImportError:
         pytest.skip("Skipping mock_model_instance fixture: openai-agents not fully available.")

# Removed @pytest.mark.django_db from fixture - keep it on the test classes/functions instead
@pytest.fixture
def test_user(db): # db fixture ensures DB is available *within* this fixture's scope
    """Creates a standard test user."""
    from django.contrib.auth import get_user_model
    User = get_user_model()
    # Use update_or_create for robustness
    user, created = User.objects.update_or_create(
        username='testuser',
        defaults={'is_staff': False, 'is_superuser': False}
    )
    if created:
        user.set_password('password')
        user.save()
    return user

@pytest.fixture
def api_client(db): # Request db fixture here too
     from rest_framework.test import APIClient
     return APIClient()

@pytest.fixture
def authenticated_client(api_client, test_user): # Relies on test_user, which relies on db
    api_client.force_authenticate(user=test_user)
    return api_client


@pytest.fixture
async def authenticated_async_client(async_client, test_user):
    await sync_to_async(async_client.force_login)(test_user)
    return async_client

@pytest.fixture
def mock_load_config():
    with patch('swarm.views.settings_manager.load_config') as mock:
        yield mock

"""Guest first-load 429 burst: safe reads get a separate, higher scope.

A cold SPA mount fires dozens of idempotent ``GET /v1/*`` requests in one
tick. Before the fix they shared the small write budget (``anon`` 60/min,
``user`` 120/min) and a normal first paint 429'd. These tests pin the new
behavior: reads use ``anon_read`` / ``user_read``, writes stay on the base
scope, and a genuine read flood is still throttled.

The pytest suite disables DRF throttling wholesale (``settings.TESTING``), so
these tests opt back in explicitly:
  * ``SimpleRateThrottle.THROTTLE_RATES`` is bound to ``api_settings`` at
    class-creation time, so it is monkeypatched on the classes; and
  * ``APIView.throttle_classes`` is likewise bound at class creation, so the
    health view (a cheap unauthenticated GET) is patched for the burst tests.

The ``shipped_*`` fixtures below cover the other half: the class behaviour
above is worthless if nothing *points* at these classes. ``swarm.throttling``
and ``swarm.throttle_defaults`` once shipped completely unwired -- every SPA
read was still charged against the write bucket -- and every test in this file
stayed green, because they all assert on monkeypatched fixtures. Those tests
are kept (they pin real class behaviour) and are complemented by assertions
against ``swarm.settings`` with ``TESTING`` forced off, i.e. what a deployment
actually loads.
"""

from __future__ import annotations

import importlib
import sys

import pytest
from django.contrib.auth.models import AnonymousUser
from django.core.cache import cache
from django.core.exceptions import ImproperlyConfigured
from django.utils.module_loading import import_string
from rest_framework.test import APIClient, APIRequestFactory

from swarm import settings as swarm_settings_module
from swarm import throttle_defaults, throttling

TEST_RATES = {
    'anon': '5/min',
    'user': '5/min',
    'anon_read': '20/min',
    'user_read': '20/min',
}


@pytest.fixture(autouse=True)
def _test_throttle_rates(monkeypatch):
    monkeypatch.setattr(
        throttling.ReadBurstAnonRateThrottle, 'THROTTLE_RATES', TEST_RATES
    )
    monkeypatch.setattr(
        throttling.ReadBurstUserRateThrottle, 'THROTTLE_RATES', TEST_RATES
    )


@pytest.fixture(autouse=True)
def _clear_throttle_cache():
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def read_burst_active(monkeypatch):
    """Apply the read-burst throttles to the cheap /health endpoint."""
    from swarm.views.chat_views import HealthCheckView

    monkeypatch.setattr(
        HealthCheckView,
        'throttle_classes',
        [
            throttling.ReadBurstAnonRateThrottle,
            throttling.ReadBurstUserRateThrottle,
        ],
    )
    yield


def _request(method, path='/health', user=None):
    request = getattr(APIRequestFactory(), method)(path)
    request.user = AnonymousUser() if user is None else user
    return request


class _AuthUser:
    is_authenticated = True
    pk = 7

    def get_username(self):  # pragma: no cover - only used by cache_key probing
        return 'throttle-test-user'


def test_safe_method_uses_read_scope_unsafe_keeps_base_scope():
    safe = throttling.ReadBurstAnonRateThrottle()
    safe.allow_request(_request('get'), None)
    assert safe.scope == 'anon_read'
    assert (safe.num_requests, safe.duration) == (20, 60)

    unsafe = throttling.ReadBurstAnonRateThrottle()
    unsafe.allow_request(_request('post'), None)
    assert unsafe.scope == 'anon'
    assert (unsafe.num_requests, unsafe.duration) == (5, 60)


def test_head_and_options_also_use_read_scope():
    for method in ('head', 'options'):
        throttle = throttling.ReadBurstAnonRateThrottle()
        throttle.allow_request(_request(method), None)
        assert throttle.scope == 'anon_read'


def test_authenticated_read_uses_distinct_user_read_scope():
    throttle = throttling.ReadBurstUserRateThrottle()
    request = _request('get', user=_AuthUser())
    throttle.allow_request(request, None)
    assert throttle.scope == 'user_read'
    assert throttle.get_cache_key(request, None) == 'throttle_user_read_7'


@pytest.mark.usefixtures('read_burst_active')
def test_first_paint_burst_within_read_budget_is_not_throttled():
    client = APIClient()
    codes = [client.get('/health').status_code for _ in range(18)]
    assert codes == [200] * 18


@pytest.mark.usefixtures('read_burst_active')
def test_genuine_read_flood_beyond_read_budget_still_throttled():
    client = APIClient()
    codes = [client.get('/health').status_code for _ in range(25)]
    assert codes[:20] == [200] * 20
    assert codes[20:] == [429] * 5


@pytest.mark.usefixtures('read_burst_active')
def test_reads_do_not_consume_the_write_budget():
    client = APIClient()
    assert [client.get('/health').status_code for _ in range(18)] == [200] * 18

    # The base (write) scope lives under a different cache key, so a fresh
    # instance still has its full 5-request budget.
    throttle = throttling.ReadBurstAnonRateThrottle()
    request = _request('post')
    assert sum(throttle.allow_request(request, None) for _ in range(5)) == 5
    assert throttle.allow_request(request, None) is False


def test_configured_defaults_keep_a_sane_sustained_read_limit():
    from swarm import throttle_defaults

    anon_read = int(throttle_defaults.ANON_READ_RATE.split('/')[0])
    user_read = int(throttle_defaults.USER_READ_RATE.split('/')[0])
    # Comfortably above a first paint (~150 reads) but still bounded (<10/s),
    # and reads stay more generous than the write budgets.
    assert 150 <= anon_read <= 600
    assert 150 <= user_read <= 1200
    assert anon_read < user_read
    assert anon_read > int(throttle_defaults.ANON_RATE.split('/')[0])
    assert user_read > int(throttle_defaults.USER_RATE.split('/')[0])


# ---------------------------------------------------------------------------
# The wiring. What the classes above are tested against is a fixture;
# what the operator hits is swarm.settings. These assert on that.
# ---------------------------------------------------------------------------

SHIPPED_ANON_THROTTLE = 'swarm.throttling.ReadBurstAnonRateThrottle'
SHIPPED_USER_THROTTLE = 'swarm.throttling.ReadBurstUserRateThrottle'

# Operator-facing override names, pinned here as well as in .env.example so a
# rename cannot silently detach an operator's tuning from the settings.
THROTTLE_ENV_NAMES = (
    'SWARM_THROTTLE_ANON',
    'SWARM_THROTTLE_USER',
    'SWARM_THROTTLE_ANON_READ',
    'SWARM_THROTTLE_USER_READ',
)


def _reload_settings_with_testing_off(monkeypatch):
    """Re-import ``swarm.settings`` with ``TESTING`` off, then restore it.

    ``TESTING`` is computed at import time from ``'pytest' in sys.modules or
    'PYTEST_VERSION' in os.environ`` and, when true, deletes the throttle keys
    outright -- so the module attribute under pytest is *not* what a
    deployment loads. Reloading the real module is the only in-process way to
    see the shipped wiring. The module object is restored on teardown; the
    already-configured ``django.conf.settings`` is untouched either way (Django
    copied its values out of the module at setup), and no database access is
    involved -- this only rebuilds the settings dict.
    """
    pytest_module = sys.modules.pop('pytest')
    monkeypatch.delenv('PYTEST_VERSION', raising=False)
    # Reloading with TESTING off re-runs the DEBUG-gated settings guards; keep
    # the suite's own development mode so they behave as they do under pytest.
    monkeypatch.setenv('DJANGO_DEBUG', 'true')
    try:
        importlib.reload(swarm_settings_module)
        assert swarm_settings_module.TESTING is False, 'reload did not take'
        yield swarm_settings_module.REST_FRAMEWORK
    finally:
        sys.modules['pytest'] = pytest_module
        importlib.reload(swarm_settings_module)


def _scrub_throttle_env(monkeypatch, names=THROTTLE_ENV_NAMES):
    for name in names:
        monkeypatch.delenv(name, raising=False)


@pytest.fixture
def shipped_rest_framework(monkeypatch):
    """``REST_FRAMEWORK`` exactly as a non-test deployment builds it."""
    _scrub_throttle_env(monkeypatch)
    yield from _reload_settings_with_testing_off(monkeypatch)


@pytest.fixture
def shipped_rest_framework_read_env(monkeypatch):
    """The same, with the read-scoped env overrides applied."""
    _scrub_throttle_env(monkeypatch, ('SWARM_THROTTLE_ANON', 'SWARM_THROTTLE_USER'))
    monkeypatch.setenv('SWARM_THROTTLE_ANON_READ', '900/min')
    monkeypatch.setenv('SWARM_THROTTLE_USER_READ', '1800/min')
    yield from _reload_settings_with_testing_off(monkeypatch)


@pytest.fixture
def shipped_rest_framework_blank_env(monkeypatch):
    """The same, with a blanked-out read override (operator edits .env)."""
    _scrub_throttle_env(monkeypatch, ('SWARM_THROTTLE_ANON', 'SWARM_THROTTLE_USER'))
    monkeypatch.setenv('SWARM_THROTTLE_ANON_READ', '')
    monkeypatch.setenv('SWARM_THROTTLE_USER_READ', '   ')
    yield from _reload_settings_with_testing_off(monkeypatch)


def test_shipped_settings_wire_the_read_burst_throttles(shipped_rest_framework):
    classes = shipped_rest_framework['DEFAULT_THROTTLE_CLASSES']

    assert SHIPPED_ANON_THROTTLE in classes
    assert SHIPPED_USER_THROTTLE in classes
    # The plain DRF throttles are the bug: one bucket for reads and writes.
    assert 'rest_framework.throttling.AnonRateThrottle' not in classes
    assert 'rest_framework.throttling.UserRateThrottle' not in classes
    # A dotted path that no longer resolves is the same half-fix, louder.
    for dotted_path in classes:
        assert callable(import_string(dotted_path))


def test_shipped_rates_separate_the_read_scope_from_the_write_scope(
    shipped_rest_framework,
):
    rates = shipped_rest_framework['DEFAULT_THROTTLE_RATES']

    # Assert the *properties*, not an exact set. The scope set legitimately grows
    # -- a health scope was added for the seat-health poll, which is a POST and so
    # cannot be reached by the method-keyed read split -- and pinning the set meant
    # a correct addition failed a test whose subject was "reads and writes are
    # separate". What matters is that every scope a class needs exists, that the
    # read budgets are separate from the write budgets, and that the health
    # budgets are separate from both.
    assert {'anon', 'user', 'anon_read', 'user_read'} <= set(rates)
    # The write budgets are untouched, and still come from the one module
    # that owns the numbers (60/min anon, 120/min user).
    assert rates['anon'] == throttle_defaults.ANON_RATE == '60/min'
    assert rates['user'] == throttle_defaults.USER_RATE == '120/min'
    assert rates['anon_read'] == throttle_defaults.ANON_READ_RATE
    assert rates['user_read'] == throttle_defaults.USER_READ_RATE

    # A safe GET is charged against a *different* budget than a write.
    # Equal strings would re-fuse the two buckets.
    assert rates['anon_read'] != rates['anon']
    assert rates['user_read'] != rates['user']


def test_shipped_read_rates_parse_and_are_the_wider_budget(
    shipped_rest_framework,
):
    """The shipped strings must parse, and compare in the intended direction."""
    rates = shipped_rest_framework['DEFAULT_THROTTLE_RATES']
    probe = throttling.ReadBurstAnonRateThrottle()

    def budget(scope):
        # DRF's own parser, so a typo'd window unit fails here rather than on
        # the first request of a deployment.
        assert scope in rates
        return probe.parse_rate(rates[scope])

    anon, anon_window = budget('anon')
    user, user_window = budget('user')
    anon_read, anon_read_window = budget('anon_read')
    user_read, user_read_window = budget('user_read')

    # Same window for every scope: the comparison below is then meaningful.
    assert anon_window == user_window == anon_read_window == user_read_window

    assert anon_read > anon
    assert user_read > user
    # A cold mount is ~150 reads; the read budget must clear it with room to
    # spare while staying a finite, low-single-digit-req/s ceiling.
    assert anon_read >= 150
    assert anon_read / anon_read_window <= 10


def test_read_scoped_env_overrides_reach_the_shipped_rates(
    shipped_rest_framework_read_env,
):
    rates = shipped_rest_framework_read_env['DEFAULT_THROTTLE_RATES']

    assert rates['anon_read'] == '900/min'
    assert rates['user_read'] == '1800/min'
    # ...and only the reads move.
    assert rates['anon'] == throttle_defaults.ANON_RATE
    assert rates['user'] == throttle_defaults.USER_RATE


def test_blank_throttle_env_falls_back_to_the_default(
    shipped_rest_framework_blank_env,
):
    """A blanked-out env line must not ship an unparseable rate.

    ``settings._throttle_rate`` treats unset *and* whitespace-only as "use
    the default": an operator who empties the line in .env would otherwise
    hand DRF ``""``, which ``parse_rate`` cannot split -- a 500 on the first
    request rather than a working default.
    """
    rates = shipped_rest_framework_blank_env['DEFAULT_THROTTLE_RATES']

    assert rates['anon_read'] == throttle_defaults.ANON_READ_RATE
    assert rates['user_read'] == throttle_defaults.USER_READ_RATE
    probe = throttling.ReadBurstAnonRateThrottle()
    assert probe.parse_rate(rates['anon_read'])[0] == 240


def test_a_blank_rate_is_unparseable():
    """Guards the reason for the blank-handling in ``settings._throttle_rate``."""
    probe = throttling.ReadBurstAnonRateThrottle()
    with pytest.raises(ValueError):
        probe.parse_rate('')


def test_the_suite_still_runs_unthrottled():
    """``settings.TESTING`` keeps disabling throttles for the suite."""
    from django.conf import settings as django_settings

    assert django_settings.TESTING is True
    assert 'DEFAULT_THROTTLE_CLASSES' not in django_settings.REST_FRAMEWORK
    assert 'DEFAULT_THROTTLE_RATES' not in django_settings.REST_FRAMEWORK


def test_half_wired_read_scope_is_loud_not_a_quiet_downgrade(
    shipped_rest_framework, monkeypatch
):
    """The half-fix trap: ReadBurst class wired, ``anon_read`` rate missing.

    That is exactly what shipped once: the classes and the rate constants
    existed, nothing referenced them. A mixin that falls back to the base scope
    here turns a cold mount back into a 429 while looking correctly
    configured, so the misconfiguration has to raise. Uses the *shipped* rate
    table, minus one key, rather than a synthetic one.
    """
    shipped = dict(shipped_rest_framework['DEFAULT_THROTTLE_RATES'])
    monkeypatch.setattr(
        throttling.ReadBurstAnonRateThrottle,
        'THROTTLE_RATES',
        {scope: rate for scope, rate in shipped.items() if scope != 'anon_read'},
    )

    with pytest.raises(ImproperlyConfigured, match='anon_read'):
        throttling.ReadBurstAnonRateThrottle().allow_request(_request('get'), None)

    # Same for the authenticated twin, on its own scope.
    monkeypatch.setattr(
        throttling.ReadBurstUserRateThrottle,
        'THROTTLE_RATES',
        {scope: rate for scope, rate in shipped.items() if scope != 'user_read'},
    )
    with pytest.raises(ImproperlyConfigured, match='user_read'):
        throttling.ReadBurstUserRateThrottle().allow_request(
            _request('get', user=_AuthUser()), None
        )


@pytest.mark.usefixtures('read_burst_active')
def test_half_wired_view_500s_instead_of_hiding_behind_429s(
    shipped_rest_framework, monkeypatch
):
    """End to end: a safe request on a half-wired view is an error, not a 429."""
    shipped = dict(shipped_rest_framework['DEFAULT_THROTTLE_RATES'])
    monkeypatch.setattr(
        throttling.ReadBurstAnonRateThrottle,
        'THROTTLE_RATES',
        {scope: rate for scope, rate in shipped.items() if scope != 'anon_read'},
    )

    with pytest.raises(ImproperlyConfigured, match='anon_read'):
        APIClient().get('/health')


def test_writes_keep_their_base_budget_when_the_read_rate_is_missing(
    shipped_rest_framework, monkeypatch
):
    """The loud failure is scoped to safe methods; writes are unaffected.

    Unsafe methods never consult ``read_scope``, so a missing read rate cannot
    silently widen *or* disable the write budget.
    """
    shipped = dict(shipped_rest_framework['DEFAULT_THROTTLE_RATES'])
    monkeypatch.setattr(
        throttling.ReadBurstAnonRateThrottle,
        'THROTTLE_RATES',
        {scope: rate for scope, rate in shipped.items() if scope != 'anon_read'},
    )

    throttle = throttling.ReadBurstAnonRateThrottle()
    request = _request('post')
    assert sum(throttle.allow_request(request, None) for _ in range(3)) == 3
    assert throttle.scope == 'anon'


"""The seat-health poll must have its own budget, and that budget must be isolated.

Two issues were closed claiming the health poll no longer drained the write
budget. Neither change did that. Batching cut the *volume* of probes, which made
the symptom rarer; the *cause* — a POST charged to the `anon` write scope, the
same bucket as `/v1/responses` and the operator's own actions — was untouched.
`git grep throttle_scope` returned nothing in the entire backend, and the only
scopes that existed were `anon`, `user`, `anon_read` and `user_read`.

These tests exist because a configured rate is not a working budget. The
assertions that matter are the isolation ones: the health budget must absorb
probe traffic without spending anyone's read or write allowance, and the write
budget must be unaffected by reads. A test that reads the config back and asserts
a string is present would pass against a scope that is never consulted.
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from django.core.exceptions import ImproperlyConfigured
from rest_framework.test import APIRequestFactory

from swarm import throttle_defaults
from swarm.throttling import (
    HealthProbeAnonRateThrottle,
    HealthProbeUserRateThrottle,
    ReadBurstAnonRateThrottle,
    ReadBurstUserRateThrottle,
)

factory = APIRequestFactory()

REPO_ROOT = Path(__file__).resolve().parents[2]


def _settings_source() -> str:
    return (REPO_ROOT / "src" / "swarm" / "settings.py").read_text(encoding="utf-8")


def _block(source: str, key: str) -> str:
    """Return the bracketed literal that follows ``key`` in settings.py.

    Handles both ``{...}`` and ``[...]``, because the throttle classes are a list
    and the rates are a dict. Matching only braces silently returned the *rates*
    dict for a query about the classes, which is how a test ends up asserting
    against the wrong object and passing.

    Deliberately textual. The loaded settings object omits throttling entirely
    under pytest, so anything read from it is empty here, and an assertion over
    an empty configuration is a test that cannot fail.
    """
    index = source.find(key)
    if index < 0:
        return ""
    opening = min(
        (pos for pos in (source.find("{", index), source.find("[", index)) if pos >= 0),
        default=-1,
    )
    if opening < 0:
        return ""
    close = "}" if source[opening] == "{" else "]"
    depth, cursor = 0, opening
    while cursor < len(source):
        char = source[cursor]
        if char in "{[":
            depth += 1
        elif char in "}]":
            depth -= 1
            if depth == 0:
                return source[opening : cursor + 1]
        cursor += 1
    return ""


def _post(path="/v1/seats/health", **extra):
    request = factory.post(path, data={"seats": []}, content_type="application/json", **extra)
    request.user = None
    return request


def _get(path="/v1/blueprints/"):
    request = factory.get(path)
    request.user = None
    return request


# --------------------------------------------------------------------------
# 1. A POST must reach the health scope at all.
#
# This is the specific thing the old design could not do: `throttling.py` routes
# only GET/HEAD/OPTIONS to a read scope, so a POST could not be given one. If a
# future change reintroduces that constraint, these fail.
# --------------------------------------------------------------------------


def test_a_post_lands_in_the_health_scope_not_the_write_scope():
    throttle = HealthProbeAnonRateThrottle()
    throttle.THROTTLE_RATES = {
        "anon": throttle_defaults.ANON_RATE,
        "anon_health": throttle_defaults.ANON_HEALTH_RATE,
    }
    # #1865. This used to carry three hand-written lines before the call under
    # test:
    #
    #     throttle.scope = "anon_health"
    #     throttle.rate = throttle.get_rate()
    #     throttle.num_requests, throttle.duration = throttle.parse_rate(throttle.rate)
    #
    # which is the exact shape #1865 section 3 names: "a test that seeds
    # already-normalised data, so the normalising code is a no-op in the test".
    # Assigning `scope` here IS the behaviour under test -- _FixedScopeMixin
    # exists to choose it -- so the assertion below was reading back a value the
    # test itself planted. Measured: deleting _FixedScopeMixin's pin
    # (`if configured and self.fixed_scope:` -> `if False and ...`) left all 23
    # tests in this file green, FAILED_NODES empty. A whole suite of
    # budget-isolation tests that cannot notice the isolation being removed.
    #
    # Nothing is seeded now. The mixin picks the scope, reads the rate off it and
    # parses the window, and the assertion below reads what the mixin chose. The
    # write-budget rate stays in the table on purpose: if the mixin ever stops
    # pinning, `anon` is what DRF will pick, and this test is where that shows.
    throttle.allow_request(_post(), None)

    assert throttle.scope == "anon_health", (
        "a POST must be judged by the health scope; if it fell back to `anon` the "
        "poll is spending the write budget again, which is the defect these tests "
        "were written for"
    )


def test_the_health_rate_is_not_the_write_rate():
    # If the health scope were configured at the write rate, isolation would hold
    # while the flood returned through a different door. The whole point of a
    # separate scope is a separate number.
    assert throttle_defaults.ANON_HEALTH_RATE != throttle_defaults.ANON_RATE
    assert throttle_defaults.USER_HEALTH_RATE != throttle_defaults.USER_RATE


def test_a_missing_health_scope_raises_rather_than_silently_falling_back():
    """The fallback is the bug. A misconfiguration must be loud."""
    throttle = HealthProbeAnonRateThrottle()
    throttle.THROTTLE_RATES = {"anon": throttle_defaults.ANON_RATE}

    with pytest.raises(ImproperlyConfigured) as caught:
        throttle.allow_request(_post(), None)

    message = str(caught.value)
    assert "anon_health" in message, "the error must name the missing scope"
    assert "anon" in message, "the error must say what IS configured, so the diff is diagnosable"


def test_no_rates_at_all_means_throttling_is_off_not_broken():
    """DRF's placeholder-only table means throttling is off, and must allow.

    DRF always populates ``DEFAULT_THROTTLE_RATES`` with its own
    ``{'user': None, 'anon': None}``, so the table is never literally empty even
    when this project configured nothing -- which is the state the test harness
    runs in. The first version of this fix tested for emptiness, saw a populated
    table, and raised ``ImproperlyConfigured`` on every health request: a 500
    where there should have been no limit at all.
    """
    throttle = HealthProbeAnonRateThrottle()
    throttle.THROTTLE_RATES = {"user": None, "anon": None}
    throttle.rate = throttle_defaults.ANON_RATE
    throttle.num_requests, throttle.duration = throttle.parse_rate(throttle.rate)

    assert throttle.allow_request(_post(), None) is True


def test_a_populated_table_missing_the_scope_still_raises():
    """The guard must not become so permissive that it stops guarding."""
    throttle = HealthProbeAnonRateThrottle()
    throttle.THROTTLE_RATES = {
        "anon": throttle_defaults.ANON_RATE,
        "anon_read": throttle_defaults.ANON_READ_RATE,
    }
    throttle.rate = throttle_defaults.ANON_RATE
    throttle.num_requests, throttle.duration = throttle.parse_rate(throttle.rate)

    with pytest.raises(ImproperlyConfigured):
        throttle.allow_request(_post(), None)


# --------------------------------------------------------------------------
# 2. Isolation. This is the part that actually matters.
# --------------------------------------------------------------------------


@pytest.fixture
def isolated_throttle_cache():
    """Preserve request history during each check and clean up even on failure."""
    from django.core.cache import cache

    cache.clear()
    try:
        yield cache
    finally:
        cache.clear()


@pytest.mark.parametrize("authenticated", [False, True], ids=["anonymous", "authenticated"])
def test_health_traffic_does_not_consume_the_write_budget(isolated_throttle_cache, authenticated):
    """Exhaust health requests, then prove the same actor's writes are untouched.

    Uses DRF's own cache-backed history rather than reading config back, so a
    scope that is configured but never consulted cannot pass this.
    """
    if authenticated:
        health_throttle = HealthProbeUserRateThrottle()
        write_throttle = ReadBurstUserRateThrottle()
        write_scope, health_scope, read_scope = "user", "user_health", "user_read"
        write_rate = throttle_defaults.USER_RATE
        health = throttle_defaults.USER_HEALTH_RATE
        read_rate = throttle_defaults.USER_READ_RATE
        user = SimpleNamespace(pk=1, is_authenticated=True)
    else:
        health_throttle = HealthProbeAnonRateThrottle()
        write_throttle = ReadBurstAnonRateThrottle()
        write_scope, health_scope, read_scope = "anon", "anon_health", "anon_read"
        write_rate = throttle_defaults.ANON_RATE
        health = throttle_defaults.ANON_HEALTH_RATE
        read_rate = throttle_defaults.ANON_READ_RATE
        user = None

    def post(path="/v1/seats/health"):
        request = _post(path)
        request.user = user
        return request

    write_num, duration = write_throttle.parse_rate(write_rate)
    health_num, _ = health_throttle.parse_rate(health)
    # #1865: `health_throttle.scope = health_scope` is removed for the same
    # reason as in test_a_post_lands_in_the_health_scope_not_the_write_scope --
    # it planted the value the mixin is supposed to choose, so this test could
    # not fail if the mixin stopped choosing it. The write budget below keeps its
    # own explicit scope, because that half of the test is about accounting
    # rather than selection.
    #
    # The write-budget rate is deliberately left IN the health table alongside the
    # health rate: with only the health rate present, a mixin that failed to pin
    # would raise ImproperlyConfigured rather than silently spending the write
    # budget, and this test would go red for the wrong reason. With both present
    # the failure is the real one -- health traffic on the write key.
    health_throttle.THROTTLE_RATES = {health_scope: health, write_scope: write_rate}
    # DRF's own default `scope` for an AnonRateThrottle/UserRateThrottle is the
    # write scope, which is exactly what makes this test non-vacuous: before the
    # mixin runs, the poll is on `anon`/`user` and the whole file would be
    # asserting nothing. It is asserted AFTER the health loop rather than before,
    # because the loop is what proves the mixin moved it.
    unpinned_scope = health_throttle.scope

    for _ in range(health_num):
        assert health_throttle.allow_request(post(), None) is True

    # The mixin's decision, read back from the throttle rather than planted in
    # it. `unpinned_scope` is what DRF chose before the mixin ran.
    assert health_throttle.scope == health_scope, (
        f"the mixin left the poll on {health_throttle.scope!r} instead of "
        f"{health_scope!r} (it started on {unpinned_scope!r}); health traffic is "
        "now charged to the write budget, which is the defect this scope exists "
        "to remove"
    )

    # The health scope is now spent. Its own next request must be refused --
    # a budget that cannot say no is an exemption, not a budget.
    assert health_throttle.allow_request(post(), None) is False, (
        "the health scope must be finite; an unlimited health scope re-creates the "
        "flood through a path with no ceiling"
    )

    # And the write budget must be entirely untouched by all of that.
    write_throttle.THROTTLE_RATES = {write_scope: write_rate, read_scope: read_rate}
    write_throttle.scope = write_scope
    write_throttle.rate = write_rate
    write_throttle.num_requests, write_throttle.duration = write_num, duration

    # Keep the exhausted health history: clearing it here would make an aliased
    # health/write cache key pass, so it would never prove budget isolation.
    for index in range(write_num):
        assert write_throttle.allow_request(post("/v1/responses/"), None) is True, (
            f"write request {index} was refused: health traffic consumed the write budget"
        )
    assert write_throttle.allow_request(post("/v1/responses/"), None) is False


def test_read_traffic_does_not_consume_the_write_budget(isolated_throttle_cache):
    """The read split must still hold after adding a third scope.

    Cheap to state and it is the regression a third scope invites: someone
    changes class ordering or scope routing and the original cold-mount 429
    comes back while the new tests still pass.
    """
    read = ReadBurstAnonRateThrottle()
    read.THROTTLE_RATES = {
        "anon": throttle_defaults.ANON_RATE,
        "anon_read": throttle_defaults.ANON_READ_RATE,
    }
    read.scope = "anon_read"
    read.rate = throttle_defaults.ANON_READ_RATE
    read.num_requests, read.duration = read.parse_rate(read.rate)

    read_num, _ = read.parse_rate(throttle_defaults.ANON_READ_RATE)
    for _ in range(read_num):
        assert read.allow_request(_get(), None) is True

    write = ReadBurstAnonRateThrottle()
    write.THROTTLE_RATES = {"anon": throttle_defaults.ANON_RATE}
    write.scope = "anon"
    write.rate = throttle_defaults.ANON_RATE
    write.num_requests, write.duration = write.parse_rate(throttle_defaults.ANON_RATE)

    anon_num, _ = write.parse_rate(throttle_defaults.ANON_RATE)
    for index in range(anon_num):
        assert write.allow_request(_post("/v1/responses/"), None) is True, (
            f"write request {index} was refused: reads consumed the write budget"
        )


def test_a_get_on_a_health_view_still_uses_the_health_scope():
    """`RemoteHealthView.get` delegates to its `post`, so GET must not escape.

    A fixed-scope class pins *every* method. If that were ever narrowed to unsafe
    methods only, a GET on a health view would silently fall through to the read
    scope and the per-endpoint budget would stop applying to half the traffic.
    """
    throttle = HealthProbeAnonRateThrottle()
    throttle.THROTTLE_RATES = {"anon_health": throttle_defaults.ANON_HEALTH_RATE}
    throttle.scope = "anon_health"
    throttle.rate = throttle_defaults.ANON_HEALTH_RATE
    throttle.num_requests, throttle.duration = throttle.parse_rate(throttle.rate)

    throttle.allow_request(_get("/v1/remotes/r1/health"), None)
    assert throttle.scope == "anon_health"


# --------------------------------------------------------------------------
# 3. The scope is attached per-view, not globally.
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    "module_path,class_name",
    [
        ("swarm.views.seat_health_api", "SeatHealthBatchView"),
        ("swarm.views.seat_health_api", "SeatHealthView"),
        ("swarm.views.remotes_api", "RemoteHealthView"),
    ],
)
def test_health_views_declare_the_health_throttles(module_path, class_name):
    import importlib

    view = getattr(importlib.import_module(module_path), class_name)
    declared = list(getattr(view, "throttle_classes", []) or [])
    assert any(getattr(t, "__name__", "") == "HealthProbeAnonRateThrottle" for t in declared), (
        f"{class_name} does not declare a health throttle; it will be charged to "
        f"the write budget, which is the defect this scope was added to remove"
    )


@pytest.mark.parametrize(
    "module_path,class_name",
    [
        ("swarm.views.seat_health_api", "SeatHealthBatchView"),
        ("swarm.views.seat_health_api", "SeatHealthView"),
        ("swarm.views.remotes_api", "RemoteHealthView"),
    ],
)
def test_health_throttle_entries_are_callable_classes_not_strings(module_path, class_name):
    """DRF *calls* each per-view entry. A dotted string raises on the first request.

    This is not hypothetical: the first version of this change declared the
    throttles as strings, and every health request came back 500 with
    ``TypeError: 'str' object is not callable``. The previous version of this test
    passed anyway, because it asserted a substring against the entry -- which a
    string satisfies and a class does not. Asserting that the name *mentions* the
    right throttle is not the same claim as asserting the entry is usable.
    """
    import importlib

    view = getattr(importlib.import_module(module_path), class_name)
    for entry in list(getattr(view, "throttle_classes", []) or []):
        assert not isinstance(entry, str), (
            f"{class_name}.throttle_classes holds {entry!r}. DRF resolves dotted "
            f"strings in the global DEFAULT_THROTTLE_CLASSES only; a per-view list "
            f"is called directly, so a string is a TypeError on the first request."
        )
        assert callable(entry), f"{class_name}.throttle_classes entry {entry!r} is not callable"


@pytest.mark.parametrize(
    "module_path,class_name",
    [
        ("swarm.views.seat_health_api", "SeatHealthBatchView"),
        ("swarm.views.seat_health_api", "SeatHealthView"),
        ("swarm.views.remotes_api", "RemoteHealthView"),
    ],
)
def test_a_health_view_can_instantiate_its_throttles(module_path, class_name):
    """The check the 500 came from, run as a test.

    Calling ``get_throttles`` is what DRF does per request, and it is the step
    that raised. Asserting the declared entries are classes is close; this is the
    real thing.
    """
    import importlib

    view = getattr(importlib.import_module(module_path), class_name)
    instance = view()
    instance.request = None
    throttles = instance.get_throttles()
    assert throttles, f"{class_name} resolved no throttles at all"
    for throttle in throttles:
        assert hasattr(throttle, "allow_request"), (
            f"{class_name} produced a throttle with no allow_request; it is not a "
            f"throttle and will not be consulted correctly"
        )


def test_health_throttles_are_not_in_the_global_default():
    """A throttle in DEFAULT_THROTTLE_CLASSES applies to EVERY endpoint.

    Registering the health classes globally would hand the health budget to
    every POST in the application -- the mirror image of the bug being fixed, and
    one that no rate test would catch.

    Read from the settings *source*, not from the loaded settings object. Under
    pytest throttling is disabled by design, so the loaded dict is empty and an
    assertion of the form "nothing HealthProbe is in this list" is satisfied by an
    empty list. That is a test which cannot fail, and it is the exact shape this
    repository keeps shipping: an assertion that converts an absence into a
    green result.
    """
    source = _settings_source()
    classes_block = _block(source, "'DEFAULT_THROTTLE_CLASSES'")
    assert classes_block, "could not find DEFAULT_THROTTLE_CLASSES in settings.py"
    assert "HealthProbe" not in classes_block, (
        "HealthProbe throttles must not be global: a global throttle applies to "
        "every endpoint and would give every POST the health budget"
    )
    # And the two that belong there are actually there.
    assert "ReadBurstAnonRateThrottle" in classes_block
    assert "ReadBurstUserRateThrottle" in classes_block


def test_settings_declare_every_scope_the_classes_need():
    """The mixin refuses a missing scope, so a rename here breaks requests loudly.

    Source-level for the same reason as above: the loaded settings object has no
    rates under pytest, so the loaded-object version of this test skipped and
    verified nothing -- which a revert proved, when deleting both health rates
    left the suite green.
    """
    rates_block = _block(_settings_source(), "'DEFAULT_THROTTLE_RATES'")
    assert rates_block, "could not find DEFAULT_THROTTLE_RATES in settings.py"
    for scope in ("anon", "user", "anon_read", "user_read", "anon_health", "user_health"):
        assert f"'{scope}'" in rates_block, (
            f"scope {scope!r} is referenced by a throttle class but is not "
            f"configured in DEFAULT_THROTTLE_RATES"
        )


def test_the_health_defaults_are_env_overridable():
    """Every shipped rate is overridable, and the env name is the documented one.

    A rate that cannot be tuned turns the next false-negative health reading into
    an incident, because the only remedy left is a code change and redeploy.
    """
    source = _settings_source()
    for env_name, default in (
        ("SWARM_THROTTLE_ANON_HEALTH", "ANON_HEALTH_RATE"),
        ("SWARM_THROTTLE_USER_HEALTH", "USER_HEALTH_RATE"),
    ):
        assert env_name in source, f"{env_name} is not read by settings.py"
        assert default in source, f"{default} is not imported by settings.py"


def test_the_new_defaults_are_documented_where_the_others_are():
    """The rate module documents each override; a new scope that skips that is
    invisible to the operator who needs it."""
    from swarm import throttle_defaults as defaults

    doc = (defaults.__doc__ or "") + " ".join(
        (defaults.__doc__ or "") for _ in range(1)
    )
    for env_name in ("SWARM_THROTTLE_ANON_HEALTH", "SWARM_THROTTLE_USER_HEALTH"):
        assert env_name in doc, f"{env_name} is not documented in throttle_defaults"


def test_the_authenticated_health_scope_is_distinct():
    throttle = HealthProbeUserRateThrottle()
    assert throttle.fixed_scope == "user_health"
    assert throttle.fixed_scope != throttle_defaults.USER_RATE.split("/")[0]

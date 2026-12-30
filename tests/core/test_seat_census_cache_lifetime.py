from unittest.mock import Mock

import pytest

from swarm.core import seat_catalog


@pytest.fixture
def census_clock(monkeypatch):
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    monkeypatch.setattr(seat_catalog, "_CACHE", None)
    clock = [100.0]
    monkeypatch.setattr(seat_catalog.time, "monotonic", lambda: clock[0])
    return clock


def test_slow_discovery_does_not_expire_before_its_first_reuse(monkeypatch, census_clock):
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    census = object()

    def build():
        census_clock[0] += seat_catalog._CACHE_TTL_S + 1
        return census

    builder = Mock(side_effect=build)
    monkeypatch.setattr(seat_catalog, "_build_census", builder)
    assert seat_catalog.load_seat_census() is census
    assert seat_catalog.load_seat_census() is census
    builder.assert_called_once()


def test_cache_expiry_and_reset_still_rediscover(monkeypatch, census_clock):
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    first, second, third = object(), object(), object()
    builder = Mock(side_effect=[first, second, third])
    monkeypatch.setattr(seat_catalog, "_build_census", builder)
    assert seat_catalog.load_seat_census() is first
    census_clock[0] += seat_catalog._CACHE_TTL_S
    assert seat_catalog.load_seat_census() is second
    seat_catalog.reset_seat_census_cache()
    assert seat_catalog.load_seat_census() is third
    assert builder.call_count == 3

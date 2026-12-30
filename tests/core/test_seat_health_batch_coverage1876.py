"""#1876 — the health batch answers about every seat it was asked about.

The report blamed the batched health probes (`8791e1ca8`, `d923bd7b6`). That
hypothesis was tested rather than assumed, and it is wrong: one batch over the
operator's nine configured remotes returned nine rows for nine requested ids,
``MISSING: []``. Nothing was truncated (``MAX_BATCH`` is 60 against a fleet of
9), and the healthy seat came back ``ok`` through the very request the frontend
sends.

A dropped row and an unreachable seat are indistinguishable on the client — both
leave the rail without a verdict for that id — so this file makes the difference
a tested contract instead of an assumption:

* every requested seat gets a row, in order, whatever its state;
* a healthy remote in a batch that also reports a down remote is ``ok`` — the
  batch does not smear one failure across the fleet;
* ``check_health`` on a genuinely unreachable address is ``DOWN``, which is the
  only state the seat batch turns into ``broken``. That is the assertion a fix
  must not be able to pass by making the badge more permissive.
* the row carries the harness KIND the server resolved, because no client can
  derive it: ``nemohermes`` is a ``hermes`` whose id says nothing about it, and
  ``trueforge-2`` is a ``trueforge`` whose id is not its kind.
"""

from __future__ import annotations

from typing import Any

import pytest

from swarm.core import remotes as remotes_core
from swarm.core import seat_health

# The fleet the report was filed against, with the verdicts `check_health`
# actually returned for each (probed directly against the harness, not read off
# the badge).
_OPERATOR_FLEET = [
    "rakazo",       # http://198.51.100.32:3100    DOWN — tcp refused
    "trueforge",    # http://127.0.0.1:8791    UP — http 200 /healthz
    "trueforge-2",  # http://198.51.100.36:8791    DOWN — tcp refused
    "nemohermes",   # http://127.0.0.1:8642    DOWN — tcp refused
    "hermes",       # http://198.51.100.36:18642   DEGRADED — health GET hangs
]

_OPERATOR_KINDS = {
    "rakazo": "rakazo",
    "trueforge": "trueforge",
    "trueforge-2": "trueforge",
    "nemohermes": "hermes",
    "hermes": "hermes",
}


@pytest.fixture
def fleet_probe(monkeypatch):
    """Replace the remote probe; yield a recorder of which seats it ran for."""

    def _install(by_id: dict[str, remotes_core.HealthResult]):
        seen: dict[str, str] = {}

        def _probe(seat_id: str, **_: Any) -> seat_health.SeatVerdict:
            seen[seat_id] = by_id[seat_id].state
            result = by_id[seat_id]
            ok = result.ok
            return seat_health.SeatVerdict(
                seat_id=seat_id,
                kind="remote",
                state="ok" if ok else "broken",
                reason="" if ok else str(result.detail or ""),
                remote_kind=_OPERATOR_KINDS.get(seat_id, ""),
            )

        monkeypatch.setitem(seat_health._PROBES, "remote", _probe)
        return seen

    seat_health.clear_cache()
    try:
        yield _install
    finally:
        seat_health.clear_cache()


def _health(ok: bool, state: str, detail: str = "") -> remotes_core.HealthResult:
    return remotes_core.HealthResult(remote="", ok=ok, state=state, detail=detail)


def _operator_verdicts() -> dict[str, remotes_core.HealthResult]:
    return {
        "rakazo": _health(False, "DOWN", "tcp 198.51.100.32:3100 refused/timed out"),
        "trueforge": _health(True, "UP", "tcp 0ms · http 200 on /healthz"),
        "trueforge-2": _health(False, "DOWN", "tcp 198.51.100.36:8791 refused/timed out"),
        "nemohermes": _health(False, "DOWN", "tcp 127.0.0.1:8642 refused/timed out"),
        "hermes": _health(False, "DEGRADED", "tcp 8ms · http probe failed: timed out"),
    }


def test_batch_answers_about_every_seat_it_was_asked_about(fleet_probe):
    """The negative result, made a contract: nothing the batch drops.

    A seat missing from the response is a seat the client cannot hold a verdict
    for, and an absent verdict is a seat the client will not mark broken. That is
    the exact failure the batching work was suspected of, so it is asserted
    rather than reasoned about.
    """
    seen = fleet_probe(_operator_verdicts())
    rows = seat_health.probe_seats(
        [{"kind": "remote", "seat_id": rid} for rid in _OPERATOR_FLEET],
        force=True,
    )

    assert [row["seat_id"] for row in rows] == _OPERATOR_FLEET, (
        "a batched probe dropped a seat; an omitted seat is indistinguishable "
        "from an unreachable one on the client"
    )
    assert sorted(seen) == sorted(_OPERATOR_FLEET), "the probe did not run for every requested seat"

    by_id = {row["seat_id"]: row for row in rows}
    # A genuinely unreachable remote MUST still read broken. Relaxing this is
    # how a false positive gets traded for a false negative.
    for down in ("rakazo", "trueforge-2", "nemohermes"):
        assert by_id[down]["state"] == "broken", down
        assert by_id[down]["broken"] is True, down
    # And the healthy seat in the same batch is not smeared by its neighbours.
    assert by_id["trueforge"]["state"] == "ok"
    assert by_id["trueforge"]["broken"] is False


def test_the_row_carries_the_harness_kind_the_server_resolved(fleet_probe):
    """A surface holding only a kind cannot find its seat without this."""
    fleet_probe(_operator_verdicts())
    rows = seat_health.probe_seats(
        [{"kind": "remote", "seat_id": rid} for rid in _OPERATOR_FLEET],
        force=True,
    )
    assert [row["remote_kind"] for row in rows] == [
        _OPERATOR_KINDS[rid] for rid in _OPERATOR_FLEET
    ]


def test_a_verdict_still_carries_no_kind_when_there_is_none_to_carry(monkeypatch):
    """Absent, not empty-string noise: a non-remote row must not claim a kind."""

    def _probe(seat_id: str, **_: Any) -> seat_health.SeatVerdict:
        return seat_health.SeatVerdict(seat_id=seat_id, kind="api", state="unknown")

    monkeypatch.setitem(seat_health._PROBES, "api", _probe)
    row = seat_health.probe_seat("api", "some-api-seat", force=True).as_dict()
    assert row["remote_kind"] == ""


def test_a_genuinely_unreachable_remote_is_still_DOWN(monkeypatch):
    """The contract a permissive fix would break.

    ``check_health`` must say ``DOWN`` — not UNKNOWN, not DEGRADED — when the
    harness's address does not accept a connection, because ``DOWN`` is the only
    state the seat batch turns into ``broken``. The connect itself is stubbed, so
    this asserts the mapping and not the sandbox's firewall.
    """
    monkeypatch.setattr(remotes_core, "_tcp_probe", lambda *_a, **_k: None)
    result = remotes_core.check_health(
        "rakazo-unreachable-probe",
        config={
            "remotes": {
                "rakazo-unreachable-probe": {
                    "kind": "rakazo",
                    "base_url": "http://127.0.0.1:3100",
                }
            }
        },
        timeout=2.0,
    )
    assert result.ok is False
    assert result.state == "DOWN"
    assert "refused/timed out" in (result.detail or "")


def test_check_health_reports_the_harness_kind_it_resolved(monkeypatch):
    """The kind's provenance is the resolved spec, never the id.

    ``nemohermes`` resolves to ``hermes`` only through its config entry's
    explicit ``kind`` — nothing in ``nemohermes`` itself says so — and
    ``trueforge-2`` is a ``trueforge`` whose id is not its kind. Any client that
    only holds a kind cannot recover this mapping on its own.
    """
    def _fake_once(spec, *_a, **_k):
        return remotes_core.HealthResult(
            remote=spec.id, ok=True, state="UP", detail="tcp 0ms · http 200"
        )

    monkeypatch.setattr(remotes_core, "_check_health_once", _fake_once)
    cases = [
        ("nemohermes", {"kind": "hermes", "base_url": "http://127.0.0.1:8642"}, "hermes"),
        ("trueforge-2", {"kind": "trueforge", "base_url": "http://198.51.100.36:8791"}, "trueforge"),
        ("rakazo", {"base_url": "http://198.51.100.32:3100"}, "rakazo"),
    ]
    for remote_id, block, expected_kind in cases:
        result = remotes_core.check_health(
            remote_id,
            config={"remotes": {remote_id: block}},
            timeout=2.0,
        )
        assert result.remote == remote_id
        assert result.remote_kind == expected_kind, remote_id
        assert result.as_dict()["remote_kind"] == expected_kind, remote_id


def test_the_remote_seat_row_carries_that_kind(monkeypatch):
    """``_probe_remote`` hands the server-resolved kind to the seat verdict."""
    monkeypatch.setattr(
        remotes_core,
        "check_health",
        lambda *_a, **_k: remotes_core.HealthResult(
            remote="nemohermes",
            ok=False,
            state="DOWN",
            detail="tcp 127.0.0.1:8642 refused/timed out",
            remote_kind="hermes",
        ),
    )
    verdict = seat_health.probe_seat("remote", "nemohermes", force=True)
    assert verdict.remote_kind == "hermes"
    assert verdict.state == "broken"
    assert verdict.as_dict()["remote_kind"] == "hermes"


@pytest.mark.parametrize(
    "kind",
    [
        # The kinds the operator's two DOWN seats are configured against —
        # `rakazo` on 198.51.100.32:3100 and `omb` on 198.51.100.32:8802. Named
        # instances (`nemohermes`, `trueforge-2`) are covered by the
        # `check_health` tests above: `_probe_remote` resolves the spec from disk
        # config rather than taking one, so a bare kind is what this path can be
        # driven with hermetically.
        "rakazo",
        "omb",
    ],
)
def test_a_down_verdict_becomes_broken_through_the_real_mapping(monkeypatch, kind: str):
    """The guard, end to end through ``_probe_remote`` rather than around it.

    Every other test here stubs the probe, which would let the DOWN → broken
    mapping rot unnoticed behind a stub. This one stubs only the network — the
    connect refuses, exactly as a stopped harness makes it — and lets the real
    mapping run, so the assertion holds the whole path: a genuinely unreachable
    remote must still read broken, and only the network was faked.
    """
    monkeypatch.setattr(remotes_core, "_tcp_probe", lambda *_a, **_k: None)
    # This tree has no operator config on disk, so without these the probe
    # short-circuits on "never added" / "placeholder address" and never reaches
    # the mapping at all — which would make the assertion vacuous.
    monkeypatch.setattr(remotes_core, "is_configured", lambda *_a, **_k: True)
    monkeypatch.setattr(remotes_core, "is_placeholder_base_url", lambda *_a, **_k: False)
    verdict = seat_health.probe_seat("remote", kind, force=True)
    assert verdict.state == "broken", verdict.reason
    assert verdict.as_dict()["broken"] is True
    assert "refused" in verdict.reason or "timed out" in verdict.reason
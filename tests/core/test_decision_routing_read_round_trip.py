"""A published roster must be able to go back in.

``serialize_roster`` publishes a ``decision`` block that carries two read-only
projections (``invalid``, ``endpoint_configured``) so any reader can answer
"who answers this roster?" without the address leaving the store. The store
refuses an unknown key in that block on write, because a typo must not read as
"routing is off" and quietly restore a fan-out.

Those two rules collide on the round trip: a document this module published is
refused by the module that published it. That is not theoretical --
``operator_plane.install_org_pack`` normalizes every imported team, so exporting
an org pack and importing it back failed on ``decision has unsupported keys:
endpoint_configured, invalid`` before this file existed
(``tests/core/test_operator_plane.py::test_org_pack_scrubs_secrets_and_renames_collisions``).

What is pinned here:

* a published block normalizes again and stores nothing extra;
* the read-only flags are dropped, not stored, and cannot be spoofed as
  configuration;
* a genuine unknown key is still refused -- strictness is narrowed to the two
  flags this module itself emits, not opened up;
* the org-pack export/import round trip works, which is the owner that broke.
"""

from __future__ import annotations

import json

import pytest

from swarm.core import decision_routing as dr
from swarm.core import operator_plane as plane
from swarm.core import routines
from swarm.core import team_rosters as rosters

SERVICE = "https://decision.invalid"


def _isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_OPERATOR_PLANE_PATH", str(tmp_path / "plane.json"))
    monkeypatch.setenv("SWARM_AGENT_ROUTINES_PATH", str(tmp_path / "routines.json"))
    routines.reset_routines_cache()
    monkeypatch.setattr(rosters, "team_rosters_path", lambda: tmp_path / "team_rosters.json")
    rosters.reset_team_rosters()
    yield
    rosters.reset_team_rosters()


@pytest.fixture
def isolated(tmp_path, monkeypatch):
    yield from _isolate(tmp_path, monkeypatch)


def _roster(**decision):
    body = {
        "id": "support",
        "name": "Support",
        "members": [{"id": "order-desk", "kind": "blueprint", "role": "default"}],
    }
    if decision:
        body["decision"] = decision
    return body


class TestPublishedBlockGoesBackIn:
    def test_a_published_block_normalizes_again(self):
        published = rosters.serialize_roster(_roster(signal="llm"))
        assert published["decision"] == {
            "signal": "llm",
            "invalid": False,
            "endpoint_configured": False,
        }
        # The property that was broken: this used to raise DecisionConfigError.
        assert rosters.normalize_roster(published)["decision"] == {"signal": "llm"}

    def test_a_published_service_block_refuses_loudly_instead_of_downgrading(self):
        """The address is deliberately not published, so it cannot come back.

        A client that reads a service-routed roster and writes it back has no
        endpoint to send. Refusing says so; storing ``signal: service`` with no
        endpoint, or quietly turning routing off, would both be lies.
        """
        published = rosters.serialize_roster(
            _roster(signal="service", endpoint=SERVICE, timeout_s=4.0)
        )
        assert published["decision"]["endpoint_configured"] is True
        assert SERVICE not in json.dumps(published)
        with pytest.raises(ValueError):
            rosters.normalize_roster(published)

    def test_the_read_only_flags_are_dropped_not_stored(self):
        normalized = rosters.normalize_roster(
            _roster(signal="llm", invalid=True, endpoint_configured=True)
        )
        assert normalized["decision"] == {"signal": "llm"}
        stored = rosters.serialize_roster(normalized)
        assert stored["decision"]["endpoint_configured"] is False

    def test_a_read_only_flag_is_not_spoofable_configuration(self):
        with pytest.raises(dr.DecisionConfigError):
            dr.normalize_decision_config({"signal": "llm", "endpoint_configured": "yes"})

    def test_strictness_is_narrowed_to_those_two_keys(self):
        # The typo case the strictness exists for is still refused.
        with pytest.raises(dr.DecisionConfigError):
            dr.normalize_decision_config({"signal": "llm", "endpont": SERVICE})
        with pytest.raises(dr.DecisionConfigError):
            dr.normalize_decision_config({"signal": "llm", "endpoint_configured ": True})


class TestOrgPackRoundTrip:
    def test_an_exported_pack_imports_back(self, isolated):
        pack = plane.export_org(
            name="Acme",
            teams=[_roster(signal="llm")],
        )
        assert SERVICE not in json.dumps(pack)
        installed = plane.install_org_pack(pack, on_collision="rename")
        assert [team["id"] for team in pack["teams"]] == ["support"]
        assert "renames" in installed
        stored = rosters.get_roster("support")
        assert stored["decision"] == {"signal": "llm"}

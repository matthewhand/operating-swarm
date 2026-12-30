"""#1817 — a provider connection can be *asked about*, and asked once.

The gap #1831 leaves is not the probe: :func:`swarm.core.seat_health._probe_api`
has always delegated to :func:`swarm.core.llm_profile_probe.probe_llm_profile`.
The gap is that an ``api`` seat id that names a stored connection resolves to
nothing, so ``POST /v1/seats/api/<connection>/health`` answered ``unknown``
forever — "we have no idea" about a record that is sitting right there.

So this pins three things and no fourth:

* the existing probe is *reused*, not re-implemented, and the verdict stays
  ``seat_health``'s;
* a stored connection is resolvable by id, and a **disabled** one deliberately is
  not (spending a round trip to learn "this one is off" is both slower and less
  accurate than knowing it);
* the connection list and the seat list carry the same measurement vocabulary
  (``checked_at`` / ``broken``), so persisting or surfacing a verdict is a
  storage decision rather than a second engine with a second shape.

It does **not** merge the doctor verdict into the liveness store, which
``SeatDoctorView``'s docstring forbids and which nothing here asks for.
"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import pytest

from swarm.core import llm_profile_probe as probe
from swarm.core import llm_task_routing as routing
from swarm.core import seat_health

ON = {"provider": "openai", "model": "gpt-4o", "base_url": "https://api.example.test/v1"}


@pytest.fixture
def stored_config(tmp_path: Path):
    """A config file the routing layer actually reads."""
    path = tmp_path / "swarm_config.json"
    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={**ON, "api_key": "${ACME_API_KEY}"},
        config_path=path,
    )
    with patch("swarm.core.remotes.load_raw_config", side_effect=lambda _p=None: ({"llm": {"acme": dict(ON, api_key="${ACME_API_KEY}")}}, path)):
        yield path


def test_a_stored_connection_resolves_to_a_probeable_endpoint(stored_config):
    """The whole increment: a seat id that names a connection is a real probe
    target, and the credential travels as a variable *name* only."""
    resolved = seat_health._stored_api_connection("acme")
    assert resolved is not None
    assert resolved["base_url"] == ON["base_url"]
    assert resolved["model"] == "gpt-4o"
    assert resolved["api_key_env"] == "ACME_API_KEY"
    assert resolved["api_key_ref"] == "${ACME_API_KEY}"
    # Never a value: there is no value anywhere in this dict.
    assert not any("sk-" in str(value) for value in resolved.values())


def test_an_unknown_api_seat_is_still_unknown(stored_config):
    """The regression guard this all sits next to: most API seats inherit their
    profile server-side, and reporting them ``broken`` (or here, ``ok``) would be
    a claim about a host nobody described."""
    assert seat_health._stored_api_connection("some-agent-seat") is None


def test_a_disabled_connection_is_not_probed():
    """"Off" is known without a round trip, and probing it would spend the
    operator's time to learn what the config already says."""
    with patch("swarm.core.llm_task_routing.get_profile_dict", return_value={**ON, "enabled": False}):
        with patch("swarm.core.llm_task_routing.load_swarm_config", return_value={}):
            assert seat_health._stored_api_connection("off") is None


def test_the_api_probe_uses_the_stored_connection_when_nothing_was_supplied():
    """End to end through ``probe_seat``, with the real probe faked at its own
    boundary — so what this pins is *which arguments reach it*, not a mock's
    return value."""
    seat_health.clear_cache()
    seen: dict = {}

    def _fake(**kwargs):
        seen.update(kwargs)
        return {"ok": True, "latency_ms": 12, "error_class": None, "hint": ""}

    with patch("swarm.core.remotes.load_raw_config", side_effect=lambda _p=None: ({"llm": {"acme": dict(ON)}}, None)):
        with patch("swarm.core.llm_profile_probe.probe_llm_profile", side_effect=_fake):
            verdict = seat_health.probe_seat("api", "acme", force=True)
    seat_health.clear_cache()

    assert seen["base_url"] == ON["base_url"]
    assert seen["model"] == "gpt-4o"
    assert seen["action"] == "test"
    # The verdict is seat_health's own, in seat_health's vocabulary.
    assert verdict.kind == "api"
    assert verdict.state == seat_health.STATE_OK
    assert verdict.as_dict()["broken"] is False
    assert verdict.as_dict()["checked_at"] > 0


def test_a_caller_that_supplied_its_own_endpoint_is_not_overridden():
    """The doctor resolves its own endpoint and passes it in. A record it did not
    mean must not win over what it asked for."""
    seat_health.clear_cache()
    seen: dict = {}

    def _fake(**kwargs):
        seen.update(kwargs)
        return {"ok": True, "latency_ms": 3, "error_class": None, "hint": ""}

    with patch("swarm.core.llm_profile_probe.probe_llm_profile", side_effect=_fake):
        seat_health.probe_seat(
            "api",
            "acme",
            base_url="https://explicit.example.test/v1",
            model="explicit-model",
            force=True,
        )
    seat_health.clear_cache()
    assert seen["base_url"] == "https://explicit.example.test/v1"
    assert seen["model"] == "explicit-model"


def test_the_probe_result_carries_the_measurement_half_of_the_verdict():
    """``seat_health``'s row shape is ``{state, reason, latency_ms, checked_at,
    broken}``. The connection probe now answers in the same vocabulary, so
    surfacing or persisting a verdict is a storage decision rather than a
    translation."""
    result = probe._result(ok=True, latency_ms=5)
    assert result["checked_at"] > 0
    assert result["broken"] is False


def test_warn_is_not_broken():
    """Reachable-but-model-missing is emphatically not a broken endpoint. Painting
    it red trains the operator to ignore the badge, which is the one thing a
    health badge cannot afford."""
    result = probe._result(ok=False, error_class=probe.ERROR_MODEL_MISSING)
    assert result["state"] == "warn"
    assert result["broken"] is False
    assert result["ok"] is True


def test_a_hard_error_is_broken():
    result = probe._result(ok=False, error_class=probe.ERROR_UNREACHABLE)
    assert result["state"] == "error"
    assert result["broken"] is True


def test_the_probe_endpoint_accepts_a_stored_id_and_probes_the_record():
    """The row's Test control and the add form's Test button run identical code
    against identical inputs: both name the record, and the server reads its own
    base URL and credential reference."""
    from swarm.views import llm_profiles_api as api

    seen: dict = {}

    def _fake(**kwargs):
        seen.update(kwargs)
        return probe._result(ok=True, latency_ms=7)

    with patch("swarm.core.remotes.load_raw_config", side_effect=lambda _p=None: ({"llm": {"acme": dict(ON, api_key="${ACME_API_KEY}")}}, None)):
        with patch("swarm.core.llm_profile_probe.probe_llm_profile", side_effect=_fake):
            view = api.LlmProfilesTestView()
            body = {"profile_id": "acme"}
            request = type("R", (), {"data": body})()
            response = view.post(request)
    assert response.status_code == 200
    assert seen["base_url"] == ON["base_url"]
    assert seen["api_key_env"] == "ACME_API_KEY"
    assert response.data["broken"] is False


def test_probing_an_unknown_stored_id_is_404_and_never_saves():
    """A client that half-remembers a connection must be told, not quietly probed
    against whatever it sent — and nothing here persists."""
    from swarm.views import llm_profiles_api as api

    with patch("swarm.core.remotes.load_raw_config", side_effect=lambda _p=None: ({}, None)):
        view = api.LlmProfilesTestView()
        response = view.post(type("R", (), {"data": {"profile_id": "ghost"}})())
    assert response.status_code == 404
    assert response.data["code"] == "unknown_profile"
    assert response.data["checked_at"] > 0


def test_a_stored_id_does_not_override_a_base_url_the_client_sent():
    """Half the payload wins: the caller was explicit about a host, and the point
    of verify-before-save is that the form's own values are what gets checked."""
    from swarm.views import llm_profiles_api as api

    seen: dict = {}

    def _fake(**kwargs):
        seen.update(kwargs)
        return probe._result(ok=True, latency_ms=1)

    with patch("swarm.core.remotes.load_raw_config", side_effect=lambda _p=None: ({"llm": {"acme": dict(ON)}}, None)):
        with patch("swarm.core.llm_profile_probe.probe_llm_profile", side_effect=_fake):
            view = api.LlmProfilesTestView()
            view.post(
                type(
                    "R",
                    (),
                    {
                        "data": {
                            "profile_id": "acme",
                            "base_url": "https://typed.example.test/v1",
                            "model": "typed-model",
                        }
                    },
                )()
            )
    assert seen["base_url"] == "https://typed.example.test/v1"
    assert seen["model"] == "typed-model"


def test_a_probe_answer_carries_no_secret():
    """The probe redacts its own output; this pins that the *view* adds nothing on
    top. An echoed secret must stay redacted, whichever path asked."""
    from swarm.views import llm_profiles_api as api

    with patch("swarm.core.remotes.load_raw_config", side_effect=lambda _p=None: ({}, None)):
        view = api.LlmProfilesTestView()
        response = view.post(
            type("R", (), {"data": {"profile_id": "acme", "base_url": "https://x.test/v1"}})()
        )
    assert "sk-" not in str(response.data)

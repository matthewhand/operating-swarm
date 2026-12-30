"""#1831 — a connection check that survives a reload, and never overstates itself.

What this pins
--------------
Before this, the only verdict a stored connection had was a React ``useState``
map inside the pane. Reload the page and it was gone, which left the operator
with two bad options and no honest one: re-probe everything to find out what
they already knew, or trust that a check which succeeded once still succeeds.

The persisted verdict has to answer a *narrower* question than "is this
connection up": **what did the last check find, and is it still about this
configuration?** So the file pins:

* the write is a **bounded allowlist** on the connection's own record, reached
  through the same authenticated endpoint that already ran the probe — a second
  health store, a second endpoint and a second client are all refusals;
* the five states are distinct: never checked, checking, last check succeeded,
  last check failed, and stale-because-the-configuration-moved. A historical
  success never renders as current health;
* a late result cannot resurrect a deleted record, and an older result cannot
  overwrite a newer configuration or a newer measurement;
* nothing secret reaches the file: the persisted ``reason`` is a code from a
  closed set, and the staleness fingerprint is built from an endpoint *identity*
  and a credential variable's *name* — never a value.

Hermetic throughout: ``http_json`` is stubbed, and every test reads a config
file this test wrote into ``tmp_path``.
"""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

import pytest
from rest_framework.test import APIClient

from swarm.core import llm_profile_probe as probe
from swarm.core import llm_task_routing as routing
from swarm.core.remotes import HttpResult

ON = {
    "provider": "openai",
    "model": "gpt-4o",
    "base_url": "https://api.example.test/v1",
    "api_key": "${ACME_API_KEY}",
}

SECRET = "sk-live-EXAMPLE-0123456789"


@pytest.fixture(autouse=True)
def _disable_api_auth(settings):
    """Same hermetic convention as the sibling profile API tests: a host ``.env``
    carrying ``API_AUTH_TOKEN`` would flip this on and 403 every call."""
    settings.ENABLE_API_AUTH = False


@pytest.fixture(autouse=True)
def _no_library_seats():
    with patch(
        "swarm.views.blueprint_library_views.get_user_blueprint_library",
        return_value={"installed": [], "custom": []},
    ):
        yield


@pytest.fixture
def api_client():
    return APIClient()


@pytest.fixture
def config_path(tmp_path: Path) -> Path:
    path = tmp_path / "swarm_config.json"
    routing.persist_named_llm_profile(profile_id="acme", spec=dict(ON), config_path=path)
    return path


@pytest.fixture(autouse=True)
def _config_from_disk(config_path: Path):
    """Point every reader *and* writer at this test's file.

    A real ``load_raw_config`` would resolve the operator's own
    ``~/.config/swarm/swarm_config.json``. Reading it would make these tests
    assert on somebody's machine; writing it would be worse.
    """

    def _load(_config_path=None):
        return json.loads(config_path.read_text(encoding="utf-8")), config_path

    with patch("swarm.core.remotes.load_raw_config", side_effect=_load):
        yield config_path


def _record(config_path: Path, name: str = "acme") -> dict:
    cfg = json.loads(config_path.read_text(encoding="utf-8"))
    return cfg["llm"][name]


def _on_disk(config_path: Path) -> str:
    return config_path.read_text(encoding="utf-8")


def _rows(api_client, key: str = "profiles") -> list[dict]:
    return api_client.get("/v1/llm-profiles/").json()[key]


def _http(status=200, body=None, error="", latency_ms=17, text=""):
    return HttpResult(
        status=status,
        body=body,
        text=text,
        error=error,
        url="https://api.example.test/v1/models",
        latency_ms=latency_ms,
    )


def _ok_probe():
    return patch(
        "swarm.core.llm_profile_probe.http_json",
        return_value=_http(body={"data": [{"id": "gpt-4o"}]}),
    )


def _post_test(api_client, body=None, probe_patch=None):
    with probe_patch or _ok_probe():
        return api_client.post(
            "/v1/llm-profiles/test/", body or {"profile_id": "acme"}, format="json"
        )


# --- the write ----------------------------------------------------------------


def test_a_stored_connection_probe_is_persisted_on_its_own_record(api_client, config_path):
    """The whole increment: a check of a stored connection leaves a measurement
    behind, and it lands on the record it measured."""
    assert probe.HEALTH_KEY not in _record(config_path)

    resp = _post_test(api_client)

    assert resp.status_code == 200
    measured = resp.json()
    assert measured["ok"] is True
    verdict = _record(config_path)[probe.HEALTH_KEY]
    assert set(verdict) == set(probe.VERDICT_FIELDS)
    assert verdict["status"] == probe.HEALTH_STATUS_OK
    # The server's own clock, not the browser's: one authority for "when".
    assert verdict["checked_at"] == measured["checked_at"] > 0
    assert verdict["reason"] == ""
    assert verdict["fingerprint"] == probe.configuration_fingerprint(_record(config_path))


def test_an_unsaved_connection_probe_writes_nothing(api_client, config_path):
    """The add form verifies before saving. A check of a connection that does
    not exist yet must not create one — that is how a typo becomes a record."""
    before = _on_disk(config_path)

    resp = _post_test(
        api_client,
        {"base_url": "https://other.example.test/v1", "api_key_env": "OTHER_KEY"},
    )

    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    assert resp.json()["health_persisted"] is False
    assert _on_disk(config_path) == before


def test_listing_a_provider_s_models_is_not_a_health_check(api_client, config_path):
    """The model dropdown opens on a stored connection too. Recording that as
    "this connection is healthy" would let filling in a form assert health."""
    resp = _post_test(api_client, {"profile_id": "acme", "action": "list_models"})

    assert resp.status_code == 200
    assert resp.json()["health_persisted"] is False
    assert probe.HEALTH_KEY not in _record(config_path)


def test_the_persisted_verdict_survives_a_reload(api_client, config_path):
    """The requirement in one test: a fresh read of the profiles list carries the
    verdict, so a page reload does not turn a known answer into a blank."""
    _post_test(api_client)

    row = next(r for r in _rows(api_client) if r["id"] == "acme")

    assert row["health"]["state"] == "ok"
    assert row["health"]["checked_at"] > 0


def test_a_connection_never_checked_says_so_rather_than_looking_healthy(api_client):
    row = next(r for r in _rows(api_client) if r["id"] == "acme")

    assert row["health"]["state"] == "not_checked"
    assert "checked_at" not in row["health"]


def test_a_failed_probe_persists_a_code_and_never_the_provider_s_text(api_client, config_path):
    """A provider that echoes the credential back in its error body is a real
    thing that happens. Whatever the endpoint redacts on the way out, the file
    must not become a place raw provider text is kept."""
    resp = _post_test(
        api_client,
        probe_patch=patch(
            "swarm.core.llm_profile_probe.http_json",
            return_value=_http(
                status=401,
                error=f"http 401 unauthorized for {SECRET}",
                text=f'{{"error": "bad key {SECRET}"}}',
            ),
        ),
    )

    assert resp.status_code == 200
    verdict = _record(config_path)[probe.HEALTH_KEY]
    assert verdict["status"] == probe.HEALTH_STATUS_ERROR
    assert verdict["reason"] == probe.ERROR_AUTH
    assert verdict["reason"] in probe.ERROR_CLASSES
    stored = _on_disk(config_path)
    assert "sk-" not in stored
    assert SECRET not in stored
    assert "unauthorized" not in stored


def test_a_reachable_provider_missing_the_model_is_neither_ok_nor_broken(api_client, config_path):
    """`warn` exists because "the host answered and the model is not on it" is
    not the same fact as either edge. Folding it into `ok` would promise a model
    the provider does not serve; folding it into `error` would cry wolf."""
    _post_test(
        api_client,
        probe_patch=patch(
            "swarm.core.llm_profile_probe.http_json",
            return_value=_http(body={"data": [{"id": "some-other-model"}]}),
        ),
    )

    verdict = _record(config_path)[probe.HEALTH_KEY]
    assert verdict["status"] == probe.HEALTH_STATUS_WARN
    assert verdict["reason"] == probe.ERROR_MODEL_MISSING


# --- staleness ----------------------------------------------------------------


def test_editing_the_endpoint_invalidates_the_verdict(api_client, config_path):
    """A check answered by the *old* endpoint says nothing about the new one, so
    it must stop reading as current the moment the record is saved."""
    _post_test(api_client)

    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={**ON, "base_url": "https://eu.api.example.test/v1"},
        config_path=config_path,
    )

    row = next(r for r in _rows(api_client) if r["id"] == "acme")
    assert row["health"]["state"] == "stale"
    # And the old verdict is still on the record, so re-checking is not the only
    # way to see that anything was ever measured.
    assert _record(config_path)[probe.HEALTH_KEY]["status"] == probe.HEALTH_STATUS_OK


def test_rotating_the_credential_reference_invalidates_the_verdict(api_client, config_path):
    """The *name* is part of what was probed. Pointing the record at a different
    variable is a different credential, so the old answer does not carry."""
    _post_test(api_client)

    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={**ON, "api_key": "${ACME_ROTATED_API_KEY}"},
        config_path=config_path,
    )

    row = next(r for r in _rows(api_client) if r["id"] == "acme")
    assert row["health"]["state"] == "stale"


def test_an_unrelated_save_keeps_the_verdict_current(api_client, config_path):
    """Staleness that fires on every save is worse than none: the operator learns
    to ignore it. A save that touches nothing the probe measured must leave the
    answer standing."""
    _post_test(api_client)

    routing.persist_named_llm_profile(profile_id="acme", spec=dict(ON), config_path=config_path)

    row = next(r for r in _rows(api_client) if r["id"] == "acme")
    assert row["health"]["state"] == "ok"


def test_switching_a_connection_off_is_configuration_not_health(api_client, config_path):
    """"Off" is a decision the operator took in a form. It must not repaint a
    known-good provider as a fault, nor invent one."""
    _post_test(api_client)

    routing.persist_named_llm_profile(
        profile_id="acme", spec={**ON, "enabled": False}, config_path=config_path
    )

    listing = api_client.get("/v1/llm-profiles/").json()
    assert all(
        r["id"] != "acme" for r in listing["profiles"]
    ), "a switched-off connection is not pickable, by design"
    off = next(r for r in listing["disabled_profiles"] if r["id"] == "acme")
    assert off["enabled"] is False
    assert off["health"]["state"] == "ok"


def test_a_model_row_does_not_inherit_its_connection_verdict(api_client, config_path):
    """One probe of a connection cannot speak for the specific model id sitting
    on another row. A green pill there would be a promise nobody made."""
    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={**ON, "prefix_id": "acme/", "model_ids": ["gpt-4o", "gpt-4o-mini"]},
        config_path=config_path,
    )
    _post_test(api_client)

    rows = {r["id"]: r for r in _rows(api_client)}
    assert rows["acme"]["health"]["state"] == "ok"
    assert "health" not in rows["acme/gpt-4o-mini"]


# --- the fingerprint is a staleness key, not a secret store -------------------


def test_the_fingerprint_is_a_digest_and_never_secret_material():
    """A staleness key is written to a file the operator also hand-edits. If it
    could hold a credential, or a guessable fragment of one, this design would
    be creating the leak it exists to avoid."""
    with patch.dict("os.environ", {"ACME_API_KEY": SECRET}, clear=False):
        fingerprint = probe.configuration_fingerprint(dict(ON))
    assert SECRET not in fingerprint
    assert "ACME_API_KEY" not in fingerprint
    assert fingerprint.startswith(probe.FINGERPRINT_PREFIX + ":")
    assert len(fingerprint.split(":", 1)[1]) == 64


def test_rotating_a_credential_value_is_a_stated_limit_not_a_silent_one(
    api_client, config_path
):
    """A *value* rotated behind the variable is invisible to the record, so the
    verdict stays current. That is a real limit and this pins it deliberately:
    the obvious "fix" is to hash the value into the fingerprint, which is exactly
    the secret material in the operator's config file this design refuses.
    """
    _post_test(api_client)

    with patch.dict("os.environ", {"ACME_API_KEY": "sk-rotated-value-999"}, clear=False):
        row = next(r for r in _rows(api_client) if r["id"] == "acme")

    assert row["health"]["state"] == "ok"
    assert "sk-rotated" not in _on_disk(config_path)


def test_the_settings_edit_form_keeps_the_verdict_rather_than_erasing_it(
    api_client, config_path
):
    """The Settings add/edit form does not use the profiles endpoint — it PATCHes
    the whole ``llm`` section, replacing each profile dict wholesale. That is a
    second write path to the same record, so it has to carry the verdict too; if
    it did not, saving an unrelated field would silently reset every row to
    "never checked" and the operator could not tell that from a real answer."""
    _post_test(api_client)

    # The whole record, the way the form sends it: this path replaces the profile
    # dict wholesale rather than merging field by field.
    resp = api_client.patch(
        "/v1/config/sections/llm/",
        {"upsert": {"acme": {**ON, "description": "primary gateway"}}},
        format="json",
    )

    assert resp.status_code == 200
    row = next(r for r in _rows(api_client) if r["id"] == "acme")
    assert row["health"]["state"] == "ok"


def test_the_settings_edit_form_marks_an_edited_connection_stale(
    api_client, config_path
):
    """Same path, but this edit changes the endpoint — so the carried verdict has
    to stop reading as current."""
    _post_test(api_client)

    api_client.patch(
        "/v1/config/sections/llm/",
        {"upsert": {"acme": {**ON, "base_url": "https://eu.api.example.test/v1"}}},
        format="json",
    )

    row = next(r for r in _rows(api_client) if r["id"] == "acme")
    assert row["health"]["state"] == "stale"


def test_a_base_url_never_hashes_a_query_string_into_the_operator_s_file():
    """A provider that takes its key in the query string is a real configuration.
    The projection hashed into a hand-edited file must be the *address* — so
    userinfo, query and fragment are dropped, and rotating a query-string
    credential does not invalidate the verdict. That is a stated limit, and it is
    the same trade as never hashing the credential's value: the alternative is
    putting a secret, or something derived from one, where an operator can read
    it."""
    with_query = probe.configuration_fingerprint(
        {**ON, "base_url": f"https://api.example.test/v1?key={SECRET}"}
    )
    with_userinfo = probe.endpoint_identity(f"https://user:{SECRET}@api.example.test/v1")

    assert SECRET not in with_query
    assert SECRET not in with_userinfo
    assert with_userinfo == "https://api.example.test/v1"
    assert probe.endpoint_identity("https://api.example.test/v1?key=x#frag") == (
        "https://api.example.test/v1"
    )
    # The observable consequence, and the thing a mutation of the projection
    # would break: a query string is not part of what the fingerprint covers.
    assert with_query == probe.configuration_fingerprint(dict(ON))


# --- concurrency --------------------------------------------------------------


def test_a_late_result_cannot_resurrect_a_deleted_connection(config_path):
    """The archive/delete coordination: an operator who removes a connection
    while its check is in flight must not find it back, re-created and healthy,
    when the answer finally arrives."""
    fingerprint = probe.configuration_fingerprint(_record(config_path))
    routing.delete_named_llm_profile(profile_id="acme")

    written = routing.persist_probe_verdict(
        profile_id="acme",
        result={
            "ok": True,
            "state": "ok",
            "error_class": None,
            "checked_at": 1_700_000_000_000,
        },
        expected_fingerprint=fingerprint,
    )

    assert written is False
    cfg = json.loads(config_path.read_text(encoding="utf-8"))
    assert "acme" not in cfg.get("llm", {})


def test_a_result_measured_against_an_older_configuration_is_not_written(config_path):
    """The probe read the record at time T. The operator saved at T+1. The answer
    describes T, so writing it would file a measurement about a configuration
    that no longer exists."""
    stale_fingerprint = probe.configuration_fingerprint(_record(config_path))
    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={**ON, "base_url": "https://eu.api.example.test/v1"},
        config_path=config_path,
    )

    written = routing.persist_probe_verdict(
        profile_id="acme",
        result={
            "ok": True,
            "state": "ok",
            "error_class": None,
            "checked_at": 1_700_000_000_000,
        },
        expected_fingerprint=stale_fingerprint,
    )

    assert written is False
    assert probe.HEALTH_KEY not in _record(config_path)


def test_an_older_result_cannot_overwrite_a_newer_one(config_path):
    """Two checks, one record. The later measurement is the one that happened
    last; an earlier one landing afterwards must not replace it."""
    routing.persist_probe_verdict(
        profile_id="acme",
        result={
            "ok": True,
            "state": "ok",
            "error_class": None,
            "checked_at": 1_700_000_900_000,
        },
        expected_fingerprint=probe.configuration_fingerprint(_record(config_path)),
    )

    written = routing.persist_probe_verdict(
        profile_id="acme",
        result={
            "ok": False,
            "state": "error",
            "error_class": probe.ERROR_TIMEOUT,
            "checked_at": 1_700_000_100_000,
        },
        expected_fingerprint=probe.configuration_fingerprint(_record(config_path)),
    )

    assert written is False
    verdict = _record(config_path)[probe.HEALTH_KEY]
    assert verdict["status"] == probe.HEALTH_STATUS_OK
    assert verdict["checked_at"] == 1_700_000_900_000


def test_an_untimestamped_result_is_not_stored(config_path):
    """A verdict with no time on it cannot say "last checked", which is the one
    thing this record exists to say. Storing it would produce a pill that is
    permanently wrong in a way nobody could detect."""
    written = routing.persist_probe_verdict(
        profile_id="acme",
        result={"ok": True, "state": "ok", "error_class": None},
        expected_fingerprint=probe.configuration_fingerprint(_record(config_path)),
    )

    assert written is False
    assert probe.HEALTH_KEY not in _record(config_path)


def test_only_a_named_record_accepts_a_verdict(config_path):
    """`get_profile_dict` also resolves a profile's bare *model* id. Writing by
    that alias would create a second record under a name that is not one."""
    written = routing.persist_probe_verdict(
        profile_id="gpt-4o",
        result={
            "ok": True,
            "state": "ok",
            "error_class": None,
            "checked_at": 1_700_000_000_000,
        },
        expected_fingerprint=probe.configuration_fingerprint(_record(config_path)),
    )

    assert written is False
    assert set(json.loads(config_path.read_text(encoding="utf-8"))["llm"]) == {"acme"}


# --- scope, authorization and failure -----------------------------------------


def test_a_check_of_one_connection_never_writes_another_s_record(api_client, config_path):
    """Two stored connections, one measurement. Health is not ambient."""
    routing.persist_named_llm_profile(
        profile_id="other",
        spec={**ON, "model": "gpt-4o-mini", "api_key": "${OTHER_KEY}"},
        config_path=config_path,
    )

    _post_test(api_client)
    rows = {r["id"]: r for r in _rows(api_client)}

    assert rows["acme"]["health"]["state"] == "ok"
    assert rows["other"]["health"]["state"] == "not_checked"
    assert probe.HEALTH_KEY not in _record(config_path, "other")


def test_a_client_cannot_assert_its_own_health(api_client, config_path):
    """The write is server-side measurement. A POST that names a verdict must be
    ignored, not stored — otherwise "healthy" is whatever a caller typed."""
    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={
            **ON,
            probe.HEALTH_KEY: {
                "status": "ok",
                "checked_at": 1_700_000_000_000,
                "reason": "",
                "fingerprint": probe.FINGERPRINT_PREFIX + ":" + ("0" * 64),
            },
        },
        config_path=config_path,
    )

    row = next(r for r in _rows(api_client) if r["id"] == "acme")

    assert row["health"]["state"] == "not_checked"
    assert probe.HEALTH_KEY not in _record(config_path)


def test_the_probe_endpoint_keeps_its_existing_authorization(settings, api_client, config_path):
    """Persisting must not widen who can reach the write. Same permission class,
    same refusal for a caller with no token and no session."""
    settings.ENABLE_API_AUTH = True
    before = _on_disk(config_path)

    with _ok_probe():
        resp = api_client.post(
            "/v1/llm-profiles/test/", {"profile_id": "acme"}, format="json"
        )

    assert resp.status_code in {401, 403}
    assert _on_disk(config_path) == before


def test_a_write_that_fails_still_returns_the_measurement(api_client, config_path):
    """The operator asked a question and got an answer. A config file that
    refuses the write must not turn that into a 500 and lose the measurement the
    probe already made — and the client is told the answer will not survive."""
    before = _on_disk(config_path)
    with patch(
        "swarm.core.llm_task_routing.persist_probe_verdict",
        side_effect=OSError("read-only file system"),
    ):
        resp = _post_test(api_client)

    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    assert resp.json()["checked_at"] > 0
    assert resp.json()["health_persisted"] is False
    assert _on_disk(config_path) == before


def test_a_hand_edited_verdict_cannot_manufacture_a_state(api_client, config_path):
    """The file is operator-editable, so the reader validates rather than trusts.
    An unrecognised status is "we do not know", never "working"."""
    cfg = json.loads(config_path.read_text(encoding="utf-8"))
    cfg["llm"]["acme"][probe.HEALTH_KEY] = {
        "status": "definitely fine",
        "checked_at": 1_700_000_000_000,
        "reason": "<script>alert(1)</script>",
        "fingerprint": probe.configuration_fingerprint(cfg["llm"]["acme"]),
    }
    config_path.write_text(json.dumps(cfg, indent=2), encoding="utf-8")

    row = next(r for r in _rows(api_client) if r["id"] == "acme")

    assert row["health"]["state"] == "not_checked"
    assert "<script>" not in json.dumps(row)
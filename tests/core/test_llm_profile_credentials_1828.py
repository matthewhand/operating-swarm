"""#1828 — write-only credentials: presence reaches the client, values never do.

What these pin, and why each one is a failure someone would ship
------------------------------------------------------------------
A write-only secret field has exactly three jobs, and each was broken:

* **presence** — the SPA could not tell whether a profile had a credential at
  all. ``CatalogEntry`` had no presence fields, so the settings pane could only
  guess.
* **non-destructive save** — ``api_key: ""`` persisted an empty string and a
  spec that merely *omitted* ``api_key`` dropped the stored reference, because
  the profile dict is replaced wholesale. Either one is silent data loss on an
  edit to an unrelated field.
* **never rendered back** — asserted here by walking the whole serialised
  response for the stored value, not by checking one field.

Everything below asserts on *behaviour of the real code path*, never on source
text. Each new assertion was run against the pre-fix tree and failed; the
revert-and-run transcript is in the PR body.
"""

from __future__ import annotations

import json
from unittest.mock import patch

import pytest

from swarm.core import config_ownership as ownership
from swarm.core import llm_profile_credentials as credentials
from swarm.core import llm_task_routing as routing
from swarm.core.remotes import load_raw_config

SECRET = "sk-not-a-real-key-do-not-use-0123456789"


def write_profile(config_path, profile_id: str, **fields) -> None:
    """Persist one profile the way the API does, through the real write path."""
    routing.persist_named_llm_profile(
        profile_id=profile_id,
        spec={"provider": "openai", "model": "gpt-4o", **fields},
        config_path=config_path,
    )


def stored_profile(config_path, profile_id: str) -> dict:
    cfg, _ = load_raw_config(config_path)
    return routing.get_profile_dict(profile_id, cfg) or {}


# ---------------------------------------------------------------------------
# presence: what the client is allowed to know
# ---------------------------------------------------------------------------


def test_presence_reports_the_env_name_and_whether_it_is_set(monkeypatch):
    monkeypatch.delenv("OS_PRESENCE_TEST_KEY", raising=False)
    profile = {"api_key": "${OS_PRESENCE_TEST_KEY}"}
    assert credentials.credential_presence(profile) == {
        "api_key_env": "OS_PRESENCE_TEST_KEY",
        "api_key_set": False,
        "api_key_set_at": "",
    }
    monkeypatch.setenv("OS_PRESENCE_TEST_KEY", SECRET)
    assert credentials.credential_presence(profile)["api_key_set"] is True


def test_configured_and_set_are_different_questions(monkeypatch):
    """A profile can name a variable the operator has not exported yet.

    Conflating the two is how a live probe gets told a key exists when none
    does — the mistake `remotes` and `image_gen` already call out in comments.
    """
    monkeypatch.delenv("OS_ABSENT_TEST_KEY", raising=False)
    profile = {"api_key": "${OS_ABSENT_TEST_KEY}"}
    assert credentials.credential_is_configured(profile) is True
    assert credentials.credential_presence(profile)["api_key_set"] is False
    assert credentials.credential_is_configured({}) is False


def test_the_presence_payload_has_no_field_that_could_hold_a_value():
    """Structural, and the point of the ticket: adding a value field breaks it."""
    assert set(credentials.credential_presence({"api_key": "${ANY_KEY}"})) == {
        "api_key_env",
        "api_key_set",
        "api_key_set_at",
    }


@pytest.mark.parametrize(
    "stored",
    ["${OS_NAME}", "OS_NAME", "${OS_NAME:-fallback}"],
)
def test_a_credential_reference_is_recognised_in_every_spelling(stored):
    assert credentials.credential_env_name(stored) == "OS_NAME"
    assert credentials.credential_is_configured({"api_key": stored})


@pytest.mark.parametrize("stored", ["", "   ", None, 7, {"a": 1}, "not an env name", "${}"])
def test_something_that_is_not_a_reference_reads_as_no_credential(stored):
    assert credentials.credential_env_name(stored) == ""
    assert credentials.credential_is_configured({"api_key": stored}) is False


# ---------------------------------------------------------------------------
# the negative path: an empty submit must not clear a stored credential
# ---------------------------------------------------------------------------


def test_an_empty_credential_keeps_the_stored_reference(tmp_path):
    """The data-loss failure mode of every write-only field ever built."""
    config_path = tmp_path / "swarm_config.json"
    write_profile(config_path, "openai", api_key="${OS_KEEP_ME}")
    write_profile(config_path, "openai", api_key="", model="gpt-4o-mini")
    assert stored_profile(config_path, "openai")["api_key"] == "${OS_KEEP_ME}"


def test_a_null_credential_keeps_the_stored_reference(tmp_path):
    config_path = tmp_path / "swarm_config.json"
    write_profile(config_path, "openai", api_key="${OS_KEEP_ME}")
    write_profile(config_path, "openai", api_key=None)
    assert stored_profile(config_path, "openai")["api_key"] == "${OS_KEEP_ME}"


def test_a_spec_that_omits_the_credential_keeps_the_stored_reference(tmp_path):
    """The subtler one: an edit to another field is not a credential change."""
    config_path = tmp_path / "swarm_config.json"
    write_profile(config_path, "openai", api_key="${OS_KEEP_ME}")
    write_profile(config_path, "openai", model="gpt-4o-mini")
    assert stored_profile(config_path, "openai")["api_key"] == "${OS_KEEP_ME}"


def test_an_empty_submit_on_a_profile_that_had_no_credential_adds_none(tmp_path):
    config_path = tmp_path / "swarm_config.json"
    write_profile(config_path, "openai")
    write_profile(config_path, "openai", api_key="")
    assert stored_profile(config_path, "openai").get("api_key") in (None, "")


# ---------------------------------------------------------------------------
# rotation
# ---------------------------------------------------------------------------


def test_rotation_replaces_the_reference_and_stamps_when(tmp_path):
    config_path = tmp_path / "swarm_config.json"
    write_profile(config_path, "openai", api_key="${OS_FIRST_KEY}")
    first_stamp = stored_profile(config_path, "openai")["key_reference_set_at"]
    assert first_stamp, "a stored credential records when it was set"

    write_profile(config_path, "openai", api_key="${OS_SECOND_KEY}")
    rotated = stored_profile(config_path, "openai")
    assert rotated["api_key"] == "${OS_SECOND_KEY}"
    assert rotated["key_reference_set_at"]


def test_a_rotation_to_the_same_reference_is_not_a_rotation(tmp_path):
    """Restamping on every save would make "last set" a lie."""
    config_path = tmp_path / "swarm_config.json"
    write_profile(config_path, "openai", api_key="${OS_SAME_KEY}")
    first = stored_profile(config_path, "openai")["key_reference_set_at"]
    write_profile(config_path, "openai", api_key="${OS_SAME_KEY}", model="gpt-4o-mini")
    assert stored_profile(config_path, "openai")["key_reference_set_at"] == first


def test_an_aborted_rotation_leaves_the_old_value_intact(tmp_path):
    """Nothing is written when the write is refused, so a refused rotation is a
    rotation that did not happen — the old reference survives whole."""
    config_path = tmp_path / "swarm_config.json"
    write_profile(config_path, "openai", api_key="${OS_OLD_KEY}")
    before = config_path.read_text(encoding="utf-8")
    stat_before = config_path.stat()

    with pytest.raises(ownership.ConfigOwnershipError):
        # A plaintext credential is refused by the ownership layer, which is
        # where the rotation would have been persisted.
        routing.persist_named_llm_profile(
            profile_id="openai",
            spec={"provider": "openai", "model": "gpt-4o", "api_key": SECRET},
            config_path=config_path,
        )

    assert config_path.read_text(encoding="utf-8") == before
    assert stored_profile(config_path, "openai")["api_key"] == "${OS_OLD_KEY}"
    # Byte equality alone cannot tell "never written" from "written back
    # identically", so the file must not have been touched at all: same inode,
    # same size, same mtime. A rotation that is refused has to be atomic, and
    # rewriting the file with the same bytes is not atomic — it is a window in
    # which a crash or a concurrent write loses the stored reference.
    stat_after = config_path.stat()
    assert (stat_after.st_ino, stat_after.st_size) == (
        stat_before.st_ino,
        stat_before.st_size,
    )
    assert stat_after.st_mtime_ns == stat_before.st_mtime_ns
    # And the refused value never reached the file at all.
    assert SECRET not in config_path.read_text(encoding="utf-8")


def test_a_rotation_writes_exactly_one_reference(tmp_path):
    config_path = tmp_path / "swarm_config.json"
    write_profile(config_path, "openai", api_key="${OS_FIRST_KEY}")
    write_profile(config_path, "openai", api_key="${OS_SECOND_KEY}")
    stored = stored_profile(config_path, "openai")
    # Exactly one reference and one stamp — a rotation replaces, it does not
    # accumulate a second credential key.
    assert sorted(k for k in stored if "api_key" in k or "reference" in k) == [
        "api_key",
        "key_reference_set_at",
    ]
    assert "OS_FIRST_KEY" not in json.dumps(stored)


def test_a_pasted_value_is_refused_rather_than_treated_as_an_empty_field(tmp_path):
    """The hole the "blank means keep" rule would otherwise open.

    "Keep what is stored" is only safe if *blank* means blank. A credential that
    was pasted and is not a reference must be refused loudly — silently ignoring
    it would leave the operator believing they had configured a profile that is
    still reading the old variable.
    """
    config_path = tmp_path / "swarm_config.json"
    write_profile(config_path, "openai", api_key="${OS_OLD_KEY}")
    with pytest.raises(ownership.ConfigOwnershipError):
        routing.persist_named_llm_profile(
            profile_id="openai",
            spec={"provider": "openai", "model": "gpt-4o", "api_key": SECRET},
            config_path=config_path,
        )
    assert stored_profile(config_path, "openai")["api_key"] == "${OS_OLD_KEY}"


@pytest.mark.django_db
def test_the_write_endpoint_refuses_a_name_that_is_not_an_env_name(client):
    """`${not a name}` would store fine and read from nowhere.

    A profile that names a variable nobody can set reports itself as configured,
    which is exactly the lie this ticket is about; the save is rejected instead.
    """
    response = client.post(
        "/v1/llm-profiles/",
        {"id": "openai", "model": "gpt-4o", "api_key_env": "not a name"},
        content_type="application/json",
    )
    assert response.status_code == 400
    assert response.json()["code"] == "bad_credential_env"


# ---------------------------------------------------------------------------
# the value never reaches the client
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_no_response_body_carries_the_stored_value(client, monkeypatch, tmp_path):
    """Walk the whole serialised response, not one field.

    ``redact_for_api`` on the config section and ``settings_public_payload`` on
    the catalog are two different readers of the same stored profile; a test that
    checked only one would miss the other. Both are exercised here over one
    profile whose variable really is set, so a leaked value would be a real one.
    """
    monkeypatch.setenv("OS_LEAK_TEST_KEY", SECRET)
    config_path = tmp_path / "swarm_config.json"
    write_profile(config_path, "openai", api_key="${OS_LEAK_TEST_KEY}")
    cfg, _ = load_raw_config(config_path)

    payloads = [
        ("settings_public_payload", json.dumps(routing.settings_public_payload(cfg))),
        ("redact_for_api(llm)", json.dumps(ownership.redact_for_api(cfg.get("llm")))),
        ("public_profile_fields", json.dumps(routing.public_profile_fields(stored_profile(config_path, "openai")))),
    ]
    for name, blob in payloads:
        assert SECRET not in blob, name

    response = client.get("/v1/llm-profiles/")
    assert response.status_code == 200
    assert SECRET not in response.content.decode("utf-8")


def test_a_refused_plaintext_credential_does_not_echo_the_value(tmp_path):
    """The 400 body names the *key path*, never the value.

    A refusal is the one response an operator is most likely to paste into a bug
    report, so this is the response most worth checking. Asserted on the response
    the view builds, not on the exception alone: the exception is what is
    rendered to the browser.
    """
    from swarm.views.llm_profiles_api import _ownership_error_response

    with pytest.raises(ownership.ConfigOwnershipError) as caught:
        routing.persist_named_llm_profile(
            profile_id="openai",
            spec={"provider": "openai", "model": "gpt-4o", "api_key": SECRET},
            config_path=tmp_path / "swarm_config.json",
        )

    response = _ownership_error_response(caught.value)
    body = response.data if hasattr(response, "data") else None
    blob = json.dumps(body)
    assert SECRET not in blob
    assert SECRET not in str(caught.value)
    # It does say *why* and *where*, which is the whole point of the refusal.
    assert "api_key" in blob


def test_no_log_line_carries_the_value(tmp_path, caplog):
    """A write path that persists a refusal must not log the payload."""
    import logging

    with caplog.at_level(logging.DEBUG):
        try:
            routing.persist_named_llm_profile(
                profile_id="openai",
                spec={"provider": "openai", "model": "gpt-4o", "api_key": SECRET},
                config_path=tmp_path / "swarm_config.json",
            )
        except ownership.ConfigOwnershipError:
            pass
    assert SECRET not in caplog.text


def test_the_probe_scrubs_a_secret_a_provider_echoes_back():
    """A live probe's error text is whatever the remote server chose to say."""
    from swarm.core.llm_profile_probe import _redact

    echoed = f"401 unauthorized: key {SECRET} is invalid"
    assert SECRET not in _redact(echoed, SECRET)
    # …and a shape-only secret, which is all `_redact` can know without the value:
    # the token body is gone even when the caller passed no secret to match on.
    scrubbed = _redact("upstream said sk-abcdefghijklmnop rejected", "")
    assert "abcdefghijklmnop" not in scrubbed


# ---------------------------------------------------------------------------
# the other write path: PATCH /v1/config/sections/llm/
# ---------------------------------------------------------------------------


@pytest.fixture
def llm_section(client, tmp_path):
    """A section PATCH whose config path the test actually controls.

    Both the view and `persist_webui_section` resolve the *default* config path,
    so a bare `tmp_path` never reaches them. `tests/views/test_config_ownership_api.py`
    already patches `swarm.core.remotes.load_raw_config` for this reason; doing it
    once here covers the view's read and the writer's read-and-write.
    """
    path = tmp_path / "swarm_config.json"
    state = {"cfg": {}}

    def _load(_config_path=None):
        return state["cfg"], path

    with patch("swarm.core.remotes.load_raw_config", side_effect=_load):
        yield path


def _seed(path, **fields):
    routing.persist_named_llm_profile(
        profile_id="openai",
        spec={"provider": "openai", "model": "gpt-4o", **fields},
        config_path=path,
    )


def _stored(path):
    cfg, _ = load_raw_config(path)
    return cfg.get("llm", {}).get("openai", {})


def test_the_section_upsert_keeps_a_stored_credential(client, llm_section):
    """The defect the Settings add/edit form actually hits.

    `LlmProfileAddForm` saves through `patchConfigSection('llm', {upsert: ...})`,
    not through `POST /v1/llm-profiles/`, and that path replaces each profile
    dict wholesale. So editing a base URL sent a profile with no `api_key` and
    the stored reference was overwritten with nothing -- while the client had
    said nothing at all about the credential.
    """
    _seed(llm_section, api_key="${OS_SECTION_KEY}")
    assert _stored(llm_section)["api_key"] == "${OS_SECTION_KEY}"

    response = client.patch(
        "/v1/config/sections/llm/",
        {"upsert": {"openai": {"provider": "openai", "model": "gpt-4o-mini"}}},
        content_type="application/json",
    )
    assert response.status_code == 200, response.content

    stored = _stored(llm_section)
    assert stored["model"] == "gpt-4o-mini", "the edit itself must land"
    assert stored["api_key"] == "${OS_SECTION_KEY}", "and the credential must not"


def test_the_section_upsert_rotates_and_stamps_like_the_profiles_endpoint(client, llm_section):
    _seed(llm_section, api_key="${OS_SECTION_OLD}")
    response = client.patch(
        "/v1/config/sections/llm/",
        {
            "upsert": {
                "openai": {
                    "provider": "openai",
                    "model": "gpt-4o",
                    "api_key": "${OS_SECTION_NEW}",
                }
            }
        },
        content_type="application/json",
    )
    assert response.status_code == 200, response.content
    stored = _stored(llm_section)
    assert stored["api_key"] == "${OS_SECTION_NEW}"
    assert stored.get("key_reference_set_at"), "a rotation records when it happened"


def test_the_section_upsert_refuses_a_pasted_credential(client, llm_section):
    """"Keep what is stored" is only safe if *blank* means blank.

    A pasted value is not blank, so it must be refused loudly rather than
    silently ignored -- otherwise the operator believes they configured a profile
    that is still reading the old variable.
    """
    _seed(llm_section, api_key="${OS_SECTION_OLD}")
    response = client.patch(
        "/v1/config/sections/llm/",
        {"upsert": {"openai": {"provider": "openai", "model": "gpt-4o", "api_key": SECRET}}},
        content_type="application/json",
    )
    assert response.status_code == 400
    assert SECRET not in response.content.decode("utf-8")
    assert _stored(llm_section)["api_key"] == "${OS_SECTION_OLD}"


def test_the_section_upsert_takes_the_same_env_name_spelling(client, llm_section):
    """One spelling for both write paths, so they cannot drift apart."""
    response = client.patch(
        "/v1/config/sections/llm/",
        {
            "upsert": {
                "groq": {
                    "provider": "groq",
                    "model": "llama",
                    "api_key_env": "GROQ_API_KEY",
                }
            }
        },
        content_type="application/json",
    )
    assert response.status_code == 200, response.content
    cfg, _ = load_raw_config(llm_section)
    stored = cfg["llm"]["groq"]
    assert stored["api_key"] == "${GROQ_API_KEY}"
    # The write-side spelling must not survive as a second, competing key.
    assert "api_key_env" not in stored


def test_merge_section_upsert_leaves_non_llm_shapes_alone():
    """It is a credential merge, not a schema rewrite."""
    upsert = {"a": "not-a-dict", "b": {"model": "m"}}
    assert credentials.merge_section_upsert({}, upsert) == upsert
    assert credentials.merge_section_upsert(None, upsert) == upsert


# ---------------------------------------------------------------------------
# the presence fields actually reach the SPA payload
# ---------------------------------------------------------------------------


def test_the_spa_payload_carries_presence_for_a_stored_profile(tmp_path, monkeypatch):
    monkeypatch.setenv("OS_PAYLOAD_TEST_KEY", SECRET)
    config_path = tmp_path / "swarm_config.json"
    write_profile(config_path, "openai", api_key="${OS_PAYLOAD_TEST_KEY}")
    cfg, _ = load_raw_config(config_path)

    rows = {row["id"]: row for row in routing.settings_public_payload(cfg)["profiles"]}
    stored = rows["openai"]
    assert stored["api_key_env"] == "OS_PAYLOAD_TEST_KEY"
    assert stored["api_key_set"] is True
    assert stored["api_key_set_at"]
    # Presence only: no key, no masked form, no last-four.
    assert not [k for k in stored if k.startswith("api_key") and k not in {
        "api_key_env",
        "api_key_set",
        "api_key_set_at",
    }]
    assert SECRET not in json.dumps(stored)


def test_a_profile_with_no_credential_says_so_rather_than_omitting_it(tmp_path):
    config_path = tmp_path / "swarm_config.json"
    write_profile(config_path, "openai")
    cfg, _ = load_raw_config(config_path)
    rows = {row["id"]: row for row in routing.settings_public_payload(cfg)["profiles"]}
    assert rows["openai"]["api_key_set"] is False
    assert rows["openai"]["api_key_env"] == ""


def test_a_non_config_row_makes_no_credential_claim(tmp_path):
    """A CLI / remote row has no credential of its own.

    Emitting `api_key_set: false` there would be a statement about something the
    payload does not describe, and a UI would render it as "no credential".
    """
    config_path = tmp_path / "swarm_config.json"
    config_path.write_text(
        json.dumps({"cli_agents": {"codex": {"command": "codex"}}}), encoding="utf-8"
    )
    cfg, _ = load_raw_config(config_path)
    rows = routing.settings_public_payload(cfg)["profiles"]
    assert rows
    assert all("api_key_set" not in row for row in rows if row["source"] != "config")


@pytest.mark.django_db
def test_the_write_endpoint_normalises_an_env_name_into_the_placeholder(client, tmp_path):
    """A client sends the variable's name; the `${NAME}` syntax stays server-side.

    The alternative — making every SPA write hand-assemble the placeholder — is
    how a client ends up storing `${}` or a bare word, neither of which is a
    reference. Asserted at the boundary: the view is what turns one spelling into
    the other, and the core is what recognises the result.
    """
    from swarm.views import llm_profiles_api as api

    seen: dict = {}

    def _capture(**kwargs):
        seen.update(kwargs)
        cfg, path = load_raw_config(tmp_path / "swarm_config.json")
        return cfg, path

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(api.routing, "persist_named_llm_profile", _capture)
        response = client.post(
            "/v1/llm-profiles/",
            {"id": "openai", "model": "gpt-4o", "api_key_env": "OS_FROM_THE_SPA"},
            content_type="application/json",
        )
    assert response.status_code == 200, response.content
    assert seen["spec"]["api_key"] == "${OS_FROM_THE_SPA}"
    assert credentials.credential_env_name(seen["spec"]["api_key"]) == "OS_FROM_THE_SPA"
    # The placeholder syntax is the server's business: the raw field must not
    # survive into the write as a second, competing spelling.
    assert "api_key_env" not in seen["spec"]


@pytest.mark.django_db
def test_the_write_endpoint_leaves_the_credential_alone_when_not_named(client, tmp_path):
    """The view must not invent a credential the client did not ask for."""
    from swarm.views import llm_profiles_api as api

    seen: dict = {}

    def _capture(**kwargs):
        seen.update(kwargs)
        cfg, path = load_raw_config(tmp_path / "swarm_config.json")
        return cfg, path

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(api.routing, "persist_named_llm_profile", _capture)
        client.post(
            "/v1/llm-profiles/",
            {"id": "openai", "model": "gpt-4o-mini"},
            content_type="application/json",
        )
    assert "api_key" not in seen["spec"]
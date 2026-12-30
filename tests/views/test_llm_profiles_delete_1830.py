"""DELETE /v1/llm-profiles/<id>/ — a profile a user mistypes must not be permanent.

The gap this file exists for is the *absence* of the route: Settings could
create and edit a named profile and had no way to remove one, so every typo was
forever. So these tests are about the delete existing at all, and about the one
case where it must refuse:

- a referenced profile returns 409 with the full dependent list, because a
  dangling id fails at dispatch time (a correctness guard), and
- the refusal writes nothing, so a refused delete is not a partial delete.

Everything else is the "what must NOT happen" half: the ${VAR} secret a
profile pointed at survives, because the record holds a pointer and never the
credential.
"""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

import pytest
from django.urls import resolve
from rest_framework.test import APIClient

# #1828 — "no credential value in this payload", checked structurally.
from tests.core.credential_payload_assertions import assert_no_credential_value


@pytest.fixture(autouse=True)
def _disable_api_auth(settings):
    """Same hermetic convention as test_llm_profiles_api.py: a host .env with
    API_AUTH_TOKEN would flip ENABLE_API_AUTH on and 403 every call."""
    settings.ENABLE_API_AUTH = False


@pytest.fixture(autouse=True)
def _no_library_seats():
    """The dependent scan reads the operator's blueprint library. A developer's
    real library is not this test's fixture, so it is replaced, not read."""
    with patch(
        "swarm.views.blueprint_library_views.get_user_blueprint_library",
        return_value={"installed": [], "custom": []},
    ):
        yield


@pytest.fixture
def api_client():
    return APIClient()


def _load_from_disk(path: Path):
    def _load(_config_path=None):
        return json.loads(path.read_text(encoding="utf-8")), path

    return _load


def _write(tmp_path: Path, config: dict) -> Path:
    path = tmp_path / "swarm_config.json"
    path.write_text(json.dumps(config, indent=2), encoding="utf-8")
    return path


def _two_profiles(tmp_path: Path) -> Path:
    return _write(
        tmp_path,
        {
            "llm": {
                "keep-me": {
                    "provider": "openai",
                    "model": "small",
                    "api_key": "${SHARED_KEY_ENV}",
                },
                "typo-prod": {
                    "provider": "openai",
                    "model": "big",
                    "base_url": "http://198.51.100.44/v1",
                    "api_key": "${SHARED_KEY_ENV}",
                },
            },
            "settings": {"default_llm_profile": "keep-me"},
        },
    )


class TestDeleteExists:
    def test_detail_route_resolves_with_and_without_a_trailing_slash(self):
        assert resolve("/v1/llm-profiles/typo-prod").url_name == "llm-profiles-detail-no-slash"
        assert resolve("/v1/llm-profiles/typo-prod/").url_name == "llm-profiles-detail"

    def test_delete_removes_the_record_and_the_listing_follows(
        self, api_client, tmp_path: Path
    ):
        path = _two_profiles(tmp_path)
        loader = _load_from_disk(path)
        with patch("swarm.core.remotes.load_raw_config", side_effect=loader):
            resp = api_client.delete("/v1/llm-profiles/typo-prod/")
            assert resp.status_code == 200
            assert resp.json()["deleted"] is True
            listed = api_client.get("/v1/llm-profiles/")

        raw = json.loads(path.read_text(encoding="utf-8"))
        assert "typo-prod" not in raw["llm"]
        # The other profile is untouched: a delete removes one record, not the
        # section it happens to live in.
        assert raw["llm"]["keep-me"]["model"] == "small"
        assert raw["settings"]["default_llm_profile"] == "keep-me"
        assert "typo-prod" not in {row["id"] for row in listed.json()["profiles"]}

    def test_delete_an_unknown_profile_is_404_and_writes_nothing(
        self, api_client, tmp_path: Path
    ):
        path = _two_profiles(tmp_path)
        before = path.read_text(encoding="utf-8")
        with patch("swarm.core.remotes.load_raw_config", side_effect=_load_from_disk(path)):
            resp = api_client.delete("/v1/llm-profiles/never-existed/")
        assert resp.status_code == 404
        # The API's own error shape, not a router's "no such view": without
        # this the assertion would also pass while the route does not exist at
        # all, and would stop being evidence of anything.
        assert resp.json()["code"] == "unknown_profile"
        assert path.read_text(encoding="utf-8") == before


class TestDeleteRefusesWhileReferenced:
    def test_the_stored_default_is_a_dependent_and_nothing_is_written(
        self, api_client, tmp_path: Path
    ):
        path = _write(
            tmp_path,
            {
                "llm": {"prod": {"provider": "openai", "model": "big"}},
                "settings": {"default_llm_profile": "prod"},
            },
        )
        before = path.read_text(encoding="utf-8")
        with patch("swarm.core.remotes.load_raw_config", side_effect=_load_from_disk(path)):
            resp = api_client.delete("/v1/llm-profiles/prod/")
        assert resp.status_code == 409
        body = resp.json()
        assert body["code"] == "profile_in_use"
        assert body["profile"] == "prod"
        kinds = {row["kind"] for row in body["dependents"]}
        assert kinds == {"default"}
        # A refusal that rewrote the file would be a silent repair — the exact
        # surprise this guard exists to prevent.
        assert path.read_text(encoding="utf-8") == before

    def test_the_dependent_list_names_every_reference_kind(self, api_client, tmp_path: Path):
        path = _write(
            tmp_path,
            {
                "llm": {"prod": {"provider": "openai", "model": "big"}},
                "settings": {
                    "default_llm_profile": "prod",
                    "override_per_task": True,
                    "task_llm_profiles": {"auxiliary": "prod", "delegation": "other"},
                },
                "blueprints": {
                    "bp-nightly": {"name": "Nightly crew", "llm_profile": "prod"},
                    "bp-unrelated": {"name": "Unrelated", "llm_profile": "other"},
                },
            },
        )
        with patch("swarm.core.remotes.load_raw_config", side_effect=_load_from_disk(path)):
            resp = api_client.delete("/v1/llm-profiles/prod/")
        assert resp.status_code == 409
        rows = resp.json()["dependents"]
        by_kind: dict[str, set[str]] = {}
        for row in rows:
            by_kind.setdefault(row["kind"], set()).add(row["ref"])
        assert by_kind["default"] == {"default_llm_profile"}
        # Only the classes that actually name this profile — an unrelated
        # class is not collateral.
        assert by_kind["task_class"] == {"auxiliary"}
        assert by_kind["blueprint"] == {"bp-nightly"}
        # Every row names the record it points at, so a UI can render the list.
        assert all(row["label"] for row in rows)

    def test_a_custom_seat_naming_the_profile_is_a_dependent(self, api_client, tmp_path: Path):
        path = _two_profiles(tmp_path)
        with patch(
            "swarm.views.blueprint_library_views.get_user_blueprint_library",
            return_value={
                "installed": [],
                "custom": [
                    {"id": "bp-critic", "name": "Critic", "llm_profile": "typo-prod"},
                    {"id": "bp-other", "name": "Other", "llm_profile": "keep-me"},
                ],
            },
        ):
            with patch("swarm.core.remotes.load_raw_config", side_effect=_load_from_disk(path)):
                resp = api_client.delete("/v1/llm-profiles/typo-prod/")
        assert resp.status_code == 409
        seats = [row for row in resp.json()["dependents"] if row["kind"] == "seat"]
        assert [row["ref"] for row in seats] == ["bp-critic"]


class TestDeleteNeverTouchesSecrets:
    def test_the_environment_variable_a_profile_pointed_at_survives(
        self, api_client, tmp_path: Path, monkeypatch
    ):
        # The profile record holds a *pointer* (${VAR}); the credential lives in
        # the environment. A delete must not delete or rotate it, and the only
        # honest way to see that is to look at the environment afterwards.
        monkeypatch.setenv("SHARED_KEY_ENV", "value-that-must-survive")
        path = _two_profiles(tmp_path)
        import os

        with patch("swarm.core.remotes.load_raw_config", side_effect=_load_from_disk(path)):
            resp = api_client.delete("/v1/llm-profiles/typo-prod/")
        assert resp.status_code == 200
        assert os.environ["SHARED_KEY_ENV"] == "value-that-must-survive"
        # The surviving profile still points at the same variable: nothing
        # rewrote a sibling's credential to "compensate".
        raw = json.loads(path.read_text(encoding="utf-8"))
        assert raw["llm"]["keep-me"]["api_key"] == "${SHARED_KEY_ENV}"


class TestListingTellsTheClientWhatIsRemovable:
    def _get(self, api_client, path: Path):
        with patch("swarm.core.remotes.load_raw_config", side_effect=_load_from_disk(path)):
            resp = api_client.get("/v1/llm-profiles/")
        assert resp.status_code == 200
        return {row["id"]: row for row in resp.json()["profiles"]}

    def test_a_profile_record_is_removable_and_a_model_alias_row_is_not(
        self, api_client, tmp_path: Path
    ):
        # A config profile also publishes its *model id* as its own catalog
        # row. There is no record behind that row, so offering a Remove on it
        # would offer a delete that can only 404.
        path = _write(
            tmp_path,
            {
                "llm": {"prod": {"provider": "openai", "model": "some-model-id"}},
                "settings": {"default_llm_profile": "keep-me"},
            },
        )
        rows = self._get(api_client, path)
        assert rows["prod"]["removable"] is True
        assert rows["some-model-id"]["removable"] is False
        assert "dependents" not in rows["prod"]

    def test_a_referenced_profile_carries_its_dependents(self, api_client, tmp_path: Path):
        path = _write(
            tmp_path,
            {
                "llm": {"prod": {"provider": "openai", "model": "big"}},
                "settings": {"default_llm_profile": "prod"},
            },
        )
        rows = self._get(api_client, path)
        assert [row["kind"] for row in rows["prod"]["dependents"]] == ["default"]

    def test_the_listing_never_carries_a_secret(self, api_client, tmp_path: Path):
        # Checked on a payload that *does* carry the new stamp: the dependent
        # scan is the code this change added, so the leak question is about
        # what it puts on the row, not about a payload that was always clean.
        path = _two_profiles(tmp_path)
        with patch(
            "swarm.views.blueprint_library_views.get_user_blueprint_library",
            return_value={
                "installed": [],
                "custom": [{"id": "bp-critic", "name": "Critic", "llm_profile": "typo-prod"}],
            },
        ):
            with patch("swarm.core.remotes.load_raw_config", side_effect=_load_from_disk(path)):
                resp = api_client.get("/v1/llm-profiles/")
        rows = {row["id"]: row for row in resp.json()["profiles"]}
        assert [row["ref"] for row in rows["typo-prod"]["dependents"]] == ["bp-critic"]
        blob = json.dumps(resp.json())
        assert "${SHARED_KEY_ENV}" not in blob
        # #1828 — the listing now carries credential *presence* (`api_key_env` is
        # the variable's name and `api_key_set` a boolean), which is what the
        # operator needs and is not a secret. So `"api_key" not in blob` can no
        # longer be the check: it cannot tell the presence fields from a leak.
        # This walks the decoded payload instead, which is strictly stronger — a
        # credential-value *field* is refused by name and a credential-*shaped*
        # string is refused wherever it sits, under any key, so a value hiding
        # under a name this test never heard of still fails here.
        assert_no_credential_value(resp.json(), "GET /v1/llm-profiles/ (1830 listing)")
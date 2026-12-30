"""API tests for SectionFoldersMapView and SectionFoldersStatusView (#2447, #2452)."""

import pytest
from rest_framework.test import APIClient

from swarm.core.agent_folder import probe_folder_status

pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def disable_api_auth(settings):
    settings.ENABLE_API_AUTH = False


@pytest.fixture
def api_client():
    return APIClient()


def test_section_folders_map_view_crud(api_client, tmp_path):
    folder1 = str(tmp_path / "worktree1")
    (tmp_path / "worktree1").mkdir()

    # Initial GET is empty
    res = api_client.get("/v1/preferences/section-folders/")
    assert res.status_code == 200
    assert res.data["section_folders"] == {}

    # PATCH mapping
    patch_res = api_client.patch(
        "/v1/preferences/section-folders/",
        {"section_folders": {"sec-1": folder1}},
        format="json",
    )
    assert patch_res.status_code == 200
    assert patch_res.data["section_folders"] == {"sec-1": folder1}

    # GET returns updated mapping
    get_res = api_client.get("/v1/preferences/section-folders/")
    assert get_res.data["section_folders"] == {"sec-1": folder1}


def test_section_folders_status_view(api_client, tmp_path):
    real_folder = tmp_path / "active_proj"
    real_folder.mkdir()
    missing_folder = tmp_path / "deleted_proj"

    api_client.patch(
        "/v1/preferences/section-folders/",
        {
            "section_folders": {
                "sec-real": str(real_folder),
                "sec-missing": str(missing_folder),
            }
        },
        format="json",
    )

    status_res = api_client.get("/v1/preferences/section-folders/status/")
    assert status_res.status_code == 200
    statuses = status_res.data["section_folders"]
    assert statuses["sec-real"]["exists"] is True
    assert statuses["sec-real"]["is_dir"] is True
    assert statuses["sec-missing"]["exists"] is False


def test_probe_folder_status_empty_and_git(tmp_path):
    empty = probe_folder_status("")
    assert empty.exists is False
    assert empty.is_git_repo is False

    git_dir = tmp_path / "repo"
    git_dir.mkdir()
    (git_dir / ".git").mkdir()
    probe = probe_folder_status(str(git_dir))
    assert probe.exists is True
    assert probe.is_dir is True
    assert probe.is_git_repo is True

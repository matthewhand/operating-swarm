"""``llm_task_routing.delete_named_llm_profile`` — the record goes, the pointer stays.

Two shapes of the same section have to behave identically (``llm.<id>`` and
the legacy nested ``llm.profiles.<id>``), and neither may take ``settings`` with
it: a stored ``default_llm_profile`` naming the deleted id is a dependent for
the caller to surface, not something this function may quietly repair.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from swarm.core import config_ownership as ownership
from swarm.core import llm_task_routing

# Reached through a wrapper, not imported by name: a missing function should
# fail *these* tests, one by one, rather than turning the file into a
# collection error that hides which property broke.
def delete(**kwargs):
    return llm_task_routing.delete_named_llm_profile(**kwargs)


def _cfg(tmp_path: Path, config: dict) -> Path:
    path = tmp_path / "swarm_config.json"
    path.write_text(json.dumps(config, indent=2), encoding="utf-8")
    return path


def test_delete_removes_a_flat_profile_and_keeps_the_rest(tmp_path: Path):
    path = _cfg(
        tmp_path,
        {
            "llm": {"typo": {"provider": "openai", "model": "big"}, "keep": {"model": "small"}},
            "settings": {"default_llm_profile": "keep"},
        },
    )
    deleted, written, cfg = delete(profile_id="typo", config_path=path)
    assert deleted == "typo"
    assert written == path
    assert "typo" not in cfg["llm"]
    assert set(cfg["llm"]) == {"keep"}
    raw = json.loads(path.read_text(encoding="utf-8"))
    assert set(raw["llm"]) == {"keep"}


def test_delete_removes_a_nested_legacy_profile_and_drops_the_empty_parent(
    tmp_path: Path,
):
    path = _cfg(
        tmp_path,
        {"llm": {"profiles": {"typo": {"model": "big"}, "keep": {"model": "small"}}}},
    )
    _deleted, _written, cfg = delete(profile_id="typo", config_path=path)
    assert cfg["llm"]["profiles"] == {"keep": {"model": "small"}}

    path = _cfg(tmp_path, {"llm": {"profiles": {"typo": {"model": "big"}}}})
    _deleted, _written, cfg = delete(profile_id="typo", config_path=path)
    assert "profiles" not in cfg["llm"]


def test_delete_never_touches_settings_even_when_they_name_the_profile(tmp_path: Path):
    """The dangling-id guard belongs to the caller, not to this write.

    If this function rewrote ``settings``, an operator who asked for a delete
    would get a repointed default they never chose — the surprise side effect
    the refusal exists to prevent. So it does not repair anything: the stored
    reference survives verbatim and the caller refuses on it.
    """
    path = _cfg(
        tmp_path,
        {
            "llm": {"prod": {"model": "big"}},
            "settings": {
                "default_llm_profile": "prod",
                "task_llm_profiles": {"auxiliary": "prod"},
            },
        },
    )
    _deleted, _written, cfg = delete(profile_id="prod", config_path=path)
    assert cfg["settings"]["default_llm_profile"] == "prod"
    assert cfg["settings"]["task_llm_profiles"] == {"auxiliary": "prod"}
    raw = json.loads(path.read_text(encoding="utf-8"))
    assert raw["settings"]["default_llm_profile"] == "prod"


def test_delete_of_an_unknown_profile_raises_404_and_leaves_the_file_alone(
    tmp_path: Path,
):
    path = _cfg(tmp_path, {"llm": {"keep": {"model": "small"}}})
    before = path.read_text(encoding="utf-8")
    with pytest.raises(ownership.ConfigOwnershipError) as exc:
        delete(profile_id="nope", config_path=path)
    assert exc.value.status == 404
    assert exc.value.code == "unknown_profile"
    assert path.read_text(encoding="utf-8") == before


def test_a_blank_profile_id_is_a_400_not_a_wildcard_delete(tmp_path: Path):
    path = _cfg(tmp_path, {"llm": {"keep": {"model": "small"}}})
    before = path.read_text(encoding="utf-8")
    with pytest.raises(ownership.ConfigOwnershipError) as exc:
        delete(profile_id="   ", config_path=path)
    assert exc.value.status == 400
    assert exc.value.code == "bad_payload"
    assert path.read_text(encoding="utf-8") == before


def test_the_nested_container_name_is_refused_rather_than_expanded(tmp_path: Path):
    # ``llm.profiles`` holds every legacy profile. A delete addressed to it by
    # name would take all of them at once, which is the one outcome no operator
    # could have meant.
    path = _cfg(
        tmp_path,
        {"llm": {"profiles": {"typo": {"model": "big"}, "keep": {"model": "small"}}}},
    )
    before = path.read_text(encoding="utf-8")
    with pytest.raises(ownership.ConfigOwnershipError) as exc:
        delete(profile_id="profiles", config_path=path)
    assert exc.value.status == 400
    assert exc.value.code == "reserved_key"
    assert path.read_text(encoding="utf-8") == before


def test_a_scalar_key_under_llm_is_not_a_profile_record(tmp_path: Path):
    # ``iter_llm_profiles`` only lists dict entries, so the catalog has no row for
    # this key — and a delete must not invent one.
    path = _cfg(tmp_path, {"llm": {"note": "not a profile", "keep": {"model": "small"}}})
    before = path.read_text(encoding="utf-8")
    with pytest.raises(ownership.ConfigOwnershipError) as exc:
        delete(profile_id="note", config_path=path)
    assert exc.value.status == 404
    assert path.read_text(encoding="utf-8") == before
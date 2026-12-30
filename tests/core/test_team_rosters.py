"""REQ-28 roster persist: kind team|herdr and chief_of_staff role."""

import pytest

from swarm.core.team_rosters import (
    MEMBER_KINDS,
    add_member_if_absent,
    blueprint_id_for_team_target,
    get_roster,
    normalize_member,
    normalize_roster,
    normalize_tool,
    remove_members_with_source,
    remove_member_if_present,
    reset_team_rosters,
    serialize_roster,
    upsert_roster,
)


@pytest.fixture(autouse=True)
def _clean_rosters(tmp_path, monkeypatch):
    from swarm.core import team_rosters as store

    cfg = tmp_path / "cfg"
    cfg.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(store, "get_user_config_dir_for_swarm", lambda: cfg)
    monkeypatch.setattr(store, "ensure_swarm_directories_exist", lambda: None)
    reset_team_rosters()
    yield
    reset_team_rosters()


def test_member_kinds_include_team_and_herdr():
    assert "team" in MEMBER_KINDS
    assert "herdr" in MEMBER_KINDS
    assert "blueprint" in MEMBER_KINDS


def test_normalize_kind_team_requires_team_id():
    member = normalize_member(
        {"id": "research", "kind": "team", "role": "default", "source": "team:research"}
    )
    assert member["kind"] == "team"
    assert member["team_id"] == "research"
    assert member["source"] == "team:research"


def test_role_cos_persists_on_member():
    member = normalize_member({"id": "pat", "kind": "api", "role": "cos"})
    # normalize_member still resolves the legacy alias; #739/#979 demote the
    # stamp at the roster write boundary (apply_cos_fields), not here.
    assert member["role"] == "chief_of_staff"
    assert member["kind"] == "api"
    assert member["name"] == "pat"
    assert set(member) >= {"id", "name", "kind", "role", "source"}


def test_member_display_name_is_preserved():
    member = normalize_member(
        {"id": "grok-cli", "name": "Grok CLI", "kind": "cli", "role": "default"}
    )
    assert member["name"] == "Grok CLI"
    stored = upsert_roster(
        {
            "id": "demo-harness-kinds",
            "name": "Demo Harness Kinds",
            "members": [
                {
                    "id": "openmousbot-remote",
                    "name": "OpenMousBot Remote",
                    "kind": "remote",
                    "role": "default",
                }
            ],
        }
    )
    assert stored["members"][0]["name"] == "OpenMousBot Remote"
    assert stored["members"][0]["name"] != "OMB"


def test_add_member_if_absent_is_idempotent():
    upsert_roster({"id": "eng", "name": "Engineering", "members": []})
    first = add_member_if_absent(
        "eng", {"id": "bug-repro", "name": "Bug Reproduction", "kind": "api"}
    )
    second = add_member_if_absent(
        "eng", {"id": "bug-repro", "name": "Bug Reproduction", "kind": "api"}
    )
    assert [row["id"] for row in first["members"]] == ["bug-repro"]
    assert [row["id"] for row in second["members"]] == ["bug-repro"]


def test_remove_members_with_source_keeps_other_members():
    upsert_roster(
        {
            "id": "eng",
            "name": "Engineering",
            "members": [
                {"id": "pat", "name": "Pat", "kind": "api", "role": "engineer"},
                {
                    "id": "bug-repro",
                    "name": "Bug Reproduction",
                    "kind": "api",
                    "role": "default",
                    "source": "org-library:bug-repro",
                },
            ],
        }
    )
    upsert_roster(
        {
            "id": "ops",
            "name": "Ops",
            "members": [
                {
                    "id": "bug-repro",
                    "name": "Bug Reproduction",
                    "kind": "api",
                    "role": "default",
                    "source": "org-library:bug-repro",
                }
            ],
        }
    )
    assert remove_members_with_source("org-library:bug-repro") == 2
    assert [row["id"] for row in get_roster("eng")["members"]] == ["pat"]
    assert get_roster("ops")["members"] == []
    assert remove_members_with_source("org-library:bug-repro") == 0


def test_role_engineer_persists_on_member():
    member = normalize_member({"id": "pat", "kind": "api", "role": "engineer"})
    assert member["role"] == "engineer"


def test_persist_nested_and_herdr_members(tmp_path, monkeypatch):
    stored = upsert_roster(
        {
            "id": "office",
            "name": "Office",
            "members": [
                {"id": "cos", "kind": "api", "role": "chief", "source": "blueprint:cos"},
                {"id": "research", "kind": "team", "team_id": "research", "role": "default"},
                {"id": "w3p1", "kind": "herdr", "role": "default", "source": "herdr:w3:p1"},
            ],
        }
    )
    kinds = {m["id"]: m for m in stored["members"]}
    assert kinds["research"]["kind"] == "team"
    assert kinds["research"]["team_id"] == "research"
    assert kinds["w3p1"]["kind"] == "herdr"
    # #739/#979: the legacy ``role: cos`` stamp is recovered to the roster
    # level (chief_of_staff_id) and the member stamp is demoted on write.
    assert stored["chief_of_staff_id"] == "cos"
    assert kinds["cos"]["role"] == "default"
    for member in stored["members"]:
        assert set(member) >= {"id", "kind", "role", "source"}


def test_agent_team_alias_accepted():
    roster = normalize_roster(
        {
            "id": "alpha",
            "agent_team": [{"id": "a", "kind": "cli", "role": "skeptic"}],
        }
    )
    assert roster["members"][0]["kind"] == "cli"
    assert roster["members"][0]["role"] == "skeptic"


def test_persist_remote_hermes_omb_rakazo_members():
    """PR #318 / REQ-28: remotes are roster members (kind=remote), not /v1/teams aliases."""
    stored = upsert_roster(
        {
            "id": "harness",
            "name": "Harness",
            "members": [
                {"id": "hermes", "kind": "remote", "role": "default"},
                {"id": "omb", "kind": "remote", "role": "default"},
                {"id": "rakazo", "kind": "remote", "role": "default"},
            ],
        }
    )
    kinds = {m["id"]: m for m in stored["members"]}
    assert kinds["hermes"]["kind"] == "remote"
    assert kinds["omb"]["kind"] == "remote"
    assert kinds["rakazo"]["kind"] == "remote"
    assert kinds["hermes"]["source"] == "placeholder:remote:hermes"
    assert kinds["omb"]["source"] == "placeholder:remote:omb"
    assert kinds["rakazo"]["source"] == "placeholder:remote:rakazo"
    for member in stored["members"]:
        assert member["kind"] != "team"
        assert "llm_profile" not in member


def test_self_nest_rejected():
    with pytest.raises(ValueError, match="cannot nest itself"):
        normalize_roster(
            {
                "id": "loop",
                "members": [{"id": "loop", "kind": "team", "team_id": "loop"}],
            }
        )


def test_demo_sdlc_ba_resolves_blueprint_source():
    assert blueprint_id_for_team_target("demo-sdlc-pipeline", "ba") == "sdlc_handoff"
    assert blueprint_id_for_team_target("demo-sdlc-skeptic-loop", "ba") == "sdlc_handoff"
    assert blueprint_id_for_team_target("demo-team", "codey") is None


def test_comma_target_does_not_borrow_the_first_blueprint():
    upsert_roster(
        {
            "id": "pair",
            "name": "Pair",
            "members": [
                {"id": "alpha", "kind": "api", "role": "default", "source": "blueprint:alpha"},
                {"id": "beta", "kind": "api", "role": "default", "source": "blueprint:beta"},
            ],
        }
    )
    assert blueprint_id_for_team_target("pair", "alpha") == "alpha"
    assert blueprint_id_for_team_target("pair", "alpha,") == "alpha"
    assert blueprint_id_for_team_target("pair", " alpha , ") == "alpha"
    assert blueprint_id_for_team_target("pair", "alpha,beta") is None
    assert blueprint_id_for_team_target("pair", "beta,missing") is None
    # An unknown id with a trailing comma must not fall through to alpha.
    assert blueprint_id_for_team_target("pair", "missing,") is None
    assert blueprint_id_for_team_target("pair", "missing") is None
    # Two copies of one id are still a list, not a licence to bind alpha
    # through the single-member fallback.
    assert blueprint_id_for_team_target("pair", "alpha,alpha") is None


def test_normalize_tools_and_derived_wires():
    roster = normalize_roster(
        {
            "id": "lab",
            "members": [
                {"id": "jeeves", "kind": "api", "role": "default"},
                {"id": "grok", "kind": "cli", "role": "default"},
            ],
            "tools": [
                {"type": "handoff", "to": "grok"},
                {"type": "as_tool", "agent": "jeeves"},
                {"type": "mcp", "server": "github", "agents": []},
            ],
            "wires": {"handoff": False, "as_tool": False},
        }
    )
    assert roster["tools"] == [
        {"type": "handoff", "to": "grok"},
        {"type": "as_tool", "agent": "jeeves"},
        {"type": "mcp", "server": "github", "agents": []},
    ]
    assert roster["wires"] == {"handoff": True, "as_tool": True}

    empty = normalize_roster({"id": "empty", "members": [], "tools": []})
    assert empty["tools"] == []
    assert empty["wires"] == {"handoff": False, "as_tool": False}

    legacy = normalize_roster(
        {"id": "legacy", "members": [], "wires": {"handoff": True, "as_tool": False}}
    )
    assert "tools" not in legacy
    assert legacy["wires"] == {"handoff": True, "as_tool": False}
    public = serialize_roster(legacy)
    assert public["tools"] == []
    assert public["wires"] == {"handoff": True, "as_tool": False}

    locked = normalize_tool({"type": "mcp", "server": "github", "agents": ["jeeves"]})
    assert locked == {"type": "mcp", "server": "github", "agents": ["jeeves"]}


def test_normalize_rejects_unknown_tool_types_and_secret_mcp_fields():
    with pytest.raises(ValueError, match="Unknown tool type"):
        normalize_roster({"id": "bad", "tools": [{"type": "shell", "command": "rm"}]})
    with pytest.raises(ValueError, match="secret-shaped"):
        normalize_tool(
            {"type": "mcp", "server": "github", "agents": [], "env": {"API_KEY": "sk-live"}}
        )
    with pytest.raises(ValueError, match="secret-shaped"):
        normalize_tool({"type": "mcp", "server": "github", "headers": {"Authorization": "Bearer x"}})


def test_upsert_persists_tools_and_mcp_agent_allowlist():
    stored = upsert_roster(
        {
            "id": "lab",
            "name": "Lab",
            "members": [{"id": "jeeves", "kind": "api", "role": "default"}],
            "tools": [
                {"type": "handoff", "to": "jeeves", "from": "jeeves"},
                {"type": "mcp", "server": "github", "agents": ["jeeves"]},
            ],
        }
    )
    assert stored["tools"][1]["agents"] == ["jeeves"]
    assert stored["wires"] == {"handoff": True, "as_tool": False}


def test_add_member_merges_a_peer_update_without_reset():
    import json

    from swarm.core import team_rosters as store

    roster = upsert_roster({"id": "eng", "name": "Engineering", "sequential": True})
    assert get_roster("eng")["members"] == []
    path = store.team_rosters_path()
    peer = path.with_suffix(".peer")
    peer.write_text(json.dumps({"eng": {**roster, "members": [{"id": "peer", "kind": "api"}]}}))
    peer.replace(path)

    assert [member["id"] for member in get_roster("eng")["members"]] == ["peer"]
    updated = add_member_if_absent("eng", {"id": "local", "kind": "api"})
    assert updated["sequential"] is True
    assert [member["id"] for member in updated["members"]] == ["peer", "local"]
    assert json.loads(path.read_text())["eng"]["members"] == updated["members"]


def test_roster_mutations_do_not_overwrite_corrupt_registry():
    from swarm.core import team_rosters as store

    upsert_roster({"id": "eng", "name": "Engineering"})
    path = store.team_rosters_path()
    path.write_text('{"eng":', encoding="utf-8")

    with pytest.raises(RuntimeError, match="Cannot read the roster store"):
        store.upsert_roster({"id": "other", "name": "Other"})
    with pytest.raises(RuntimeError, match="Cannot read the roster store"):
        store.add_member_if_absent("eng", {"id": "local", "kind": "api"})
    assert path.read_text(encoding="utf-8") == '{"eng":'


def test_metadata_edit_keeps_member_added_by_another_worker():
    import json

    from swarm.core import team_rosters as store

    original = upsert_roster({"id": "eng", "name": "Engineering", "sequential": True})
    path = store.team_rosters_path()
    peer = path.with_suffix(".peer")
    member = {"id": "remote", "kind": "api"}
    peer.write_text(json.dumps({"eng": {**original, "members": [member]}}))
    peer.replace(path)

    result = store.update_roster("eng", {"name": "Renamed"})

    assert result["name"] == "Renamed"
    assert result["sequential"] is True
    assert [item["id"] for item in get_roster("eng")["members"]] == ["remote"]

def test_remove_channel_member_prunes_only_affected_links_and_preserves_other_rosters():
    from swarm.core.rig_topology import build_rig_topology

    members = [{"id": mid, "kind": "api"} for mid in ("lead", "departing", "other")]
    keep_handoff = {"type": "handoff", "from": "lead", "to": "other"}
    keep_tool = {"type": "as_tool", "agent": "other"}
    keep_mcp = {"type": "mcp", "server": "global", "agents": []}
    upsert_roster({
        "id": "squad", "name": "Squad", "members": members,
        "chief_of_staff_id": "lead", "chief_of_staff_instructions": "Lead only",
        "sequential": True, "decision": {"signal": "llm"},
        "tools": [
            keep_handoff, keep_tool, keep_mcp,
            {"type": "handoff", "from": "departing", "to": "other"},
            {"type": "handoff", "from": "other", "to": "departing"},
            {"type": "as_tool", "agent": "departing"},
            {"type": "mcp", "server": "scoped", "agents": ["departing", "other"]},
            {"type": "mcp", "server": "sole", "agents": ["departing"]},
        ],
    })
    unrelated = upsert_roster({"id": "separate", "name": "Separate", "members": members})
    removed = remove_member_if_present("squad", "departing")
    assert [row["id"] for row in removed["members"]] == ["lead", "other"]
    assert removed["tools"] == [
        keep_handoff, keep_tool, keep_mcp,
        {"type": "mcp", "server": "scoped", "agents": ["other"]},
    ]
    assert removed["chief_of_staff_id"] == "lead"
    assert removed["chief_of_staff_instructions"] == "Lead only"
    assert removed["sequential"] is True
    assert removed["decision"]["signal"] == "llm"
    assert removed["wires"] == {"handoff": True, "as_tool": True}
    top = build_rig_topology(removed)
    assert {node["id"] for node in top["nodes"]} == {"lead", "other"}
    assert all("departing" not in (edge["from"], edge["to"]) for edge in top["edges"])
    assert remove_member_if_present("squad", "departing") == removed
    reset_team_rosters()
    assert get_roster("squad") == removed
    assert get_roster("separate") == unrelated


def test_remove_channel_chief_does_not_transfer_implicit_grants_and_allows_empty():
    upsert_roster({
        "id": "squad", "name": "Squad",
        "members": [{"id": mid, "kind": "api"} for mid in ("lead", "other", "last")],
        "chief_of_staff_id": "lead", "chief_of_staff_instructions": "Private lead directions",
        "tools": [
            {"type": "handoff", "to": "other"},
            {"type": "as_tool", "agent": "last"},
            {"type": "handoff", "from": "other", "to": "last"},
        ],
    })
    removed = remove_member_if_present("squad", "lead")
    assert removed["chief_of_staff_id"] is None
    assert removed["chief_of_staff_instructions"] == ""
    assert removed["tools"] == [{"type": "handoff", "from": "other", "to": "last"}]
    assert removed["wires"] == {"handoff": True, "as_tool": False}
    remove_member_if_present("squad", "other")
    final = remove_member_if_present("squad", "last")
    assert final["members"] == []
    assert final["tools"] == []
    assert final["wires"] == {"handoff": False, "as_tool": False}
    with pytest.raises(KeyError):
        remove_member_if_present("unknown", "last")


def test_removing_legacy_lead_does_not_transfer_wires():
    upsert_roster({
        "id": "legacy-team", "name": "Legacy",
        "members": [{"id": mid, "kind": "api"} for mid in ("lead", "other", "last")],
        "wires": {"handoff": True, "as_tool": True},
    })
    retained = remove_member_if_present("legacy-team", "last")
    assert retained["wires"] == {"handoff": True, "as_tool": True}
    remove_member_if_present("legacy-team", "lead")
    reset_team_rosters()
    assert get_roster("legacy-team")["wires"] == {"handoff": False, "as_tool": False}


@pytest.mark.parametrize("legacy_roles, expected_chief", [
    (("default", "chief_of_staff", "default"), "chief"),
    (("default", "chief_of_staff", "chief_of_staff"), None),
])
def test_remove_legacy_member_preserves_resolved_chief(legacy_roles, expected_chief):
    import json

    from swarm.core import team_rosters as store

    roster = {
        "id": "legacy", "name": "Legacy",
        "members": [
            {"id": member, "kind": "api", "role": role}
            for member, role in zip(("first", "chief", "removed"), legacy_roles, strict=True)
        ],
        "chief_of_staff_instructions": "Existing chief instructions",
    }
    store.team_rosters_path().write_text(json.dumps({"legacy": roster}))
    removed = remove_member_if_present("legacy", "removed")
    assert removed["chief_of_staff_id"] == expected_chief
    assert removed["chief_of_staff_instructions"] == (
        "Existing chief instructions" if expected_chief else ""
    )
    reset_team_rosters()
    assert get_roster("legacy") == removed


def test_remove_channel_member_and_concurrent_adds_have_no_lost_updates():
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    upsert_roster({"id": "squad", "name": "Squad", "members": [
        {"id": "departing", "kind": "api"}, {"id": "keeper", "kind": "api"}
    ]})
    gate = Barrier(9)
    def add(number):
        gate.wait(timeout=10)
        return add_member_if_absent("squad", {"id": f"new-{number}", "kind": "api"})
    def remove():
        gate.wait(timeout=10)
        return remove_member_if_present("squad", "departing")
    with ThreadPoolExecutor(max_workers=9) as pool:
        futures = [pool.submit(add, number) for number in range(8)] + [pool.submit(remove)]
        for future in futures:
            future.result(timeout=15)
    reset_team_rosters()
    assert {row["id"] for row in get_roster("squad")["members"]} == {"keeper", *[f"new-{n}" for n in range(8)]}

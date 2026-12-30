"""Issue #219 — CoS persistent section/topology tools (not TrueForge temp sub-agents)."""

from __future__ import annotations

import pytest

from swarm.core.agent_mailbox import AclEntry, AclPolicy, MailboxContext, Peer, apply_acl
from swarm.core.agent_mailbox_acl import (
    reset_mailbox_acl_cache,
    resolve_acl_policy,
)
from swarm.core.agent_roles import can_manage_agent_lifecycle, can_manage_topology
from swarm.core.agent_sections import (
    UNASSIGNED_SECTION_ID,
    SectionStore,
    reset_sections_cache,
    section_id_for_agent,
)
from swarm.core.cos_topology import (
    ARCHIVE_SECTION_TOOL,
    CREATE_SECTION_TOOL,
    ERROR_ALREADY_ARCHIVED,
    ERROR_BAD_FOLDER,
    ERROR_CALLER_KIND,
    ERROR_PROTECTED,
    ERROR_ROLE,
    ERROR_UNKNOWN_ID,
    ERROR_UNKNOWN_SECTION,
    ERROR_XOR,
    LIST_SECTIONS_TOOL,
    MOVE_AGENT_TOOL,
    RENAME_SECTION_TOOL,
    SET_SECTION_FOLDER_TOOL,
    SET_TALK_ACL_TOOL,
    TopologyContext,
    TopologyStores,
    attach_to_agent,
)
from swarm.core.roles.adapters import ChiefOfStaffRole
from swarm.core.roles.base import RoleContext


OFFICE = {
    "office": {
        "id": "office",
        "name": "Office",
        "members": [
            {"id": "cos", "kind": "api", "role": "chief_of_staff"},
            {"id": "skeptic_a", "kind": "api", "role": "skeptic"},
            {"id": "skeptic_b", "kind": "api", "role": "skeptic"},
            {"id": "pat", "kind": "api", "role": "default"},
            {"id": "eng", "kind": "api", "role": "engineer"},
        ],
        "wires": {"handoff": True, "as_tool": True},
    }
}


@pytest.fixture(autouse=True)
def _isolate_stores(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(tmp_path / "agent_sections.json"))
    monkeypatch.setenv("SWARM_MAILBOX_ACL_PATH", str(tmp_path / "agent_mailbox_acl.json"))
    reset_sections_cache()
    reset_mailbox_acl_cache()
    yield
    reset_sections_cache()
    reset_mailbox_acl_cache()


def _ctx(role: str = "chief_of_staff", **kwargs) -> TopologyContext:
    stores = kwargs.pop("stores", None) or TopologyStores(
        sections=SectionStore(),
        rosters=OFFICE,
        known_ids=frozenset({"cos", "skeptic_a", "skeptic_b", "pat", "eng"}),
    )
    kwargs.setdefault("caller_id", "cos")
    kwargs.setdefault("caller_role", role)
    return TopologyContext(stores=stores, **kwargs)


def test_cos_gets_topology_tools_support_and_engineer_do_not():
    assert can_manage_topology("chief_of_staff")
    assert can_manage_topology("cos")
    assert not can_manage_topology("support")
    assert not can_manage_topology("engineer")
    assert can_manage_agent_lifecycle("support")
    assert can_manage_agent_lifecycle("cos")

    names = {getattr(fn, "name", fn.__name__) for fn in _ctx().as_callables()}
    assert names == {
        CREATE_SECTION_TOOL,
        RENAME_SECTION_TOOL,
        ARCHIVE_SECTION_TOOL,
        MOVE_AGENT_TOOL,
        SET_TALK_ACL_TOOL,
        SET_SECTION_FOLDER_TOOL,
        LIST_SECTIONS_TOOL,
    }
    assert _ctx("support", caller_id="support").tool_objects() == []
    assert _ctx("engineer", caller_id="eng").tool_objects() == []
    assert _ctx("chief_of_staff").tool_objects()


def test_cli_cos_does_not_get_tools():
    ctx = _ctx(caller_kind="cli")
    assert ctx.tool_objects() == []
    denied = ctx.create_section("Review")
    assert denied["ok"] is False
    assert denied["error"] == ERROR_CALLER_KIND


def test_engineer_cannot_create_section():
    denied = _ctx("engineer", caller_id="eng").create_section("Review")
    assert denied["ok"] is False
    assert denied["error"] == ERROR_ROLE


def test_create_rename_archive_and_move():
    ctx = _ctx()
    created = ctx.create_section("Review", agent_ids="skeptic_a")
    assert created["ok"] is True
    section_id = created["section"]["id"]
    assert section_id.startswith("sec_")
    assert created["section"]["members"] == ["skeptic_a"]
    assert section_id_for_agent("skeptic_a", ctx.payload()) == section_id

    renamed = ctx.rename_section(section_id, "Locked review")
    assert renamed["ok"] is True
    assert renamed["section"]["name"] == "Locked review"

    moved = ctx.move_agent_to_section("skeptic_b", section_id)
    assert moved["ok"] is True
    listed = ctx.list_sections()
    assert listed["ok"] is True
    assert set(listed["sections"][0]["members"]) == {"skeptic_a", "skeptic_b"}

    unassigned = ctx.move_agent_to_section("skeptic_a", UNASSIGNED_SECTION_ID)
    assert unassigned["ok"] is True
    assert section_id_for_agent("skeptic_a", ctx.payload()) == UNASSIGNED_SECTION_ID

    archived = ctx.archive_section(section_id)
    assert archived["ok"] is True
    assert archived["section"]["archived"] is True
    assert section_id_for_agent("skeptic_b", ctx.payload()) == UNASSIGNED_SECTION_ID
    assert ctx.list_sections()["sections"] == []


def test_unknown_ids_are_honest_failures():
    ctx = _ctx()
    created = ctx.create_section("Review")
    section_id = created["section"]["id"]
    missing_agent = ctx.move_agent_to_section("no_such_bot", section_id)
    assert missing_agent["ok"] is False
    assert missing_agent["error"] == ERROR_UNKNOWN_ID
    missing_section = ctx.move_agent_to_section("pat", "sec_missing")
    assert missing_section["ok"] is False
    assert missing_section["error"] == ERROR_UNKNOWN_SECTION
    assert ctx.archive_section(UNASSIGNED_SECTION_ID)["error"] == ERROR_PROTECTED
    assert ctx.archive_section("sec_missing")["error"] == ERROR_UNKNOWN_SECTION
    assert ctx.archive_section(section_id)["ok"] is True
    assert ctx.archive_section(section_id)["error"] == ERROR_ALREADY_ARCHIVED


def test_nl_locked_review_section_writes_section_and_acl():
    ctx = _ctx()
    result = ctx.create_section(
        "locked review",
        agent_ids="skeptic_a,skeptic_b",
        internal_only=True,
    )
    assert result["ok"] is True
    section_id = result["section"]["id"]
    assert set(result["section"]["members"]) == {"skeptic_a", "skeptic_b"}
    assert result["section"]["internal_only"] is True
    assert result["acl"]
    for aid in ("skeptic_a", "skeptic_b"):
        resolved = resolve_acl_policy(aid, "skeptic")
        assert resolved.source == "agent"
        assert resolved.policy.mode == "whitelist"
        assert resolved.policy.entries == (AclEntry(kind="section", id=section_id),)


def test_set_talk_acl_xor_and_unknown_entry():
    ctx = _ctx()
    created = ctx.create_section("Review", agent_ids="skeptic_a")
    section_id = created["section"]["id"]
    both = ctx.set_talk_acl("pat", allow="skeptic_a", deny="eng")
    assert both["error"] == ERROR_XOR
    empty = ctx.set_talk_acl("pat")
    assert empty["error"] == ERROR_XOR
    unknown = ctx.set_talk_acl("pat", allow="ghost_bot")
    assert unknown["error"] == ERROR_UNKNOWN_ID
    ok = ctx.set_talk_acl("pat", allow=section_id)
    assert ok["ok"] is True
    assert ok["mode"] == "whitelist"
    assert ok["entries"] == [{"kind": "section", "id": section_id}]
    deny = ctx.set_talk_acl("pat", deny="eng")
    assert deny["ok"] is True
    assert deny["mode"] == "blacklist"
    team = ctx.set_talk_acl("pat", allow="team")
    assert team["ok"] is True
    assert team["entries"] == [{"kind": "team", "id": "office"}]


def test_section_acl_entry_filters_mailbox_peers():
    ctx = _ctx()
    created = ctx.create_section("Review", agent_ids="skeptic_a,skeptic_b")
    section_id = created["section"]["id"]
    catalog = {
        "skeptic_a": Peer(id="skeptic_a", kind="api", role="skeptic", sections={section_id}),
        "skeptic_b": Peer(id="skeptic_b", kind="api", role="skeptic", sections={section_id}),
        "pat": Peer(id="pat", kind="api", role="default"),
    }
    policy = AclPolicy(
        mode="whitelist",
        entries=(AclEntry(kind="section", id=section_id),),
    )
    visible = apply_acl({"skeptic_a", "skeptic_b", "pat"}, catalog, policy)
    assert visible == {"skeptic_a", "skeptic_b"}

    mailbox = MailboxContext(
        caller_id="skeptic_a",
        caller_role="skeptic",
        rosters=OFFICE,
        extra_peers=(
            Peer(id="skeptic_a", kind="api", role="skeptic", sections={section_id}),
            Peer(id="skeptic_b", kind="api", role="skeptic", sections={section_id}),
            Peer(id="pat", kind="api", role="default"),
        ),
        acl=policy,
    )
    ids = {row["id"] for row in mailbox.list_peers()["agents"]}
    assert ids == {"skeptic_b"}


def test_chief_of_staff_role_attaches_tools_when_wired():
    role = ChiefOfStaffRole()
    assert role.as_tool(RoleContext()) is None

    class Dummy:
        tools = []

    ctx = _ctx()
    attached = role.as_tool(RoleContext(agent=Dummy(), params={"topology": ctx}))
    assert CREATE_SECTION_TOOL in attached
    assert SET_TALK_ACL_TOOL in attached

    support = Dummy()
    support.tools = []
    assert attach_to_agent(support, _ctx("support", caller_id="support")) == []
    assert support.tools == []


def test_section_change_emits_one_activity_event(tmp_path, monkeypatch):
    """#1314: a topology mutation records one ActivityEvent for the caller."""
    import json

    from swarm.core import activity_log as al

    log_path = tmp_path / "activity_log.jsonl"
    monkeypatch.setenv(al.ENV_LOG_PATH, str(log_path))
    ctx = _ctx(user_key="user:ada")
    created = ctx.create_section("Review")
    assert created["ok"] is True
    rows = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert len(rows) == 1
    assert rows[0]["action"] == "topology.changed"
    assert rows[0]["actor_id"] == "user:ada"
    assert "Review" in rows[0]["detail"]["message"] or rows[0]["detail"]["message"]


@pytest.mark.django_db
def test_set_and_clear_section_folder_round_trips_through_the_inheritance_lookup(tmp_path):
    from swarm.core.agent_folder import lookup_agent_folder

    # Persisted store: the lookup reads the same file a real CoS session writes.
    ctx = _ctx(
        stores=TopologyStores(
            sections=SectionStore(persist=True),
            rosters=OFFICE,
            known_ids=frozenset({"cos", "pat"}),
        )
    )
    section_id = ctx.create_section("Work", agent_ids="pat")["section"]["id"]
    assert "folder" not in ctx.list_sections()["sections"][0]

    done = ctx.set_section_folder(section_id, "  /work/tree  ")
    assert done["ok"] is True
    assert done["section"]["folder"] == "/work/tree"
    assert lookup_agent_folder("pat") == "/work/tree"

    cleared = ctx.set_section_folder(section_id, "")
    assert cleared["ok"] is True
    assert "folder" not in cleared["section"]
    assert lookup_agent_folder("pat") == ""


def test_set_section_folder_missing_on_the_write_is_not_a_success():
    """require_section and the write are two reads. A vanished row is an error."""
    ctx = _ctx()
    section_id = ctx.create_section("Work")["section"]["id"]
    real = ctx.payload
    calls = {"n": 0}

    def vanish_after_the_existence_check():
        calls["n"] += 1
        data = real()
        if calls["n"] == 1:
            return data
        return {**data, "sections": []}

    ctx.payload = vanish_after_the_existence_check
    result = ctx.set_section_folder(section_id, "/work/tree")
    assert result["error"] == ERROR_UNKNOWN_SECTION
    assert result.get("ok") is not True
    # The second read is not a snapshot to persist. Saving it would drop Work.
    assert [row.get("name") for row in ctx.stores.sections.payload.get("sections") or []] == ["Work"]


def _vanish_after_existence_check(ctx):
    real = ctx.payload
    calls = {"n": 0}

    def vanish():
        calls["n"] += 1
        data = real()
        if calls["n"] == 1:
            return data
        return {**data, "sections": []}

    ctx.payload = vanish


def test_rename_section_missing_on_the_write_is_not_a_success():
    """The same two-read gap as set_section_folder. A vanished row is an error."""
    ctx = _ctx()
    section_id = ctx.create_section("Work")["section"]["id"]
    _vanish_after_existence_check(ctx)
    result = ctx.rename_section(section_id, "Later")
    assert result["error"] == ERROR_UNKNOWN_SECTION
    assert result.get("ok") is not True
    assert [row.get("name") for row in ctx.stores.sections.payload.get("sections") or []] == ["Work"]


def test_archive_section_missing_on_the_write_is_not_a_success():
    ctx = _ctx()
    section_id = ctx.create_section("Work")["section"]["id"]
    _vanish_after_existence_check(ctx)
    result = ctx.archive_section(section_id)
    assert result["error"] == ERROR_UNKNOWN_SECTION
    assert result.get("ok") is not True
    stored = ctx.stores.sections.payload.get("sections") or []
    assert [row.get("name") for row in stored] == ["Work"]
    assert stored[0].get("archived") is not True


def _archive_on_the_write(ctx, section_id: str, *, write_call: int):
    real = ctx.payload
    calls = {"n": 0}

    def archive():
        calls["n"] += 1
        data = real()
        if calls["n"] < write_call:
            return data
        sections = []
        for row in data.get("sections") or []:
            if row.get("id") == section_id:
                sections.append({**row, "archived": True})
            else:
                sections.append(row)
        return {**data, "sections": sections}

    ctx.payload = archive
    return calls


def test_rename_section_archived_on_the_write_is_not_a_success():
    """The existence check is one read. An archived write-read must not be saved."""
    ctx = _ctx()
    section_id = ctx.create_section("Work")["section"]["id"]
    calls = _archive_on_the_write(ctx, section_id, write_call=2)
    result = ctx.rename_section(section_id, "Later")
    assert result["error"] == ERROR_ALREADY_ARCHIVED
    assert result.get("ok") is not True
    stored = ctx.stores.sections.payload.get("sections") or []
    assert [(row.get("name"), row.get("archived")) for row in stored] == [
        ("Work", False)
    ]
    assert calls["n"] == 2


def test_set_section_folder_archived_on_the_write_is_not_a_success():
    ctx = _ctx()
    section_id = ctx.create_section("Work")["section"]["id"]
    calls = _archive_on_the_write(ctx, section_id, write_call=2)
    result = ctx.set_section_folder(section_id, "/work/tree")
    assert result["error"] == ERROR_ALREADY_ARCHIVED
    assert result.get("ok") is not True
    stored = ctx.stores.sections.payload.get("sections") or []
    assert [
        (row.get("name"), row.get("archived"), row.get("folder")) for row in stored
    ] == [("Work", False, None)]
    assert calls["n"] == 2


def test_move_agent_missing_on_the_write_is_not_a_success():
    """require_agent and require_section each read once. The write is the third."""
    ctx = _ctx()
    section_id = ctx.create_section("Work", agent_ids="pat")["section"]["id"]
    real = ctx.payload
    calls = {"n": 0}

    def vanish_on_the_write():
        calls["n"] += 1
        data = real()
        if calls["n"] < 3:
            return data
        return {**data, "sections": []}

    ctx.payload = vanish_on_the_write
    result = ctx.move_agent_to_section("pat", section_id)
    assert result["error"] == ERROR_UNKNOWN_SECTION
    assert result.get("ok") is not True
    stored = ctx.stores.sections.payload
    assert [row.get("name") for row in stored.get("sections") or []] == ["Work"]
    assert (stored.get("membership") or {}).get("pat") == section_id
    assert calls["n"] == 3


def test_move_agent_archived_on_the_write_is_not_a_success():
    ctx = _ctx()
    section_id = ctx.create_section("Work", agent_ids="pat")["section"]["id"]
    calls = _archive_on_the_write(ctx, section_id, write_call=3)
    result = ctx.move_agent_to_section("pat", section_id)
    assert result["error"] == ERROR_ALREADY_ARCHIVED
    assert result.get("ok") is not True
    stored = ctx.stores.sections.payload
    assert [row.get("archived") for row in stored.get("sections") or []] == [False]
    assert (stored.get("membership") or {}).get("pat") == section_id
    assert calls["n"] == 3


def test_section_folder_refusals_are_honest():
    ctx = _ctx()
    section_id = ctx.create_section("Work")["section"]["id"]
    assert ctx.set_section_folder(section_id, "/bad/*/path")["error"] == ERROR_BAD_FOLDER
    assert ctx.set_section_folder("sec_missing", "/x")["error"] == ERROR_UNKNOWN_SECTION
    assert ctx.set_section_folder("unassigned", "/x")["error"] == ERROR_PROTECTED
    assert _ctx("engineer", caller_id="eng").set_section_folder(section_id, "/x")["error"] == ERROR_ROLE

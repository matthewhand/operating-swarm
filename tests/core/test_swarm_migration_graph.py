"""Swarm's migration graph has one leaf.

Three empty 0021 merges (#1448, #1492, #1518) all join the same 0020
Company and chat-extra parents. ``0022_chatmessage_timestamp_explicit``
depends on every one of them. The activity row, chat trash, and the two
empty 0022 merges join at ``0024_merge_activity_and_chat_leaves``.

``0021_merge_0020_chatmessage_and_0020_company`` (#1600) repeats that
0020 pair and has no child of its own. ``0023_sharedlibraryitem``
(#1570) branches off the timestamp node. ``0025_merge_0020_join_with_activity_leaf``
joins those leaves. A new migration has to depend on 0025, or
``migrate`` refuses to run.

``0026_chatconversation_purged_at`` (#1721) is that new migration: the
hard-delete tombstone that stops the one-way JSON import from resurrecting a
permanently deleted conversation. It depends on 0025, so the graph still has
exactly one leaf and an install that already applied 0025 migrates forward
without a merge node.

``0027_chatmessage_produced_by`` (#1980) is the next: the producer of an
assistant row's text. Same rule -- it hangs off 0026 rather than branching, so
the graph keeps one leaf and an install that already applied 0026 migrates
forward without a merge node.

``0028_chatmessage_speaker_agent_id`` (#1983) follows it: the seat the operator is
addressed by, which a handoff moves. Same rule again -- it hangs off 0027, so the
graph still has exactly one leaf.

``0029_chat_job`` (#2080) follows it: ``ChatJob``, the server-owned receipt for a
durable background chat job. It hangs off 0028. It is no longer the leaf.

``0030_chat_room_core`` follows that: dormant ``ChatRoom``,
``ChatRoomParticipant`` and ``ChatRoomEvent`` storage. Same rule -- it hangs
off 0029, so the graph still has exactly one leaf. The three models are not a
seat kind and not a grouping; the migration creates tables and does not run
data.

``0031_music_jobs_2474``, ``0032_agent_memory`` and ``0033_local_memory``
extend that same chain. The next migration, ``0034_background_tool_receipts``, extends
0033 and adds the swappable user dependency for receipt ownership. The gate
pins that exact tip and its parents as well as checking for a single leaf.

So 0030 is legitimate and stays. Three things establish that, and all three are
asserted below rather than argued here:

* it is not redundant with its parent -- it creates three models that ``0029``
  knows nothing about, and ``manage.py makemigrations --check`` reports no
  changes, so the migration and the models agree exactly. Squashing it into
  0029 would rewrite a migration installs may already have applied.
* it hangs off the previous leaf, so it contributes no second leaf;
* its one foreign dependency is the swappable user model (the room owner and
  the operator membership), which is another app's node and cannot make a
  second *swarm* leaf.

``parents_of`` reports ``parent.key[1]`` and nothing else, so it cannot tell
``auth.0001_initial`` from a stray ``swarm.0001_initial`` -- hence the explicit
``node_map`` lookup below. 0029 was the first node in this chain whose parent
set was not a bare ``{previous leaf}``. 0030 has the same shape.
"""

import pytest
from django.db.migrations.loader import MigrationLoader
from django.db.migrations.migration import Migration

_COMPANY = "0020_company"
_CHAT_EXTRA = "0020_chatmessage_extra_chatconversation_ui_events"
_MERGES = (
    "0021_merge_company_and_chat_extra",
    "0021_merge_company_and_chat_restore",
    "0021_merge_company_ui_events",
)
_ORPHAN_0021 = "0021_merge_0020_chatmessage_and_0020_company"
_TIMESTAMP = "0022_chatmessage_timestamp_explicit"
_DUPLICATE_THREE = "0022_merge_duplicate_company_chat_leaves"
_DUPLICATE_TWO = "0022_merge_duplicate_company_leaves"
_ACTIVITY = "0023_activityeventrow"
_TRASH = "0023_chatconversation_trashed_at"
_LIBRARY = "0023_sharedlibraryitem"
_ACTIVITY_LEAF = "0024_merge_activity_and_chat_leaves"
_HEADS = (_DUPLICATE_THREE, _DUPLICATE_TWO, _ACTIVITY, _TRASH)
_JOIN_LEAF = "0025_merge_0020_join_with_activity_leaf"
# #1721: the hard-delete tombstone. Depends on the 0025 join, so the graph keeps
# exactly one leaf and an install that already applied 0025 migrates forward.
_PURGED = "0026_chatconversation_purged_at"
# #1980: the producer of an assistant row's text. Depends on 0026 so the graph
# keeps exactly one leaf -- a new migration has to hang off the previous leaf or
# `migrate` refuses to run.
_PRODUCER = "0027_chatmessage_produced_by"
# #1983: the presenter of an assistant row -- the seat the operator is addressed
# by. Depends on 0027 so the graph keeps exactly one leaf.
_SPEAKER = "0028_chatmessage_speaker_agent_id"
# #2080: ChatJob, the server-owned receipt for a durable background chat job.
# Depends on 0028. 0030 hangs off this node; it is not the leaf anymore.
_JOB = "0029_chat_job"
# Dormant room, membership and event tables. Depends on 0029, so the leaf
# moves here rather than branching. The invariant is still one leaf.
_ROOM = "0030_chat_room_core"
_MUSIC = "0031_music_jobs_2474"
_MEMORY = "0032_agent_memory"
_LOCAL_MEMORY = "0033_local_memory"
_TOOL_RECEIPTS = "0034_background_tool_receipts"
_IDEAS = "0035_idea_goals"
_OUTBOX = "0036_background_tool_outbox"
_REMOTE_PREF = "0037_remote_bot_preferences"
_WAKE = "0038_direct_socket_wake"
_ROLE_PIPELINE = "0039_conversation_role_pipeline"
_LEAF = "0040_remembered_owner_browser"
# The only app that is allowed to appear in a swarm node's parent set, for the
# swappable user model. A second swarm leaf would have to come from a swarm
# parent, and this test's whole subject is that it does not.
_USER_MODEL_APP = "auth"


def test_swarm_migration_graph_has_one_leaf():
    loader = MigrationLoader(None, ignore_no_migrations=True)
    assert loader.detect_conflicts() == {}
    leaves = sorted(name for app, name in loader.graph.leaf_nodes() if app == "swarm")
    assert leaves == [_LEAF]

    names = {
        node[1]
        for node in loader.graph.forwards_plan(("swarm", _LEAF))
        if node[0] == "swarm"
    }
    assert {
        _COMPANY,
        _CHAT_EXTRA,
        _TIMESTAMP,
        _ORPHAN_0021,
        _LIBRARY,
        _ACTIVITY_LEAF,
        _JOIN_LEAF,
        _PURGED,
        _PRODUCER,
        _SPEAKER,
        _JOB,
        _ROOM,
        _MUSIC,
        _MEMORY,
        _LOCAL_MEMORY,
        _TOOL_RECEIPTS,
        _IDEAS,
        _OUTBOX,
        _REMOTE_PREF,
        _WAKE,
        _ROLE_PIPELINE,
        *_MERGES,
        *_HEADS,
    } <= names
    assert "0024_merge_swarm_heads" not in names

    def parents_of(name):
        return {
            parent.key[1] for parent in loader.graph.node_map[("swarm", name)].parents
        }

    assert parents_of(_TIMESTAMP) == set(_MERGES)
    assert parents_of(_ORPHAN_0021) == {_COMPANY, _CHAT_EXTRA}
    assert parents_of(_ACTIVITY_LEAF) == set(_HEADS)
    assert parents_of(_JOIN_LEAF) == {_ORPHAN_0021, _LIBRARY, _ACTIVITY_LEAF}
    # A new migration has to hang off the previous leaf, or ``migrate`` refuses.
    assert parents_of(_PURGED) == {_JOIN_LEAF}
    assert parents_of(_PRODUCER) == {_PURGED}
    assert parents_of(_SPEAKER) == {_PRODUCER}
    # 0029 is the first node in this chain with a parent outside `swarm`: the
    # ``ChatJob.owner`` FK brings ``swappable_dependency(AUTH_USER_MODEL)``,
    # which is the same cross-app edge 0010/0012/0015/0020 already carry.
    assert parents_of(_JOB) == {_SPEAKER, "0001_initial"}

    # `parents_of` above throws the app label away, so it cannot tell
    # `auth.0001_initial` from a stray `swarm.0001_initial`. This one checks the
    # labels, because "the leaf still has exactly one swarm parent" IS the
    # invariant -- a second swarm parent here is the multiple-leaf graph this
    # file exists to prevent, and it would be invisible to the assertions above.
    job_parents = {
        parent.key for parent in loader.graph.node_map[("swarm", _JOB)].parents
    }
    assert job_parents == {("swarm", _SPEAKER), (_USER_MODEL_APP, "0001_initial")}, (
        job_parents
    )
    assert [app for app, _ in job_parents if app == "swarm"] == ["swarm"]

    # 0030's owner and operator foreign keys are the same swappable user node.
    # The parents are the previous leaf plus that one auth node.
    assert parents_of(_ROOM) == {_JOB, "0001_initial"}
    room_parents = {
        parent.key for parent in loader.graph.node_map[("swarm", _ROOM)].parents
    }
    assert room_parents == {("swarm", _JOB), (_USER_MODEL_APP, "0001_initial")}, (
        room_parents
    )
    assert [app for app, _ in room_parents if app == "swarm"] == ["swarm"]

    # 0029's only child is the room migration. A second child is the branch
    # this file exists to prevent.
    assert {child.key for child in loader.graph.node_map[("swarm", _JOB)].children} == {
        ("swarm", _ROOM)
    }
    # Every new migration extends the chain without branching or skipping a node.
    for parent, child in ((_ROOM, _MUSIC), (_MUSIC, _MEMORY), (_MEMORY, _LOCAL_MEMORY)):
        assert {
            node.key for node in loader.graph.node_map[("swarm", child)].parents
        } == {("swarm", parent)}, f"unexpected parents for {child}"
        assert {
            node.key for node in loader.graph.node_map[("swarm", parent)].children
        } == {("swarm", child)}, f"unexpected children for {parent}"
    assert {node.key for node in loader.graph.node_map[("swarm", _TOOL_RECEIPTS)].parents} == {
        ("swarm", _LOCAL_MEMORY),
        (_USER_MODEL_APP, "0001_initial"),
    }
    assert {node.key for node in loader.graph.node_map[("swarm", _LOCAL_MEMORY)].children} == {
        ("swarm", _TOOL_RECEIPTS),
    }
    for parent, child in ((_TOOL_RECEIPTS, _IDEAS), (_IDEAS, _OUTBOX)):
        assert {
            node.key for node in loader.graph.node_map[("swarm", child)].parents
        } == {("swarm", parent)}, f"unexpected parents for {child}"
        assert {
            node.key for node in loader.graph.node_map[("swarm", parent)].children
        } == {("swarm", child)}, f"unexpected children for {parent}"
    assert {node.key for node in loader.graph.node_map[("swarm", _REMOTE_PREF)].parents} == {
        ("swarm", _OUTBOX),
        (_USER_MODEL_APP, "0001_initial"),
    }
    for parent, child in (
        (_OUTBOX, _REMOTE_PREF),
        (_REMOTE_PREF, _WAKE),
        (_WAKE, _ROLE_PIPELINE),
        (_ROLE_PIPELINE, _LEAF),
    ):
        assert {node.key for node in loader.graph.node_map[("swarm", parent)].children} == {
            ("swarm", child),
        }
        expected_parents = {("swarm", parent)}
        if child in {_REMOTE_PREF, _LEAF}:
            expected_parents.add((_USER_MODEL_APP, "0001_initial"))
        assert {
            node.key for node in loader.graph.node_map[("swarm", child)].parents
        } == expected_parents, f"unexpected parents for {child}"
    # The current leaf has no children. Historical predecessors must not be
    # asserted childless after legitimate migrations extend the chain.
    assert not loader.graph.node_map[("swarm", _LEAF)].children


@pytest.mark.parametrize(
    "parent",
    [None, _ROOM, _LEAF],
    ids=["disconnected-leaf", "second-leaf", "unexpected-tip"],
)
def test_migration_graph_gate_rejects_unexpected_successor(monkeypatch, parent):
    """A new branch or an unreviewed tip must make the real gate fail."""
    loader = MigrationLoader(None, ignore_no_migrations=True)
    key = ("swarm", "9999_unexpected_successor")
    loader.graph.add_node(key, Migration(key[1], key[0]))
    if parent is not None:
        loader.graph.add_dependency("graph gate regression", key, ("swarm", parent))
    monkeypatch.setitem(
        test_swarm_migration_graph_has_one_leaf.__globals__,
        "MigrationLoader",
        lambda *_args, **_kwargs: loader,
    )
    with pytest.raises(AssertionError):
        test_swarm_migration_graph_has_one_leaf()


@pytest.mark.parametrize(
    ("parent", "child", "expected_failure"),
    [
        (
            (_USER_MODEL_APP, "0001_initial"),
            ("swarm", _MUSIC),
            f"unexpected parents for {_MUSIC}",
        ),
        (
            ("swarm", _ROOM),
            ("swarm", _MEMORY),
            f"unexpected children for {_ROOM}",
        ),
    ],
    ids=["extra-parent", "extra-child"],
)
def test_migration_graph_gate_rejects_extra_edge(
    monkeypatch, parent, child, expected_failure
):
    """Exact edges must reject shortcuts even when leaf and ancestry stay valid."""
    loader = MigrationLoader(None, ignore_no_migrations=True)
    ancestors = set(loader.graph.forwards_plan(("swarm", _LEAF)))
    loader.graph.add_dependency("graph edge regression", child, parent)
    assert loader.detect_conflicts() == {}
    assert loader.graph.leaf_nodes("swarm") == [("swarm", _LEAF)]
    assert set(loader.graph.forwards_plan(("swarm", _LEAF))) == ancestors
    monkeypatch.setitem(
        test_swarm_migration_graph_has_one_leaf.__globals__,
        "MigrationLoader",
        lambda *_args, **_kwargs: loader,
    )
    with pytest.raises(AssertionError, match=expected_failure):
        test_swarm_migration_graph_has_one_leaf()

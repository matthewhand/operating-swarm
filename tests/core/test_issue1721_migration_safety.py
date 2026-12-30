"""Migration safety for ``0026_chatconversation_purged_at`` (#1721).

An existing install must not lose data on upgrade. The migration is a bare
``AddField`` of a nullable column with no default, no data migration and no
``RunPython``, so the property to prove is the one that is not obvious from
reading it: the upgrade path really does run against a database that predates
the field, keeps every row, and leaves the new column ``NULL`` everywhere —
which is exactly "never purged", i.e. the pre-migration behaviour.

This uses ``MigrationExecutor`` against the test database, so the sequence is
the real one: forward to 0026, back to 0025, forward to 0026 again, with rows
written in between at the *pre*-field schema.
"""

from __future__ import annotations

import pytest
from django.db import connection
from django.db.migrations.executor import MigrationExecutor

APP = "swarm"
BEFORE = "0025_merge_0020_join_with_activity_leaf"
AFTER = "0026_chatconversation_purged_at"
TABLE = "swarm_chatconversation"
MESSAGES = "swarm_chatmessage"
# #1980: the producer of an assistant row's text. Same bare-AddField shape
# as 0026, with a sharper obligation: nothing may be back-filled.
_PRODUCER_BEFORE = "0026_chatconversation_purged_at"
_PRODUCER_AFTER = "0027_chatmessage_produced_by"


def _columns(table: str) -> set[str]:
    with connection.cursor() as cur:
        return {c.name for c in connection.introspection.get_table_description(cur, table)}


def _migrate(target: str) -> None:
    executor = MigrationExecutor(connection)
    executor.loader.build_graph()
    executor.migrate([(APP, target)])
    executor.loader.build_graph()


def _leaf() -> str:
    """The newest migration, discovered rather than hard-coded.

    These tests move the *shared test database* between schemas, so they have to
    hand it back on the newest one. Naming the restore target by hand worked
    while 0026 was the leaf and silently stopped working the moment 0027 landed:
    the database stayed on the 0026 schema and every later
    ``ChatMessage.objects.create`` failed with "no such column". Reading the leaf
    off the loader is the only version of this that survives the next migration.
    """
    executor = MigrationExecutor(connection)
    executor.loader.build_graph()
    leaves = sorted(name for app, name in executor.loader.graph.leaf_nodes() if app == APP)
    assert len(leaves) == 1, f"expected exactly one migration leaf, got {leaves}"
    return leaves[0]


@pytest.mark.django_db(transaction=True)
def test_upgrade_adds_the_column_without_touching_existing_rows():
    _migrate(BEFORE)
    assert "purged_at" not in _columns(TABLE), "the fixture is not at the pre-field schema"

    # Write content at the pre-field schema, the way an install that has not
    # upgraded yet holds it.
    from django.utils import timezone

    now = timezone.now()
    with connection.cursor() as cur:
        cur.execute(
            f"INSERT INTO {TABLE}"
            " (conversation_id, created_at, updated_at, student_id, agent_id,"
            "  title, snippet, labels, cli_session_id, context_meta, ui_events, trashed_at)"
            " VALUES (%s, %s, %s, NULL, %s, %s, %s, %s, %s, %s, %s, %s)",
            [
                "conv-mig-1", now, now, "codey", "Before upgrade",
                "a snippet", "[]", "", "{}", "[]", None,
            ],
        )
        cur.execute(
            f"SELECT conversation_id FROM {TABLE} WHERE conversation_id = %s", ["conv-mig-1"]
        )
        cid = cur.fetchone()[0]
        for sender, content in [("user", "question"), ("assistant", "answer")]:
            cur.execute(
                f"INSERT INTO {MESSAGES}"
                " (conversation_id, sender, content, timestamp, tool_call_id, extra)"
                " VALUES (%s, %s, %s, %s, %s, %s)",
                [cid, sender, content, now, None, "{}"],
            )

    # The upgrade.
    _migrate(AFTER)
    assert "purged_at" in _columns(TABLE)

    from swarm.models import ChatConversation

    # Raw SQL, not the ORM. The database is deliberately parked on the 0026
    # schema here, and ``ChatMessage`` the *model* has since gained a column
    # 0027 adds -- so every ORM query over that table asks for a column this
    # schema does not have. Reading through the ORM would also have been the
    # weaker claim: it proves the model can see the rows, not that the rows are
    # in the database at this schema.
    with connection.cursor() as cur:
        cur.execute(
            f"SELECT content FROM {MESSAGES} WHERE conversation_id = %s"
            " ORDER BY timestamp, id",
            ["conv-mig-1"],
        )
        assert [r[0] for r in cur.fetchall()] == ["question", "answer"], (
            "the upgrade lost a message"
        )

    row = ChatConversation.objects.get(conversation_id="conv-mig-1")
    assert row.title == "Before upgrade"
    assert row.snippet == "a snippet"
    assert row.agent_id == "codey"
    # NULL means "never purged", i.e. exactly the pre-migration behaviour.
    assert row.purged_at is None
    assert ChatConversation.objects.filter(purged_at__isnull=False).count() == 0

    # The new column is writable, which is the only thing empty_trash needs.
    row.purged_at = now
    row.save(update_fields=["purged_at"])
    row.refresh_from_db()
    assert row.purged_at is not None

    # Hand the shared test database back on the leaf. This test moved it forward
    # to 0026, which stopped being the leaf when 0027 landed -- and a run left on
    # the 0026 schema has no ``produced_by``, so every later
    # ``ChatMessage.objects.create`` fails with "no such column".
    _migrate(_leaf())
    assert ChatConversation.objects.filter(conversation_id="conv-mig-1").exists()


@pytest.mark.django_db(transaction=True)
def test_the_upgrade_is_reversible_without_data_loss():
    """An operator who rolls the code back gets the old schema and its rows."""
    _migrate(AFTER)
    from django.utils import timezone

    from swarm.models import ChatConversation

    ChatConversation.objects.create(
        conversation_id="conv-mig-2", agent_id="codey", title="At 0026"
    )
    _migrate(BEFORE)
    assert "purged_at" not in _columns(TABLE)
    with connection.cursor() as cur:
        cur.execute(f"SELECT title FROM {TABLE} WHERE conversation_id = %s", ["conv-mig-2"])
        assert cur.fetchone()[0] == "At 0026"
    # Leave the test database at the leaf for whatever runs next.
    _migrate(_leaf())
    assert ChatConversation.objects.filter(conversation_id="conv-mig-2").exists()


@pytest.mark.django_db(transaction=True)
def test_the_producer_column_upgrades_without_claiming_a_producer_for_old_rows():
    """0027 must add the column and back-fill nothing.

    ``produced_by`` answers "which seat's turn wrote this row's text", and
    ``""`` means *unresolved*. Filling it from ``ChatConversation.agent_id`` on
    upgrade would have been one line, and would have been a lie: those rows were
    written before anything recorded attribution, and for a seat graph the seat
    that opened the thread is not the seat that answered. A back-filled producer
    is indistinguishable from a resolved one, so every such row would render as a
    confident attribution the runtime never made.
    """
    _migrate(_PRODUCER_BEFORE)
    assert "produced_by" not in _columns(MESSAGES), "the fixture is not at the pre-column schema"

    from django.utils import timezone

    now = timezone.now()
    with connection.cursor() as cur:
        cur.execute(
            f"INSERT INTO {TABLE}"
            " (conversation_id, created_at, updated_at, agent_id, title, snippet,"
            "  labels, cli_session_id, context_meta, ui_events, purged_at)"
            " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
            ["conv-producer", now, now, "sdlc_handoff", "Graph", "s", "[]", "", "{}", "[]", None],
        )
        cur.execute(
            f"INSERT INTO {MESSAGES}"
            " (conversation_id, sender, content, timestamp, tool_call_id, extra)"
            " VALUES (%s, %s, %s, %s, %s, %s)",
            ["conv-producer", "assistant", "answered", now, None, "{}"],
        )

    _migrate(_PRODUCER_AFTER)
    assert "produced_by" in _columns(MESSAGES)

    # Raw SQL, for the same reason the 0026 test above does: the database is
    # parked on the 0027 schema, and ``ChatMessage`` the *model* already declares
    # the 0028 column, so an ORM query here asks for a column this schema does not
    # have. What this read actually proves is that the row is in the database at
    # the pre-0028 schema -- which is the claim that matters.
    with connection.cursor() as cur:
        cur.execute(
            f"SELECT content, produced_by FROM {MESSAGES} WHERE conversation_id = %s",
            ["conv-producer"],
        )
        content, produced_by = cur.fetchone()
    assert content == "answered", "the upgrade lost the row"
    assert produced_by == "", (
        "the upgrade invented a producer for a row written before attribution "
        "existed; an unresolved row must stay unresolved rather than be back-filled "
        "from the seat that owns the thread"
    )

    _migrate(_leaf())

    from swarm.models import ChatConversation, ChatMessage

    row = ChatMessage.objects.get(conversation__conversation_id="conv-producer")
    assert row.produced_by == "", "the row's producer changed after the upgrade"
    assert row.speaker_agent_id == "", (
        "a column that did not exist at write time somehow carries a speaker"
    )
    # The conversation's own seat is what a reader would have guessed, and what
    # was deliberately *not* written.
    assert (
        ChatConversation.objects.get(conversation_id="conv-producer").agent_id
        == "sdlc_handoff"
    )

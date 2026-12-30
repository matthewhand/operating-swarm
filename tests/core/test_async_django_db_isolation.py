"""The mechanism, isolated: a plain async ``django_db`` marker commits for real.

An earlier lane measured this and reported it. This file exists so the claim is
*in the tree* rather than in a message, and so the conversion elsewhere in this
change has a control to be read against.

**Why a plain marker leaks.** pytest-django's non-transactional wrapper opens an
``atomic`` block on the connection and tears it down with a rollback. An
``async def`` test's writes do not land on that connection's transactional
state in a way the rollback covers, so they survive the test. The rows outlive
it and are visible to every later test in the session.

**Why that matters and not just "untidy".** `ActivityEventRow` is append-only and
the whole suite writes to it. A test elsewhere that queries it without a filter
then sees a count or a `get()` it did not expect, passes in isolation, and fails
only in a whole-tree run — which is how a test in one file becomes a flake in an
unrelated one and neither file explains the other.

**How each direction is asserted.** Not by reading a marker or a comment, and not
by checking that the tests pass -- a converted test is green either way, so
passing proves nothing. The assertable property is: *after the test runs, its rows
are not visible to a later query.* So the observation is a separate test that
runs afterwards, over the same table. The plain-marker half asserts the rows
**are** still there; that is what makes the transactional half's absence
meaningful. Drop either and the other says nothing.
"""

import uuid

import pytest


def _write(marker: str) -> None:
    """One append-only row, the shape an operator mutation would leave."""
    from swarm.models.activity import ActivityEventRow

    ActivityEventRow.objects.create(
        event_id=uuid.uuid4().hex,
        actor_type="system",
        actor_id="isolation-probe",
        action="isolation_probe",
        entity_type="test",
        entity_id=marker,
        detail={"marker": marker},
        created_at="2026-01-01T00:00:00+00:00",
    )


# --- the two halves, byte-identical apart from the marker ------------------
@pytest.mark.asyncio
@pytest.mark.django_db
async def test_a_plain_async_marker_writes_a_row():
    _write("leaky")


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_a_transactional_async_marker_writes_a_row():
    _write("contained")


# --- the observation, in tests that run afterwards ------------------------
@pytest.mark.django_db
def test_a_plain_async_marker_leaves_its_row_behind():
    from swarm.models.activity import ActivityEventRow

    assert ActivityEventRow.objects.filter(entity_id="leaky").count() == 1, (
        "the plain async django_db test did NOT leak. The mechanism this change "
        "is built on is not what is happening here, and converting markers would "
        "be changing nothing while looking like a fix."
    )


@pytest.mark.django_db
def test_a_transactional_async_marker_leaves_nothing_behind():
    from swarm.models.activity import ActivityEventRow

    assert ActivityEventRow.objects.filter(entity_id="contained").count() == 0, (
        "transaction=True did not contain the write either. It is a real commit "
        "followed by teardown, so it is the right fix for a test that needs its "
        "own writes visible -- but it is not a substitute for rollback, and "
        "treating it as one would leave the leak in place for every test that "
        "wants isolation."
    )


# --- the control for "it passes without the marker" -----------------------
@pytest.mark.asyncio
async def test_an_unmarked_test_is_refused_database_access():
    """Why removing a marker is evidence, and not merely an absent assertion.

    Classifying a test as "needs no database" rests on it passing with the
    marker gone. That is only sound if an unmarked test genuinely *cannot* touch
    the database -- otherwise "it passed" and "it never asked" are the same
    observation and the classification is unfounded. pytest-django refuses
    unmarked access with a ``RuntimeError``; this is that refusal, asserted.

    A write and a read are checked separately because they fail differently:
    the read is refused at cursor creation, the write after it has already
    resolved a row to insert.

    The transcript table is named explicitly rather than left to the pair above,
    because that is the table the marker-deletion argument is actually resting
    on. The tests that had their markers removed do not merely avoid *writing*;
    they never read a conversation either, and ``ChatConversation`` is the first
    thing ``fetch_conversation`` would touch on a cache miss. If the refusal
    held for ``User`` but not for the transcript read, "it passes without the
    marker" would be true for a test that was quietly reading rows.
    """
    from django.contrib.auth.models import User
    from swarm.models import ChatConversation

    with pytest.raises(RuntimeError, match="[Dd]atabase access not allowed"):
        User.objects.count()

    with pytest.raises(RuntimeError, match="[Dd]atabase access not allowed"):
        User.objects.create(username="blocker-probe")

    with pytest.raises(RuntimeError, match="[Dd]atabase access not allowed"):
        ChatConversation.objects.filter(conversation_id="blocker-probe").exists()


# --- the tier that is not about rows at all -------------------------------
@pytest.mark.asyncio
async def test_reaching_the_connection_is_database_access(django_db_blocker):
    """No row, no query, no ``.objects.`` -- and still refused.

    Seven async tests in this tree were classified "reaches no database" and had
    their marker deleted, because their own text contains no query. They were
    wrong. ``channels`` reaches the database *connection* on paths that touch no
    table:

    * ``channels.db.database_sync_to_async`` calls ``close_old_connections()`` in
      its thread handler, **before** the wrapped function runs -- so a cache hit
      on an in-memory dict never gets the chance to answer without the
      connection being opened. That is what
      ``test_fetch_from_memory_cache`` does, and it is a test whose entire
      subject is a cache hit.
    * ``channels.consumer.Consumer.dispatch`` awaits
      ``aclose_old_connections()`` on every message, so ``communicator
      .disconnect()`` reaches the connection even for a socket that was refused
      at the handshake. That is the other three.

    This asserts the refusal on the calling thread, which is deterministic.
    Asserting it through the channels wrappers is *not* deterministic in
    isolation -- ``close_if_unusable_or_obsolete()`` returns immediately when the
    thread holds no connection, and whether it holds one depends on what earlier
    tests in the session left behind. So the end-to-end shape is asserted by the
    gate instead: with the seven markers deleted, a whole-tree run failed all
    seven with "Database access not allowed" while a single-file run of each
    passed. That asymmetry is the lesson, and a unit test that could only
    reproduce it in one of those two circumstances would be the same disease
    wearing a test's clothes.
    """
    from django.db import close_old_connections, connections

    django_db_blocker.unblock()
    # One connection on this thread, so the housekeeping below has something to
    # inspect. Without it, `close_if_unusable_or_obsolete` short-circuits and the
    # assertion below would pass for the wrong reason.
    connections["default"].ensure_connection()
    django_db_blocker.restore()

    with pytest.raises(RuntimeError, match="[Dd]atabase access not allowed"):
        close_old_connections()
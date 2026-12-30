"""#1787 — ``chat_store.user_key_for`` must not raise on an ownerless caller.

``swarm.auth.StaticTokenAuthentication`` authenticates by returning
``(AnonymousUser(), provided_token)``, so ``request.user`` is an
``AnonymousUser`` whose ``pk`` is ``None``. ``user_key_for`` used to do
``f"u{int(pk)}"`` with no guard, so every caller that derived a chat-store
owner key from ``request.user`` raised
``TypeError: int() argument must be a string, a bytes-like object or a real
number, not 'NoneType'`` and the request answered 500.

The repository already has an established "no owner" key: ``cli_runs_api``,
``cli_sessions_api``, ``cli_session_hop_api``, ``remotes_api`` and
``session_policy`` all fall back to the literal ``"u0"`` when the caller has
no real pk. These tests pin that contract on the function itself, and pin
that the key it returns is *safe* rather than merely non-raising — a shared
bucket that two anonymous callers could read and write would be a worse bug
than the 500.
"""

from __future__ import annotations

import uuid

from django.contrib.auth.models import AnonymousUser

from swarm.core import chat_store

OWNERLESS = "u0"


def test_user_key_for_anonymous_user_returns_the_ownerless_key():
    assert chat_store.user_key_for(AnonymousUser()) == OWNERLESS


def test_user_key_for_none_returns_the_ownerless_key():
    assert chat_store.user_key_for(None) == OWNERLESS


def test_user_key_for_non_integer_pk_returns_the_ownerless_key():
    class Opaque:
        pk = "not-a-number"

    assert chat_store.user_key_for(Opaque()) == OWNERLESS


def test_user_key_for_unusable_pk_value_returns_the_ownerless_key():
    class Weird:
        pk = object()

    assert chat_store.user_key_for(Weird()) == OWNERLESS


def test_user_key_for_is_total_and_always_returns_a_safe_id():
    """The key is interpolated straight into a filesystem path.

    ``_safe_id`` is the gate every store entry point applies, so whatever this
    returns has to survive it for arbitrary garbage input.
    """

    class Weird:
        pk = object()

    for owner in (None, AnonymousUser(), object(), "", 0, [], Weird()):
        key = chat_store.user_key_for(owner)
        assert isinstance(key, str) and key, owner
        assert chat_store._safe_id(key) is not None, key


def test_user_key_for_still_uses_the_real_pk():
    class User:
        pk = 42

    assert chat_store.user_key_for(User()) == "u42"


def test_user_key_for_uses_a_numeric_string_pk():
    class User:
        pk = "7"

    assert chat_store.user_key_for(User()) == "u7"


def test_chat_persist_views_owner_key_helper_survives_anonymous(db):
    """The exact helper ``chat_thread`` evaluates on its first body line.

    ``chat_persist_views._user_key`` is a one-line pass-through to
    ``chat_store.user_key_for`` and it is called on ``request.user`` twice
    (``chat_thread`` GET/POST/PATCH hydrate and the CLI-thread edit tail). With
    a static-token request that value is an ``AnonymousUser``.
    """
    from swarm.views import chat_persist_views

    assert chat_persist_views._user_key(AnonymousUser()) == OWNERLESS
    assert chat_persist_views._user_key(None) == OWNERLESS


def test_attachment_path_survives_an_ownerless_caller(tmp_path):
    """A second real call site: attachment bytes are filed under the user key.

    ``chat_attachments.attachment_path`` is called on ``request.user`` by the
    write and read helpers. The path must stay inside the attachment root and
    must not be derived from a crashing key derivation.
    """
    from swarm.core import chat_attachments

    aid = str(uuid.uuid4())
    path = chat_attachments.attachment_path(AnonymousUser(), aid, base_dir=tmp_path)
    root = tmp_path.resolve()
    assert path.resolve().is_relative_to(root)
    assert path.parent.name == OWNERLESS
    assert path.name == aid


def test_ownerless_key_resolves_to_no_user(db):
    """``u0`` is not a user, so nothing can turn it back into an identity.

    Every write funnel that starts from a key (``persist_from_cache_record``,
    ``mirror_json_record_to_django``) resolves the owner through
    ``chat_db.user_from_key``. If ``u0`` resolved to a real account, the
    ownerless bucket would become a shared, writable conversation store.
    """
    from django.contrib.auth import get_user_model

    from swarm.core.chat_db import user_from_key

    get_user_model().objects.create_user(username="realop", password="pw")
    assert user_from_key(OWNERLESS) is None
    assert user_from_key(chat_store.user_key_for(AnonymousUser())) is None
    assert user_from_key(chat_store.user_key_for(None)) is None


def test_ownerless_key_does_not_mint_a_canonical_thread(db, tmp_path):
    """A cache write under the ownerless key must not reach Django.

    ``chat_store.save(..., mirror_db=True)`` funnels into
    ``persist_from_cache_record``, which resolves the owner from the key. With
    no owner there is no conversation to write, so the write-through is
    refused and no ``ChatConversation`` row appears.
    """
    from swarm.models import ChatConversation

    path = chat_store.save(
        OWNERLESS,
        "codey",
        [{"role": "user", "content": "anonymous"}],
        conversation_id="agt-0-codey",
        base_dir=tmp_path,
    )
    assert path is not None
    assert not ChatConversation.objects.filter(conversation_id="agt-0-codey").exists()


def test_ownerless_key_cannot_read_a_real_users_transcript(db, tmp_path):
    """The 500 is the bug; leaking another owner's file would be worse."""
    from django.contrib.auth import get_user_model

    operator = get_user_model().objects.create_user(username="realop2", password="pw")
    key = chat_store.user_key_for(operator)
    chat_store.save(
        key,
        "codey",
        [{"role": "user", "content": "private"}],
        conversation_id="agt-%s-codey" % operator.pk,
        base_dir=tmp_path,
    )
    ownerless = chat_store.user_key_for(AnonymousUser())
    assert ownerless != key
    assert (tmp_path / "active" / key).is_dir()
    assert not (tmp_path / "active" / ownerless).exists()

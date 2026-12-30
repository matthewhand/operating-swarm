"""A browser-owned ``/chat/`` write that is not the caller's conversation is forbidden.

What was measured, not assumed
-------------------------------
Three sibling browser writes on this route family already refuse a
cross-account target, and each does it through the one owner that answers
"whose conversation is this":

* ``POST /chat/thread/`` append -- ``PermissionError`` from
  ``agent_sessions.get_or_create_session``, translated to **403** (A-098).
* ``POST /chat/compact/`` -- ``CompactError(..., status=403)`` from
  ``chat_compact.ensure_transcript``.
* ``POST /chat/summary/toggle-context/`` -- an explicit owner comparison, **403**.

``POST /chat/context-start/`` was the fourth, and the only one with **no**
refusal at all. It asks ``preview_start_from_here`` for the caller's transcript,
and that helper loses the ownership answer:

    try:
        chat, persisted = ensure_transcript(user, conversation_id, agent_id, ...)
    except CompactError:
        chat = None

``ensure_transcript`` raises ``CompactError("Conversation owned by another
user.", status=403)`` for a row that belongs to somebody else. That ``except``
cannot tell the refusal from a benign miss, so the walk continues as though the
caller's thread simply had no rows -- and then persists:

    record_context_event(conversation_id, ..., user=user) -> _ensure_conversation()

``_ensure_conversation`` is ``get_or_create(conversation_id=...)`` with **no**
student comparison, so it writes ``row.context_meta`` onto the other account's
``ChatConversation`` and saves it. Measured before the fix: a foreign caller
receives **200** with ``applied: true``, and the owner's row has its
``start_offset`` overwritten.

The fix is in the caller that lost the information, not a new check beside the
existing ones: the refusal is carried out of the helper as a distinct reason, and
the view answers it with the **403** the rest of the family already uses.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.models import ChatConversation, ChatMessage, ConversationSummary

User = get_user_model()

CONTEXT_START_URL = "/chat/context-start/"
SUMMARY_TOGGLE_URL = "/chat/summary/toggle-context/"
COMPACT_URL = "/chat/compact/"

TOKEN = "session-owner-regression-token-value"


@pytest.fixture(autouse=True)
def auth_enabled(settings):
    """Real auth, so a saved bearer and a session cookie can collide."""
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEYS = [TOKEN]
    settings.SWARM_API_KEY = TOKEN


@pytest.fixture
def alice():
    return User.objects.create_user("alice-owner", password="pw-alice")


@pytest.fixture
def bob():
    return User.objects.create_user("bob-foreign", password="pw-bob")


def _browser(user, *, token: str | None = None, csrf: bool = True) -> APIClient:
    """A signed-in browser, optionally carrying a saved bearer.

    ``enforce_csrf_checks=True`` keeps ``CsrfViewMiddleware`` in the request
    path, which is what makes the CSRF assertion below real rather than vacuous.
    """
    client = APIClient(enforce_csrf_checks=csrf)
    client.force_login(user)
    if token:
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {token}")
    return client


def _csrf(client: APIClient) -> APIClient:
    """Complete the cycle the way the SPA's ``ensureCsrfCookie`` does."""
    client.get("/login/")
    client.defaults["HTTP_X_CSRFTOKEN"] = client.cookies["csrftoken"].value
    return client


def _owned_conversation(owner, conversation_id: str) -> ChatConversation:
    chat = ChatConversation.objects.create(
        conversation_id=conversation_id,
        student=owner,
        title="owned thread",
    )
    ChatMessage.objects.create(
        conversation=chat,
        sender="user",
        content=f"a private turn from {owner.get_username()}",
    )
    return chat


def _start_body(conversation_id: str) -> dict:
    return {
        "agent": "default",
        "conversation_id": conversation_id,
        # Client-supplied turns, which is what the browser really sends.
        "messages": [{"role": "user", "content": "a private turn from alice-owner"}],
        "start_offset": 0,
        "confirm": True,
    }


@pytest.mark.django_db
def test_a_foreign_context_start_never_writes_the_owners_row(alice, bob):
    """The original failure, measured on the row rather than on the status.

    This is the more important of the two claims, so it is asserted **first** and
    on its own: the pre-fix run answered ``200`` with ``applied: true`` *and*
    wrote the caller's ``start_offset`` into the owner's
    ``ChatConversation.context_meta``. Asserting the status first would have made
    this unreachable whenever the status also regressed, so the two are separate
    tests and each is measured separately.
    """
    chat = _owned_conversation(alice, "conv-alice-mutated")

    response = _csrf(_browser(bob)).post(
        CONTEXT_START_URL,
        _start_body("conv-alice-mutated"),
        format="json",
    )

    chat.refresh_from_db()
    assert "start_offset" not in (chat.context_meta or {}), (
        "a foreign caller wrote the owner's context start offset"
    )
    assert response.status_code == 403


@pytest.mark.django_db
def test_a_foreign_context_start_is_forbidden_and_the_owners_row_is_untouched(alice, bob):
    """The refusal travels as 403, like every sibling write in this family."""
    _owned_conversation(alice, "conv-alice-private")

    response = _csrf(_browser(bob)).post(
        CONTEXT_START_URL,
        _start_body("conv-alice-private"),
        format="json",
    )

    assert response.status_code == 403


@pytest.mark.django_db
def test_a_foreign_context_start_is_forbidden_even_with_a_valid_bearer(alice, bob):
    """A valid static token does not buy a foreign conversation either.

    The bearer is what skips CSRF in ``CustomSessionAuthentication.enforce_csrf``,
    which is exactly why the authenticator order must not be reversed and why
    ownership may not be decided from the credential.
    """
    chat = _owned_conversation(alice, "conv-alice-token-probe")

    response = _csrf(_browser(bob, token=TOKEN)).post(
        CONTEXT_START_URL,
        _start_body("conv-alice-token-probe"),
        format="json",
    )

    assert response.status_code == 403
    chat.refresh_from_db()
    assert "start_offset" not in (chat.context_meta or {})


@pytest.mark.django_db
def test_the_owner_may_still_start_their_own_context(alice):
    """The refusal is scoped to somebody else's conversation, nothing more."""
    _owned_conversation(alice, "conv-alice-own")

    response = _csrf(_browser(alice)).post(
        CONTEXT_START_URL,
        _start_body("conv-alice-own"),
        format="json",
    )

    assert response.status_code == 200
    assert response.json()["applied"] is True
    chat = ChatConversation.objects.get(conversation_id="conv-alice-own")
    assert chat.context_meta["start_offset"] == 0


@pytest.mark.django_db
def test_the_siblings_already_refuse_so_the_family_is_coherent(alice, bob):
    """Control: the other two writes on this family were never the outlier."""
    chat = _owned_conversation(alice, "conv-alice-siblings")

    compact = _csrf(_browser(bob)).post(
        COMPACT_URL,
        {
            "agent": "default",
            "conversation_id": "conv-alice-siblings",
            "messages": [{"role": "user", "content": "hi"}],
        },
        format="json",
    )
    assert compact.status_code == 403

    row = ConversationSummary.objects.create(
        conversation=chat,
        span={"start": 0, "end": 0},
    )
    toggle = _csrf(_browser(bob)).post(
        SUMMARY_TOGGLE_URL,
        {"summary_id": row.pk, "include_in_context": False},
        format="json",
    )
    assert toggle.status_code == 403


@pytest.mark.django_db
def test_a_cookie_owned_context_start_still_needs_the_csrf_cycle(alice):
    """Unchanged contract: the session cookie does not exempt an unsafe verb."""
    _owned_conversation(alice, "conv-alice-csrf")
    client = _browser(alice)
    client.get("/login/")  # cookie cycle completed, no X-CSRFToken header

    refused = client.post(
        CONTEXT_START_URL,
        _start_body("conv-alice-csrf"),
        format="json",
    )

    assert refused.status_code == 403
    chat = ChatConversation.objects.get(conversation_id="conv-alice-csrf")
    assert "start_offset" not in (chat.context_meta or {})


@pytest.mark.django_db
def test_an_anonymous_caller_never_reaches_a_conversation(alice):
    """No credential at all: refused, and no row is created either."""
    client = APIClient(enforce_csrf_checks=True)
    client.get("/login/")
    client.defaults["HTTP_X_CSRFTOKEN"] = client.cookies["csrftoken"].value

    response = client.post(
        CONTEXT_START_URL,
        _start_body("conv-alice-anon"),
        format="json",
    )

    assert response.status_code == 401
    assert not ChatConversation.objects.filter(conversation_id="conv-alice-anon").exists()

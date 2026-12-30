"""The browser's owner-scoped requests: which identity each header set actually reaches.

Measured, not assumed
---------------------
Two of the surfaces named in the 03:21Z steering are **not** the same kind of
surface, and the difference was found by running them rather than by reading the
headers:

* ``/v1/preferences/`` is a **DRF** view. ``StaticTokenAuthentication`` is first
  in ``DEFAULT_AUTHENTICATION_CLASSES`` and answers ``(AnonymousUser, token)``,
  so a browser that is signed in *and* has a token in ``localStorage`` reads and
  writes the **token principal's** row. This is not a 403 — it is a wrong-data
  surface, and it is the one this file exists to pin. The frontend now asks for
  the ``session`` credential on that resource.

* ``/chat/thread/`` is a **plain Django view** (``@login_required``). No DRF
  authenticator and no middleware in this project reads ``Authorization``, so a
  bearer on that request is inert: identity comes from the session cookie or the
  request receives a JSON 401. Converting the browser call sites there is
  defence-in-depth and consistency, **not** a behaviour fix, and nothing below
  claims it is one. What *is* pinned here is the contract that view really has.

Held true on both:

* a session cookie is the only identity that reaches a user-owned record;
* a bearer alone reaches neither — ``/v1/preferences/`` as the token principal,
  ``/chat/thread/`` as a JSON 401;
* a second user's session sees its own records and never the first's;
* an inactive user is refused, not silently demoted;
* a cookie-owned write needs the CSRF cycle, and a valid bearer still skips it —
  which is why the authenticator order must **not** be reversed to "fix" the
  browser, and why no static token is ever mapped to an operator or a user.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.auth import token_principal
from swarm.models import ChatConversation, ChatMessage, UserPreference

User = get_user_model()

TOKEN = "browser-owner-credential-fixture-token"
WRONG_TOKEN = TOKEN + "-not-the-configured-one"
PREFS_URL = "/v1/preferences/"
THREAD_URL = "/chat/thread/?agent=default&conversation_id=conv-1"


@pytest.fixture(autouse=True)
def auth_enabled(settings):
    """Real auth: a static token exists, so the two credentials can collide."""
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEYS = [TOKEN]
    settings.SWARM_API_KEY = TOKEN


@pytest.fixture
def alice():
    return User.objects.create_user("alice-owner", password="pw-alice")


@pytest.fixture
def bob():
    return User.objects.create_user("bob-foreign", password="pw-bob")


def _signed_in(user, *, token: str | None = None, csrf: bool = True) -> APIClient:
    """A browser client: real session cookie, optional saved bearer.

    ``enforce_csrf_checks`` is what makes this a *browser*: DRF's test client
    otherwise skips ``CsrfViewMiddleware`` entirely, which would let a
    cookie-owned write pass and make the CSRF assertions vacuous.
    """
    client = APIClient(enforce_csrf_checks=csrf)
    client.force_login(user)
    if token:
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {token}")
    return client


def _token_only() -> APIClient:
    client = APIClient(enforce_csrf_checks=True)
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {TOKEN}")
    return client


def _csrf(client: APIClient) -> APIClient:
    """Complete Django's CSRF cycle the way the SPA's ``ensureCsrfCookie`` does.

    ``GET /login/`` sets ``csrftoken`` (it is not ``HttpOnly``, which is why the
    browser can read it at all); ``buildHeaders`` then copies it into
    ``X-CSRFToken``. ``enforce_csrf_checks=True`` means the *next* request must
    carry that header, so it is put on ``client.defaults`` — every later request
    on this client behaves like the browser's.
    """
    client.get("/login/")
    client.defaults["HTTP_X_CSRFTOKEN"] = client.cookies["csrftoken"].value
    return client


def _bearer_header(token: str) -> str:
    return f"Bearer {token}"


def _prefs_row(user, values: dict) -> UserPreference:
    return UserPreference.objects.create(
        user=user,
        principal=f"user:{user.get_username()}",
        values=values,
    )


# --------------------------------------------------------------------------
# /v1/preferences/ — the real wrong-data surface
# --------------------------------------------------------------------------


@pytest.mark.django_db
def test_session_only_reads_the_signed_in_users_own_row(alice):
    _prefs_row(alice, {"theme": "dark"})

    response = _signed_in(alice).get(PREFS_URL)

    assert response.status_code == 200
    body = response.json()
    assert body["principal"] == "user:alice-owner"
    assert body["theme"] == "dark"


@pytest.mark.django_db
def test_bearer_plus_session_is_the_token_principal_and_hides_the_user_row(alice):
    """The original failure, measured on the wire.

    A signed-in browser with a saved bearer reads the *token's* bag: the user's
    own favourites, hidden bots, theme and rail layout are simply absent. This
    is the assertion that says why the browser must send no ``Authorization``
    here, and it is deliberately written against the *old* header set so it keeps
    holding if someone reintroduces the bearer at this call site.
    """
    _prefs_row(alice, {"theme": "dark"})
    UserPreference.objects.create(
        principal=token_principal(TOKEN),
        values={"theme": "light", "hidden_agents": ["token-only-seat"]},
    )

    response = _signed_in(alice, token=TOKEN).get(PREFS_URL)

    assert response.status_code == 200
    body = response.json()
    assert body["principal"] == token_principal(TOKEN)
    assert body["principal"] != "user:alice-owner"
    assert body["theme"] == "light"
    assert body["hidden_agents"] == ["token-only-seat"]


@pytest.mark.django_db
def test_token_only_stays_the_token_principal_and_never_becomes_a_user(alice):
    """Unchanged contract: a bearer is never mapped to the operator or a user."""
    _prefs_row(alice, {"theme": "dark"})

    response = _token_only().get(PREFS_URL)

    assert response.status_code == 200
    body = response.json()
    assert body["principal"] == token_principal(TOKEN)
    assert body["theme"] != "dark"
    # The user's row is untouched by a bearer read: it was not even consulted.
    assert UserPreference.objects.get(user=alice).values == {"theme": "dark"}


@pytest.mark.django_db
def test_a_foreign_session_reads_its_own_row_never_the_owners(alice, bob):
    _prefs_row(alice, {"theme": "dark"})
    _prefs_row(bob, {"theme": "light"})

    response = _signed_in(bob).get(PREFS_URL)

    assert response.status_code == 200
    body = response.json()
    assert body["principal"] == "user:bob-foreign"
    assert body["theme"] == "light"


@pytest.mark.django_db
def test_a_foreign_session_patch_leaves_the_owners_row_untouched(alice, bob):
    _prefs_row(alice, {"theme": "dark"})

    response = _csrf(_signed_in(bob)).patch(
        PREFS_URL,
        {"favourites": [{"id": "seat-1", "name": "Seat One"}]},
        format="json",
    )

    assert response.status_code == 200
    assert not UserPreference.objects.get(user=alice).values.get("favourites")
    stored = UserPreference.objects.get(user=bob).values.get("favourites")
    assert [item["id"] for item in stored] == ["seat-1"]


@pytest.mark.django_db
def test_an_inactive_users_session_cannot_write_preferences(alice):
    alice.is_active = False
    alice.save(update_fields=["is_active"])

    response = _csrf(_signed_in(alice)).patch(
        PREFS_URL,
        {"favourites": [{"id": "seat-1", "name": "Seat One"}]},
        format="json",
    )

    assert response.status_code in (401, 403)
    assert not UserPreference.objects.filter(user=alice).exists()


@pytest.mark.django_db
def test_session_write_requires_the_csrf_cycle(alice):
    """Django's session auth owns unsafe methods; a bearer is what skips it."""
    client = _signed_in(alice)
    client.get("/login/")  # the cookie cycle, but no X-CSRFToken header

    refused = client.patch(
        PREFS_URL,
        {"favourites": [{"id": "seat-1", "name": "Seat One"}]},
        format="json",
    )
    assert refused.status_code == 403
    assert not UserPreference.objects.filter(user=alice).exists()

    accepted = _csrf(_signed_in(alice)).patch(
        PREFS_URL,
        {"favourites": [{"id": "seat-1", "name": "Seat One"}]},
        format="json",
    )
    assert accepted.status_code == 200
    row = UserPreference.objects.get(user=alice)
    assert [item["id"] for item in row.values.get("favourites", [])] == ["seat-1"]


@pytest.mark.django_db
def test_a_valid_bearer_still_skips_csrf(alice):
    """The reason the server's authenticator order must not be reversed.

    If ``CustomSessionAuthentication`` ran first, this cookie-owned write would
    be accepted without CSRF and the contract would change for every existing
    bearer client. The browser's fix belongs in its choice of credential.
    """
    client = _signed_in(alice, token=TOKEN)
    client.get("/login/")

    response = client.patch(
        PREFS_URL,
        {"favourites": [{"id": "token-seat", "name": "Token Seat"}]},
        format="json",
    )

    assert response.status_code == 200


@pytest.mark.django_db
def test_an_invalid_bearer_fails_loudly_instead_of_falling_back_to_the_session(alice):
    """Documented and tested, per the steering: never a silent downgrade."""
    client = APIClient(enforce_csrf_checks=True)
    client.force_login(alice)
    client.credentials(HTTP_AUTHORIZATION=_bearer_header(WRONG_TOKEN))

    response = client.get(PREFS_URL)

    assert response.status_code in (401, 403)
    assert not UserPreference.objects.filter(user=alice).exists()


# --------------------------------------------------------------------------
# /chat/thread/ — plain Django view: the session cookie is the whole contract
# --------------------------------------------------------------------------


def _conversation(owner, cid: str = "conv-1") -> ChatConversation:
    return ChatConversation.objects.create(
        conversation_id=cid,
        agent_id="default",
        title="fixture",
        student=owner,
    )


@pytest.mark.django_db
def test_thread_hydrate_succeeds_for_the_owner_with_a_session_only(alice):
    response = _signed_in(alice).get(THREAD_URL)

    assert response.status_code == 200
    assert response.json()["agent_id"]


@pytest.mark.django_db
def test_thread_hydrate_rejects_a_bearer_only_client(alice):
    """A saved bearer buys nothing here: this view is not DRF, so it has no
    token principal at all. The browser's session is the identity."""
    response = _token_only().get(THREAD_URL)

    assert response.status_code == 401
    assert response.json()["error"] == "Please sign in and try again."


@pytest.mark.django_db
def test_thread_hydrate_ignores_a_saved_bearer_because_the_view_is_not_drf(alice):
    """Why the ``/chat/thread/`` conversion is defence-in-depth, not a fix.

    No middleware and no DRF authenticator reads ``Authorization`` on this route,
    so a bearer alongside the cookie changes nothing. The call sites were
    converted anyway so no owner-scoped browser request carries a credential the
    view cannot use; this test is the falsifier that stops anyone claiming the
    conversion repaired a visible bug here.
    """
    conversation = _conversation(alice)
    ChatMessage.objects.create(
        conversation=conversation,
        sender="alice",
        content="only in the owner's thread",
    )

    with_bearer = _signed_in(alice, token=TOKEN).get(THREAD_URL)
    without = _signed_in(alice).get(THREAD_URL)

    assert with_bearer.status_code == 200
    assert with_bearer.json()["messages"] == without.json()["messages"]


@pytest.mark.django_db
def test_thread_write_requires_csrf_for_the_owner_and_writes_nothing_without_it(alice):
    conversation = _conversation(alice)
    client = _signed_in(alice)
    client.get("/login/")

    refused = client.post(
        THREAD_URL,
        {"message": {"role": "user", "content": "hello"}, "conversation_id": "conv-1"},
        content_type="application/json",
    )
    assert refused.status_code == 403
    assert not ChatMessage.objects.filter(conversation=conversation).exists()

    accepted = _csrf(_signed_in(alice)).post(
        THREAD_URL,
        {"message": {"role": "user", "content": "hello"}, "conversation_id": "conv-1"},
        content_type="application/json",
    )
    assert accepted.status_code == 200
    assert ChatMessage.objects.filter(conversation=conversation).exists()


@pytest.mark.django_db
def test_a_foreign_users_thread_is_not_the_owners_thread(alice, bob):
    conversation = _conversation(alice)
    ChatMessage.objects.create(
        conversation=conversation,
        sender="alice",
        content="alice only",
    )

    response = _signed_in(bob).get(THREAD_URL)

    assert response.status_code == 200
    contents = [row.get("content") for row in response.json().get("messages", [])]
    assert "alice only" not in contents


@pytest.mark.django_db
def test_a_foreign_users_thread_write_is_forbidden_not_a_server_fault(alice, bob):
    """The original failure, measured on a loaded instance over real HTTP.

    ``get_or_create_session`` already refuses to hand another account a
    conversation it does not own, and it raises ``PermissionError`` to say so.
    Nothing on the append path caught it, so the refusal escaped as an unhandled
    exception: the write was blocked, but the caller received **500** and the
    server logged a traceback carrying its own absolute paths. A client cannot
    tell "not yours" from "the server broke", which is why this is pinned at the
    status the rest of the route already uses.

    The CSRF cycle is completed on purpose — with it missing, the request would
    be refused for the wrong reason and the assertion would be vacuous.
    """
    conversation = _conversation(alice)
    ChatMessage.objects.create(
        conversation=conversation,
        sender="alice",
        content="alice only",
    )

    response = _csrf(_signed_in(bob)).post(
        THREAD_URL,
        {"message": {"role": "assistant", "content": "bob was here"}, "conversation_id": "conv-1"},
        content_type="application/json",
    )

    assert response.status_code == 403, (
        "a cross-account thread write must be refused, not reported as a server fault: "
        f"got {response.status_code} {response.content[:120]!r}"
    )
    contents = [row.content for row in ChatMessage.objects.filter(conversation=conversation)]
    assert contents == ["alice only"]


@pytest.mark.django_db
def test_an_inactive_user_is_rejected_from_the_thread(alice):
    alice.is_active = False
    alice.save(update_fields=["is_active"])

    response = _signed_in(alice).get(THREAD_URL)

    assert response.status_code == 401
    assert response.json()["error"] == "Please sign in and try again."
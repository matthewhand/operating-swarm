"""#1772: an HTTP agent send is a canonical turn, so it lands in canonical history.

The property under test: ``POST /v1/agents/<id>/send/`` writes the question and
the answer through ``ChatRepository`` under the request's own authenticated user,
and the same rows come back from ``/chat/thread/``. Before this repair the route
was stateless: ``/chat/thread/`` reported ``messages=0`` after real turns that had
HTTP receipts, on-disk artifacts and a native harness session.

Each test drives the public route. Nothing imports the private helpers, so a
regression is an assertion failure rather than an ``ImportError`` at collection.
"""
from __future__ import annotations

import json

import pytest
from django.contrib.auth import get_user_model
from django.test import Client as DjangoClient

SEAT = "dogfood-eng"
CTX = "tests/req1772_send_canonical_history"

pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def _tree(tmp_path, monkeypatch):
    """Isolate the design store and the blueprint cache for every test."""
    from swarm.core import router_designs

    store = tmp_path / "router_designs.json"
    monkeypatch.setattr(router_designs, "DESIGNS_PATH", store, raising=False)
    monkeypatch.setattr(
        router_designs,
        "save_designs",
        lambda designs: store.write_text(json.dumps(designs), encoding="utf-8"),
        raising=False,
    )
    yield


OTHER_SEAT = "dogfood-skeptic"


class _StubBlueprint:
    """A router blueprint whose seats always answer, with no model or CLI call."""

    _agents = {seat: type(f"_Agent{index}", (), {"agent_id": seat, "name": seat})()
               for index, seat in enumerate((SEAT, OTHER_SEAT))}
    calls: list[dict] = []

    def list_agents(self):
        return [{"agent_id": seat, "name": seat, "kind": "cli"}
                for seat in self._agents]

    def set_params(self, params):
        self.calls.append({"params": dict(params)})

    def run(self, messages, stream=False):
        self.calls.append({"messages": [dict(m) for m in messages]})

        async def gen():
            yield {"role": "assistant", "content": "ENGINEER REPLIED"}

        return gen()


@pytest.fixture
def agent_seat(monkeypatch):
    """One stubbed blueprint per test, so recorded calls never leak between them."""
    stub = _StubBlueprint()
    stub.calls = []
    import swarm.views.agent_router_views as views

    monkeypatch.setattr(views, "get_agent_router_blueprint", lambda: stub)
    return stub.calls


@pytest.fixture
def signed_in():
    User = get_user_model()
    user = User.objects.create_user(username="req1772-sender", password="pw-for-test-only")
    client = DjangoClient()
    assert client.login(username="req1772-sender", password="pw-for-test-only")
    return user, client


def _thread(client, conversation_id):
    response = client.get(
        "/chat/thread/", {"agent": SEAT, "conversation_id": conversation_id}
    )
    assert response.status_code == 200, response.status_code
    payload = response.json()
    return payload.get("messages") or payload.get("turns") or []


def test_a_send_lands_in_canonical_history_and_names_its_thread(signed_in, agent_seat):
    user, client = signed_in
    response = client.post(
        f"/v1/agents/{SEAT}/send/",
        data=json.dumps({"message": "Name the three files for a parse_size helper."}),
        content_type="application/json",
    )
    assert response.status_code == 200, response.content[:400]
    body = response.json()

    assert body["status"] == "success"
    assert body["persisted"] is True, body
    conversation_id = body["conversation_id"]
    assert conversation_id, "a persisted turn must name the thread it wrote"
    assert set(body["message_ids"]) == {"user", "assistant"}, body

    messages = _thread(client, conversation_id)
    roles = [m.get("role") for m in messages]
    assert roles == ["user", "assistant"], roles
    assert messages[0]["content"] == "Name the three files for a parse_size helper."
    assert messages[1]["content"] == "ENGINEER REPLIED"

    # The rows belong to the caller, not to a principal invented from the body.
    from swarm.models import ChatConversation

    chat = ChatConversation.objects.get(conversation_id=conversation_id)
    assert chat.student_id == user.pk
    assert chat.agent_id == SEAT


def test_a_send_appends_to_a_thread_the_caller_already_owns(signed_in, agent_seat):
    _user, client = signed_in
    first = client.post(
        f"/v1/agents/{SEAT}/send/",
        data=json.dumps({"message": "first question"}),
        content_type="application/json",
    ).json()
    conversation_id = first["conversation_id"]

    second = client.post(
        f"/v1/agents/{SEAT}/send/",
        data=json.dumps({"message": "second question", "conversation_id": conversation_id}),
        content_type="application/json",
    ).json()

    assert second["conversation_id"] == conversation_id
    assert second["persisted"] is True
    contents = [m["content"] for m in _thread(client, conversation_id)]
    assert contents == ["first question", "ENGINEER REPLIED", "second question",
                        "ENGINEER REPLIED"], contents


def test_a_send_refuses_a_thread_owned_by_someone_else(signed_in, agent_seat):
    _user, client = signed_in
    mine = client.post(
        f"/v1/agents/{SEAT}/send/",
        data=json.dumps({"message": "mine"}),
        content_type="application/json",
    ).json()["conversation_id"]

    from swarm.core.agent_sessions import mint_user_session_id

    other = get_user_model().objects.create_user(
        username="req1772-other", password="pw-for-test-only"
    )
    theirs = mint_user_session_id(other, SEAT)

    response = client.post(
        f"/v1/agents/{SEAT}/send/",
        data=json.dumps({"message": "not yours", "conversation_id": theirs}),
        content_type="application/json",
    )
    assert response.status_code == 404, response.content[:300]
    assert "not yours" in response.json()["error"]

    # And the thread this caller does own is still intact.
    assert [m["content"] for m in _thread(client, mine)][0] == "mine"


def test_a_send_refuses_a_thread_bound_to_another_seat(signed_in, agent_seat):
    _user, client = signed_in
    first = client.post(
        f"/v1/agents/{SEAT}/send/",
        data=json.dumps({"message": "engineer question"}),
        content_type="application/json",
    ).json()
    conversation_id = first["conversation_id"]

    response = client.post(
        f"/v1/agents/{OTHER_SEAT}/send/",
        data=json.dumps({"message": "skeptic question", "conversation_id": conversation_id}),
        content_type="application/json",
    )
    assert response.status_code == 409, response.content[:300]
    assert "bound to one seat" in response.json()["error"]

    # The engineer's transcript did not gain the skeptic's turn.
    contents = [m["content"] for m in _thread(client, conversation_id)]
    assert "skeptic question" not in contents


def test_a_failed_run_keeps_the_question_and_invents_no_answer(signed_in, monkeypatch):
    import swarm.views.agent_router_views as views

    class _BlueprintReturningNothing(_StubBlueprint):
        def run(self, messages, stream=False):
            async def gen():
                if False:  # pragma: no cover - an empty generator, deliberately
                    yield {}
                return

            return gen()

    monkeypatch.setattr(views, "get_agent_router_blueprint",
                        lambda: _BlueprintReturningNothing())
    _user, client = signed_in
    response = client.post(
        f"/v1/agents/{SEAT}/send/",
        data=json.dumps({"message": "a question nobody answers"}),
        content_type="application/json",
    )
    assert response.status_code == 500
    body = response.json()
    assert body["persisted"] is True
    assert body["message_ids"] == {"user": body["message_ids"]["user"]}
    assert "assistant" not in body["message_ids"], body

    messages = _thread(client, body["conversation_id"])
    assert [m["role"] for m in messages] == ["user"], messages


def test_a_static_token_principal_is_told_it_stored_nothing(client, settings, agent_seat):
    """The token identity is not a conversation owner, and must not pretend to be.

    ``auth.StaticTokenAuthentication`` returns ``(AnonymousUser(), token)``, so a
    bearer-authenticated request reaches this route as anonymous. The repair keeps
    that caller stateless on purpose and says so, instead of inventing an owner
    from anything in the body.
    """
    settings.API_AUTH_TOKEN = "req1772-test-token"
    response = client.post(
        f"/v1/agents/{SEAT}/send/",
        data=json.dumps({"message": "token turn"}),
        content_type="application/json",
        HTTP_AUTHORIZATION="Bearer req1772-test-token",
    )
    assert response.status_code == 200, response.content[:400]
    body = response.json()
    assert body["status"] == "success"
    assert body["persisted"] is False, body
    assert "anonymous" in body["persist_reason"].lower(), body
    assert "conversation_id" not in body or not body["conversation_id"], body

    from swarm.models import ChatConversation, ChatMessage

    assert not ChatConversation.objects.filter(
        conversation_id__contains="token turn"
    ).exists()
    assert not ChatMessage.objects.filter(content="token turn").exists()


def test_a_token_caller_cannot_name_a_conversation_it_does_not_own(
    client, settings, agent_seat
):
    """A caller-supplied id never becomes the principal."""
    settings.API_AUTH_TOKEN = "req1772-test-token"
    response = client.post(
        f"/v1/agents/{SEAT}/send/",
        data=json.dumps({
            "message": "borrow a thread",
            "conversation_id": "agt-1-somebody-else",
        }),
        content_type="application/json",
        HTTP_AUTHORIZATION="Bearer req1772-test-token",
    )
    assert response.status_code == 200, response.content[:400]
    assert response.json()["persisted"] is False, response.json()
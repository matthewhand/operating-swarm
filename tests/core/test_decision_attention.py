import pytest

from swarm.core import chat_repository
from swarm.core.decision_attention import KEY, conversation_decisions, pending_agents
from swarm.core.decision_question import format_decision_question, parse_decision_question
from swarm.models import ChatConversation

pytestmark = pytest.mark.django_db


def make_chat(user, name, agent="support"):
    return ChatConversation.objects.create(pk=name, student=user, agent_id=agent)


def question(chat, number, replaces=None):
    ident = f"{number:032x}"
    body = format_decision_question(ask="Which approach?", choices=["Fast", "Thorough"],
                                    question_id="repeatable", replaces=replaces)
    turn = {"role": "assistant", "content": body, "reply_link": {"id": ident},
            "_track_decision": True}
    save(chat, [turn])
    status = conversation_decisions(chat.student, chat.pk, chat.agent_id)[ident]
    return turn, {"message": ident, "version": status["version"]}


def save(chat, turns):
    return chat_repository.sync_transcript(chat.student, chat.pk, turns,
                                            agent_id=chat.agent_id, require_existing=True)


def test_exact_answer_and_dismiss_isolate_owner_sessions_and_repeated_template(django_user_model, client):
    owner = django_user_model.objects.create_user("decision-owner")
    other = django_user_model.objects.create_user("decision-other")
    a = make_chat(owner, "decision-a")
    b = make_chat(owner, "decision-b")
    foreign = make_chat(other, "decision-c")
    stale, first = question(a, 1)
    _, second = question(b, 2)
    _, foreign_ref = question(foreign, 3)
    assert pending_agents(owner) == pending_agents(other) == ["support"]
    with pytest.raises(PermissionError):
        save(a, [{"role": "user", "content": "Wrong session", "_decision_answer": second}])
    assert not a.chat_messages.filter(sender="user").exists()
    save(a, [{"role": "user", "content": "Custom answer", "_decision_answer": first}])
    with pytest.raises(PermissionError):
        save(a, [{"role": "user", "content": "Duplicate", "_decision_answer": first}])
    save(a, [stale])
    assert a.chat_messages.filter(sender="user").count() == 1
    state = conversation_decisions(owner, a.pk, a.agent_id)[first["message"]]
    assert (state["state"], state["answer"]) == ("answered", "Custom answer")

    client.force_login(owner)
    path = "/chat/decision-attention/"
    principal = "user:decision-owner"
    assert client.post(path, {"principal": principal, "agent": "support", "conversation": foreign.pk, "question": foreign_ref},
                       content_type="application/json").status_code == 404
    assert client.post(path, {"principal": principal, "agent": "support", "conversation": b.pk, "question": second},
                       content_type="application/json").status_code == 200
    assert client.get(path, {"principal": principal}).json() == {"agent_ids": []}
    persisted = client.get(path, {"principal": principal, "agent": "support", "conversation": b.pk}).json()
    assert persisted["questions"][second["message"]]["state"] == "dismissed"
    assert b.chat_messages.count() == 1
    assert pending_agents(other) == ["support"]


def test_replacement_and_plain_prose_do_not_leave_false_attention(django_user_model):
    owner = django_user_model.objects.create_user("decision-replace")
    chat = make_chat(owner, "decision-replace")
    _, old = question(chat, 4)
    _, new = question(chat, 5, replaces=old)
    states = conversation_decisions(owner, chat.pk, chat.agent_id)
    assert states[old["message"]]["state"] == "replaced"
    assert states[new["message"]]["state"] == "pending"
    with pytest.raises(PermissionError):
        save(chat, [{"role": "user", "content": "Stale action", "_decision_answer": old}])
    row = chat.chat_messages.get(extra__reply_link__id=new["message"])
    row.content = "Which team should we build?"
    row.save(update_fields=["content"])
    assert KEY in row.extra
    assert pending_agents(owner) == []
    assert parse_decision_question("```question\nWhat should the team do?\n```") is None
    nested = "````markdown\n" + format_decision_question(ask="An example", choices=["One"]) + "\n````"
    assert parse_decision_question(nested) is None


@pytest.mark.asyncio
async def test_support_home_team_setup_and_answer_can_run_without_a_model(monkeypatch):
    from swarm.blueprints.support.blueprint_support import SupportBlueprint
    from swarm.core import support_nl_blueprint

    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    monkeypatch.setattr(support_nl_blueprint, "persist_custom_item",
                        lambda *_a, **_k: pytest.fail("Setup persisted a blueprint"))
    bp = object.__new__(SupportBlueprint)
    bp.create_starting_agent = lambda *_: pytest.fail("Setup reached inference")
    messages = [{"role": "user", "content": "Create a team"}]
    first = [chunk async for chunk in bp.run(messages)][0]["messages"][0]["content"]
    assert parse_decision_question(first)["kind"] == "team_setup"
    messages += [{"role": "assistant", "content": first}, {
        "role": "user", "content": "Team goal: Review documentation\nCollaboration: Sequential handoffs",
    }]
    ack = [chunk async for chunk in bp.run(messages)][0]["messages"][0]["content"]
    assert "choose existing members" in ack


@pytest.mark.django_db(transaction=True)
def test_interactive_consumer_commits_exact_answer_then_acks_replay_without_dispatch(
    django_user_model, client, monkeypatch,
):
    import json
    from unittest.mock import AsyncMock

    from asgiref.sync import async_to_sync
    from swarm.consumers import DjangoChatConsumer, TurnState
    from swarm.core import usage_guardrails
    from swarm.core.chat_db import turn_from_row
    from swarm.core.transcript_roles import messages_for_model

    owner = django_user_model.objects.create_user("decision-socket")
    client.force_login(owner)
    chat = make_chat(owner, "decision-socket")
    _, first = question(chat, 7)
    _, second = question(chat, 8)
    socket = DjangoChatConsumer()
    socket.user = owner
    socket.scope = {"session": client.session}
    socket.active_agent = chat.agent_id
    socket.conversation_id = chat.pk
    socket.messages = [turn_from_row(row) for row in chat.chat_messages.all()]
    socket.ui_events = []
    socket.send = AsyncMock()
    calls = []

    async def response(*_args, **_kwargs):
        calls.append(messages_for_model(socket.messages)[-1]["content"])

    socket.respond_with_blueprint = response
    state = TurnState("answer-question", chat.agent_id)
    socket._current_turn = lambda: state
    monkeypatch.setattr(usage_guardrails, "shared_ledger", lambda: None)
    frame = {"client_send_id": "stable-decision-attempt"}
    run = async_to_sync(socket._run_chat_turn_body)
    run(frame, "Thorough", chat.agent_id, {"decision_answer": first})
    state = TurnState("replay-question", chat.agent_id)
    run(frame, "Thorough", chat.agent_id, {"decision_answer": first})
    assert calls == ["Answer to the earlier question: Which approach?\n\nResponse:\nThorough"]
    assert chat.chat_messages.filter(sender="user").count() == 1
    frames = [json.loads(call.kwargs["text_data"]) for call in socket.send.call_args_list
              if call.kwargs["text_data"].startswith("{")]
    assert [event["type"] for event in frames] == ["remote_history_committed", "remote_history_committed"]
    statuses = conversation_decisions(owner, chat.pk, chat.agent_id)
    assert statuses[first["message"]]["state"] == "answered"
    assert statuses[second["message"]]["state"] == "pending"


@pytest.mark.asyncio
async def test_agent_function_tool_returns_question_immediately():
    import json
    from agents import RunContextWrapper
    from swarm.core.api_decision_tool import prepare_operator_question

    answer = await prepare_operator_question.on_invoke_tool(
        RunContextWrapper(context=None),
        json.dumps({"ask": "Which review?", "choices": ["Quick", "Detailed"]}),
    )
    assert parse_decision_question(answer)["choices"] == ["Quick", "Detailed"]

"""Ordered conversation-local role assignments, never agent-global settings."""
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient
from swarm.models import ChatConversation

pytestmark = pytest.mark.django_db
URL = "/v1/conversation-role-pipeline/"

def stage(agent, direction="input"):
    return dict(id=str(uuid4()), agent_id=agent, direction=direction)

@pytest.fixture
def scope(monkeypatch):
    # This fixture has no configured provider or credentials. The separate
    # exact-profile contract and live isolated journey exercise model admission.
    from swarm.views import role_pipeline as view
    monkeypatch.setattr(view,"exact_stage_profile",lambda bp:("fixture","fixture-model"))
    owner = get_user_model().objects.create_user(username="role-owner")
    other = get_user_model().objects.create_user(username="role-other")
    for user, cid in ((owner,"role-one"),(owner,"role-two"),(other,"role-other")):
        ChatConversation.objects.create(student=user, agent_id="support", conversation_id=cid)
    c = APIClient()
    c.force_authenticate(owner)
    return c

def put(c, stages, revision=0, conversation="role-one"):
    return c.patch(URL, dict(agent="support", conversation=conversation, revision=revision, stages=stages), format="json")

def get(c, conversation="role-one", agent="support"):
    return c.get(URL, dict(agent=agent, conversation=conversation))

def test_owned_order_revision_and_isolated_reload(scope):
    c=scope
    a,b,d=stage("example_api_minimal"),stage("api_agent"),stage("chatbot","output")
    response = get(c)
    assert response.status_code == 200, response.data
    assert get(c).json()["stages"] == []
    assert put(c,[a,b,d]).status_code == 200
    assert get(c).json()["stages"] == [a,b,d]
    assert put(c,[a,b,d]).status_code == 200
    assert put(c,[b,a,d]).status_code == 409
    assert put(c,[b,a,d],1).status_code == 200
    assert get(c).json()["stages"] == [b,a,d]
    assert get(c,"role-two").json()["stages"] == []
    assert get(c,"role-other").status_code == 404
    assert put(c,[a],conversation="role-other").status_code == 404
    assert get(c,agent="example_api_minimal").status_code == 404

def test_reject_self_duplicate_unsupported_and_id_rebinding(scope):
    c=scope
    a=stage("example_api_minimal")
    assert put(c,[stage("support")]).status_code == 400
    assert put(c,[stage("codex")]).status_code == 400
    assert put(c,[stage("code_reviewer")]).status_code == 400
    assert put(c,[stage("example_api_minimal"),stage("example_api_minimal")]).status_code == 400
    assert put(c,[a,a]).status_code == 400
    assert put(c,[a]).status_code == 200
    assert put(c,[dict(a,agent_id="api_agent")],1).status_code == 400
    assert get(c).json()["stages"] == [a]

def test_stage_scope_receipts_and_unmount_does_not_cancel(scope):
    from swarm.core.role_pipeline import begin_turn, transition_stage
    from swarm.models import ConversationRoleStageReceipt
    c=scope
    a,b=stage("example_api_minimal"),stage("api_agent","output")
    assert put(c,[a,b]).status_code==200
    chat=ChatConversation.objects.get(pk="role-one")
    turn=begin_turn(chat.student_id,chat.pk,"support","turn-one","raw")
    assert begin_turn(chat.student_id,chat.pk,"support","turn-one","raw") is None
    assert begin_turn(chat.student_id,"role-other","support","turn-two","raw") is None
    receipt=transition_stage(turn.pk,a["id"],"queued","running",input_text="raw")
    assert receipt["status"]=="running"
    assert transition_stage(turn.pk,a["id"],"queued","running") is None
    assert get(c).json()["receipts"][0]["status"]=="running"
    assert get(c,"role-two").json()["receipts"]==[]
    assert put(c,[b],1).status_code==200
    assert ConversationRoleStageReceipt.objects.get(pk=receipt["id"]).status=="running"
    assert transition_stage(turn.pk,a["id"],"running","completed",output_text="transformed")["status"]=="completed"
    assert transition_stage(turn.pk,a["id"],"running","completed") is None
    assert len(get(c).json()["receipts"])==1

@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_ordered_actual_transform_contract(monkeypatch):
    from channels.db import database_sync_to_async
    from swarm.core import role_pipeline as p
    @database_sync_to_async
    def setup():
        owner=get_user_model().objects.create_user(username="role-execution")
        chat=ChatConversation.objects.create(student=owner,agent_id="support",conversation_id="execute")
        from swarm.models import ConversationRolePlan
        ConversationRolePlan.objects.create(conversation=chat,revision=1,
                   stages=[stage("example_api_minimal"),stage("api_agent"),stage("chatbot","output")])
        return owner
    owner=await setup()
    seen=[]
    async def invoke(owner,st,text):
        seen.append((st["direction"],st["agent_id"],text))
        return text+"-"+st["agent_id"],"fixture-model","fixture-profile"
    monkeypatch.setattr(p,"invoke_transform",invoke)
    turn=await p.RoleTurn.open(owner,"execute","support","turn","raw")
    async def accept(_text): pass
    transformed=await turn.run("input","raw",validate=accept)
    await turn.seal(effective_input_hash=transformed)
    output=await turn.run("output","model response",validate=accept)
    await turn.seal(raw_output_hash="model response",final_output_hash=output)
    assert seen==[("input","example_api_minimal","raw"),("input","api_agent","raw-example_api_minimal"),("output","chatbot","model response")]
    assert output=="model response-chatbot"
    @database_sync_to_async
    def verify():
        from swarm.models import ConversationRoleTurn
        row=ConversationRoleTurn.objects.get(pk=turn.turn.pk)
        assert row.original_input_hash==p.digest("raw")
        assert row.effective_input_hash==p.digest(transformed)
        assert row.final_output_hash==p.digest(output)
        assert list(row.receipts.order_by("order").values_list("status",flat=True))==["completed"]*3
    await verify()

def test_durable_sequence_exact_scope_and_replay(scope):
    from swarm.core.role_pipeline import begin_turn, transition_stage, replay_events
    c=scope
    a,b=stage("example_api_minimal"),stage("api_agent","output")
    assert put(c,[a,b]).status_code==200
    chat=ChatConversation.objects.get(pk="role-one")
    cursor=get(c).json()["cursor"]
    turn=begin_turn(chat.student_id,chat.pk,"support","journal-turn","raw")
    transition_stage(turn.pk,a["id"],"queued","running",input_text="raw")
    transition_stage(turn.pk,a["id"],"running","completed",output_text="new")
    events=replay_events(chat.student_id,chat.pk,"support",[a["id"]],cursor)
    assert [e["receipt"]["status"] for e in events]==["queued","running","completed"]
    assert [e["receipt"]["version"] for e in events]==[1,2,3]
    seqs=[e["seq"] for e in events]
    assert seqs==sorted(set(seqs))
    assert replay_events(chat.student_id,chat.pk,"support",[a["id"]],seqs[-1])==[]
    assert replay_events(chat.student_id,"role-two","support",[a["id"]],0) is None
    assert replay_events(chat.student_id,"role-other","support",[a["id"]],0) is None
    assert put(c,[b],1).status_code==200
    assert replay_events(chat.student_id,chat.pk,"support",[a["id"]],seqs[-1]) is None

@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_websocket_snapshot_incremental_and_cross_owner(monkeypatch):
    from channels.db import database_sync_to_async
    from channels.testing import WebsocketCommunicator
    from swarm.core import role_pipeline as p
    from swarm.role_pipeline_ws import RolePipelineConsumer
    from swarm.models import ConversationRolePlan, ConversationRoleStageReceipt
    @database_sync_to_async
    def setup():
        owner=get_user_model().objects.create_user(username="role-socket")
        other=get_user_model().objects.create_user(username="role-socket-other")
        chat=ChatConversation.objects.create(student=owner,agent_id="support",conversation_id="socket")
        a,b=stage("example_api_minimal"),stage("api_agent","output")
        ConversationRolePlan.objects.create(conversation=chat,revision=1,stages=[a,b])
        return owner,other,a,b
    owner,other,a,b=await setup()
    @database_sync_to_async
    def session_for(who):
        from django.test import Client
        client=Client()
        client.force_login(who)
        return client.session

    async def open_socket(who):
        ws=WebsocketCommunicator(RolePipelineConsumer.as_asgi(),"/ws/conversation-role-pipeline/")
        ws.scope["user"]=who
        ws.scope["session"]=await session_for(who)
        connected,_=await ws.connect()
        assert connected
        await ws.send_json_to(dict(type="subscribe",agent="support",conversation="socket",stage_ids=[a["id"]]))
        return ws
    wrong=await open_socket(other)
    denied=await wrong.receive_output()
    assert denied["type"]=="websocket.close" and denied["code"]==4403
    await wrong.disconnect()
    ws=await open_socket(owner)
    snap=await ws.receive_json_from()
    assert snap["type"]=="snapshot" and snap["stages"]==[a] and snap["cursor"]==0
    # Suppress same-process wake: the durable journal must deliver across worker boundaries.
    monkeypatch.setattr(p,"publish",lambda *args:None)
    turn=await database_sync_to_async(p.begin_turn)(owner.pk,"socket","support","ws-turn","raw")
    event=await ws.receive_json_from(timeout=3)
    assert event["type"]=="stage" and event["receipt"]["stage_id"]==a["id"] and event["receipt"]["status"]=="queued"
    await database_sync_to_async(p.transition_stage)(turn.pk,a["id"],"queued","running",input_text="raw")
    running=await ws.receive_json_from(timeout=3)
    assert running["receipt"]["status"]=="running" and running["seq"]>event["seq"]
    await ws.send_json_to({"type":"unsubscribe"})
    await ws.disconnect()
    assert await database_sync_to_async(ConversationRoleStageReceipt.objects.filter(turn=turn,stage_id=a["id"],status="running").exists)()
    await database_sync_to_async(p.transition_stage)(turn.pk,a["id"],"running","completed",output_text="done")
    fresh=await open_socket(owner)
    restored=await fresh.receive_json_from()
    assert len(restored["receipts"])==1 and restored["receipts"][0]["status"]=="completed"
    await fresh.disconnect()

def test_hidden_and_archived_bot_cannot_receive_role_payload(scope,monkeypatch):
    from swarm.core import agent_mailbox, agent_lifecycle
    c=scope
    monkeypatch.setattr(agent_mailbox,"hidden_ids_for_user",lambda user,strict=False: frozenset({"example_api_minimal"}))
    monkeypatch.setattr(agent_lifecycle,"catalog_archived_ids",lambda: {"api_agent"})
    assert put(c,[stage("example_api_minimal")]).status_code==400
    assert put(c,[stage("api_agent")]).status_code==400
    assert get(c).json()["stages"]==[]
    assert not {"example_api_minimal","api_agent","code_reviewer","codex"}&set(get(c).json()["eligible_bot_ids"])

@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_structured_reply_is_preserved_without_transform(monkeypatch):
    from channels.db import database_sync_to_async
    from swarm.core import role_pipeline as p
    from swarm.core.decision_question import format_decision_question
    from swarm.models import ConversationRolePlan, ConversationRoleStageReceipt
    @database_sync_to_async
    def setup():
        owner=get_user_model().objects.create_user(username="role-structured")
        chat=ChatConversation.objects.create(student=owner,agent_id="support",conversation_id="structured")
        ConversationRolePlan.objects.create(conversation=chat,revision=1,stages=[stage("chatbot","output")])
        return owner
    owner=await setup()
    async def never(*args):
        pytest.fail("Structured card must not reach the transform model")
    monkeypatch.setattr(p,"invoke_transform",never)
    turn=await p.RoleTurn.open(owner,"structured","support","turn","raw")
    card=format_decision_question(ask="Choose",choices=["A","B"])
    assert await turn.run("output",card)==card
    @database_sync_to_async
    def verify():
        row=ConversationRoleStageReceipt.objects.get(turn=turn.turn)
        assert row.status=="blocked" and row.error_code=="structured_reply_preserved"
    await verify()

@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_real_durable_consumer_applies_order_and_preserves_original(monkeypatch):
    from channels.db import database_sync_to_async
    from swarm.core import role_pipeline as p
    from swarm.views.responses_views import _consume_blueprint
    from swarm.models import ConversationRolePlan, ChatMessage
    @database_sync_to_async
    def setup():
        owner=get_user_model().objects.create_user(username="role-durable")
        chat=ChatConversation.objects.create(student=owner,agent_id="support",conversation_id="durable")
        ConversationRolePlan.objects.create(conversation=chat,revision=1,stages=[stage("api_agent"),stage("chatbot","output")])
        ChatMessage.objects.create(conversation=chat,sender="user",content="original")
        return owner
    owner=await setup()
    seen=[]
    class Blueprint:
        kind="api"
        async def run(self,messages,**kwargs):
            assert kwargs.get("role_pipeline_turn") is True
            seen.append(("main",messages[-1]["content"]))
            yield {"messages":[{"role":"assistant","content":"main answer"}],"final":True}
    async def transform(owner,st,text):
        seen.append((st["direction"],text))
        return text+" transformed","fixture-model","fixture-profile"
    monkeypatch.setattr(p,"invoke_transform",transform)
    answer,_=await _consume_blueprint(Blueprint(),[{"role":"user","content":"original"}],
                      role_scope=(owner,"durable","support","job-receipt","original",False),seat_id="support")
    assert seen==[("input","original"),("main","original transformed"),("output","main answer")]
    assert answer=="main answer transformed"
    assert await database_sync_to_async(ChatMessage.objects.filter(conversation_id="durable",sender="user",content="original").exists)()
    assert await database_sync_to_async(ChatMessage.objects.filter(conversation_id="durable",sender="user").count)()==1
    with pytest.raises(p.RolePipelineError):
        await _consume_blueprint(Blueprint(),[{"role":"user","content":"original"}],
                        role_scope=(owner,"durable","support","job-receipt","original",False),seat_id="support")
    assert len(seen)==3

@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_gate_refuses_intermediate_without_publishing_or_dispatching_next(monkeypatch):
    from channels.db import database_sync_to_async
    from swarm.core import role_pipeline as p
    from swarm.core.filter_turn import FilterBlocked
    from swarm.models import ConversationRolePlan, ConversationRoleStageReceipt
    @database_sync_to_async
    def setup():
        who=get_user_model().objects.create_user(username="role-gate")
        chat=ChatConversation.objects.create(student=who,agent_id="support",conversation_id="gate")
        ConversationRolePlan.objects.create(conversation=chat,revision=1,stages=[stage("api_agent"),stage("chatbot")])
        return who
    owner=await setup()
    seen=[]
    async def invoke(owner,st,text):
        seen.append(st["agent_id"])
        return "BLOCKED TRANSFORM","fixture-model","fixture-profile"
    async def gate(text):
        if text=="BLOCKED TRANSFORM":
            raise FilterBlocked("Gate refusal","filter_in")
    monkeypatch.setattr(p,"invoke_transform",invoke)
    turn=await p.RoleTurn.open(owner,"gate","support","turn","raw")
    with pytest.raises(FilterBlocked):
        await turn.run("input","raw",validate=gate)
    assert seen==["api_agent"]
    @database_sync_to_async
    def verify():
        rows=list(ConversationRoleStageReceipt.objects.filter(turn=turn.turn).order_by("order"))
        assert [r.status for r in rows]==["blocked","blocked"]
        assert not rows[0].approved_output and not rows[0].output_hash
    await verify()

def test_exact_stage_profile_refuses_dangling_or_fallback():
    from types import SimpleNamespace
    from swarm.core.role_pipeline import exact_stage_profile, RolePipelineError
    for record, actual in (({"dispatch_model":"gone","dangling":True},"fallback"),({"dispatch_model":"wanted","dangling":False},"fallback")):
        bp=SimpleNamespace(agent_model_resolution=record,_resolve_llm_profile=lambda:actual)
        with pytest.raises(RolePipelineError):
            exact_stage_profile(bp)

@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_late_cancel_never_publishes_stage_output(monkeypatch):
    import asyncio
    from channels.db import database_sync_to_async
    from swarm.core import role_pipeline as p
    from swarm.models import ConversationRolePlan, ConversationRoleStageReceipt
    @database_sync_to_async
    def setup():
        who=get_user_model().objects.create_user(username="role-stop")
        chat=ChatConversation.objects.create(student=who,agent_id="support",conversation_id="stop")
        ConversationRolePlan.objects.create(conversation=chat,revision=1,stages=[stage("api_agent"),stage("chatbot","output")])
        return who
    owner=await setup()
    stopped=False
    async def invoke(owner,st,text):
        nonlocal stopped
        stopped=True
        return "late answer","fixture-model","fixture-profile"
    async def accept(_): pass
    monkeypatch.setattr(p,"invoke_transform",invoke)
    turn=await p.RoleTurn.open(owner,"stop","support","turn","raw")
    with pytest.raises(asyncio.CancelledError):
        await turn.run("input","raw",validate=accept,cancel_check=lambda:stopped)
    @database_sync_to_async
    def verify():
        rows=list(ConversationRoleStageReceipt.objects.filter(turn=turn.turn).order_by("order"))
        assert [r.status for r in rows]==["cancelled","cancelled"]
        assert not rows[0].approved_output
    await verify()

def test_exact_reply_link_reload_and_clear(scope):
    from django.db import transaction
    from swarm.core import role_pipeline as p
    from swarm.core.chat_repository import ChatRepository
    from swarm.core.chat_db import turn_from_row
    from swarm.models import ChatMessage, ConversationRoleTurn, ConversationRolePlan
    c=scope
    a=stage("api_agent","output")
    assert put(c,[a]).status_code==200
    chat=ChatConversation.objects.get(pk="role-one")
    turn=p.begin_turn(chat.student_id,chat.pk,"support","turn-link","original")
    p.transition_stage(turn.pk,a["id"],"queued","running",input_text="raw main")
    p.transition_stage(turn.pk,a["id"],"running","completed",output_text="final",approved=True)
    ConversationRoleTurn.objects.filter(pk=turn.pk).update(final_output_hash=p.digest("final"))
    row=ChatRepository.append_message(chat.student,"support",chat.pk,{"role":"assistant","content":"final",
        "produced_by":"api_agent","speaker_agent_id":"support","role_pipeline_turn_id":"turn-link","role_pipeline_main_producer":"support"})
    assert p.attach_reply(turn.pk,chat.student_id,chat.pk,"support",row.pk,"support")
    turn.refresh_from_db()
    assert turn.reply_id==row.pk
    assert turn_from_row(ChatMessage.objects.get(pk=row.pk))["role_pipeline_turn_id"]=="turn-link"
    ChatRepository.clear_thread(chat.student,chat.pk,agent_id="support")
    assert not ConversationRoleTurn.objects.filter(pk=turn.pk).exists()
    assert ConversationRolePlan.objects.get(conversation=chat).stages==[a]

def test_mismatched_canonical_user_admission_is_not_transformed(scope):
    from swarm.core.role_pipeline import begin_turn,RolePipelineError
    from swarm.models import ChatMessage, ConversationRoleTurn
    chat=ChatConversation.objects.get(pk="role-one")
    assert put(scope,[stage("api_agent")]).status_code==200
    ChatMessage.objects.create(conversation=chat,sender="user",content="canonical",
                               extra={"reply_link":{"id":"prompt"}})
    with pytest.raises(RolePipelineError):
        begin_turn(chat.student_id,chat.pk,"support","prompt","different",require_user_row=True)
    assert not ConversationRoleTurn.objects.filter(conversation=chat).exists()

@pytest.mark.django_db(transaction=True)
def test_postgres_concurrent_admission_revision_and_commit_order(monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from django.db import connection,close_old_connections
    from swarm.models import ConversationRolePlan, ConversationRoleEvent
    from swarm.core.role_pipeline import begin_turn,transition_stage
    if connection.vendor!="postgresql":
        pytest.skip("PostgreSQL row-lock proof")
    from swarm.views import role_pipeline as view
    monkeypatch.setattr(view,"exact_stage_profile",lambda bp:("fixture","fixture-model"))
    owner=get_user_model().objects.create_user(username="pg-role")
    chat=ChatConversation.objects.create(student=owner,agent_id="support",conversation_id="pg-role")
    a,b=stage("api_agent"),stage("chatbot","output")
    barrier=Barrier(2)
    def assign(stages):
        close_old_connections()
        try:
            c=APIClient();c.force_authenticate(owner)
            barrier.wait(5)
            return put(c,stages,conversation=chat.pk).status_code
        finally: close_old_connections()
    with ThreadPoolExecutor(2) as pool:
        results=[f.result(timeout=20) for f in [pool.submit(assign,[a,b]),pool.submit(assign,[b])]]
    assert sorted(results)==[200,409]
    plan=ConversationRolePlan.objects.get(conversation=chat)
    c=APIClient();c.force_authenticate(owner)
    assert put(c,[a,b],plan.revision,conversation=chat.pk).status_code==200
    barrier=Barrier(2)
    def begin():
        close_old_connections()
        try:
            barrier.wait(5)
            result=begin_turn(owner.pk,chat.pk,"support","same-turn","raw")
            return result.pk if result else None
        finally:close_old_connections()
    with ThreadPoolExecutor(2) as pool:
        runs=[f.result(timeout=20) for f in [pool.submit(begin),pool.submit(begin)]]
    assert sum(r is not None for r in runs)==1
    turn=next(r for r in runs if r is not None)
    barrier=Barrier(2)
    def transition(s):
        close_old_connections()
        try:
            barrier.wait(5)
            return transition_stage(turn,s["id"],"queued","running",input_text="raw")
        finally:close_old_connections()
    with ThreadPoolExecutor(2) as pool:
        results=[f.result(timeout=20) for f in [pool.submit(transition,a),pool.submit(transition,b)]]
    assert all(r and r["status"]=="running" for r in results)
    plan.refresh_from_db()
    events=list(ConversationRoleEvent.objects.filter(plan=plan).order_by("seq"))
    assert [e.seq for e in events]==[1,2,3,4]
    assert [e.receipt["status"] for e in events]==["queued","queued","running","running"]

@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_native_mux_api_alias_executes_assigned_roles_and_persists_provenance(monkeypatch,settings):
    from asgiref.sync import sync_to_async
    from channels.testing import WebsocketCommunicator
    from swarm.asgi import build_application
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.core import role_pipeline as p,usage_guardrails
    from swarm.models import ConversationRolePlan,ConversationRoleTurn,ChatMessage
    settings.ALLOWED_HOSTS=["testserver"]
    monkeypatch.delenv("SWARM_TEST_MODE",raising=False)
    monkeypatch.setattr(usage_guardrails,"shared_ledger",lambda:None)
    monkeypatch.setattr("swarm.core.agent_sessions.schedule_session_retitle",lambda *_args,**_kwargs:None)
    seen=[]
    async def transform(owner,st,text):
        seen.append((st["direction"],text))
        return text+" transformed","fixture-model","fixture-profile"
    async def main(self,messages,**kwargs):
        assert kwargs.get("role_pipeline_turn") is True
        seen.append(("main",messages[-1]["content"]))
        yield {"messages":[{"role":"assistant","content":"main response"}],"final":True}
    monkeypatch.setattr(p,"invoke_transform",transform)
    monkeypatch.setattr(ChatbotBlueprint,"run",main)
    @sync_to_async
    def setup():
        user=get_user_model().objects.create_user(username="native-role")
        chat=ChatConversation.objects.create(student=user,agent_id="api_agent",conversation_id="native-role")
        ConversationRolePlan.objects.create(conversation=chat,revision=1,stages=[stage("example_api_minimal"),stage("chatbot","output")])
        client=APIClient();client.force_login(user)
        owner=client.get("/v1/chat/composer-receipts/").data["owner"]
        return chat.pk,owner,client.cookies[settings.SESSION_COOKIE_NAME].value
    cid,owner,session=await setup()
    headers=[(b"host",b"testserver"),(b"origin",b"http://testserver"),(b"cookie",f"{settings.SESSION_COOKIE_NAME}={session}".encode())]
    mux=WebsocketCommunicator(build_application(),"/ws/spa/",headers=headers)
    assert (await mux.connect())[0]
    await mux.send_json_to({"kind":"subscribe","conversationId":cid,"blueprint":"api_agent"})
    for _ in range(10):
        if (await mux.receive_json_from(timeout=5))["kind"]=="spa.subscribed": break
    else: pytest.fail("No subscription acknowledgment")
    await mux.send_json_to({"kind":"chat.send","conversationId":cid,"blueprint":"api_agent",
        "message":"original","draft_owner":owner,"draft_conversation":cid,"client_send_id":str(uuid4())})
    for _ in range(30):
        frame=await mux.receive_json_from(timeout=5)
        if (frame.get("data") or {}).get("type")=="turn_finished": break
    await mux.disconnect()
    assert len(seen)==3 and seen[0]==("input","original") and seen[1][0]=="main" and seen[1][1].endswith("original transformed") and seen[2]==("output","main response")
    @sync_to_async
    def verify():
        turn=ConversationRoleTurn.objects.get(conversation_id=cid)
        assert turn.conversation.agent_id=="api_agent"
        assert turn.reply.content=="main response transformed"
        assert turn.reply.produced_by=="chatbot"
        assert turn.reply.speaker_agent_id=="api_agent"
        assert ChatMessage.objects.get(conversation_id=cid,sender="user").content=="original"
    await verify()


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
@pytest.mark.parametrize("revoked", ["before_subscribe", "after_unsubscribe", "during_snapshot"])
async def test_role_socket_drops_revoked_session_without_a_snapshot(revoked, monkeypatch):
    from channels.db import database_sync_to_async
    from channels.testing import WebsocketCommunicator
    from django.test import Client

    from swarm.models import ConversationRolePlan
    from swarm.role_pipeline_ws import RolePipelineConsumer

    @database_sync_to_async
    def setup():
        owner = get_user_model().objects.create_user(username="role-session-owner")
        client = Client()
        client.force_login(owner)
        chat = ChatConversation.objects.create(student=owner, agent_id="support", conversation_id="scope")
        assignment = stage("example_api_minimal")
        ConversationRolePlan.objects.create(conversation=chat, stages=[assignment])
        return owner, client.session, assignment

    owner, session, assignment = await setup()
    ws = WebsocketCommunicator(RolePipelineConsumer.as_asgi(), "/ws/conversation-role-pipeline/")
    ws.scope.update(user=owner, session=session)
    connected, _ = await ws.connect()
    assert connected
    selection = dict(type="subscribe", agent="support", conversation="scope", stage_ids=[assignment["id"]])

    if revoked == "after_unsubscribe":
        await ws.send_json_to(selection)
        assert (await ws.receive_json_from())["type"] == "snapshot"
        await ws.send_json_to({"type": "unsubscribe"})

    if revoked == "during_snapshot":
        previous_snapshot = RolePipelineConsumer._snapshot

        def snapshot_then_revoke(consumer, *args):
            snapshot = previous_snapshot(consumer, *args)
            session.delete()
            return snapshot

        monkeypatch.setattr(RolePipelineConsumer, "_snapshot", snapshot_then_revoke)
    else:
        await database_sync_to_async(session.delete)()

    await ws.send_json_to(selection)
    assert await ws.receive_output() == {"type": "websocket.close", "code": 4401}
    await ws.disconnect()


def test_role_scope_uses_current_resolver_not_a_stale_import(scope, monkeypatch):
    """A route resolving to a CLI now must not reuse a cached API resolver."""
    from swarm.views import utils as view_utils
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint

    async def current_cli(*args, **kwargs):
        return CliAgentBlueprint(config={})

    # Real scope/auth/seat-kind check still decides capability.
    with monkeypatch.context() as scoped:
        scoped.setattr(view_utils, "get_blueprint_instance", current_cli)
        response = get(scope)
        assert response.status_code == 400
        assert "cannot run an API transform" in str(response.data)

    response = get(scope)
    assert response.status_code == 200, response.data


def test_exact_profile_translates_forbidden_provider_to_role_validation():
    from types import SimpleNamespace
    from swarm.core.grok_route_policy import GrokRouteRequiresExplicitSelection
    from swarm.core.role_pipeline import RolePipelineError, exact_stage_profile

    def refuse():
        raise GrokRouteRequiresExplicitSelection("provider blocked")

    bp = SimpleNamespace(agent_model_resolution={"dispatch_model": "blocked"}, _resolve_llm_profile=refuse)
    with pytest.raises(RolePipelineError, match="provider blocked"):
        exact_stage_profile(bp)

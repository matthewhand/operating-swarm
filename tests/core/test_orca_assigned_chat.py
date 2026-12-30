"""Acceptance at the local native-chat boundary, including stale and duplicate attempts."""

import json
from types import SimpleNamespace
from pathlib import Path
from uuid import uuid4

import pytest

from swarm.remotes import orca_chat


@pytest.fixture
def binding(tmp_path, monkeypatch):
    chat, runtime, request = (str(uuid4()) for _ in range(3))
    (tmp_path / "assignments.json").write_text(
        json.dumps({"7": {"orca": {chat: runtime}}})
    )
    monkeypatch.setenv("SWARM_ORCA_CHAT_ROOT", str(tmp_path))
    user = SimpleNamespace(pk=7, is_authenticated=True)
    body = {"thread_id": chat, "prompt": "Ready?", "send_id": uuid4().hex}
    return user, body, runtime, request


def test_unassigned_chat_never_calls_cli(binding, monkeypatch):
    user, body, _, _ = binding
    monkeypatch.setattr(
        orca_chat, "_command", lambda *a, **kw: pytest.fail("unexpected CLI access")
    )
    for change in ({"thread_id": str(uuid4())}, {"thread_id": "invalid"}):
        assert not orca_chat.operate_chat(user, "orca", "orca-send", body | change).ok
    assert not orca_chat.operate_chat(user, "other", "orca-open", body).ok
    user.pk = 8
    assert not orca_chat.operate_chat(user, "orca", "orca-send", body).ok
    user.pk = 7
    user.is_authenticated = False
    assert not orca_chat.operate_chat(user, "orca", "orca-open", body).ok


@pytest.mark.parametrize(
    "condition",
    ["own", "shared", "failure", "wrong-chat", "stale-runtime", "lost-admission"],
)
def test_assigned_chat_confirms_only_own_turn(binding, monkeypatch, condition):
    user, body, runtime, request = binding
    body["prompt"] = "-- Ready?"
    chat = body["thread_id"]
    sends = []

    def command(args, deadline, max_bytes, env):
        op = args[2]
        assert args[-3:] == ["--environment", "local", "--json"]
        if op == "send":
            assert args[3:-3] == [f"orca_session_id:{chat}", "--text=-- Ready?"]
            sends.append(args)
            if condition == "lost-admission":
                raise orca_chat.orca_metadata.MetadataError("timeout")
            data = {
                "status": "accepted",
                "receipt": {
                    "kind": "chat",
                    "orcaSessionId": chat,
                    "requestId": request,
                },
            }
        elif op == "wait":
            assert args[3] == request
            data = {
                "status": "done",
                "requestId": request,
                "orcaSessionId": chat,
                "outcome": "failure" if condition == "failure" else "success",
                "turn": "shared" if condition == "shared" else "own",
            }
        else:
            assert op == "read"
            rows = (
                [
                    {"role": "user", "text": body["prompt"]},
                    {"role": "assistant", "text": "Ready."},
                ]
                if sends
                else []
            )
            data = {
                "kind": "chat",
                "orcaSessionId": str(uuid4()) if condition == "wrong-chat" else chat,
                "entries": rows,
            }
        rt = str(uuid4()) if condition == "stale-runtime" else runtime
        raw = json.dumps(
            {"_meta": {"runtimeId": rt}, "ok": True, "result": data}
        ).encode()
        return orca_chat.orca_metadata.CommandResult(0, raw)

    monkeypatch.setattr(
        orca_chat.orca_metadata, "resolve_host_orca_binary", lambda: "orca-ide"
    )
    monkeypatch.setattr(orca_chat.orca_metadata, "run_bounded", command)
    if condition == "own":
        invalid = orca_chat.operate_chat(
            user, "orca", "orca-send", body | {"prompt": "invalid\x00message"}
        )
        assert not invalid.ok
        assert "Enter a message" in invalid.detail
        assert not sends
    for _ in range(2):
        result = orca_chat.operate_chat(user, "orca", "orca-send", body)
        assert result.ok == (condition == "own")
    assert not orca_chat.operate_chat(
        user, "orca", "orca-send", body | {"prompt": "changed"}
    ).ok
    reentered = body | {"send_id": uuid4().hex}
    assert not orca_chat.operate_chat(user, "orca", "orca-send", reentered).ok
    assert len(sends) == (0 if condition in ("wrong-chat", "stale-runtime") else 1)


def test_revoked_owner_cannot_receive_delayed_reply(binding, monkeypatch, tmp_path):
    user, body, runtime, request = binding
    chat = body["thread_id"]

    def command(rt, op, *args, **kwargs):
        if op == "send":
            return {
                "status": "accepted",
                "receipt": {
                    "kind": "chat",
                    "orcaSessionId": chat,
                    "requestId": request,
                },
            }
        if op == "wait":
            (tmp_path / "assignments.json").write_text("{}")
            return {
                "requestId": request,
                "status": "done",
                "outcome": "success",
                "turn": "own",
                "orcaSessionId": chat,
            }
        rows = (
            []
            if orca_chat.assigned_chats(user, "orca")
            else [
                {"role": "user", "text": "Ready?"},
                {"role": "assistant", "text": "Ready."},
            ]
        )
        return {"kind": "chat", "orcaSessionId": chat, "entries": rows}

    monkeypatch.setattr(orca_chat, "_command", command)
    result = orca_chat.operate_chat(user, "orca", "orca-send", body)
    assert not result.ok and not result.data


def test_reopen_after_native_changes_and_retry_identity(binding, monkeypatch):
    user, body, runtime, request = binding
    chat = body["thread_id"]
    rows = []
    accepted = []

    def command(rt, op, *args, **kwargs):
        assert rt == runtime
        if op == "read":
            return {"kind": "chat", "orcaSessionId": chat, "entries": rows.copy()}
        if op == "send":
            native_id = request if not accepted else str(uuid4())
            accepted.append(native_id)
            rows.extend(
                [
                    {"role": "user", "text": args[-1].removeprefix("--text=")},
                    {"role": "assistant", "text": "Ready."},
                ]
            )
            return {
                "status": "accepted",
                "receipt": {
                    "kind": "chat",
                    "orcaSessionId": chat,
                    "requestId": native_id,
                },
            }
        assert op == "wait" and args[0] == accepted[-1]
        return {
            "requestId": args[0],
            "status": "done",
            "outcome": "success",
            "turn": "own",
            "orcaSessionId": chat,
        }

    monkeypatch.setattr(orca_chat, "_command", command)

    def send(payload):
        return orca_chat.operate_chat(user, "orca", "orca-send", payload)

    first = send(body)
    assert first.ok and first.data["request_id"] == request
    rows.extend(
        [
            {"role": "user", "text": "From native"},
            {"role": "assistant", "text": "Native response"},
        ]
    )
    second = body | {"send_id": uuid4().hex, "view": first.data["view"]}
    assert not send(second).ok
    assert not send(body).ok
    assert accepted == [request]
    reopened = orca_chat.operate_chat(user, "orca", "orca-open", body)
    assert reopened.ok and reopened.data["confirmed_send"] == body["send_id"]
    fresh = second | {"view": reopened.data["view"]}
    reply = send(fresh)
    assert reply.ok and reply.data["request_id"] == accepted[1] != request
    assert send(fresh).data["request_id"] == accepted[1]
    assert not send(body).ok
    assert len(accepted) == 2


def test_admission_is_never_resolved_using_latest_other_send(binding, monkeypatch):
    user, body, _, request = binding
    chat = body["thread_id"]
    sent = False
    latest = orca_chat._latest

    def command(rt, op, *args, **kwargs):
        nonlocal sent
        if op == "read":
            rows = (
                [
                    {"role": "user", "text": body["prompt"]},
                    {"role": "assistant", "text": "Ready."},
                ]
                if sent
                else []
            )
            return {"kind": "chat", "orcaSessionId": chat, "entries": rows}
        if op == "send":
            sent = True
            return {
                "status": "accepted",
                "receipt": {
                    "kind": "chat",
                    "orcaSessionId": chat,
                    "requestId": request,
                },
            }
        assert op == "wait" and args[0] == request
        return {
            "requestId": request,
            "status": "done",
            "outcome": "success",
            "turn": "own",
            "orcaSessionId": chat,
        }

    def concurrent(db, scope):
        if sent:
            pytest.fail("The latest send may already be another browser's attempt")
        return latest(db, scope)

    monkeypatch.setattr(orca_chat, "_command", command)
    monkeypatch.setattr(orca_chat, "_latest", concurrent)
    result = orca_chat.operate_chat(user, "orca", "orca-send", body)
    assert result.ok and result.data["request_id"] == request


def test_named_orca_routes_are_fenced_by_remote_and_runtime(binding, monkeypatch, tmp_path):
    user, body, runtime, _ = binding
    other_runtime = str(uuid4())
    first = str(tmp_path / "first-orca")
    second = str(tmp_path / "second-orca")
    routes = tmp_path / "routes.json"
    routes.write_text(json.dumps({
        "orca": {"launcher": first, "runtime_id": runtime},
        "orca-second": {"launcher": second, "runtime_id": other_runtime},
    }))
    monkeypatch.setenv("SWARM_ORCA_ROUTES_FILE", str(routes))
    monkeypatch.setattr(orca_chat.orca_metadata, "is_runnable_cli_binary", lambda p: p in {first, second})
    seen = []

    def run(args, *_):
        seen.append(args[0])
        return orca_chat.orca_metadata.CommandResult(0, json.dumps({
            "ok": True,
            "_meta": {"runtimeId": runtime},
            "result": {"kind": "chat", "orcaSessionId": body["thread_id"], "entries": []},
        }).encode(), b"")

    monkeypatch.setattr(orca_chat.orca_metadata, "run_bounded", run)
    assert orca_chat.operate_chat(user, "orca", "orca-open", body).ok
    assert not orca_chat.operate_chat(user, "orca-second", "orca-open", body).ok
    assert seen == [first]

    assignments = Path(orca_chat.os.environ["SWARM_ORCA_CHAT_ROOT"]) / "assignments.json"
    assignments.write_text(json.dumps({"7": {
        "orca-second": {body["thread_id"]: other_runtime},
        "orca-unconfigured": {body["thread_id"]: runtime},
    }}))
    assert not orca_chat.operate_chat(user, "orca-second", "orca-open", body).ok
    assert not orca_chat.operate_chat(user, "orca-unconfigured", "orca-open", body).ok
    assert seen == [first, second]


def test_named_orca_health_refuses_wrong_runtime_before_collecting_inventory(monkeypatch, tmp_path):
    metadata = orca_chat.orca_metadata
    configured_runtime, actual_runtime = str(uuid4()), str(uuid4())
    routes = tmp_path / "routes.json"
    launcher = str(tmp_path / "orca-cli")
    routes.write_text(json.dumps({"orca": {"launcher": launcher, "runtime_id": configured_runtime}}))
    monkeypatch.setattr(metadata, "is_runnable_cli_binary", lambda path: path == launcher)
    seen = []

    def run(args, *_):
        seen.append(args[1])
        envelope = {
            "ok": True,
            "_meta": {"runtimeId": actual_runtime},
            "result": {"runtime": {"runtimeId": actual_runtime, "reachable": True, "state": "ready"}},
        }
        return metadata.CommandResult(0, json.dumps(envelope).encode(), b"")

    env = {"SWARM_ORCA_ROUTES_FILE": str(routes)}
    status = metadata.collect_metadata(remote_id="orca", env=env, runner=run)
    assert status["status"] == "unknown"
    assert status["reason"] == "runtime_mismatch"
    assert seen == ["status"]
    missing = metadata.collect_metadata(remote_id="missing", env=env, runner=run)
    assert missing["reason"] == "route_unavailable"
    assert seen == ["status"]


def test_exact_terminal_compaction_failure_is_reconciled_without_replaying(binding, monkeypatch):
    user, body, runtime, request = binding
    chat=body["thread_id"]
    rows=[]
    admissions=[]
    def command(rt, op, *args, **kwargs):
        assert rt==runtime
        if op=="read":
            return {"kind":"chat","orcaSessionId":chat,"entries":rows.copy()}
        if op=="send":
            rid=request if not admissions else str(uuid4())
            admissions.append(rid)
            rows.append({"kind":"message","role":"user","text":args[-1].removeprefix("--text=")})
            if len(admissions)==1:
                rows.append({"kind":"error","text":"Compaction summary reached the output token limit"})
            else:
                rows.append({"kind":"message","role":"assistant","text":"Fresh answer"})
            return {"status":"accepted","receipt":{"kind":"chat","orcaSessionId":chat,"requestId":rid}}
        assert op=="wait" and args[0]==admissions[-1]
        return {"requestId":args[0],"orcaSessionId":chat,"status":"done","turn":"own",
                "outcome":"failure" if len(admissions)==1 else "success"}
    monkeypatch.setattr(orca_chat,"_command",command)
    first=orca_chat.operate_chat(user,"orca","orca-send",body)
    assert first.ok and first.data["outcome"]=="failure"
    assert first.data["failed_send"]==body["send_id"] and not first.data["confirmed_send"]
    assert first.data["entries"]==[
        {"role":"user","text":body["prompt"]},
        {"role":"status","text":"Orca could not compact the conversation within the output token limit. No model reply was received.","code":"compaction_output_limit"},
    ]
    reopened=orca_chat.operate_chat(user,"orca","orca-open",body)
    assert reopened.ok and not reopened.data["pending"] and reopened.data["failed_send"]==body["send_id"]
    assert orca_chat.operate_chat(user,"orca","orca-send",body).data["failed_send"]==body["send_id"]
    assert admissions==[request]
    fresh=body|{"send_id":uuid4().hex,"prompt":"New explicit turn","view":reopened.data["view"]}
    second=orca_chat.operate_chat(user,"orca","orca-send",fresh)
    assert second.ok and second.data["outcome"]=="success"
    assert second.data["confirmed_send"]==fresh["send_id"] and not second.data["failed_send"]
    assert len(admissions)==2


@pytest.mark.parametrize("turn_status,turn_owner,turn_outcome",[
    ("timed_out","own","failure"),("done","shared","failure"),("done","own","unknown")
])
def test_typed_error_without_exact_own_terminal_failure_stays_unconfirmed(binding, monkeypatch, turn_status,turn_owner,turn_outcome):
    user,body,_,request=binding;chat=body["thread_id"]
    rows=[];count=0
    def command(rt,op,*args,**kwargs):
        nonlocal count
        if op=="read":return {"kind":"chat","orcaSessionId":chat,"entries":rows.copy()}
        if op=="send":
            count+=1;rows.extend([{"kind":"message","role":"user","text":body["prompt"]},{"kind":"error","text":"RAW_SECRET_TEST_BODY"}])
            return {"status":"accepted","receipt":{"kind":"chat","orcaSessionId":chat,"requestId":request}}
        return {"requestId":request,"orcaSessionId":chat,"status":turn_status,"turn":turn_owner,"outcome":turn_outcome}
    monkeypatch.setattr(orca_chat,"_command",command)
    assert not orca_chat.operate_chat(user,"orca","orca-send",body).ok
    r=orca_chat.operate_chat(user,"orca","orca-open",body)
    assert r.ok and r.data["pending"] and not r.data.get("failed_send")
    assert "RAW_SECRET_TEST_BODY" not in str(r.data)
    assert not orca_chat.operate_chat(user,"orca","orca-send",body|{"send_id":uuid4().hex,"view":r.data["view"]}).ok
    assert count==1


def test_native_history_limit_with_prior_typed_error_does_not_block_new_turn(binding, monkeypatch):
    user,body,_,request=binding
    chat=body["thread_id"]
    rows=[{"kind":"message","role":"user" if i%2==0 else "assistant","text":str(i)} for i in range(36)]
    rows+= [{"kind":"message","role":"user","text":"Prior failed request"},{"kind":"error","text":"Compaction summary reached the output token limit"},
            {"kind":"message","role":"user","text":"Prior fresh request"},{"kind":"message","role":"assistant","text":"Prior fresh reply"}]
    def command(rt,op,*args,**kwargs):
        if op=="read":return {"kind":"chat","orcaSessionId":chat,"entries":rows[-40:]}
        if op=="send":
            rows.extend([{"kind":"message","role":"user","text":body["prompt"]},{"kind":"message","role":"assistant","text":"Confirmed"}])
            return {"status":"accepted","receipt":{"kind":"chat","orcaSessionId":chat,"requestId":request}}
        return {"requestId":request,"orcaSessionId":chat,"status":"done","turn":"own","outcome":"success"}
    monkeypatch.setattr(orca_chat,"_command",command)
    opened=orca_chat.operate_chat(user,"orca","orca-open",body)
    assert opened.ok
    sent=orca_chat.operate_chat(user,"orca","orca-send",body|{"view":opened.data["view"]})
    assert sent.ok and sent.data["confirmed_send"]==body["send_id"]


def test_native_question_projection_blocks_generic_send_but_can_resume_after_native_resolution(binding, monkeypatch):
    user,body,rt,request=binding;chat=body["thread_id"]
    # This is the actual public agent.read projection: no native question id,
    # options, action token or revision. Deliberately do not invent these.
    rows=[{"kind":"message","role":"user","text":"Native request"},
          {"kind":"question","text":"Which environment should I use?","pending":True}]
    calls=[]
    def command(runtime,op,*args,**kwargs):
        assert runtime==rt
        if op=="read":return {"kind":"chat","orcaSessionId":chat,"entries":rows.copy()}
        if op=="send":
            calls.append(args)
            rows.append({"kind":"message","role":"user","text":args[-1].removeprefix("--text=")})
            rows.append({"kind":"question","text":"One last preference?","pending":False})
            rows.append({"kind":"message","role":"assistant","text":"**Ready**\n\n```python\nprint('ok')\n```"})
            return {"status":"accepted","receipt":{"kind":"chat","orcaSessionId":chat,"requestId":request}}
        return {"requestId":request,"orcaSessionId":chat,"status":"done","turn":"own","outcome":"success"}
    monkeypatch.setattr(orca_chat,"_command",command)
    open1=orca_chat.operate_chat(user,"orca","orca-open",body)
    assert open1.ok and not open1.data["pending"] and open1.data["native_prompt_pending"]
    assert open1.data["entries"][-1]=={"role":"question","text":"Which environment should I use?","pending":True}
    blocked=orca_chat.operate_chat(user,"orca","orca-send",body|{"view":open1.data["view"]})
    assert not blocked.ok and not calls and "Answer" in blocked.detail
    rows[-1]["pending"]=False
    open2=orca_chat.operate_chat(user,"orca","orca-open",body)
    assert open2.ok and not open2.data["native_prompt_pending"] and open2.data["view"]!=open1.data["view"]
    result=orca_chat.operate_chat(user,"orca","orca-send",body|{"view":open2.data["view"]})
    assert result.ok and result.data["confirmed_send"]==body["send_id"] and len(calls)==1
    assert result.data["entries"][-1]["text"]=="**Ready**\n\n```python\nprint('ok')\n```"


@pytest.mark.parametrize("prior_error", [False, True])
def test_resolved_question_at_full_native_window_confirms_the_exact_send(binding, monkeypatch, prior_error):
    user, body, runtime, request = binding
    chat = body["thread_id"]
    rows = [{"role": "user" if i % 2 == 0 else "assistant", "text": str(i)} for i in range(40)]
    if prior_error:
        rows[-1] = {"kind": "error", "text": "Earlier terminal error"}
    admits = []

    def command(rt, op, *args, **kwargs):
        assert rt == runtime
        if op == "read":
            return {"kind": "chat", "orcaSessionId": chat, "entries": rows[-int(args[-1]):]}
        if op == "send":
            admits.append(args)
            rows.extend([
                {"role": "user", "text": body["prompt"]},
                {"kind": "question", "text": "Continue?", "pending": False},
                {"role": "assistant", "text": "Completed"},
            ])
            return {"status": "accepted", "receipt": {"kind": "chat", "orcaSessionId": chat, "requestId": request}}
        return {"requestId": request, "orcaSessionId": chat, "status": "done", "turn": "own", "outcome": "success"}

    monkeypatch.setattr(orca_chat, "_command", command)
    opened = orca_chat.operate_chat(user, "orca", "orca-open", body)
    result = orca_chat.operate_chat(user, "orca", "orca-send", body | {"view": opened.data["view"]})
    assert result.ok and result.data["confirmed_send"] == body["send_id"]
    assert len(result.data["entries"]) == 40
    assert orca_chat.operate_chat(user, "orca", "orca-open", body).data["view"] == result.data["view"]
    replay = orca_chat.operate_chat(user, "orca", "orca-send", body)
    assert replay.ok and replay.data["confirmed_send"] == body["send_id"]
    assert len(admits) == 1


@pytest.mark.parametrize("outcome", ["success", "failure"])
def test_exact_own_terminal_receipt_reconciles_multiple_assistant_fragments(binding, monkeypatch, outcome):
    user, body, runtime, request = binding
    chat=body["thread_id"]
    rows=[]
    admissions=[]
    def command(rt, op, *args, **kwargs):
        assert rt==runtime
        if op=="read":
            return {"kind":"chat","orcaSessionId":chat,"entries":rows.copy()}
        if op=="send":
            admissions.append(request)
            rows.extend([
                {"kind":"message","role":"user","text":body["prompt"]},
                {"kind":"message","role":"assistant","text":"Working on it"},
                {"kind":"tool","name":"edit","state":"completed"},
                {"kind":"message","role":"assistant","text":"Changed source"},
                {"kind":"tool","name":"shell","state":"completed"},
                {"kind":"error","text":"RAW_INTERNAL_ERROR"} if outcome=="failure" else
                {"kind":"message","role":"assistant","text":"Tests passed"},
            ])
            return {"status":"accepted","receipt":{"kind":"chat","orcaSessionId":chat,"requestId":request}}
        assert op=="wait" and args[0]==request
        return {"requestId":request,"orcaSessionId":chat,"status":"done","turn":"own","outcome":outcome}
    monkeypatch.setattr(orca_chat,"_command",command)
    result=orca_chat.operate_chat(user,"orca","orca-send",body)
    assert result.ok and result.data["outcome"]==outcome and not result.data["pending"]
    key="failed_send" if outcome=="failure" else "confirmed_send"
    assert result.data[key]==body["send_id"]
    assert len([r for r in result.data["entries"] if r["role"]=="assistant"])==(2 if outcome=="failure" else 3)
    if outcome=="failure":
        assert "RAW_INTERNAL_ERROR" not in str(result.data)
        assert "partial" in result.data["entries"][-1]["text"].lower()
        assert "no model reply" not in result.detail.lower()
    opened=orca_chat.operate_chat(user,"orca","orca-open",body)
    assert opened.ok and not opened.data["pending"] and opened.data[key]==body["send_id"]
    again=orca_chat.operate_chat(user,"orca","orca-send",body)
    assert again.ok and again.data[key]==body["send_id"]
    assert admissions==[request]


@pytest.mark.parametrize("intervening", [
    {"kind":"message","role":"user","text":"Another user message"},
    {"kind":"error","text":"Earlier terminal error"},
    {"kind":"approval","text":"Still pending","pending":True},
])
def test_partial_terminal_does_not_skip_intervening_boundary(binding, monkeypatch, intervening):
    user,body,rt,request=binding;chat=body["thread_id"];rows=[];admissions=[]
    def command(runtime, op, *args, **kwargs):
        assert runtime==rt
        if op=="read":return {"kind":"chat","orcaSessionId":chat,"entries":rows.copy()}
        if op=="send":
            admissions.append(request)
            rows.extend([{"kind":"message","role":"user","text":body["prompt"]},
                         {"kind":"message","role":"assistant","text":"Partial result"},intervening,
                         {"kind":"error","text":"Terminal error"}])
            return {"status":"accepted","receipt":{"kind":"chat","orcaSessionId":chat,"requestId":request}}
        return {"requestId":request,"orcaSessionId":chat,"status":"done","turn":"own","outcome":"failure"}
    monkeypatch.setattr(orca_chat,"_command",command)
    assert not orca_chat.operate_chat(user,"orca","orca-send",body).ok
    assert orca_chat.operate_chat(user,"orca","orca-open",body).data["pending"]
    assert admissions==[request]

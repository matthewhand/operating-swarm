import httpx,json,time,hashlib,sys
if sys.argv[1:] != ["--record-local"]:
    raise SystemExit("Explicit --record-local required; no default inference.")
from pathlib import Path
from helpers.model_replay import FORMAT,key
from helpers.model_replay_record import read_recording_config

BASE, M = read_recording_config()
P = "/v1/chat/completions"
identity = hashlib.sha256(("llamacpp:" + M).encode()).hexdigest()
V = "recorded-local/" + identity[:16] + "/v1"


def alias(x):
    # Repository policy forbids host/model topology. Keep exact event IDs,
    # tool deltas and content; replace only the upstream model field.
    if isinstance(x, dict):
        return {k: ("fixture-local-model" if k == "model" and v == M else alias(v)) for k,v in x.items()}
    if isinstance(x, list):
        return [alias(v) for v in x]
    return x

tools=[dict(type="function",function=dict(name="fixture_lookup",description="Return a fixed synthetic color",parameters=dict(type="object",properties={},additionalProperties=False)))]
base=dict(model=M,messages=[dict(role="user",content="Use fixture_lookup exactly once to obtain a color. After the tool result, answer only with the returned color.")],seed=17,temperature=0,max_tokens=96)
first={**base,"tools":tools,"tool_choice":{"type":"function","function":{"name":"fixture_lookup"}},"stream":True}
def case(req,result,status=200,kind="json"):
    req = alias(req)
    return dict(path=P,request=req,request_key=key(P,req,V),status=status,response_type=kind,response=alias(result))
start=time.monotonic()
with httpx.Client(trust_env=False,timeout=120) as c:
    models=c.get(BASE+"/v1/models").raise_for_status().json()
    if not any(x.get("id")==M and x.get("owned_by")=="llamacpp" for x in models["data"]):
        raise SystemExit("Local model identity did not match recording config.")
    events=[]
    with c.stream("POST",BASE+P,json=first) as resp:
        resp.raise_for_status()
        for line in resp.iter_lines():
            if line.startswith("data: ") and line[6:]!="[DONE]":
                events.append(json.loads(line[6:]))
    call_id=""; arg=""; name=""
    for e in events:
        for choice in e.get("choices",[]):
            for t in choice.get("delta",{}).get("tool_calls",[]):
                if t.get("index",0)!=0:
                    raise SystemExit("Unexpected parallel tool call; recording refused.")
                call_id+=t.get("id","") or ""
                name+=t.get("function",{}).get("name","") or ""
                arg+=t.get("function",{}).get("arguments","") or ""
    if not (call_id and name=="fixture_lookup" and json.loads(arg)=={}):
        raise SystemExit("Unexpected tool call; recording refused.")
    second={**base,"messages":[*base["messages"],dict(role="assistant",tool_calls=[dict(id=call_id,type="function",function=dict(name=name,arguments=arg))]),dict(role="tool",tool_call_id=call_id,content="BLUE")]}
    result=c.post(BASE+P,json=second).raise_for_status().json()
    answer=result["choices"][0]["message"]["content"]
    if not (isinstance(answer,str) and answer.strip().upper()=="BLUE"):
        raise SystemExit("Unexpected fixture answer; recording refused.")
    fixture=dict(format=FORMAT,provenance="local-model-synthetic-prompt",model_revision=V,recording=dict(model="fixture-local-model",model_identity_sha256=identity,provider="llamacpp",seed=17,temperature=0,max_tokens_per_call=96,elapsed_s=round(time.monotonic()-start,2)),cases=[case(first,events,kind="sse"),case(second,result)])
    path=Path("tests/fixtures/model-replay/local-tool-turn.candidate.json")
    payload = json.dumps(fixture,indent=2)+"\n"
    if M in payload or BASE in payload:
        raise SystemExit("Unexpected deployment identity in fixture; recording not saved.")
    path.write_text(payload)
    print("Recorded",len(events),"SSE events, 2 requests, answer",answer.strip(),"sha256",hashlib.sha256(path.read_bytes()).hexdigest(),"elapsed",fixture["recording"]["elapsed_s"])

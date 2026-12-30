import asyncio,hashlib,json,httpx,sys
if sys.argv[1:] != ["--record-ask-user"]:
    raise SystemExit("Explicit --record-ask-user required.")
from pathlib import Path
from openai import AsyncOpenAI
from helpers.ask_user_replay_journey import run_question
from helpers.model_replay import FORMAT,key
from helpers.model_replay_record import read_recording_config
BASE,M=read_recording_config(); A="fixture-local-model"; P="/v1/chat/completions"
identity=hashlib.sha256(("llamacpp:"+M).encode()).hexdigest(); V="recorded-local/"+identity[:16]+"/v1"
def alias(x):
    if isinstance(x,dict):return {k:(A if k=="model" and v==M else alias(v)) for k,v in x.items()}
    if isinstance(x,list):return [alias(v) for v in x]
    return x
async def main():
    cases=[]
    async with httpx.AsyncClient(trust_env=False,timeout=30) as local:
        models=(await local.get(BASE+"/v1/models")).raise_for_status().json()
        if not any(x.get("id")==M and x.get("owned_by")=="llamacpp" for x in models["data"]):
            raise SystemExit("Local model identity did not match recording config.")
        async def route(req):
            if not (req.url.host=="model.invalid" and req.url.path==P and req.method=="POST" and len(cases)<2):
                raise AssertionError("Unexpected model recording request.")
            body=json.loads(req.content)
            internal={**body,"model":M}
            r=(await local.post(BASE+P,json=internal)).raise_for_status()
            response=alias(r.json()); request=alias(body)
            cases.append(dict(path=P,request=request,request_key=key(P,request,V),status=200,response_type="json",response=response))
            return httpx.Response(200,json=response)
        async with AsyncOpenAI(api_key="fixture-key",base_url="https://model.invalid/v1",http_client=httpx.AsyncClient(transport=httpx.MockTransport(route),trust_env=False),max_retries=0) as sdk:
            events,answer=await run_question(sdk,A)
    if len(cases)!=2:
        raise SystemExit("Unexpected recording length.")
    f=dict(format=FORMAT,provenance="local-model-synthetic-prompt",model_revision=V,recording=dict(model=A,provider="llamacpp",model_identity_sha256=identity,seed=17,temperature=0,max_tokens_per_call=256),cases=cases)
    path=Path("tests/fixtures/model-replay/ask-user.candidate.json")
    payload=json.dumps(f,indent=2)+"\n"
    if M in payload or BASE in payload:
        raise SystemExit("Unexpected deployment identity in fixture; recording not saved.")
    path.write_text(payload)
    print("2 requests, real SDK AskUserSession event, choice blue, SHA",hashlib.sha256(path.read_bytes()).hexdigest())
asyncio.run(main())

"""Session continuity on the OpenAI Responses surface — the prove.

Why this file exists
--------------------
Completions can *look* stateful while the client resends ``messages[]`` every
turn. Responses cannot fake that: turn 2 carries only new input plus
``previous_response_id``, and the prior transcript has to come from the server's
own store. So the discriminating question is not "does turn 2 mention the
codeword" but "does the model receive the codeword when — and only when — the
client sends the reference".

Three tests, one model, one store:

* ``test_responses_recall_needs_the_reference`` — the positive AND the negative,
  against the same client, the same store and the same question. The negative is
  the only half that proves anything: without it, a client that quietly resent
  the transcript would pass the positive. Its realness is pinned by the
  assertions that run *before* it — the same question with the reference present
  does recall, and the store demonstrably holds the codeword — so "no codeword"
  can only mean "no replay", never "a fixture that could not have said it".
* ``test_chat_completions_cannot_recall`` — the same model driven through
  ``/v1/chat/completions`` instead. The two tests differ in exactly one thing,
  the endpoint, and the answers differ. That difference is the whole claim.
* ``TestContinuationOwnership`` — a foreign principal must not be able to
  *continue* someone else's ``resp_`` by quoting its id, which is the IDOR
  equivalent of reading it.

The model is a local stand-in rather than a provider: it answers strictly from
the ``messages`` argument of ``run()`` and keeps no state between calls, so every
fact in its answer arrived through the request. That is what makes the negative
decidable offline.
"""

from __future__ import annotations

import json

import pytest
from asgiref.sync import sync_to_async
from django.contrib.auth import get_user_model
from django.test import AsyncClient
from django.urls import reverse

from swarm.core import responses_store

MODEL = "recorder"
INSTRUCT = "remember the codeword: pelican"
RECALL = "what was the codeword?"
CODEWORD = "pelican"


class _ContextModel:
    """A model that answers only from the messages it was handed.

    It keeps nothing between calls. Every fact in an answer arrived through the
    ``messages`` argument of ``run()`` — which is exactly the property under
    test, and why the negative below is a real negative rather than a fixture
    that happens not to know the codeword.
    """

    def __init__(self) -> None:
        self.seen: list[list[dict]] = []

    async def run(self, messages, stream=False, user_id=None):
        self.seen.append([dict(m) for m in messages])
        answer = "context: " + " | ".join(
            f"{m.get('role')}={m.get('content')}" for m in messages
        )
        yield {"messages": [{"role": "assistant", "content": answer}], "final": True}

    @property
    def last_input(self) -> list[str]:
        return [str(m.get("content", "")) for m in self.seen[-1]]


@pytest.fixture
def model(monkeypatch):
    """Route both OpenAI-shaped surfaces to the context model."""
    recorder = _ContextModel()

    async def _instance(_name, params=None):
        return recorder

    for module in ("swarm.views.responses_views", "swarm.views.chat_views"):
        monkeypatch.setattr(f"{module}.get_blueprint_instance", _instance)
        monkeypatch.setattr(f"{module}.validate_model_access", lambda *a, **k: True)
    return recorder


async def _post(async_client, url, payload):
    return await async_client.post(
        url, data=json.dumps(payload), content_type="application/json", SERVER_NAME="localhost"
    )


@pytest.mark.django_db(transaction=True)
class TestResponsesSessionContinuity:
    @pytest.fixture(autouse=True)
    def _isolate(self, monkeypatch, tmp_path):
        monkeypatch.setenv("SWARM_TEST_MODE", "1")
        monkeypatch.setenv("SWARM_RESPONSES_DIR", str(tmp_path))

    async def _responses(self, async_client, payload):
        resp = await _post(async_client, reverse("responses"), payload)
        assert resp.status_code == 200, resp.content
        return json.loads(resp.content)

    @pytest.mark.asyncio
    async def test_responses_recall_needs_the_reference(self, async_client, model):
        first = await self._responses(
            async_client, {"model": MODEL, "input": INSTRUCT, "store": True}
        )
        first_id = first["id"]
        assert first_id.startswith("resp_")
        assert CODEWORD in first["output_text"]

        # --- positive: ONLY the recall prompt plus the reference. No prior user or
        # assistant turn appears in `input` — the request body has one `input`
        # key, so nothing else in it could carry the transcript.
        recall = await self._responses(
            async_client,
            {"model": MODEL, "input": RECALL, "previous_response_id": first_id},
        )
        assert recall["previous_response_id"] == first_id
        assert recall["id"] != first_id
        assert CODEWORD in recall["output_text"], (
            "the reference did not replay the stored transcript into the model"
        )
        # The replay reached the model as messages: the instruct turn, the reply
        # it got, then the new question. That ordering is server-side assembly.
        assert model.last_input == [
            INSTRUCT,
            first["output_text"],
            RECALL,
        ]

        # The store really does hold the codeword under this id — without this,
        # the negative below could be explained by the first turn never landing.
        stored = responses_store.load(first_id)
        assert stored is not None
        assert [m.get("content") for m in stored["messages"]] == [
            INSTRUCT,
            first["output_text"],
        ]

        # --- negative: same client, same store, same question, no reference.
        alone = await self._responses(async_client, {"model": MODEL, "input": RECALL})
        assert CODEWORD not in alone["output_text"], (
            "the codeword came back with no previous_response_id, so the history "
            "is ambient somewhere rather than server-held"
        )
        # And the model was handed the question alone, so there was nothing for it
        # to answer from. The absent codeword is structural, not a mood.
        assert model.last_input == [RECALL]
        assert alone["previous_response_id"] is None

    @pytest.mark.asyncio
    async def test_chat_completions_cannot_recall(self, async_client, model):
        """The control: the same model on Completions cannot do the same thing.

        Identical to the positive half above except for the endpoint. Completions
        has no session reference to send, so a second turn that carries only the
        question is the only shape it offers — and it does not recall. This is why
        a nested-remote turn that proves continuity has to be a Responses turn.
        """
        url = reverse("chat_completions")
        instruct = await _post(
            async_client,
            url,
            {"model": MODEL, "messages": [{"role": "user", "content": INSTRUCT}], "stream": False},
        )
        assert instruct.status_code == 200, instruct.content
        assert CODEWORD in json.loads(instruct.content)["choices"][0]["message"]["content"]

        recall = await _post(
            async_client,
            url,
            {"model": MODEL, "messages": [{"role": "user", "content": RECALL}], "stream": False},
        )
        assert recall.status_code == 200, recall.content
        answer = json.loads(recall.content)["choices"][0]["message"]["content"]
        assert CODEWORD not in answer
        assert model.last_input == [RECALL]


@pytest.mark.django_db(transaction=True)
class TestContinuationOwnership:
    """Reading a foreign ``resp_`` is refused; so is *continuing* one.

    Continuing is the more dangerous of the two: the id is the only credential the
    caller needs, and a successful continuation both leaks the victim's transcript
    (it lands in the new response) and writes into the victim's session. A store
    that guards GET but not ``previous_response_id`` is a store with the same
    hole one endpoint over.
    """

    @pytest.fixture(autouse=True)
    def _isolate(self, monkeypatch, tmp_path, settings):
        monkeypatch.setenv("SWARM_TEST_MODE", "1")
        monkeypatch.setenv("SWARM_RESPONSES_DIR", str(tmp_path))
        settings.ENABLE_API_AUTH = True
        settings.SWARM_API_KEY = "continuation-ownership-token"

    @pytest.fixture
    def async_model(self, monkeypatch):
        recorder = _ContextModel()

        async def _instance(_name, params=None):
            return recorder

        monkeypatch.setattr(
            "swarm.views.responses_views.get_blueprint_instance", _instance
        )
        monkeypatch.setattr(
            "swarm.views.responses_views.validate_model_access", lambda *a, **k: True
        )
        return recorder

    async def _client_for(self, username: str) -> AsyncClient:
        User = get_user_model()
        user, _ = await sync_to_async(User.objects.get_or_create)(username=username)
        if not user.has_usable_password():
            await sync_to_async(user.set_password)("x")
            await sync_to_async(user.save)()
        client = AsyncClient()
        await sync_to_async(client.force_login)(user)
        return client

    def _seed(self, response_id: str, owner: str | None) -> None:
        responses_store.save(
            {
                "id": response_id,
                "object": "response",
                "response": {
                    "id": response_id,
                    "object": "response",
                    "status": "completed",
                    "model": MODEL,
                    "created_at": 1,
                    "output_text": f"stored reply for {owner}",
                    "output": [],
                },
                "messages": [
                    {"role": "user", "content": "victim secret: narwhal"},
                    {"role": "assistant", "content": f"stored reply for {owner}"},
                ],
                **({"owner": owner} if owner is not None else {}),
            }
        )

    @pytest.mark.asyncio
    async def test_foreign_principal_cannot_continue(self, async_model):
        owner_client = await self._client_for("cont_owner")
        foreign_client = await self._client_for("cont_foreign")
        self._seed("resp_cont_owned", "user:cont_owner")

        # The fixture is sound: the owner continues the very same id and gets 200.
        # Without this, a 404 for the foreign principal could be a broken id.
        owner_ok = await _post(
            owner_client,
            reverse("responses"),
            {"model": MODEL, "input": RECALL, "previous_response_id": "resp_cont_owned"},
        )
        assert owner_ok.status_code == 200, owner_ok.content
        assert async_model.last_input == [
            "victim secret: narwhal",
            "stored reply for user:cont_owner",
            RECALL,
        ]
        after_owner = list(async_model.last_input)

        foreign = await _post(
            foreign_client,
            reverse("responses"),
            {"model": MODEL, "input": RECALL, "previous_response_id": "resp_cont_owned"},
        )
        # 404, not 403: a refusal that names "exists but not yours" is an oracle.
        assert foreign.status_code == 404, foreign.content
        assert b"narwhal" not in foreign.content
        # The refused turn never reached a model, so the victim's transcript was
        # not replayed to anyone and no response was minted off it.
        assert async_model.last_input == after_owner
        assert responses_store.load("resp_cont_owned") is not None

    @pytest.mark.asyncio
    async def test_unowned_record_is_not_continuable_when_auth_is_on(
        self, async_model
    ):
        """A legacy record with no owner stamp fails closed, like GET does."""
        client = await self._client_for("cont_legacy_reader")
        self._seed("resp_cont_legacy", None)

        denied = await _post(
            client,
            reverse("responses"),
            {"model": MODEL, "input": RECALL, "previous_response_id": "resp_cont_legacy"},
        )
        assert denied.status_code == 404, denied.content
        assert b"narwhal" not in denied.content

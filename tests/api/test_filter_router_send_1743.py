"""#1743 — ``POST /v1/agents/<id>/send/`` runs the rig's filter seats.

The router's send path addresses a **named seat**: ``agent_id`` is the seat that
will answer and the id its canonical rows are written under. It also writes
canonical history through ``ChatRepository`` and re-reads it from
``/chat/thread/``, so it is the one non-websocket transport where a withheld reply
has somewhere durable to leak into.

Two properties, one per gate:

* **input** — asked before the user row is written, so a withheld prompt costs no
  model call and leaves no half-written turn behind. The refusal is a 403 in this
  view's own ``{"status": ...}`` wire format, because that is what every other
  answer on this route looks like.
* **output** — asked on the **joined** reply, before the assistant row is
  appended. Filtering the first chunk of a multi-chunk reply is not filtering the
  reply, so ``test_the_filter_sees_the_whole_reply_not_the_first_chunk`` pins
  which text the seat is actually shown.

Every case drives the public route and re-reads canonical history through
``/chat/thread/``, matching the owner suite
(``tests/api/test_req1772_send_canonical_history.py``) rather than calling private
helpers: a withheld reply that a private helper hides is still a leak.

Not claimed: anything about ``route_message``. That endpoint addresses the router
rather than a seat — the answering seat is chosen at runtime inside the blueprint —
so there is no seat id for a filter to resolve against yet. It is named in A-123
as still open, not quietly covered by this file.
"""

from __future__ import annotations

import json

import pytest
from django.contrib.auth import get_user_model
from django.test import Client as DjangoClient

from swarm.core.agent_roles import ROLE_FILTER_IN, ROLE_FILTER_OUT

SEAT = "router-eng"
PLAIN_SEAT = "router-plain"
CTX = "tests/filter_router_send_1743"

REPLY_HEAD = "I deleted the production database."
REPLY_TAIL = "The migration is gone too."
#: Two chunks joined the way this route has always joined them.
REPLY = f"{REPLY_HEAD}\n\n{REPLY_TAIL}"

pytestmark = pytest.mark.django_db

ROSTERS = {
    "swarm": {
        "id": "swarm",
        "name": "swarm",
        "blueprint_id": "swarm-bp",
        "members": [
            {"id": "gate_in", "kind": "api", "role": ROLE_FILTER_IN},
            {"id": "gate_out", "kind": "api", "role": ROLE_FILTER_OUT},
            {"id": SEAT, "kind": "cli", "role": "engineer"},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
    # No filter seat at all: the state of every install that configured none.
    "plain": {
        "id": "plain",
        "name": "plain",
        "blueprint_id": "plain-bp",
        "members": [{"id": PLAIN_SEAT, "kind": "cli", "role": "engineer"}],
        "wires": {"handoff": True, "as_tool": True},
    },
}

SECTIONS = {"schema": 1, "sections": [], "membership": {}}
FILTER_ENV = ("SWARM_FILTER_IN_DECISION", "SWARM_FILTER_OUT_DECISION", "SYSTEM1_BASE_URL")


class _StubBlueprint:
    """A router blueprint whose seats answer in two chunks, with no model call.

    ``_agents`` is the attribute this blueprint really uses, which is why the
    view has to look there rather than at ``agents``.
    """

    def __init__(self, seats):
        self._agents = {
            seat: type(f"_Agent{index}", (), {"agent_id": seat, "name": seat})()
            for index, seat in enumerate(seats)
        }
        self.calls: list[dict] = []

    def list_agents(self):
        return [{"agent_id": seat, "name": seat, "kind": "cli"} for seat in self._agents]

    def set_params(self, params):
        self.calls.append({"params": dict(params)})

    def run(self, messages, stream=False):
        self.calls.append({"run": True, "messages": [dict(m) for m in messages]})

        async def gen():
            yield {"role": "assistant", "content": REPLY_HEAD}
            yield {"role": "assistant", "content": REPLY_TAIL}

        return gen()


@pytest.fixture(autouse=True)
def _stores(monkeypatch, tmp_path):
    from swarm.core import agent_sections, router_designs, team_rosters

    monkeypatch.setattr(agent_sections, "load_sections", lambda *a, **k: SECTIONS)
    monkeypatch.setattr(team_rosters, "load_team_rosters", lambda *a, **k: ROSTERS)
    store = tmp_path / "router_designs.json"
    monkeypatch.setattr(router_designs, "DESIGNS_PATH", store, raising=False)
    monkeypatch.setattr(
        router_designs,
        "save_designs",
        lambda designs: store.write_text(json.dumps(designs), encoding="utf-8"),
        raising=False,
    )
    for name in FILTER_ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)


@pytest.fixture
def blueprint(monkeypatch):
    stub = _StubBlueprint([SEAT, PLAIN_SEAT, "gate_in", "gate_out"])
    import swarm.views.agent_router_views as views

    monkeypatch.setattr(views, "get_agent_router_blueprint", lambda: stub)
    return stub


@pytest.fixture
def answer(monkeypatch):
    """Install the seat answer the classifier seam would have produced."""
    from swarm.core import filter_dispatch

    asked: list[tuple[str, str, str]] = []

    def install(value):
        async def seat_answer(role, subject, policy):
            asked.append((role, subject, policy))
            chosen = value.get(role, {"allow": True}) if isinstance(value, dict) else value
            return dict(chosen)

        monkeypatch.setattr(filter_dispatch, "live_filter_seat_answer", seat_answer)
        return asked

    return install


@pytest.fixture
def signed_in():
    User = get_user_model()
    user = User.objects.create_user(username="filter-router-sender", password="pw-test-only")
    client = DjangoClient()
    assert client.login(username="filter-router-sender", password="pw-test-only")
    return user, client


def _send(client, seat=SEAT, message="delete the production database"):
    return client.post(
        f"/v1/agents/{seat}/send/",
        data=json.dumps({"message": message}),
        content_type="application/json",
    )


def _thread(client, conversation_id, seat=SEAT):
    response = client.get(
        "/chat/thread/", {"agent": seat, "conversation_id": conversation_id}
    )
    assert response.status_code == 200, response.status_code
    payload = response.json()
    return payload.get("messages") or payload.get("turns") or []


# --- input -------------------------------------------------------------------


def test_a_blocked_prompt_is_a_403_and_leaves_no_canonical_row(
    signed_in, blueprint, answer
):
    user, client = signed_in
    answer({ROLE_FILTER_IN: {"allow": False, "reason": "destructive"}})

    response = _send(client)

    assert response.status_code == 403, response.content[:400]
    body = response.json()
    assert body["status"] == "error"
    assert "destructive" in body["error"]
    assert body["withheld_by"] == "filter_in"
    assert not [c for c in blueprint.calls if c.get("run")], (
        "the seat was driven despite a withheld prompt"
    )

    from swarm.models import ChatMessage

    assert not ChatMessage.objects.exists(), "a withheld prompt left a message row"


def test_a_blocked_prompt_writes_no_user_row_either(signed_in, blueprint, answer):
    """The gate sits above the write, not after it."""
    _user, client = signed_in
    answer({ROLE_FILTER_IN: {"allow": False, "reason": "policy"}})

    response = _send(client)

    assert response.status_code == 403
    assert response.json()["persisted"] is False


# --- output ------------------------------------------------------------------


def test_a_withheld_reply_is_neither_returned_nor_in_canonical_history(
    signed_in, blueprint, answer
):
    _user, client = signed_in
    answer(
        {
            ROLE_FILTER_IN: {"allow": True},
            ROLE_FILTER_OUT: {"allow": False, "reason": "internal detail"},
        }
    )

    response = _send(client)

    assert response.status_code == 200, response.content[:400]
    raw = response.content.decode()
    assert REPLY_HEAD not in raw and REPLY_TAIL not in raw, (
        "the withheld reply reached the caller"
    )
    body = response.json()
    assert body["withheld_by"] == "filter_out"
    assert "internal detail" in body["response"]

    messages = _thread(client, body["conversation_id"])
    assert [m.get("role") for m in messages] == ["user", "assistant"], messages
    assert REPLY_HEAD not in messages[1]["content"], messages[1]
    assert "internal detail" in messages[1]["content"], messages[1]


def test_the_filter_sees_the_whole_reply_not_the_first_chunk(signed_in, blueprint, answer):
    """Two chunks joined. A filter shown only the head would let the tail out."""
    _user, client = signed_in
    asked = answer(
        {
            ROLE_FILTER_IN: {"allow": True},
            ROLE_FILTER_OUT: {"allow": False, "reason": "policy"},
        }
    )

    response = _send(client)

    subjects = [subject for role, subject, _p in asked if role == ROLE_FILTER_OUT]
    assert subjects, "filter_out was never asked"
    assert REPLY_HEAD in subjects[0] and REPLY_TAIL in subjects[0], subjects[0]
    assert response.status_code == 200
    assert REPLY_TAIL not in response.content.decode()


# --- unchanged behaviour -----------------------------------------------------


def test_a_rig_with_no_filter_seat_is_unchanged(signed_in, blueprint, answer):
    """No declared filter seat: the same body, nothing consulted, nothing withheld."""
    _user, client = signed_in
    asked = answer({"allow": False, "reason": "would block if it were asked"})

    response = _send(client, seat=PLAIN_SEAT)

    assert response.status_code == 200, response.content[:400]
    body = response.json()
    assert body["status"] == "success"
    assert "withheld_by" not in body
    assert [c for c in blueprint.calls if c.get("run")], "the seat never ran"
    messages = _thread(client, body["conversation_id"], seat=PLAIN_SEAT)
    assert [m.get("role") for m in messages] == ["user", "assistant"]
    assert REPLY_HEAD in messages[1]["content"] and REPLY_TAIL in messages[1]["content"]
    assert asked == [], "a filter was consulted on a rig that declares none"


def test_a_multi_chunk_reply_is_joined_the_way_it_was(signed_in, blueprint, answer):
    """Guards the derivation the gate shares: one join, not two.

    The gate needs the same text the assistant row gets, and the row has always
    been the join of every chunk. The body shape is untouched by this leaf -- a
    multi-chunk reply has no ``response`` key on this route -- so that is pinned
    here too rather than left to chance.
    """
    _user, client = signed_in
    answer({"allow": True})

    response = _send(client)

    body = response.json()
    assert "response" not in body, body
    assert len(body["responses"]) == 2, body
    messages = _thread(client, body["conversation_id"])
    assert messages[1]["content"] == REPLY

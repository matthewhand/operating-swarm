"""#1742: the suggestions source decision is the operator's stored wiring.

Issue Success 5 asks that "disconnect removes the source". Before this, that
was unprovable for a structural reason rather than a missing feature: **both**
the writer (:func:`validate_role_assignments`) and the reader
(:func:`normalize_role_assignments`) dropped an explicitly emptied consumer
list, so the disconnect was erased on write and a read could not distinguish
"unwired" from "never wired".

Every case here asserts a returned value. Nothing greps a source file: the
previous lane's grep-guard (``test_req919_role_wireup``) can only tell that a
string is absent, which is why the range it guarded drifted in the first place.
"""

from __future__ import annotations

import pytest

from swarm.core.role_assignments import (
    RoleAssignmentError,
    normalize_role_assignments,
    role_assignment_problems,
    validate_role_assignments,
)
from swarm.core.suggestions import (
    resolve_suggestions_agents,
    suggestions_sources,
)


def _seat(name: str, role: str = "suggestions"):
    seat = type("Seat", (), {})()
    seat.name = name
    seat.role = role
    return seat


# --------------------------------------------------------------------------
# The stored shape: an explicit disconnect must survive a write and a read.
# --------------------------------------------------------------------------


def test_an_explicitly_emptied_edge_is_stored_not_erased():
    stored = validate_role_assignments({"codey": {"suggestions": []}})
    assert stored == {"codey": {"suggestions": []}}
    # Round trip through the reader, which is the falsifier for the old drop.
    assert normalize_role_assignments(stored) == {"codey": {"suggestions": []}}


def test_an_explicitly_emptied_edge_is_not_reported_as_damage():
    raw = {"codey": {"suggestions": []}}
    assert role_assignment_problems(raw) == []
    assert validate_role_assignments(raw) == normalize_role_assignments(raw)


def test_a_connected_edge_still_round_trips_unchanged():
    raw = {"codey": {"suggestions": ["charles"]}}
    assert validate_role_assignments(raw) == raw
    assert normalize_role_assignments(raw) == raw


def test_self_wiring_normalizes_to_the_disconnect_shape_not_to_absence():
    # An agent consuming its own role connects to nothing, so it reads as an
    # unwired edge rather than vanishing from the map.
    raw = {"codey": {"suggestions": ["codey"]}}
    assert validate_role_assignments(raw) == {"codey": {"suggestions": []}}
    assert normalize_role_assignments(raw) == {"codey": {"suggestions": []}}


def test_a_damaged_edge_is_still_dropped_and_still_reported():
    # The disconnect rule must not turn junk into a stored "unwired" claim:
    # the writer refuses it outright and the reader drops it, as before.
    raw = {"codey": {"suggestions": [42]}}
    with pytest.raises(RoleAssignmentError):
        validate_role_assignments(raw)
    assert normalize_role_assignments(raw) == {}
    assert role_assignment_problems(raw) != []


def test_a_role_key_that_is_not_a_list_is_still_damage():
    assert normalize_role_assignments({"codey": {"suggestions": "charles"}}) == {}
    assert role_assignment_problems({"codey": {"suggestions": "charles"}}) != []


# --------------------------------------------------------------------------
# suggestions_sources: three distinct states, none of them a guess.
# --------------------------------------------------------------------------


def test_no_stored_wiring_at_all_means_the_roster_decides():
    assert suggestions_sources(None, "charles") is None
    assert suggestions_sources({}, "charles") is None


def test_wiring_that_never_mentions_suggestions_means_the_roster_decides():
    # A consumer wired for another role only must keep its chips. This is the
    # regression guard for treating "wired" as "wired for everything".
    wiring = {"codey": {"skeptic": ["charles"]}}
    assert suggestions_sources(wiring, "charles") is None


def test_a_connected_source_is_named_in_stored_order():
    wiring = {
        "codey": {"suggestions": ["charles"]},
        "stewie": {"suggestions": ["dana", "charles"]},
    }
    assert suggestions_sources(wiring, "charles") == ["codey", "stewie"]
    assert suggestions_sources(wiring, "dana") == ["stewie"]
    assert suggestions_sources(wiring, "nobody") is None
    # An emptied edge alongside a real connection does not override it.
    assert suggestions_sources(
        {"codey": {"suggestions": ["charles"]}, "stewie": {"suggestions": []}},
        "charles",
    ) == ["codey"]


def test_an_unwired_source_is_removed_from_the_answer():
    wiring = {"codey": {"suggestions": ["charles"]}}
    # ``dana`` is named by nobody and there is no emptied edge: dana was never
    # wired, so dana keeps the roster. Only a recorded disconnect bites.
    assert suggestions_sources(wiring, "dana") is None
    assert suggestions_sources({"codey": {"suggestions": []}}, "dana") == []
    assert suggestions_sources({"codey": {"suggestions": ["charles"]}}, "dana") is None


def test_a_blank_consumer_id_is_refused_rather_than_matched():
    assert suggestions_sources({"codey": {"suggestions": [""]}}, "") is None
    assert suggestions_sources({"codey": {"suggestions": ["charles"]}}, None) is None


# --------------------------------------------------------------------------
# resolve_suggestions_agents: the wiring decides, or the old order stands.
# --------------------------------------------------------------------------


def test_an_unwired_source_yields_no_chips_and_invents_no_specialist():
    wiring = {"codey": {"suggestions": []}}
    roster = resolve_suggestions_agents("charles", wiring=wiring)
    assert find_suggestions(roster) == []


def test_a_connected_source_in_the_roster_is_kept():
    roster = resolve_suggestions_agents(
        "charles",
        extra_agents=[_seat("codey"), _seat("stewie")],
        wiring={"codey": {"suggestions": ["charles"]}, "stewie": {"suggestions": []}},
    )
    assert [seat.name for seat in find_suggestions(roster)] == ["codey"]


def test_a_named_source_outside_the_roster_is_not_substituted():
    # Naming a seat is not instantiating it: this module cannot build an agent
    # from an id, so the honest answer is no chips, not a fabricated specialist.
    roster = resolve_suggestions_agents(
        "charles",
        extra_agents=[_seat("stewie")],
        wiring={"codey": {"suggestions": ["charles"]}},
    )
    assert roster == []


def test_no_wiring_keeps_the_roster_first_behavior():
    roster = resolve_suggestions_agents("charles", extra_agents=[_seat("codey")])
    assert [seat.name for seat in find_suggestions(roster)] == ["codey"]


def test_no_wiring_and_no_roster_still_falls_back_to_the_specialist():
    roster = resolve_suggestions_agents("charles")
    assert find_suggestions(roster) != []


def test_wiring_for_another_consumer_leaves_this_roster_alone():
    # charles is named by nobody, so charles was never wired and keeps the
    # roster. This is the guard against over-reach on an existing install.
    roster = resolve_suggestions_agents(
        "charles",
        extra_agents=[_seat("codey")],
        wiring={"codey": {"suggestions": ["dana"]}},
    )
    assert [seat.name for seat in find_suggestions(roster)] == ["codey"]


def test_a_seat_with_no_id_is_not_a_connected_source():
    wiring = {"codey": {"suggestions": ["charles"]}}
    roster = resolve_suggestions_agents(
        "charles",
        extra_agents=[_seat(""), _seat("codey")],
        wiring=wiring,
    )
    assert [seat.name for seat in find_suggestions(roster)] == ["codey"]


def test_non_suggestion_seats_survive_the_wiring_filter():
    # The wiring decides the *source*, never the rest of the roster.
    roster = resolve_suggestions_agents(
        "charles",
        extra_agents=[_seat("helper", "engineer"), _seat("codey")],
        wiring={"codey": {"suggestions": ["charles"]}},
    )
    assert [seat.name for seat in roster if getattr(seat, "role", "") == "engineer"] == [
        "helper"
    ]


def find_suggestions(roster):
    from swarm.core.agent_roles import ROLE_SUGGESTIONS, normalize_agent_role

    return [
        seat
        for seat in roster
        if normalize_agent_role(getattr(seat, "role", "")) == ROLE_SUGGESTIONS
    ]


# --------------------------------------------------------------------------
# The socket emit and the REST query must not be two opinions.
# --------------------------------------------------------------------------


def test_the_rest_view_passes_the_operator_wiring_into_the_resolver(monkeypatch):
    from rest_framework.request import Request
    from rest_framework.test import APIRequestFactory

    from swarm.views import suggestions_api

    captured: dict[str, object] = {}

    def _fake_resolve(consumer_id, **kwargs):
        captured["consumer"] = consumer_id
        captured.update(kwargs)
        return []

    class _User:
        pk = 7
        is_authenticated = True

        @staticmethod
        def get_username():
            return "alice"

    wiring = {"codey": {"suggestions": ["charles"]}}
    monkeypatch.setattr(suggestions_api, "stored_role_assignments", lambda _p: wiring)
    monkeypatch.setattr(suggestions_api, "resolve_suggestions_agents", _fake_resolve)
    monkeypatch.setattr(suggestions_api, "suggestions_enabled", lambda _a, _w: True)
    monkeypatch.setattr(suggestions_api, "run_suggestions", lambda **_kwargs: [])

    factory = APIRequestFactory()
    request = factory.get("/v1/agents/charles/suggestions/", {"mode": "kickstart"})
    request.user = _User()
    # The view is called directly, so DRF's own Request wrapper is what the
    # production code sees; a bare WSGIRequest has no `query_params`.
    drf_request = Request(request, parsers=[], authenticators=[])
    view = suggestions_api.AgentSuggestionsAPIView()
    response = view.get(drf_request, "charles")

    assert response.status_code == 200
    assert captured["consumer"] == "charles"
    # The same persisted row the socket emit reads, not a second decision.
    assert captured["wiring"] == wiring


def test_the_rest_body_is_empty_for_a_disconnected_source(monkeypatch):
    """End to end through the real resolver: unwired source -> no chips."""
    from rest_framework.request import Request
    from rest_framework.test import APIRequestFactory

    from swarm.views import suggestions_api

    class _User:
        pk = 7
        is_authenticated = True

        @staticmethod
        def get_username():
            return "alice"

    class _Blueprint:
        metadata = {"role": "suggestions"}

        def create_starting_agent(self, _agents):
            return _seat("codey")

    def _record(**kwargs):
        from swarm.core.agent_roles import ROLE_SUGGESTIONS, find_role_agent

        return ["One", "Two", "Three"] if find_role_agent(
            kwargs.get("agents") or [], ROLE_SUGGESTIONS
        ) else []

    monkeypatch.setattr(
        suggestions_api, "stored_role_assignments", lambda _p: {"codey": {"suggestions": []}}
    )
    monkeypatch.setattr(suggestions_api, "suggestions_enabled", lambda _a, _w: True)
    monkeypatch.setattr(suggestions_api, "run_suggestions", _record)
    monkeypatch.setattr(
        "swarm.core.suggestions.live_agents_from_blueprint",
        lambda _bp: [_seat("codey")],
    )

    factory = APIRequestFactory()
    request = factory.get("/v1/agents/charles/suggestions/", {"mode": "kickstart"})
    request.user = _User()
    drf_request = Request(request, parsers=[], authenticators=[])
    response = suggestions_api.AgentSuggestionsAPIView().get(drf_request, "charles")
    assert response.status_code == 200
    assert response.data["suggestions"] == []
    # The same view with the source connected is the falsifier.
    monkeypatch.setattr(
        suggestions_api,
        "stored_role_assignments",
        lambda _p: {"codey": {"suggestions": ["charles"]}},
    )
    request2 = factory.get("/v1/agents/charles/suggestions/", {"mode": "kickstart"})
    request2.user = _User()
    drf_request2 = Request(request2, parsers=[], authenticators=[])
    response2 = suggestions_api.AgentSuggestionsAPIView().get(drf_request2, "charles")
    assert response2.data["suggestions"] == ["One", "Two", "Three"]


def _socket_consumer(monkeypatch, wiring):
    """A consumer whose turn emits chips through the real emit method.

    The roster is a real blueprint carrying one ``suggestions`` seat named
    ``codey``, so a disconnect has something to remove. ``run_suggestions`` is
    replaced by a recorder that keeps ``run_suggestions``'s own rule — chips
    only when the roster actually holds a suggestions seat — so "no frame" can
    only mean the roster lost its source, never that the toggle was off.
    """
    import asyncio

    from swarm import consumers

    class _User:
        is_authenticated = True

        @staticmethod
        def get_username():
            return "alice"

    class _Consumer(consumers.DjangoChatConsumer):
        def __init__(self):  # deliberately not the real handshake
            self.user = _User()
            self.messages = [{"role": "assistant", "content": "hi"}]
            self.active_agent = "charles"
            self._blueprint_instance = _Blueprint()
            self.sent: list[dict] = []

        async def emit_tool_event(self, payload):
            self.sent.append(payload)

    class _Blueprint:
        metadata = {"role": "suggestions"}

        def create_starting_agent(self, _agents):
            return _seat("codey")

    class _SyncToAsync:
        """Mirror of channels' ``database_sync_to_async`` contract.

        The production call site is
        ``await database_sync_to_async(self._suggestions_wiring)()``, which
        parses as *await the wrapper, then call it*. The real helper is a
        synchronous factory returning an object that is both awaitable and
        callable, so a plain coroutine function is not a faithful stand-in — the
        first version of this test returned one and the call site raised
        ``TypeError: 'coroutine' object is not callable`` inside the method's own
        ``except``, so the test saw a missing frame rather than the real cause.
        """

        def __init__(self, fn):
            self._fn = fn

        def __await__(self):
            async def _ready():
                return self

            return _ready().__await__()

        async def __call__(self, *args, **kwargs):
            return self._fn(*args, **kwargs)

    def _direct(fn):
        return _SyncToAsync(fn)

    seen: dict[str, object] = {}

    def _record(**kwargs):
        from swarm.core.agent_roles import ROLE_SUGGESTIONS, find_role_agent

        roster = kwargs.get("agents") or []
        found = find_role_agent(roster, ROLE_SUGGESTIONS)
        seen["source"] = getattr(found, "name", None)
        seen["roster"] = [getattr(a, "name", None) for a in roster]
        return ["One", "Two", "Three"] if found is not None else []

    monkeypatch.setattr(consumers, "database_sync_to_async", _direct)
    monkeypatch.setattr(consumers.DjangoChatConsumer, "_suggestions_wiring", lambda self: wiring)
    monkeypatch.setattr("swarm.core.agent_settings.is_use_suggestions", lambda _a: True)
    monkeypatch.setattr("swarm.core.suggestions.run_suggestions", _record)
    consumer = _Consumer()
    consumer.seen = seen
    consumer.asyncio = asyncio
    return consumer


def test_the_socket_emit_resolves_against_the_stored_wiring(monkeypatch):
    """The post-turn frame honors the same disconnect the REST query does."""
    consumer = _socket_consumer(monkeypatch, {"codey": {"suggestions": []}})
    consumer.asyncio.run(consumer._emit_suggestions_if_enabled("charles"))
    # The disconnect removed the source, so there is nothing to emit — and the
    # roster really was inspected, so this is not a toggle-off pass.
    assert consumer.seen["roster"] is not None
    assert consumer.seen["source"] is None
    assert consumer.sent == []


def test_the_socket_emit_still_frames_chips_for_a_connected_source(monkeypatch):
    """The falsifier for the test above: the same path does emit when wired."""
    consumer = _socket_consumer(monkeypatch, {"codey": {"suggestions": ["charles"]}})
    consumer.asyncio.run(consumer._emit_suggestions_if_enabled("charles"))
    assert consumer.seen["source"] == "codey"
    assert consumer.sent == [
        {"type": "suggestions", "suggestions": ["One", "Two", "Three"]}
    ]


def test_the_spa_reply_runs_the_specialist_once_with_its_exact_context(monkeypatch):
    consumer = _socket_consumer(monkeypatch, {"codey": {"suggestions": ["charles"]}})
    consumer.scope = {"spa_headless": True}
    consumer.conversation_id = "conv-exact"
    messages = [
        {"role": "user", "content": "Which route should we use?"},
        {"role": "assistant", "content": "There are three approaches."},
    ]
    consumer.messages = messages
    calls = []
    decision = {
        "heading": "Choose an approach",
        "options": [
            {"label": "First", "prompt": "Proceed with the first approach."},
            {"label": "Second", "prompt": "Proceed with the second approach."},
            {"label": "Third", "prompt": "Proceed with the third approach."},
        ],
    }

    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    from swarm.core import suggestions

    def suggest(prompt):
        calls.append(prompt)
        return {"suggestions": ["First", "Second", "Third"], "decision": decision}

    specialist = _seat("codey")
    specialist.suggest = suggest
    monkeypatch.setattr(suggestions, "resolve_suggestions_agents", lambda *_a, **_k: [specialist])
    consumer.asyncio.run(consumer._emit_suggestions_if_enabled("charles", reply_id="reply-1"))
    assert len(calls) == 1
    assert all(row["content"] in calls[0] for row in messages)
    assert consumer.sent == [{
        "type": "suggestions",
        "suggestions": ["First", "Second", "Third"],
        "decision": decision,
        "reply_id": "reply-1",
        "conversation_id": "conv-exact",
        "agent_id": "charles",
    }]


def test_suggestions_use_the_exact_cli_seat_and_its_preference(monkeypatch):
    from swarm.core import suggestions

    wiring = {"codey": {"suggestions": ["omp_agent", "other_agent"]}}
    fake = _socket_consumer(monkeypatch, wiring)
    fake.scope = {"spa_headless": True}
    fake.conversation_id = "exact-thread"
    monkeypatch.setattr(
        suggestions,
        "run_suggestion_result",
        lambda **kwargs: {"suggestions": [kwargs["consumer_id"], "Review this", "Compare choices"]},
    )
    params = {"cli": "omp", "suggestion_seat": "other_agent"}
    fake.asyncio.run(fake._emit_suggestions_if_enabled("cli_agent", reply_id="reply-1", params=params))
    assert fake.sent[0]["agent_id"] == "omp_agent"
    assert fake.sent[0]["suggestions"][0] == "omp_agent"

    fake.sent.clear()
    monkeypatch.setattr("swarm.core.agent_settings.is_use_suggestions", lambda agent: agent == "other_agent")
    monkeypatch.setattr(
        "swarm.core.agent_settings.suggestions_preference_is_explicit",
        lambda agent: agent == "omp_agent",
    )
    fake.asyncio.run(fake._emit_suggestions_if_enabled("cli_agent", reply_id="reply-2", params=params))
    assert fake.sent == []


def test_the_socket_emit_survives_a_wiring_read_the_wrapper_cannot_deliver(monkeypatch):
    """A connection-hygiene failure must cost the wiring, not the chips.

    ``database_sync_to_async`` runs ``close_old_connections()`` before the
    wrapped callable, so that failure escapes ``_suggestions_wiring``'s own
    ``except``. Before this guard the whole emit was skipped and the operator
    silently lost a user-visible feature; the whole-tree suite is what caught
    it, twice, through this path.
    """
    consumer = _socket_consumer(monkeypatch, {"codey": {"suggestions": ["charles"]}})
    from swarm import consumers

    def _unreachable(fn):
        async def _boom():
            raise RuntimeError("Database access not allowed")

        return _boom

    monkeypatch.setattr(consumers, "database_sync_to_async", _unreachable)
    consumer.asyncio.run(consumer._emit_suggestions_if_enabled("charles"))
    # The wiring could not be read, so it is {} -> the roster decides. "codey"
    # here is the roster seat, not a wired source: the same string the
    # connected case produces, reached by the other branch, which is the point.
    assert consumer.seen["source"] == "codey"
    assert consumer.sent == [
        {"type": "suggestions", "suggestions": ["One", "Two", "Three"]}
    ]


def test_the_socket_emit_reads_the_principal_the_rest_query_reads(monkeypatch):
    """Both paths resolve one durable row, so they cannot disagree."""
    from swarm import consumers
    from swarm.core import user_preferences

    seen: dict[str, str] = {}

    def _record(principal):
        seen["principal"] = principal
        return {}

    monkeypatch.setattr(user_preferences, "stored_role_assignments", _record)

    class _User:
        is_authenticated = True

        @staticmethod
        def get_username():
            return "alice"

    class _Consumer:
        user = _User()

    assert consumers.DjangoChatConsumer._suggestions_wiring(_Consumer()) == {}
    assert seen["principal"] == "user:alice"
    # An unauthenticated consumer names no principal, so the reader is asked
    # for nothing and the roster keeps deciding — same as before this change.
    seen.clear()

    class _Anon:
        user = None

    assert consumers.DjangoChatConsumer._suggestions_wiring(_Anon()) == {}
    assert seen["principal"] == ""


def test_the_socket_emit_survives_an_unreadable_wiring_row(monkeypatch):
    """A failing read leaves the wiring unset; it never raises out of a turn."""
    from swarm import consumers
    from swarm.core import user_preferences

    def _boom(*_args, **_kwargs):
        raise RuntimeError("preferences down")

    monkeypatch.setattr(user_preferences, "stored_role_assignments", _boom)

    class _User:
        is_authenticated = True

        @staticmethod
        def get_username():
            return "alice"

    class _Consumer:
        user = _User()

    assert consumers.DjangoChatConsumer._suggestions_wiring(_Consumer()) == {}


# --------------------------------------------------------------------------
# Context: continue chips read the canonical thread, not only the cache.
# --------------------------------------------------------------------------


class _ContinueOwner:
    is_authenticated = True
    pk = 7


def test_continue_messages_prefer_the_canonical_thread(monkeypatch):
    from swarm.core import chat_db, chat_store, suggestions

    def _never(*_a, **_k):
        pytest.fail("the canonical reply should win over its cached copy")

    monkeypatch.setattr(
        chat_db, "load_db_thread",
        lambda *_a, **_k: ([{"role": "user", "content": "db"}], []),
    )
    monkeypatch.setattr(chat_store, "load", _never)
    rows = suggestions.load_continue_messages(_ContinueOwner(), "charles", "conv-1")
    assert [row["content"] for row in rows] == ["db"]


def test_continue_messages_bind_the_read_to_the_requested_owner_and_seat(monkeypatch):
    from swarm.core import chat_db, suggestions

    owner = _ContinueOwner()
    calls = []

    def _load(user, cid, *, agent_id, require_owner, strict):
        calls.append((user, cid, agent_id, require_owner, strict))
        return ([], [])

    monkeypatch.setattr(chat_db, "load_db_thread", _load)
    assert suggestions.load_continue_messages(owner, "charles", " conv-9 ") == []
    assert calls == [(owner, "conv-9", "charles", True, True)]


@pytest.mark.parametrize("database_raises", [False, True])
def test_continue_messages_only_fall_back_to_the_owners_exact_cache(
    tmp_path, monkeypatch, database_raises,
):
    from swarm.core import chat_db, chat_store, suggestions

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))

    def _load(*_a, **_k):
        if database_raises:
            raise RuntimeError("no database")
        return None

    def _never_shared(*_a, **_k):
        pytest.fail("suggestions must not read the shared webhook store")

    monkeypatch.setattr(chat_db, "load_db_thread", _load)
    monkeypatch.setattr(chat_store, "_webhook_read_through", _never_shared)
    owner = _ContinueOwner()
    turns = [{"role": "assistant", "content": "owner's exact conversation"}]
    stale = [{"role": "assistant", "content": "another conversation"}]
    chat_store.save("u7", "charles", turns, conversation_id="conv-1", session_id="conv-1", mirror_db=False)
    chat_store.save("u7", "charles", stale, conversation_id="conv-2", mirror_db=False)
    chat_store.save("u8", "charles", stale, conversation_id="conv-3", mirror_db=False)
    assert [row["content"] for row in suggestions.load_continue_messages(owner, "charles", "conv-1")] == [
        "owner's exact conversation",
    ]
    assert suggestions.load_continue_messages(owner, "charles", "conv-3") == []


@pytest.mark.parametrize("owner,cid", [(_ContinueOwner(), ""), (object(), "conv-1")])
def test_continue_messages_without_exact_owner_and_id_read_neither_store(monkeypatch, owner, cid):
    from swarm.core import chat_db, chat_store, suggestions

    def _never(*_a, **_k):
        pytest.fail("an exact conversation and authenticated owner are required")

    monkeypatch.setattr(chat_db, "load_db_thread", _never)
    monkeypatch.setattr(chat_store, "load", _never)
    assert suggestions.load_continue_messages(owner, "charles", cid) == []


def test_the_per_principal_reader_never_raises_and_reads_the_stored_row(monkeypatch):
    from swarm.core import user_preferences

    class _Row:
        values = {"role_assignments": {"codey": {"suggestions": ["charles"]}}}

    class _Manager:
        def filter(self, principal=""):
            assert principal == "user:alice"
            return self

        def first(self):
            return _Row()

    class _UserPreference:
        objects = _Manager()

    import swarm.models.preferences as prefs_module

    monkeypatch.setattr(prefs_module, "UserPreference", _UserPreference)
    assert user_preferences.stored_role_assignments("user:alice") == {
        "codey": {"suggestions": ["charles"]}
    }
    # No principal, or an unreadable store, is "wired nothing" — never a raise.
    assert user_preferences.stored_role_assignments("") == {}
    assert user_preferences.stored_role_assignments("   ") == {}

    class _Boom:
        class objects:
            @staticmethod
            def filter(**_kw):
                raise RuntimeError("db down")

    monkeypatch.setattr(prefs_module, "UserPreference", _Boom)
    assert user_preferences.stored_role_assignments("user:alice") == {}


def test_wiring_enables_suggestions_until_the_operator_explicitly_turns_them_off(
    tmp_path, monkeypatch,
):
    from swarm.core import agent_settings, suggestions

    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent-settings.json"))
    wiring = {"codey": {"suggestions": ["charles"]}}
    agent_settings.update_settings("charles", {"suggestions_count": 4})
    assert suggestions.suggestions_enabled("charles", wiring)
    assert not suggestions.suggestions_enabled("other", wiring)
    agent_settings.update_settings("charles", {"use_suggestions": False})
    agent_settings.update_settings("charles", {"suggestions_count": 3})
    assert not suggestions.suggestions_enabled("charles", wiring)
    agent_settings.update_settings("charles", {"use_suggestions": True})
    assert suggestions.suggestions_enabled("charles", wiring)

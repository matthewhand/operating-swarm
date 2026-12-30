"""Voice, local compute, and presence stay attachments on an existing seat.

What these lock
---------------
* The three attachment ids are not seat kinds and not grouping ids.
* One approval changes one gate. Refusing voice leaves compute granted.
* A compute pick is provider and model, and those keys are already the
  ones company routing publishes. A ``blueprint_id`` on the pick is refused
  and the seat binding object is the same object afterwards.
* A voice turn is ``role`` and ``content`` only, so ``extra_from_turn``
  stores nothing beside the chat row ``ChatRepository.append_message`` writes.
* A roster handed to an attachment is the same object. Presence copies a
  capability map and adds no key.

The assertions that go red when the property breaks
----------------------------------------------------
``test_one_grant_changes_one_gate`` fails if a voice grant also sets
compute or presence. ``test_compute_routing_refuses_a_blueprint`` fails if
a ``blueprint_id`` key is accepted. ``test_a_voice_turn_is_only_chat_text``
fails if the turn grows a ``kind`` that ``extra_from_turn`` would persist.
"""

from __future__ import annotations

import inspect

import pytest

from swarm.core.chat_db import extra_from_turn
from swarm.core.chat_repository import ChatRepository
from swarm.core.grouping import grouping
from swarm.core.kind_bases import ApiKindBase, KindBase, seat_capabilities
from swarm.core.org_policy import Route
from swarm.core.seat_attachments import (
    ATTACHMENT_IDS,
    FORBIDDEN_BINDING_KEYS,
    Approval,
    AttachmentContractError,
    SeatBinding,
    apply_approval,
    apply_compute_routing,
    apply_presence,
    compute_routing_params,
    fresh_gates,
    presence_capability_grants,
    preserve_roster,
    voice_turn,
)
from swarm.core.seat_kind import SEAT_KINDS, normalize_seat_kind
from swarm.core.speech import synthesize_speech, transcribe_audio


def test_attachments_are_not_seats_or_groupings():
    assert ATTACHMENT_IDS == ("voice", "compute", "presence")
    assert len(set(ATTACHMENT_IDS)) == len(ATTACHMENT_IDS)
    for attachment in ATTACHMENT_IDS:
        assert normalize_seat_kind(attachment) is None
        assert attachment not in SEAT_KINDS
        with pytest.raises(KeyError):
            grouping(attachment)
    declared = set(seat_capabilities(ApiKindBase))
    assert declared.isdisjoint(ATTACHMENT_IDS)


def test_the_module_does_not_grow_a_kind_base():
    import swarm.core.seat_attachments as attachments

    for value in vars(attachments).values():
        if isinstance(value, type) and issubclass(value, KindBase):
            pytest.fail(f"{value.__name__} is a seat kind")


def test_fresh_gates_start_refused_and_a_grant_does_not_mutate_them():
    gates = fresh_gates()
    assert gates == {"voice": False, "compute": False, "presence": False}
    apply_approval(gates, Approval("voice", True))
    assert gates == {"voice": False, "compute": False, "presence": False}


def test_one_grant_changes_one_gate():
    granted_compute = apply_approval(fresh_gates(), Approval("compute", True))
    assert granted_compute == {
        "voice": False,
        "compute": True,
        "presence": False,
    }
    both = apply_approval(granted_compute, Approval("voice", True))
    assert both == {"voice": True, "compute": True, "presence": False}
    voice_revoked = apply_approval(both, Approval("voice", False))
    assert voice_revoked == {
        "voice": False,
        "compute": True,
        "presence": False,
    }
    changed = [name for name in ATTACHMENT_IDS if granted_compute[name] != both[name]]
    assert changed == ["voice"]


def test_an_unknown_attachment_and_a_non_bool_gate_are_refused():
    with pytest.raises(AttachmentContractError):
        Approval("team", True)
    with pytest.raises(AttachmentContractError):
        Approval("voice", 1)  # type: ignore[arg-type]
    with pytest.raises(AttachmentContractError):
        apply_approval({"voice": "yes"}, Approval("voice", True))  # type: ignore[dict-item]


def test_compute_routing_keeps_the_binding_and_matches_provider_keys():
    binding = SeatBinding(seat_id="support", blueprint_id="support")
    kept, params = apply_compute_routing(
        binding, {"provider": "local", "model": "browser"}
    )
    assert kept is binding
    assert kept.blueprint_id == "support"
    assert params == {"provider": "local", "model": "browser"}
    route_keys = set(
        Route(
            applied=True,
            model="browser",
            provider="local",
            source="company",
        ).routing_params()
    )
    assert {"provider", "model"} <= route_keys
    assert FORBIDDEN_BINDING_KEYS.isdisjoint(route_keys)
    assert set(params) <= route_keys
    assert set(params).isdisjoint(FORBIDDEN_BINDING_KEYS)


def test_compute_routing_refuses_a_blueprint_and_a_roster():
    binding = SeatBinding(seat_id="support", blueprint_id="support")
    for extra in ("blueprint_id", "seat_id", "team_id", "roster_id", "agent_id"):
        with pytest.raises(AttachmentContractError):
            apply_compute_routing(
                binding, {"provider": "local", "model": "m", extra: "x"}
            )
    with pytest.raises(AttachmentContractError):
        compute_routing_params({"model": 3})
    assert compute_routing_params({"provider": "  ", "model": ""}) == {}


def test_a_voice_turn_is_only_chat_text():
    turn = voice_turn(role="user", content="noted")
    assert turn == {"role": "user", "content": "noted"}
    assert extra_from_turn(turn) == {}
    signature = inspect.signature(ChatRepository.append_message)
    assert list(signature.parameters) == [
        "user",
        "agent_id",
        "conversation_id",
        "turn",
    ]
    assert callable(transcribe_audio)
    assert callable(synthesize_speech)
    with pytest.raises(AttachmentContractError):
        voice_turn(role="system", content="noted")
    with pytest.raises(AttachmentContractError):
        voice_turn(role="assistant", content="")


def test_presence_grants_nothing_and_a_roster_is_the_same_object():
    assert presence_capability_grants() == frozenset()
    capabilities = {"attach": True, "interrupt": False}
    projected = apply_presence(capabilities)
    assert projected == capabilities
    assert projected is not capabilities
    roster = {"id": "desk", "members": ["support"]}
    assert preserve_roster(roster) is roster
    with pytest.raises(AttachmentContractError):
        apply_presence({"attach": "yes"})  # type: ignore[dict-item]
    with pytest.raises(AttachmentContractError):
        preserve_roster(["support"])  # type: ignore[arg-type]

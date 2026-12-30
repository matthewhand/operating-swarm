"""API tests for RoomFloorView, RoomHandoffsView, and CapabilityFabricResolveView (#2448)."""

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.core.capability_fabric import (
    FabricCapability,
    FabricPolicyMode,
    FabricRoutingPolicy,
    WorkerLocality,
    get_default_fabric_router,
    set_default_fabric_router,
    CapabilityFabricRouter,
)
from swarm.models import ChatRoom

pytestmark = pytest.mark.django_db


@pytest.fixture
def clients():
    owner = get_user_model().objects.create_user(username="room-owner")
    intruder = get_user_model().objects.create_user(username="room-intruder")
    mine = APIClient()
    mine.force_authenticate(user=owner)
    theirs = APIClient()
    theirs.force_authenticate(user=intruder)
    return owner, intruder, mine, theirs


def test_room_floor_request_release_and_interrupt(clients):
    _, _, mine, theirs = clients
    res_room = mine.post("/v1/rooms/", {"agent_id": "builder", "title": "Floor Room"}, format="json")
    assert res_room.status_code == 201
    room_id = res_room.data["id"]

    # Intruder cannot access floor
    assert theirs.post(f"/v1/rooms/{room_id}/floor/", {"action": "request", "participant_id": "builder"}, format="json").status_code == 404

    # Request floor
    req_res = mine.post(
        f"/v1/rooms/{room_id}/floor/",
        {"action": "request", "participant_id": "builder", "priority": "NORMAL"},
        format="json",
    )
    assert req_res.status_code == 200
    assert req_res.data["active_speaker_id"] == "builder"

    # Interrupt floor
    int_res = mine.post(
        f"/v1/rooms/{room_id}/floor/",
        {"action": "interrupt", "reason": "operator_barge_in"},
        format="json",
    )
    assert int_res.status_code == 200
    assert int_res.data["active_speaker_id"] is None


def test_room_handoffs_propose_and_accept(clients):
    _, _, mine, _ = clients
    res_room = mine.post("/v1/rooms/", {"agent_id": "architect", "title": "Handoff Room"}, format="json")
    room_id = res_room.data["id"]

    # Join second agent
    mine.post(f"/v1/rooms/{room_id}/members/", {"agent_id": "builder"}, format="json")

    # Propose handoff
    prop_res = mine.post(
        f"/v1/rooms/{room_id}/handoffs/",
        {
            "action": "propose",
            "task_id": "task-audit",
            "from_agent_id": "architect",
            "to_agent_id": "builder",
            "reason": "DB expertise needed",
        },
        format="json",
    )
    assert prop_res.status_code == 201
    hoff_id = prop_res.data["handoff_id"]

    # Accept handoff
    acc_res = mine.post(
        f"/v1/rooms/{room_id}/handoffs/",
        {
            "action": "accept",
            "handoff_id": hoff_id,
            "actor_id": "builder",
        },
        format="json",
    )
    assert acc_res.status_code == 200
    assert acc_res.data["owner_agent_id"] == "builder"


def test_capability_fabric_resolve_api_honors_privacy_policy(clients):
    _, _, mine, _ = clients
    router = CapabilityFabricRouter(
        policy=FabricRoutingPolicy(default_mode=FabricPolicyMode.PRIVATE)
    )
    router.register_worker(
        "lan-speech",
        locality=WorkerLocality.LAN,
        capabilities=[FabricCapability.STT],
    )
    router.register_worker(
        "cloud-speech",
        locality=WorkerLocality.CLOUD,
        capabilities=[FabricCapability.STT],
        secret_env_ref="CLOUD_SPEECH_KEY",
    )
    set_default_fabric_router(router)

    res = mine.post(
        "/v1/fabric/resolve/",
        {"capability": "STT"},
        format="json",
    )
    assert res.status_code == 200
    assert res.data["ok"] is True
    assert res.data["selected_worker_id"] == "lan-speech"
    assert res.data["effective_mode"] == "PRIVATE"
    assert res.data["rejected_reasons"]["cloud-speech"] == "cloud_egress_forbidden_by_private_policy"

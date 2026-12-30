"""Focused verification tests for #2371: Capability fabric across local, LAN, and cloud workers."""

from __future__ import annotations

import pytest

from swarm.core.capability_fabric import (
    CapabilityFabricError,
    CapabilityFabricRouter,
    FabricCapability,
    FabricPolicyMode,
    FabricRoutingPolicy,
    WorkerLocality,
)


def test_private_policy_never_leaks_to_cloud_even_when_local_workers_expire() -> None:
    now = [100.0]
    router = CapabilityFabricRouter(
        policy=FabricRoutingPolicy(default_mode=FabricPolicyMode.PRIVATE),
        clock=lambda: now[0],
    )
    router.register_worker(
        "local-gpu",
        locality=WorkerLocality.LOCAL,
        capabilities=[FabricCapability.LLM, FabricCapability.STT],
        ttl_seconds=10.0,
    )
    router.register_worker(
        "cloud-fast",
        locality=WorkerLocality.CLOUD,
        capabilities=[FabricCapability.LLM, FabricCapability.STT],
        secret_env_ref="CLOUD_PROVIDER_API_KEY",
        ttl_seconds=60.0,
    )

    # Initially local-gpu is healthy and selected
    v1 = router.resolve(FabricCapability.LLM)
    assert v1.ok is True
    assert v1.selected_worker_id == "local-gpu"

    # Advance clock past local-gpu TTL; cloud-fast is still healthy, but PRIVATE forbids it
    now[0] = 125.0
    v2 = router.resolve(FabricCapability.LLM)
    assert v2.ok is False
    assert v2.selected_worker_id is None
    assert v2.rejected_reasons["local-gpu"] == "worker_heartbeat_expired"
    assert v2.rejected_reasons["cloud-fast"] == "cloud_egress_forbidden_by_private_policy"


def test_hybrid_policy_allows_cloud_llm_while_keeping_stt_tts_vision_private() -> None:
    now = [500.0]
    policy = FabricRoutingPolicy(
        default_mode=FabricPolicyMode.HYBRID,
        capability_overrides={
            FabricCapability.LLM: FabricPolicyMode.PERFORMANCE,
            FabricCapability.STT: FabricPolicyMode.PRIVATE,
            FabricCapability.TTS: FabricPolicyMode.PRIVATE,
            FabricCapability.VISION: FabricPolicyMode.PRIVATE,
        },
    )
    router = CapabilityFabricRouter(policy=policy, clock=lambda: now[0])
    router.register_worker(
        "lan-speech",
        locality=WorkerLocality.LAN,
        capabilities=[FabricCapability.STT, FabricCapability.TTS, FabricCapability.VISION],
    )
    router.register_worker(
        "cloud-llm",
        locality=WorkerLocality.CLOUD,
        capabilities=[FabricCapability.LLM, FabricCapability.STT],
        secret_env_ref="CLOUD_LLM_API_KEY",
    )

    assert policy.badge_summary() == "HYBRID"

    llm_verdict = router.resolve(FabricCapability.LLM)
    assert llm_verdict.selected_worker_id == "cloud-llm"
    assert llm_verdict.selected_locality == WorkerLocality.CLOUD

    stt_verdict = router.resolve(FabricCapability.STT)
    assert stt_verdict.selected_worker_id == "lan-speech"
    assert stt_verdict.selected_locality == WorkerLocality.LAN
    assert stt_verdict.rejected_reasons.get("cloud-llm") == "cloud_egress_forbidden_by_private_policy"


def test_system1_structured_output_and_spare_compute_preemption() -> None:
    now = [1000.0]
    router = CapabilityFabricRouter(clock=lambda: now[0])
    router.register_worker(
        "lan-plain",
        locality=WorkerLocality.LAN,
        capabilities=[FabricCapability.SYSTEM1],
        structured_output_supported=False,
        priority=200,
    )
    router.register_worker(
        "robot-spare",
        locality=WorkerLocality.LAN,
        capabilities=[FabricCapability.SYSTEM1],
        structured_output_supported=True,
        spare_compute_only=True,
        priority=100,
    )

    # Require structured output -> lan-plain rejected, robot-spare selected
    v1 = router.resolve(FabricCapability.SYSTEM1, require_structured_output=True)
    assert v1.ok is True
    assert v1.selected_worker_id == "robot-spare"
    assert v1.rejected_reasons["lan-plain"] == "structured_output_unsupported"

    # When robot reflex loop becomes busy, spare compute immediately yields
    router.record_heartbeat("robot-spare", reflex_busy=True)
    v2 = router.resolve(FabricCapability.SYSTEM1, require_structured_output=True)
    assert v2.ok is False
    assert v2.rejected_reasons["robot-spare"] == "spare_compute_preempted_by_local_reflex"


def test_rejects_raw_secret_in_worker_registration() -> None:
    router = CapabilityFabricRouter()
    with pytest.raises(CapabilityFabricError, match="uppercase environment variable reference"):
        router.register_worker(
            "bad-worker",
            locality=WorkerLocality.CLOUD,
            capabilities=[FabricCapability.LLM],
            secret_env_ref="sk-live-1234567890",
        )

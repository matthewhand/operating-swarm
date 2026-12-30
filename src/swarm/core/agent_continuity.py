"""Provider-independent agent identity, session continuity, and fail-closed recovery (#2599).

Provides:
1. Versioned portable context/continuity envelope with bounded size, redaction,
   and explicit lost capabilities.
2. Provider-binding lifecycle distinguishing:
   - 'resume': same provider active native session resume.
   - 'handoff': structured context transition to a new provider.
   - 'recreate': clean start with initial instructions.
   - 'unable_to_resume': fail-closed refusal when required capabilities cannot be met.
3. Strict opt-in fallback eligibility: allowed only BEFORE observable side effects;
   never replays uncertain tool/file/network work, and never silently switches
   to metered/paid models.
4. Privacy-safe session masking: provider-native session IDs are kept private.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import time
import uuid
from dataclasses import asdict, dataclass, field
from typing import Any, Dict, List, Literal, Optional, Set, Tuple

from swarm.core.cli_session_hop import redact_injection_text, resolve_token_budget

logger = logging.getLogger(__name__)

CURRENT_ENVELOPE_SCHEMA_VERSION = 1

LifecycleAction = Literal["resume", "handoff", "recreate", "unable_to_resume"]

# Provider capabilities catalog
PROVIDER_CAPABILITIES: Dict[str, Set[str]] = {
    "api": {"streaming", "structured_outputs", "system_prompt", "tools"},
    "cli": {"shell", "filesystem", "local_tools"},
    "acp": {"acp_protocol", "mcp_servers", "streaming", "cancellation"},
    "remote": {"remote_execution"},
}


@dataclass
class ContinuityEnvelope:
    """Versioned portable context envelope transferred across provider hops."""

    schema_version: int
    envelope_id: str
    owner_principal: str
    agent_id: str
    conversation_id: str
    workspace_root: str
    system_prompt: str
    carried_messages: List[Dict[str, Any]]
    carried_token_estimate: int
    source_provider: str
    source_model: str
    lost_capabilities: List[str]
    compaction_provenance: Dict[str, Any]
    created_at: float = field(default_factory=time.time)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> ContinuityEnvelope:
        return cls(
            schema_version=data.get("schema_version", CURRENT_ENVELOPE_SCHEMA_VERSION),
            envelope_id=data["envelope_id"],
            owner_principal=data["owner_principal"],
            agent_id=data["agent_id"],
            conversation_id=data["conversation_id"],
            workspace_root=data.get("workspace_root", ""),
            system_prompt=data.get("system_prompt", ""),
            carried_messages=data.get("carried_messages", []),
            carried_token_estimate=data.get("carried_token_estimate", 0),
            source_provider=data.get("source_provider", ""),
            source_model=data.get("source_model", ""),
            lost_capabilities=data.get("lost_capabilities", []),
            compaction_provenance=data.get("compaction_provenance", {}),
            created_at=data.get("created_at", time.time()),
        )


@dataclass
class ProviderBindingResult:
    """Outcome of an agent provider transition or recovery evaluation."""

    action: LifecycleAction
    provider: str
    model: str
    public_session_ref: str
    can_fallback: bool
    reason: str
    envelope: Optional[ContinuityEnvelope] = None
    truthful_notice: str = ""

    def to_dict(self) -> Dict[str, Any]:
        data = asdict(self)
        if self.envelope:
            data["envelope"] = self.envelope.to_dict()
        return data


def mask_private_session_id(native_session_id: str) -> str:
    """Generate an opaque public session reference.

    Never exposes provider-native internal session IDs or file paths to clients.
    """
    if not native_session_id:
        return ""
    digest = hashlib.sha256(native_session_id.encode("utf-8")).hexdigest()[:12]
    return f"os-sess-{digest}"


def build_continuity_envelope(
    owner_principal: str,
    agent_id: str,
    conversation_id: str,
    workspace_root: str,
    system_prompt: str,
    messages: List[Dict[str, Any]],
    source_provider: str,
    source_model: str,
    target_provider: str,
    token_budget: int = 4000,
    compaction_meta: Optional[Dict[str, Any]] = None,
) -> ContinuityEnvelope:
    """Build a sanitized, bounded, redacted continuity envelope."""
    budget = resolve_token_budget("summary", token_budget)
    sanitized_messages: List[Dict[str, Any]] = []
    accumulated_chars = 0
    max_chars = budget * 4  # ~4 chars per token estimate

    # Redact system prompt
    clean_system = redact_injection_text(system_prompt or "")

    # Iterate newest messages backwards to fit within budget
    for msg in reversed(messages):
        role = str(msg.get("role") or "user")
        raw_text = str(msg.get("content") or "")
        clean_text = redact_injection_text(raw_text)

        # Omit internal raw tool calls from carryover
        if role in ("tool", "function") and len(clean_text) > 500:
            clean_text = clean_text[:500] + "... [tool output truncated for continuity]"

        msg_len = len(clean_text)
        if accumulated_chars + msg_len > max_chars and sanitized_messages:
            break

        sanitized_messages.append(
            {
                "role": role,
                "content": clean_text,
                "timestamp": msg.get("timestamp"),
            }
        )
        accumulated_chars += msg_len

    # Restore chronological order
    sanitized_messages.reverse()

    # Determine lost capabilities
    source_caps = PROVIDER_CAPABILITIES.get(source_provider, set())
    target_caps = PROVIDER_CAPABILITIES.get(target_provider, set())
    lost = sorted(list(source_caps - target_caps))
    if source_provider != target_provider:
        lost.append("provider_native_cache")
        lost.append("provider_native_session_memory")

    envelope_id = f"env_{uuid.uuid4().hex[:16]}"
    return ContinuityEnvelope(
        schema_version=CURRENT_ENVELOPE_SCHEMA_VERSION,
        envelope_id=envelope_id,
        owner_principal=owner_principal,
        agent_id=agent_id,
        conversation_id=conversation_id,
        workspace_root=workspace_root,
        system_prompt=clean_system,
        carried_messages=sanitized_messages,
        carried_token_estimate=accumulated_chars // 4,
        source_provider=source_provider,
        source_model=source_model,
        lost_capabilities=lost,
        compaction_provenance=compaction_meta or {"mode": "summary", "carried_messages_count": len(sanitized_messages)},
    )


def evaluate_continuity_transition(
    owner_principal: str,
    agent_id: str,
    conversation_id: str,
    current_provider: str,
    current_model: str,
    current_native_session_id: str,
    target_provider: str,
    target_model: str,
    transcript: List[Dict[str, Any]],
    has_executed_side_effects: bool,
    workspace_root: str = "",
    system_prompt: str = "",
    token_budget: int = 4000,
    is_native_session_live: bool = True,
) -> ProviderBindingResult:
    """Evaluate whether to resume, handoff, recreate, or refuse a provider transition.

    Guarantees:
    - Fallback is eligible ONLY before observable side effects.
    - Side effects executed -> fallback strictly forbidden (fail closed).
    - Native session resume is preferred if same provider and session is live.
    - Provider change produces a versioned envelope and truthful UI notice.
    """
    public_ref = mask_private_session_id(current_native_session_id)

    # 1. Same provider and live session -> Resume
    if current_provider == target_provider and current_model == target_model and is_native_session_live and current_native_session_id:
        return ProviderBindingResult(
            action="resume",
            provider=target_provider,
            model=target_model,
            public_session_ref=public_ref,
            can_fallback=not has_executed_side_effects,
            reason="Resuming active native session for the same provider and model.",
            truthful_notice="Resumed native session execution.",
        )

    # 2. Side effects already executed and provider changed -> Cannot safely replay or fall back
    if has_executed_side_effects and (current_provider != target_provider or current_model != target_model):
        return ProviderBindingResult(
            action="unable_to_resume",
            provider=target_provider,
            model=target_model,
            public_session_ref=public_ref,
            can_fallback=False,
            reason="Observable side effects have already executed. Cross-provider fallback is forbidden to prevent duplicate side effects.",
            truthful_notice="Cannot switch provider after observable tool or file side effects have executed.",
        )

    # 3. Provider change before side effects -> Handoff with portable envelope
    if transcript:
        envelope = build_continuity_envelope(
            owner_principal=owner_principal,
            agent_id=agent_id,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
            system_prompt=system_prompt,
            messages=transcript,
            source_provider=current_provider,
            source_model=current_model,
            target_provider=target_provider,
            token_budget=token_budget,
        )
        lost_str = ", ".join(envelope.lost_capabilities) if envelope.lost_capabilities else "none"
        return ProviderBindingResult(
            action="handoff",
            provider=target_provider,
            model=target_model,
            public_session_ref=mask_private_session_id(envelope.envelope_id),
            can_fallback=not has_executed_side_effects,
            reason=f"Transitioned context via portable continuity envelope. Note lost capabilities: {lost_str}.",
            envelope=envelope,
            truthful_notice=f"Carried summarized conversation context ({envelope.carried_token_estimate} tokens) into new provider session. Native memory is not equivalent.",
        )

    # 4. Clean start / no previous transcript -> Recreate
    return ProviderBindingResult(
        action="recreate",
        provider=target_provider,
        model=target_model,
        public_session_ref=f"os-new-{uuid.uuid4().hex[:8]}",
        can_fallback=True,
        reason="No prior transcript found; initializing fresh session.",
        truthful_notice="Started fresh agent session.",
    )


def classify_provider_failure(
    error_type: str,
    has_executed_side_effects: bool,
    is_free_tier: bool = False,
) -> Tuple[bool, str]:
    """Classify provider failure and determine if fallback is permitted.

    Returns (can_retry_or_fallback, reason).
    Enforces that side effects block fallback, and free-tier quotas fail closed
    without silently billing paid models.
    """
    err = str(error_type or "").lower()

    if has_executed_side_effects:
        return False, "Fail-closed: actions were already executed on host; cannot retry or fall back safely."

    if "auth" in err or "unauthorized" in err or "forbidden" in err:
        return False, "Authentication failed: check credentials. Automatic fallback disallowed."

    if "quota" in err or "rate_limit" in err or "429" in err:
        if is_free_tier:
            return False, "Free-tier quota exceeded. Refusing silent fallback to metered/paid model."
        return True, "Rate limit reached before side effects. Eligible for manual retry or authorized fallback."

    if "timeout" in err:
        return True, "Network timeout before execution began. Eligible for retry."

    return False, f"Provider error ({error_type}). Failing closed."

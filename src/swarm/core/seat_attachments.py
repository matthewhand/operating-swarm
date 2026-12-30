"""Voice, local compute, and presence attach to a seat that already exists.

They are not seat kinds, not groupings, and not providers. Chat history
stays one ``ChatMessage`` row through :class:`~swarm.core.chat_repository.ChatRepository`.
A compute pick is provider and model only, the same exclusion company
routing already publishes, and it never carries a seat id or a
``blueprint_id``. A team roster is returned as the same object. Presence
is the seat's existing face: it grants no capability.

Each attachment has its own approval gate. Applying a grant changes that
one gate. It cannot grant another attachment, and it cannot rewrite the
seat binding or the roster.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

ATTACHMENT_IDS: tuple[str, ...] = ("voice", "compute", "presence")

#: Keys a routing patch must not carry. These name a seat, a recipe, a
#: conversation, or a roster — none of which a provider/model pick owns.
FORBIDDEN_BINDING_KEYS: frozenset[str] = frozenset(
    {
        "agent_id",
        "blueprint_id",
        "conversation_id",
        "roster_id",
        "seat_id",
        "team_id",
    }
)

_ROUTING_KEYS = frozenset({"provider", "model"})
_CHAT_ROLES = frozenset({"user", "assistant"})


class AttachmentContractError(ValueError):
    """A caller asked an attachment to do another owner's job."""


@dataclass(frozen=True)
class SeatBinding:
    """The identity a routing pick is not allowed to replace."""

    seat_id: str
    blueprint_id: str


@dataclass(frozen=True)
class Approval:
    """One gate. ``granted`` is this attachment's own decision."""

    attachment: str
    granted: bool

    def __post_init__(self) -> None:
        if self.attachment not in ATTACHMENT_IDS:
            raise AttachmentContractError(
                f"unknown attachment {self.attachment!r}; "
                f"expected one of {', '.join(ATTACHMENT_IDS)}"
            )
        if type(self.granted) is not bool:
            raise AttachmentContractError("a gate is granted or refused")


def fresh_gates() -> dict[str, bool]:
    """Every attachment starts refused. Nothing is implied by installing one."""

    return dict.fromkeys(ATTACHMENT_IDS, False)


def apply_approval(gates: Mapping[str, bool], approval: Approval) -> dict[str, bool]:
    """Copy ``gates`` and set only ``approval.attachment``.

    Unknown keys on the input are dropped. The input mapping is not mutated.
    A grant cannot name a second attachment: :class:`Approval` holds one.
    """

    if not isinstance(gates, Mapping):
        raise AttachmentContractError("gates are a mapping of attachment to bool")
    out = fresh_gates()
    for name in ATTACHMENT_IDS:
        value = gates.get(name, False)
        if type(value) is not bool:
            raise AttachmentContractError(f"gate {name} is granted or refused")
        out[name] = value
    out[approval.attachment] = approval.granted
    return out


def compute_routing_params(params: Mapping[str, Any]) -> dict[str, str]:
    """Provider and model only.

    Any other key is refused, including a seat id, ``blueprint_id``, and a
    roster id. Empty strings are omitted so a blank pick does not invent a
    provider name.
    """

    if not isinstance(params, Mapping):
        raise AttachmentContractError("routing parameters are a mapping")
    unknown = set(params) - _ROUTING_KEYS
    if unknown:
        raise AttachmentContractError(
            "routing parameters are provider and model only; refused "
            + ", ".join(sorted(str(key) for key in unknown))
        )
    out: dict[str, str] = {}
    for key in ("provider", "model"):
        if key not in params:
            continue
        value = params[key]
        if not isinstance(value, str):
            raise AttachmentContractError(f"{key} must be a string")
        stripped = value.strip()
        if stripped:
            out[key] = stripped
    return out


def apply_compute_routing(
    binding: SeatBinding,
    params: Mapping[str, Any],
) -> tuple[SeatBinding, dict[str, str]]:
    """Keep ``binding`` and return the routing parameters beside it.

    The binding object is the same one the caller passed. Local compute
    does not store a new seat.
    """

    if not isinstance(binding, SeatBinding):
        raise AttachmentContractError("compute routing keeps an existing seat binding")
    return binding, compute_routing_params(params)


def voice_turn(*, role: str, content: str) -> dict[str, str]:
    """A chat turn. ``ChatRepository.append_message`` is the writer.

    The dict carries ``role`` and ``content`` only, so the chat extra
    channel stays empty. Speech transport stays in :mod:`swarm.core.speech`.
    """

    if role not in _CHAT_ROLES:
        raise AttachmentContractError(
            "a voice turn uses the chat roles user and assistant"
        )
    if not isinstance(content, str) or content == "":
        raise AttachmentContractError("a voice turn is chat text")
    return {"role": role, "content": content}


def preserve_roster(roster: Mapping[str, Any]) -> Mapping[str, Any]:
    """Return the roster object unchanged. Attachments do not edit membership."""

    if not isinstance(roster, Mapping):
        raise AttachmentContractError("a roster is a mapping")
    return roster


def presence_capability_grants() -> frozenset[str]:
    """Presence grants no seat capability. The face is not authority."""

    return frozenset()


def apply_presence(capabilities: Mapping[str, bool]) -> dict[str, bool]:
    """Copy a capability map. Presence adds nothing to it."""

    if not isinstance(capabilities, Mapping):
        raise AttachmentContractError("capabilities are a mapping")
    out: dict[str, bool] = {}
    for key, value in capabilities.items():
        if not isinstance(key, str) or type(value) is not bool:
            raise AttachmentContractError("each capability is a named boolean")
        out[key] = value
    for name in presence_capability_grants():
        out[name] = True
    return out

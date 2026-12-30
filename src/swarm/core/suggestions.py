"""REQ-85: ``suggestions`` role — short quick-select prompts after a turn.

A *consumer* agent with **Use suggestions** on invokes a ``suggestions``-role
specialist (openai-agents ``as_tool`` / handoff) and the chat UI renders the
returned strings as chips. Chips are chrome: they are never appended to the
transcript and never sent as extra LLM context.

Fail-soft: a bad, empty, or failed list is an honest omission — no crash,
no toast dump.

The chip boundaries live in this module, not in the prompt: one JSON schema
(``{"suggestions": [str, ...]}``) and a 3–4 count. Anything outside it is
dropped instead of being split into lines, so free-form model text can never
reach the operator as clickable chips.

Which seat is allowed to answer is the operator's stored wiring, read through
:func:`suggestions_sources` — not a second edge map kept here. A consumer with
no stored ``suggestions`` edge keeps the roster/fallback behavior it always had;
a consumer whose source was unwired gets no chips, because that is what
unwiring means. The wiring still decides nothing about turn dispatch.
"""

from __future__ import annotations

import json
import logging
import os
from typing import Any, Callable

from swarm.core.agent_roles import (
    ROLE_SUGGESTIONS,
    attach_role,
    find_role_agent,
    find_role_name,
    normalize_agent_role,
)
from swarm.core.async_utils import run_coro_sync
from swarm.core.support_journey import (
    is_support_consumer,
    support_kickstart,
)

logger = logging.getLogger(__name__)

SUGGESTIONS_ROLE = ROLE_SUGGESTIONS
#: The single key of the suggestions JSON contract. Aliases (``prompts``,
#: ``chips``, ``options``) are not part of it: one schema, one key.
SUGGESTIONS_KEY = "suggestions"
#: Contract boundaries. Fewer than ``MIN_SUGGESTIONS`` is rejected rather than
#: padded; more than ``MAX_SUGGESTIONS`` is bounded by truncation.
MIN_SUGGESTIONS = 3
MAX_SUGGESTIONS = 4
# the role presents a fixed trio of chips unless the caller narrows it.
SUGGESTIONS_COUNT = 3
MAX_CHIP_CHARS = 80
MAX_DECISION_HEADING_CHARS = 240
MAX_DECISION_PROMPT_CHARS = 4000
MAX_RESULT_CHARS = 24000


def clamp_suggestions_count(value: Any = None) -> int:
    """Requested chip count, clamped into the 3–4 contract.

    ``SUGGESTIONS_COUNT`` is the requested default; a caller may ask for the
    upper bound of the contract, never for anything outside it.
    """
    try:
        count = int(value)
    except (TypeError, ValueError, OverflowError):
        # Non-finite JSON/config values must not take down settings reads or
        # suggestion generation when the request can default safely.
        return SUGGESTIONS_COUNT
    return max(MIN_SUGGESTIONS, min(MAX_SUGGESTIONS, count))

SUGGESTIONS_INSTRUCTIONS = (
    "You prepare short quick-select prompts for the operator. "
    "Return a JSON object with a single key 'suggestions' whose value is "
    "a list of exactly "
    f"{SUGGESTIONS_COUNT} concise strings the user might send next. "
    "For a genuine decision between alternatives, follow the request's decision schema instead. "
    "Answer with JSON only."
)

KICKSTART_CANNED = (
    "What should we explore first?",
    "Show me how this agent is set up",
    "Give me a short status",
)

CONTINUE_CANNED = (
    "Can you expand on that?",
    "What are the main risks or trade-offs?",
    "What would a minimal next step look like?",
)

SuggestFn = Callable[[str, str], Any]


class SuggestionsSpecialist:
    """Role-stamped specialist used when the consumer has no roster seat.

    CLI / API / remote consumers still get chips when **Use suggestions** is on
    (Success-5). Team rosters with a ``suggestions`` member take precedence.
    """

    name = "suggestions"
    instructions = SUGGESTIONS_INSTRUCTIONS

    def __init__(self) -> None:
        attach_role(self, ROLE_SUGGESTIONS)


def _clean_items(items: Any) -> list[str]:
    """Shape-check one member list into bounded unique chips.

    Empty members carry no chip and are skipped; a member that is not a string
    fails the whole payload, because the contract is ``list[str]`` and coercing
    a number or an object into a clickable chip would fabricate one.
    """
    # The entire list is an untrusted model payload. Stopping type validation
    # after four display chips would silently accept malformed fifth members.
    if any(not isinstance(item, str) for item in items):
        return []
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if not isinstance(item, str):
            return []
        chip = " ".join(item.split())
        if not chip:
            continue
        if len(chip) > MAX_CHIP_CHARS:
            chip = chip[: MAX_CHIP_CHARS - 1].rstrip() + "…"
        key = chip.casefold()
        if key in seen:
            continue
        seen.add(key)
        out.append(chip)
        if len(out) >= MAX_SUGGESTIONS:
            break
    return out


def parse_suggestions(raw: Any) -> list[str]:
    """Validate a suggestions payload against the strict JSON contract.

    Accepted: ``{"suggestions": [str, ...]}`` and a bare JSON array of strings
    (the shape in-module owners already hold, e.g. the canned chip sets). A
    string is decoded as JSON and re-validated, so a model's ``final_output``
    reaches the same checks. Rejected: free-form text, alias keys, a missing or
    non-list value, any non-string member, and anything below
    ``MIN_SUGGESTIONS`` valid chips — an honest omission, never a padded,
    duplicated or dumped chip list.
    """
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return []
        try:
            decoded = json.loads(text)
        except (json.JSONDecodeError, ValueError):
            return []
        return parse_suggestions(decoded)
    if isinstance(raw, dict):
        items = raw.get(SUGGESTIONS_KEY)
    elif isinstance(raw, (list, tuple)):
        items = raw
    else:
        return []
    if not isinstance(items, (list, tuple)):
        return []
    chips = _clean_items(items)
    return chips if len(chips) >= MIN_SUGGESTIONS else []


def canned_kickstart(consumer_id: str | None = None) -> list[str]:
    """Generic kickstart, or Support journey chips for the first-run seat."""
    if is_support_consumer(consumer_id):
        return support_kickstart()
    return list(KICKSTART_CANNED)


def canned_continue(messages: list[dict[str, Any]] | None = None) -> list[str]:
    last_user = ""
    if messages:
        for row in reversed(messages):
            if isinstance(row, dict) and row.get("role") == "user":
                last_user = str(row.get("content") or "").strip()
                break
    if last_user:
        snippet = last_user[:48].rstrip()
        extra = f"Go deeper on: {snippet}" if snippet else ""
        chips = list(CONTINUE_CANNED)
        if extra:
            chips = [extra, *chips[:2]]
        return parse_suggestions(chips)
    return list(CONTINUE_CANNED)


def _stringify_output(result: Any) -> Any:
    if result is None:
        return ""
    final = getattr(result, "final_output", None)
    if final is not None:
        return final
    return result


def tool_arguments(prompt: str, tool: Any) -> str:
    """The JSON *arguments* string that asks *tool* for this prompt.

    ``on_invoke_tool`` takes the tool call's JSON arguments, not the prompt. The
    generated tool from ``Agent.as_tool`` declares one string parameter named
    ``input`` (openai-agents' ``run_agent(context, input: str)``), so the prompt
    has to be wrapped in that shape.

    Passing the bare prompt here is not a harmless shortcut: ``json.loads``
    refuses it, the agent answers ``"An error occurred while running the tool...
    Invalid JSON input for tool <name>"``, and that string is not the
    suggestions contract, so ``parse_suggestions`` rejects it. Every
    ``as_tool``-capable seat — which is every openai-agents ``Agent``, so the
    normal case — silently returned **no chips**. Measured against the shipped
    ``suggestion`` seat on this host: ``Invalid JSON input for tool suggestions``.

    The wrapper is built from the tool's own declared schema, so a future
    parameter name is read rather than assumed, and a tool that declares no
    parameters still gets valid JSON.
    """
    name = "input"
    schema = getattr(tool, "params_json_schema", None)
    properties = schema.get("properties") if isinstance(schema, dict) else None
    if isinstance(properties, dict) and properties:
        name = next(iter(properties))
    try:
        return json.dumps({name: prompt})
    except (TypeError, ValueError):
        return json.dumps({"input": str(prompt)})


def tool_run_context() -> Any:
    """A real ``RunContextWrapper`` for a directly-invoked tool, or ``None``.

    ``Agent.as_tool``'s generated ``run_agent`` reads ``context.context``, so
    passing ``None`` raises ``'NoneType' object has no attribute 'context'``
    inside the agent run — measured on this host's ``suggestion`` seat, after the
    arguments-shape fix above had already landed. The wrapper carries no context
    of its own: it is the *absence* of caller context, which is honest here
    because a chip request has no tool context to inherit.
    """
    try:
        from agents import RunContextWrapper

        return RunContextWrapper(context=None)
    except Exception:
        logger.debug("suggestions run context unavailable", exc_info=True)
        return None


def _invoke_suggestions(
    agent: Any,
    prompt: str,
    *,
    suggest_fn: SuggestFn | None = None,
    count: int = SUGGESTIONS_COUNT,
) -> Any:
    if suggest_fn is not None:
        return suggest_fn(agent, prompt)
    suggest = getattr(agent, "suggest", None)
    if callable(suggest):
        return suggest(prompt)
    respond = getattr(agent, "respond", None)
    if callable(respond):
        return respond(prompt)
    as_tool = getattr(agent, "as_tool", None)
    if callable(as_tool):
        try:
            tool = as_tool(
                tool_name=getattr(agent, "name", None) or "suggestions",
                tool_description=(
                    f"Prepare exactly {count} short quick-select prompts."
                ),
            )
        except Exception as exc:
            logger.debug("suggestions as_tool setup skipped: %s", exc)
        else:
            on_invoke = getattr(tool, "on_invoke_tool", None)
            if callable(on_invoke):
                result = on_invoke(tool_run_context(), tool_arguments(prompt, tool))
                return run_coro_sync(result) if hasattr(result, "__await__") else result
    try:
        from agents import Runner

        async def _run() -> Any:
            result = await Runner.run(agent, prompt, max_turns=1)
            return _stringify_output(result)

        return run_coro_sync(_run())
    except Exception as exc:
        logger.info("suggestions Runner unavailable (%s)", exc)
        return []


def _mode_prompt(
    mode: str,
    messages: list[dict[str, Any]] | None,
    consumer_id: str | None = None,
    count: int = SUGGESTIONS_COUNT,
    *,
    decision: bool = False,
) -> str:
    """Prompt for one mode. ``count`` is already clamped into the contract."""
    if mode == "kickstart":
        if is_support_consumer(consumer_id):
            return (
                "The thread is empty on Support, the first-run onboarder. "
                "Suggest exactly "
                # Support prose is the shipped #2131 wording; the count is
                # the clamped request, so `?count=4` asks for four, never five.
                f"{count} short first messages that TEACH the "
                "concepts this seat owns — how rigs and roles fit together (a "
                "rig is a Section or a team roster, a role is durable purpose "
                "addressed as role@rig) and how the four harnesses (api / cli "
                "/ remote / team) differ and connect — or that start creating a "
                "team in natural language. Do NOT suggest adding a remote or "
                "wiring a CLI: those live in Settings → Remotes and on a CLI "
                "seat. No Settings maze. "
                "Return JSON {\"suggestions\": [...]}."
            )
        return (
            "The thread is empty. Suggest exactly "
            f"{count} short first messages the operator "
            "might send to start usefully. Return JSON {\"suggestions\": [...]}."
        )
    last_user = ""
    last_assistant = ""
    if messages:
        for row in reversed(messages):
            if not isinstance(row, dict):
                continue
            role = row.get("role")
            content = str(row.get("content") or "").strip()
            if role == "assistant" and not last_assistant:
                last_assistant = content
            elif role == "user" and not last_user:
                last_user = content
            if last_user and last_assistant:
                break
    output = 'Return JSON {"suggestions": [...]}.'
    if decision:
        output += (
            " If the reply calls for a choice among distinct paths, instead return "
            '{"suggestions": ["Short standalone alternatives for older clients"], '
            '"decision": {"heading": "Shared question or introduction", '
            '"options": [{"label": "Short label", "prompt": "Complete user message"}]}}. '
            f"Provide exactly {count} choices. Write each prompt as a complete message in the "
            "operator's voice. Keep labels concise and preserve the substantive next step in the prompt."
        )
    return (
        "Suggest exactly "
        f"{count} short follow-up messages the operator might send "
        "next.\n\n"
        f"Last user message:\n{last_user or '(none)'}\n\n"
        f"Last assistant output:\n{last_assistant or '(none)'}\n\n"
        f"{output}"
    )


def _as_agent_list(agents: Any) -> list[Any]:
    if agents is None:
        return []
    if isinstance(agents, dict):
        return [item for item in agents.values() if item is not None]
    try:
        return [item for item in agents if item is not None]
    except TypeError:
        return [agents]


def live_agents_from_blueprint(blueprint: Any) -> list[Any]:
    """Pull a live roster off a blueprint instance (``_agents`` / ``_build_agents``)."""
    if blueprint is None:
        return []
    for attr in ("_agents", "agents"):
        live = getattr(blueprint, attr, None)
        if live:
            return _as_agent_list(live)
    build = getattr(blueprint, "_build_agents", None)
    if callable(build):
        try:
            return _as_agent_list(build())
        except Exception:
            logger.debug("suggestions roster build skipped", exc_info=True)
    meta = getattr(blueprint, "metadata", None)
    meta_role = normalize_agent_role(meta.get("role")) if isinstance(meta, dict) else ""
    start = getattr(blueprint, "create_starting_agent", None)
    if callable(start) and meta_role == ROLE_SUGGESTIONS:
        try:
            agent = start([])
            if agent is not None:
                attach_role(agent, ROLE_SUGGESTIONS)
                return [agent]
        except Exception:
            logger.debug("suggestions starting agent skipped", exc_info=True)
    if isinstance(meta, dict) and normalize_agent_role(meta.get("role")) == ROLE_SUGGESTIONS:
        return [SuggestionsSpecialist()]
    return []


def _specialist_from_catalog(catalog: Any, consumer_id: str | None) -> Any | None:
    if not isinstance(catalog, dict):
        return None
    wanted_name = ""
    consumer = (consumer_id or "").strip()
    if consumer and consumer in catalog:
        row = catalog[consumer]
        meta = row.get("metadata") if isinstance(row, dict) else {}
        if isinstance(meta, dict):
            wanted_name = str(meta.get("suggestions_agent") or "").strip()
            if normalize_agent_role(meta.get("role")) == ROLE_SUGGESTIONS:
                return _specialist_from_catalog_row(row)
            roster = meta.get("agents")
            named = find_role_agent(roster, ROLE_SUGGESTIONS)
            if named is not None:
                attach_role(named, ROLE_SUGGESTIONS)
                return named
    for key, row in catalog.items():
        if key in {"suggestion", "suggestions"} or key == wanted_name:
            agent = _specialist_from_catalog_row(row)
            if agent is not None:
                return agent
        meta = row.get("metadata") if isinstance(row, dict) else {}
        if isinstance(meta, dict) and normalize_agent_role(meta.get("role")) == ROLE_SUGGESTIONS:
            agent = _specialist_from_catalog_row(row)
            if agent is not None:
                return agent
    return None


def _specialist_from_catalog_row(row: Any) -> Any | None:
    if not isinstance(row, dict):
        return None
    cls = row.get("class_type")
    if cls is None:
        return None
    try:
        instance = cls(blueprint_id=str(row.get("id") or "suggestion"))
        live = live_agents_from_blueprint(instance)
        return live[0] if live else None
    except Exception:
        logger.debug("catalog suggestions specialist skipped", exc_info=True)
        return None


def suggestions_sources(
    assignments: dict[str, Any] | None,
    consumer_id: str | None,
) -> list[str] | None:
    """Provider seats the stored wiring still connects to this consumer.

    ``None`` means the stored wiring says nothing about this consumer's
    ``suggestions`` role at all, so the roster decides — the behavior every
    install had before the wiring was durable. A list means the wiring is the
    authority: every provider whose stored ``suggestions`` consumer list names
    this consumer, in stored order.

    An explicitly emptied edge (``{"seat": {"suggestions": []}}``) is the
    disconnect, so a consumer whose only wired source was unwired resolves to
    ``[]`` and therefore to no chips. It is *not* ``None``: returning ``None``
    there would silently restore the roster and make unwiring unobservable,
    which is the exact failure that made "disconnect removes the source"
    unprovable before this.

    The emptied edge is deliberately **not** read as "every consumer is
    unwired": it names no consumer, so it is taken as "this provider is not
    currently a source for anyone", and it only bites consumers that had no
    positive edge either. A consumer the operator never wired stays on the
    roster, which is what makes this safe to land on an existing install.
    """
    if not isinstance(assignments, dict):
        return None
    consumer = str(consumer_id or "").strip()
    if not consumer:
        return None
    connected = False
    disconnected = False
    sources: list[str] = []
    for provider_id, roles in assignments.items():
        if not isinstance(roles, dict):
            continue
        consumers = roles.get(ROLE_SUGGESTIONS)
        if not isinstance(consumers, list):
            # This provider carries no stored suggestions edge, so it was
            # never wired for suggestions — as opposed to wired and unwired.
            continue
        if any(str(item).strip() == consumer for item in consumers):
            connected = True
            sources.append(str(provider_id).strip())
        elif not consumers:
            disconnected = True
    if connected:
        return sources
    return [] if disconnected else None


def resolve_suggestions_sources(
    sources: list[str],
    *,
    rig_catalog: Any = None,
) -> list[str]:
    """Stored wiring sources -> the seat ids they name, in stored order.

    A source is either a **seat id** (``codey``) -- what the wiring has always
    held -- or a qualified OpenRig **address** (``suggest@swarm``), which is the
    spelling #1742 Success 2 and #1743 Success 1 name for the home rig. Both name
    the same seat, so both are accepted and both resolve to one id, de-duplicated
    in stored order.

    An address is resolved through :mod:`swarm.core.rig_addresses` -- the same
    resolver ``filter_in@<rig>``, ``filter_out@<rig>`` and ``gate@<rig>``
    already dispatch through -- so there is one topology, one set of refusals and
    one spelling per seat, and ``rig_addresses.py`` stays untouched.

    An address that does not identify exactly one seat contributes nothing and
    never guesses: an unknown rig, a role no seat in that rig holds, a role two
    seats hold, and a malformed address all drop out, exactly as they drop out of
    the filter seats' dispatch. A bare id is returned unchanged whether or not a
    catalog is injected, so a wiring already stored keeps its exact meaning.
    """
    from swarm.core.rig_addresses import (
        ADDRESS_SEPARATOR,
        build_rig_catalog,
        resolve_rig_address,
    )

    resolved: list[str] = []
    for raw in sources if isinstance(sources, list) else []:
        source = str(raw or "").strip()
        if not source or source in resolved:
            continue
        if ADDRESS_SEPARATOR not in source:
            resolved.append(source)
            continue
        # Built at most once per call, and only because an address is present.
        catalog = rig_catalog if rig_catalog is not None else build_rig_catalog()
        found = resolve_rig_address(source, catalog=catalog)
        if found.ok and found.agent_id:
            seat_id = str(found.agent_id).strip()
            if seat_id and seat_id not in resolved:
                resolved.append(seat_id)
    return resolved


def _wiring_allows(agent: Any, allowed: set[str]) -> bool:
    """Whether the stored wiring still connects this roster seat.

    The seat's name comes from :func:`find_role_name`, the same accessor
    ``find_role_agent`` uses, so a seat the wiring could never have named (no
    id) is not treated as connected by default.
    """
    from swarm.core.chat_store import normalize_agent_id

    name = find_role_name([agent], ROLE_SUGGESTIONS)
    if not name:
        return False
    return normalize_agent_id(name) in allowed


def _rostered_source_ids(roster: list[Any]) -> set[str]:
    """Ids of the suggestions-role seats already carried by *roster*.

    Compared as stored strings so a wiring entry names the same seat the roster
    already holds and is not built a second time from the catalog.
    """
    from swarm.core.chat_store import normalize_agent_id

    ids: set[str] = set()
    for agent in roster:
        name = find_role_name([agent], ROLE_SUGGESTIONS)
        if name:
            ids.add(normalize_agent_id(name))
    return ids


def configured_seat_catalog() -> Any | None:
    """The installed seat catalog this process can build seats from, else ``None``.

    One reader for both surfaces that resolve chips -- the websocket emit and the
    REST query -- so "which seats exist" stays a single answer. It is the same
    memoised map ``/v1/agents/`` and the rail read; the function-level import
    matches every other core module that needs it (``definition_explain``,
    ``chat_jobs``), so this module still imports no Django at import time.

    ``None`` when discovery cannot answer, which is exactly the pre-catalog
    behaviour: a wiring that names a seat nothing can build yields no chips.
    """
    try:
        from swarm.views.utils import get_available_blueprints_sync

        catalog = get_available_blueprints_sync()
    except Exception:
        logger.debug("suggestions catalog unavailable", exc_info=True)
        return None
    return catalog if isinstance(catalog, dict) else None


def instantiate_catalog_seat(catalog: Any, seat_id: str) -> Any | None:
    """Build the **configured** seat *seat_id* from *catalog*, or ``None``.

    :func:`suggestions_sources` answers *which* seat the operator wired; it
    names an id. This is the one function that turns such an id into the seat's
    own agent, using the same catalog row the rail and ``/v1/agents/`` already
    read, so a wired Suggestions seat answers with its own instructions and its
    own provider rather than a stand-in.

    It never invents a seat. No catalog, no row under that id, a row discovery
    could not import, or a blueprint that builds no live agent all read as
    ``None`` — the caller then keeps the pre-existing "no chips" answer, which
    is the honest one for a source that is genuinely unreachable.
    """
    from swarm.core.chat_store import normalize_agent_id

    wanted = normalize_agent_id(str(seat_id or ""))
    if not wanted or not isinstance(catalog, dict):
        return None
    rows: list[tuple[str, Any]] = []
    for key, row in catalog.items():
        if isinstance(row, dict):
            rows.append((normalize_agent_id(str(key)), row))
            ident = normalize_agent_id(str(row.get("id") or ""))
            if ident:
                rows.append((ident, row))
    for key, row in rows:
        if key != wanted:
            continue
        agent = _specialist_from_catalog_row(row)
        if agent is None:
            return None
        # The wiring is the authority on *which seat answers*; the seat keeps its
        # own identity, so only the role this resolver selects for is stamped.
        attach_role(agent, ROLE_SUGGESTIONS)
        return agent
    return None


def resolve_suggestions_agents(
    consumer_id: str | None,
    *,
    blueprint: Any = None,
    catalog: Any = None,
    extra_agents: Any = None,
    wiring: dict[str, Any] | None = None,
    rig_catalog: Any = None,
) -> list[Any]:
    """Roster that includes the suggestions-role agent for this consumer.

    Never returns ``None``. Call sites must pass this into ``run_suggestions``
    / ``suggestions_payload_for_turn`` — do not substitute ``agents=None``.

    ``wiring`` is this operator's stored role map. When it says something about
    this consumer's suggestions role, it is the authority on which seat may
    answer and no fallback specialist is invented; when it says nothing, the
    roster-then-catalog-then-specialist order below is unchanged. The providers it
    names may be seat ids or ``role@rig`` addresses; both are resolved to one seat
    id by :func:`resolve_suggestions_sources` before anything is compared or
    built, so the two spellings cannot disagree. ``rig_catalog`` is only the
    injection point for that resolver's live rig catalog — omitting it reads the
    live stores.
    """
    roster = _as_agent_list(extra_agents) + live_agents_from_blueprint(blueprint)
    sources = suggestions_sources(wiring, consumer_id)
    if sources is not None:
        resolved = resolve_suggestions_sources(sources, rig_catalog=rig_catalog)
        allowed = set(resolved)
        roster = [
            agent
            for agent in roster
            if find_role_agent([agent], ROLE_SUGGESTIONS) is None
            or _wiring_allows(agent, allowed)
        ]
        # A wired source outside this roster is a *configured* seat, not an
        # invented one: build it from the catalog so connecting S -> T actually
        # reaches S. Stored order wins, and a source the roster already carries
        # is not built twice. A source with no catalog row still reads as "no
        # chips" — with no catalog at all this is the whole pre-existing answer,
        # which is why the no-catalog contract is unchanged.
        for source_id in resolved:
            if source_id in _rostered_source_ids(roster):
                continue
            built = instantiate_catalog_seat(catalog, source_id)
            if built is not None:
                roster.append(built)
        return roster
    if find_role_agent(roster, ROLE_SUGGESTIONS) is not None:
        return roster
    specialist = _specialist_from_catalog(catalog, consumer_id)
    if specialist is not None:
        roster.append(specialist)
        return roster
    roster.append(SuggestionsSpecialist())
    return roster


def load_continue_messages(
    user: Any,
    agent_id: str,
    conversation_id: str = "",
) -> list[dict[str, Any]]:
    """Read the requested conversation only for a concrete authenticated owner."""
    cid = str(conversation_id or "").strip()
    if not cid or not getattr(user, "is_authenticated", False) or getattr(user, "pk", None) is None:
        return []
    from swarm.core.chat_db import load_db_thread
    from swarm.core.chat_store import load, user_key_for

    try:
        loaded = load_db_thread(user, cid, agent_id=agent_id, require_owner=True, strict=True)
    except Exception:
        logger.debug("Continue suggestions fell back to the owner's local thread", exc_info=True)
        loaded = None
    if loaded is not None:
        rows, _ = loaded
    else:
        try:
            cached = load(
                user_key_for(user), agent_id, conversation_id=cid, allow_shared_webhook=False
            )
            rows = (cached or {}).get("messages") or []
        except Exception:
            logger.debug("Continue suggestions could not load the owner's thread", exc_info=True)
            return []
    return [row for row in rows if isinstance(row, dict)]


def _decision_text(value: Any, limit: int, *, multiline: bool = False) -> str:
    if not isinstance(value, str):
        return ""
    text = value.strip()
    if len(text) > limit or any(
        ord(char) < 32 and (not multiline or char not in "\n\r\t") for char in text
    ):
        return ""
    return text


def parse_suggestion_result(raw: Any, *, decision: bool = True) -> dict[str, Any]:
    """Validate either presentation. Keep full card prompts as provided."""
    raw = _stringify_output(raw)
    if isinstance(raw, str):
        if len(raw) > MAX_RESULT_CHARS:
            return {SUGGESTIONS_KEY: []}
        try:
            raw = json.loads(raw)
        except (ValueError, RecursionError):
            return {SUGGESTIONS_KEY: []}
    result: dict[str, Any] = {SUGGESTIONS_KEY: parse_suggestions(raw)}
    card = raw.get("decision") if decision and isinstance(raw, dict) else None
    if not isinstance(card, dict):
        return result
    heading = _decision_text(card.get("heading"), MAX_DECISION_HEADING_CHARS)
    options = card.get("options")
    if not heading or not isinstance(options, list) or not MIN_SUGGESTIONS <= len(options) <= MAX_SUGGESTIONS:
        return result
    seen_labels: set[str] = set()
    seen_prompts: set[str] = set()
    clean = []
    for option in options:
        if not isinstance(option, dict):
            return result
        label = _decision_text(option.get("label"), MAX_CHIP_CHARS)
        prompt = _decision_text(option.get("prompt"), MAX_DECISION_PROMPT_CHARS, multiline=True)
        if not label or not prompt or label.casefold() in seen_labels or prompt in seen_prompts:
            return result
        seen_labels.add(label.casefold())
        seen_prompts.add(prompt)
        clean.append({"label": label, "prompt": prompt})
    return {**result, "decision": {"heading": heading, "options": clean}}


def run_suggestion_result(
    *,
    mode: str = "kickstart",
    messages: list[dict[str, Any]] | None = None,
    agents: Any = None,
    suggest_fn: SuggestFn | None = None,
    consumer_id: str | None = None,
    count: Any = None,
    decision: bool = True,
) -> dict[str, Any]:
    kind = "continue" if str(mode).strip().lower() == "continue" else "kickstart"
    asked = clamp_suggestions_count(count)
    allow_decision = decision and kind == "continue"
    try:
        if suggest_fn is None and os.environ.get("SWARM_TEST_MODE"):
            chips = canned_kickstart(consumer_id) if kind == "kickstart" else canned_continue(messages)
            return {SUGGESTIONS_KEY: chips}
        agent = find_role_agent(agents, ROLE_SUGGESTIONS)
        if agent is None and suggest_fn is None:
            return {SUGGESTIONS_KEY: []}
        prompt = _mode_prompt(kind, messages, consumer_id, asked, decision=allow_decision)
        raw = _invoke_suggestions(agent, prompt, suggest_fn=suggest_fn, count=asked)
        return parse_suggestion_result(raw, decision=allow_decision)
    except Exception:
        logger.debug("suggestions run omitted", exc_info=True)
        return {SUGGESTIONS_KEY: []}


def run_suggestions(
    *,
    mode: str = "kickstart",
    messages: list[dict[str, Any]] | None = None,
    agents: Any = None,
    suggest_fn: SuggestFn | None = None,
    consumer_id: str | None = None,
    count: Any = None,
) -> list[str]:
    """Legacy strings-only interface for kickstart and continue."""
    return run_suggestion_result(
        mode=mode, messages=messages, agents=agents, suggest_fn=suggest_fn,
        consumer_id=consumer_id, count=count, decision=False,
    )[SUGGESTIONS_KEY]


def suggestions_enabled(agent_id: str | None, wiring: dict[str, Any] | None) -> bool:
    from swarm.core.agent_settings import is_use_suggestions, suggestions_preference_is_explicit

    if is_use_suggestions(agent_id):
        return True
    return bool(suggestions_sources(wiring, agent_id)) and not suggestions_preference_is_explicit(agent_id)


def suggestions_payload_for_turn(
    agent_id: str | None,
    messages: list[dict[str, Any]] | None = None,
    *,
    agents: Any = None,
    blueprint: Any = None,
    catalog: Any = None,
    wiring: dict[str, Any] | None = None,
    rich: bool = False,
) -> dict[str, Any] | None:
    """WS/API payload after a finished turn, or None when suggestions are absent."""
    from swarm.core.agent_settings import suggestions_count_for

    if not suggestions_enabled(agent_id, wiring):
        return None
    has_assistant = any(
        isinstance(row, dict) and row.get("role") == "assistant"
        for row in (messages or [])
    )
    roster = agents
    if roster is None:
        roster = resolve_suggestions_agents(
            agent_id, blueprint=blueprint, catalog=catalog, wiring=wiring,
        )
    parameters = {
        "mode": "continue" if has_assistant else "kickstart",
        "messages": messages,
        "agents": roster,
        "consumer_id": agent_id,
        "count": suggestions_count_for(agent_id),
    }
    result = run_suggestion_result(**parameters) if rich else {
        SUGGESTIONS_KEY: run_suggestions(**parameters),
    }
    if not result.get(SUGGESTIONS_KEY) and not result.get("decision"):
        return None
    return {"type": "suggestions", **result}


def attach_suggestions_as_tool(coordinator: Any, suggestions: Any) -> Any:
    """Expose the suggestions specialist on the coordinator via ``as_tool``."""
    if coordinator is None or suggestions is None:
        return coordinator
    attach_role(suggestions, ROLE_SUGGESTIONS)
    as_tool = getattr(suggestions, "as_tool", None)
    if not callable(as_tool):
        return coordinator
    try:
        tool = as_tool(
            tool_name=getattr(suggestions, "name", None) or "suggestions",
            tool_description=(
                f"Prepare exactly {SUGGESTIONS_COUNT} short quick-select prompts "
                "for the operator."
            ),
        )
        tools = list(getattr(coordinator, "tools", None) or [])
        tools.append(tool)
        coordinator.tools = tools
    except Exception as exc:
        logger.debug("suggestions as_tool wiring skipped: %s", exc)
    return coordinator


def suggestions_from_team(agents: Any) -> Any | None:
    return find_role_agent(agents, ROLE_SUGGESTIONS)


def is_suggestions_role(role: Any) -> bool:
    return normalize_agent_role(role) == ROLE_SUGGESTIONS

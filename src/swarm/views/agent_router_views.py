"""
Agent Router API Views

API endpoints for the agent router blueprint that provides:
1. List of agents with metadata for sidebar display
2. Single endpoint for grouped agent inference
3. Routing capabilities between agent personas
"""

import json
import logging
from typing import Any

from django.http import JsonResponse, StreamingHttpResponse
from django.views.decorators.http import require_http_methods

from swarm.auth import enforce_api_auth
from swarm.blueprints.agent_router import AgentRouterBlueprint

logger = logging.getLogger(__name__)

# The router blueprint is built lazily: constructing AgentRouterBlueprint
# registers its specialists and (when openai-agents is importable and the LLM
# client builds) the ``router`` orchestrator. Doing that at import time raced
# process startup — if OPENAI_API_KEY was not yet in the environment the client
# build failed inside _create_router_agent, the failure was swallowed by the
# init guard, and the ``router`` seat silently vanished from GET /v1/agents/
# for the whole process lifetime. First-request construction lets config/env
# loading finish first; the singleton keeps per-request cost at a lookup.
agent_router: AgentRouterBlueprint | None = None


def get_agent_router_blueprint():
    """Get or create the agent router blueprint instance (lazy singleton)."""
    global agent_router
    if agent_router is None:
        agent_router = AgentRouterBlueprint()
    return agent_router


def annotate_chat_models(rows: Any) -> Any:
    """Mark which roster seats are real completions ``model`` ids.

    ``GET /v1/agents/`` is the rail roster, and it reports ``agent_type`` per
    seat. An ``api`` row reads as "POST this to ``/v1/chat/completions``", but
    that is only true when the shared recipe (``resolve_chat_blueprint_id`` into
    the discovered blueprints — the same helper ``consumers.py`` uses for
    ``/ws/ai-demo/``) resolves it. Seats with no blueprint of their own stay on
    the rail as chrome and report ``chat_model: None`` instead of 404ing a
    completion.

    Accepts either the ``{agent_id: row}`` mapping ``get_agent_info()`` returns
    or the flat list ``list_agents()`` returns.
    """
    try:
        from swarm.views.utils import get_available_blueprints_sync

        available = get_available_blueprints_sync()
    except Exception:
        # Discovery is what /v1/models is built from, so a failure here means
        # nothing resolves. Advertise nothing rather than advertise a 404.
        logger.warning(
            "Blueprint discovery failed; the roster reports no chat models",
            exc_info=True,
        )
        available = {}
    if not isinstance(available, dict):
        available = {}

    from swarm.core.agent_kind import resolve_chat_blueprint_id

    if isinstance(rows, dict):
        iterable = list(rows.values())
    elif isinstance(rows, list):
        iterable = rows
    else:
        return rows

    for row in iterable:
        if not isinstance(row, dict):
            continue
        seat_id = row.get("agent_id")
        if not isinstance(seat_id, str) or not seat_id.strip():
            row["chat_model"] = None
            continue
        row["chat_model"] = (
            seat_id if resolve_chat_blueprint_id(seat_id) in available else None
        )
    return rows


@require_http_methods(["GET"])
def list_agents(request):
    """
    List all available agents in the router with their metadata.
    
    Returns:
        JSON: {
            "agents": [
                {
                    "agent_id": "researcher",
                    "name": "Researcher",
                    "specialty": "information gathering and analysis",
                    "color": "#3b82f6",
                    "icon": "🔍",
                    "type": "specialist"
                },
                ...
            ],
            "router": "router",
            "handoff_rules": [...]
        }
    """
    try:
        blueprint = get_agent_router_blueprint()
        agent_info = blueprint.get_agent_info()
        annotate_chat_models(agent_info.get("agents"))

        return JsonResponse({
            "status": "success",
            "data": agent_info,
            "blueprint_name": "agent_router"
        })
    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": str(e),
            "blueprint_name": "agent_router"
        }, status=500)


@require_http_methods(["GET"])
def get_routing_options(request):
    """
    Get available routing options and strategies.
    
    Returns:
        JSON: {
            "routing_strategies": [...],
            "agents": [...]
        }
    """
    try:
        blueprint = get_agent_router_blueprint()
        routing_options = blueprint.get_routing_options()
        
        return JsonResponse({
            "status": "success",
            "data": routing_options
        })
    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": str(e)
        }, status=500)


import concurrent.futures
import asyncio

def _run_sync(coro):
    """Run an async coroutine synchronously and return the result."""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None
        
    if loop and loop.is_running():
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            return pool.submit(lambda: asyncio.run(coro)).result()
    else:
        return asyncio.run(coro)


@enforce_api_auth
@require_http_methods(["POST"])
def route_message(request):
    """
    Route a message to the appropriate agent based on routing strategy.
    
    Request body:
        {
            "message": "The user message to process",
            "routing_strategy": "auto_route|direct|router|consensus",
            "target_agent": "agent_id (for direct strategy)",
            "agent_ids": ["researcher", "analyst"], // optional for consensus
            "context": {}, // optional context
            "stream": false,
            "params": {}
        }
    
    Returns:
        JSON: {
            "status": "success",
            "agent": "agent_name",
            "response": "agent response",
            "routing_decision": {"strategy": "...", "target_agent": "..."},
            "consensus_data": {...} // optional
        }
    """
    routing_strategy = "auto_route"
    target_agent = None
    try:
        # Parse request body
        body = json.loads(request.body)
        message = body.get("message", "")
        routing_strategy = body.get("routing_strategy", "auto_route")
        target_agent = body.get("target_agent")
        stream_val = body.get("stream", False)
        stream_param = request.GET.get("stream", "").lower() in ("true", "1")
        if isinstance(stream_val, str):
            stream_body = stream_val.lower() in ("true", "1")
        else:
            stream_body = bool(stream_val)
        stream = stream_body or stream_param
        params = dict(body.get("params", {}))
        
        if not message:
            return JsonResponse({
                "status": "error",
                "error": "Message is required"
            }, status=400)

        from swarm.core.session_modes import apply_session_mode, normalize_session_mode

        session_mode = normalize_session_mode(
            params.get("session_mode") or body.get("session_mode")
        )
        params["session_mode"] = session_mode
        message = apply_session_mode(message, session_mode)
            
        blueprint = get_agent_router_blueprint()
        
        # Configure params for the blueprint
        params["routing_strategy"] = routing_strategy
        if body.get("agent_ids"):
            params["agent_ids"] = body.get("agent_ids")
        if body.get("context"):
            params["context"] = body.get("context")
            
        if routing_strategy == "direct" and target_agent:
            params["target_agent"] = target_agent
            
        blueprint.set_params(params)
            
        # Prepare messages
        messages = [{"role": "user", "content": message}]
        if body.get("context"):
            messages.insert(0, {"role": "system", "content": f"Context: {json.dumps(body['context'])}"})
        
        # Determine routing summary based on strategy
        if routing_strategy == "consensus":
            selected_agent = "Consensus Panel"
        elif routing_strategy == "direct" and target_agent:
            selected_agent = target_agent
        elif routing_strategy == "auto_route":
            selected_agent = blueprint.route_message(message)
        else:
            selected_agent = "router"

        # Stream response via SSE. Collect on a sync iterator — Django's
        # StreamingHttpResponse wraps content in map() and cannot async-for
        # an async generator (wedges Daphne's thread pool / WebSockets).
        if stream:
            async def collect_sse():
                lines: list[str] = []
                try:
                    async for chunk in blueprint.run(messages, stream=True):
                        if isinstance(chunk, dict):
                            content = chunk.get("content", "")
                            agent = chunk.get("agent", selected_agent)
                            chunk_data = {"content": content, "agent": agent}
                            if "consensus_data" in chunk:
                                chunk_data["consensus_data"] = chunk["consensus_data"]
                            if "role" in chunk:
                                chunk_data["role"] = chunk["role"]
                        elif isinstance(chunk, str):
                            chunk_data = {"content": chunk, "agent": selected_agent}
                        else:
                            chunk_data = {"content": str(chunk), "agent": selected_agent}
                        lines.append(f"data: {json.dumps(chunk_data)}\n\n")
                    lines.append("data: [DONE]\n\n")
                except Exception as e:
                    err_data = {"error": str(e), "agent": selected_agent}
                    lines.append(f"data: {json.dumps(err_data)}\n\n")
                    lines.append("data: [DONE]\n\n")
                return lines

            payloads = _run_sync(collect_sse())

            def event_stream():
                for line in payloads:
                    yield line

            return StreamingHttpResponse(event_stream(), content_type="text/event-stream")
            
        # Run the blueprint non-streaming
        async def collect_responses():
            res = []
            async for chunk in blueprint.run(messages, stream=stream):
                res.append(chunk)
            return res

        collected_responses = _run_sync(collect_responses())
        
        # Prepare response
        response_data = {
            "status": "success",
            "routing_decision": {
                "strategy": routing_strategy,
                "target_agent": selected_agent,
                "message": f"Routed to {selected_agent} using {routing_strategy} strategy"
            },
            "responses": collected_responses
        }
        
        if collected_responses:
            for item in collected_responses:
                if isinstance(item, dict) and "consensus_data" in item:
                    response_data["consensus_data"] = item["consensus_data"]
            first_resp = collected_responses[0]
            if isinstance(first_resp, dict):
                from swarm.core.model_text import is_usable_model_text, sanitize_model_text

                raw = first_resp.get("content", "") or ""
                cleaned = sanitize_model_text(raw)
                if not is_usable_model_text(cleaned):
                    cleaned = (
                        cleaned
                        or "The model returned no usable text "
                        "(empty, stubs, or leaked control sequences)."
                    )
                response_data["response"] = cleaned
                response_data["agent"] = first_resp.get("agent", selected_agent)
            
        return JsonResponse(response_data)
        
    except json.JSONDecodeError:
        return JsonResponse({
            "status": "error",
            "error": "Invalid JSON in request body"
        }, status=400)
    except Exception as e:
        return JsonResponse({
            "status": "error", 
            "error": str(e),
            "routing_decision": {"strategy": routing_strategy, "target_agent": target_agent or "unknown"}
        }, status=500)


@require_http_methods(["GET"])
def get_agent_info(request, agent_id):
    """
    Get detailed information about a specific agent.
    
    Args:
        agent_id: The ID of the agent to get info about
        
    Returns:
        JSON: {
            "status": "success",
            "agent": {
                "agent_id": "...",
                "name": "...",
                "specialty": "...",
                "color": "...",
                "icon": "...",
                "type": "..."
            }
        }
    """
    try:
        blueprint = get_agent_router_blueprint()
        agents = blueprint.list_agents()
        annotate_chat_models(agents)

        # Find the agent by ID
        agent_info = None
        for agent in agents:
            if agent["agent_id"] == agent_id:
                agent_info = agent
                break
                
        if not agent_info:
            return JsonResponse({
                "status": "error",
                "error": f"Agent '{agent_id}' not found"
            }, status=404)
            
        return JsonResponse({
            "status": "success",
            "agent": agent_info
        })
        
    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": str(e)
        }, status=500)


def _router_filter_seats(blueprint: Any) -> Any:
    """The invocable seats a rig's filter seat can be driven through a router turn.

    :func:`swarm.core.filter_dispatch.turn_filter_seats` is the one reader, and it
    reads ``blueprint_instance.agents``. The router keeps its agents under
    ``_agents``, so the shared reader returns ``None`` here and a rig that
    declares a filter seat would resolve ``filter_not_bound`` — a refusal that
    says "configured but unconsultable" when the handles were right there.

    So this passes the router's **own** map when the shared reader finds nothing.
    That is not a second index of what is invocable: it is the same map, read
    under the attribute this blueprint happens to use.

    Named, because it is a real gap and not this leaf's to close: the same
    attribute name is why :func:`swarm.core.gate_dispatch.build_gate_session`
    also sees no seat map on this blueprint, so the sibling ``gate`` role is
    unreachable through the router too. Giving the router an ``agents`` property
    would fix both at once, and would also start handing the router a gate seat —
    an authority change that belongs to whoever owns gate reach, not to a filter
    fix.
    """
    from swarm.core.filter_dispatch import turn_filter_seats

    seats = turn_filter_seats(blueprint)
    if seats is None:
        seats = getattr(blueprint, "_agents", None)
    return seats


@enforce_api_auth  
@require_http_methods(["POST"])
def send_to_agent(request, agent_id):
    """
    Send a message directly to a specific agent.

    Args:
        agent_id: The ID of the target agent
        
    Request body:
        {
            "message": "The message to send",
            "context": "Optional context",
            "stream": false,
            "conversation_id": "Optional existing thread to append to"
        }
        
    Returns:
        JSON: {
            "status": "success",
            "agent": "...",
            "response": "...",
            "agent_id": "...",
            "persisted": true,
            "conversation_id": "sess-16-dogfood-eng-1f0c...",
            "message_ids": {"user": 123, "assistant": 124}
        }

    Canonical history (#1772). A turn sent here is a real turn, so it lands in
    canonical storage through the existing owner, ``ChatRepository``, exactly
    like the websocket turn for the same seat -- that is what makes the operation
    observable in the WebUI and through ``/chat/thread/`` under the same identity.

    Three rules, all keyed on the **real** principal:

    * ``ChatRepository.append_message`` writes under ``request.user``. A static
      API token authenticates as ``AnonymousUser``, which owns no conversation,
      so a token-only caller keeps the historical stateless behaviour and is told
      so explicitly (``"persisted": false`` plus a reason). No principal is ever
      derived from a caller-supplied id.
    * A supplied ``conversation_id`` must already belong to that user; a thread
      owned by somebody else is refused rather than appended to.
    * The user row is written before the run and the assistant row only when the
      seat produced content, so an interrupted or failed turn leaves an honest
      transcript instead of a fabricated answer.

    This route is deliberately **not** idempotent: a repeat call is a second turn,
    and the returned ``message_ids`` are how a caller recognises its own write.
    Durable receipt/idempotency for a backgrounded turn belongs to
    ``/v1/chat/jobs/``, which already owns ``request_id`` and cancellation.
    """
    try:
        # Parse request body
        body = json.loads(request.body)
        message = body.get("message", "")
        context = body.get("context", "")
        stream = body.get("stream", False)
        conversation_id = str(body.get("conversation_id") or "").strip()
        
        if not message:
            return JsonResponse({
                "status": "error", 
                "error": "Message is required"
            }, status=400)

        owner, owner_error = _canonical_turn_owner(request, conversation_id)
        if owner_error is not None:
            return owner_error
            
        blueprint = get_agent_router_blueprint()
        
        # Check if agent exists
        agents = blueprint.list_agents()
        agent_exists = any(agent["agent_id"] == agent_id for agent in agents)
        
        if not agent_exists:
            return JsonResponse({
                "status": "error",
                "error": f"Agent '{agent_id}' not found"
            }, status=404)

        if "priority" in body and body["priority"] is False:
            from swarm.core.quiet_notes import enqueue_quiet_note

            sender = getattr(request.user, "username", "operator") or "operator"
            note, pos = enqueue_quiet_note(
                sender_id=sender,
                recipient_id=agent_id,
                content=message,
            )
            return JsonResponse({
                "status": "held without waking",
                "ok": True,
                "note_id": note["id"],
                "queue_position": pos,
                "agent_id": agent_id,
                "sender_id": sender,
                "message": f"Held without waking (note id: {note['id']}, position: {pos}). Do not wait or poll for a reply.",
            })

        # Resolve the thread before the run so a refused write fails the call
        # rather than running a turn whose answer cannot be stored.
        thread = None
        if owner is not None:
            thread = _canonical_turn_thread(owner, agent_id, conversation_id)
            if isinstance(thread, JsonResponse):
                return thread
            
        # Set params to target this specific agent
        params = {"routing_strategy": "direct", "target_agent": agent_id}
        if context:
            params["context"] = context
            
        blueprint.set_params(params)
        try:
            from swarm.core.agent_mcp import apply_mcp_to_agent

            target = getattr(blueprint, "_agents", {}).get(agent_id)
            if target is not None:
                apply_mcp_to_agent(target, agent_id)
        except Exception:
            logger.debug("Agent MCP attach on send skipped", exc_info=True)

        # Prepare messages
        messages = [{"role": "user", "content": message}]
        if context:
            messages.insert(0, {"role": "system", "content": f"Context: {context}"})

        # #1743: this path addresses a **named seat** -- ``agent_id`` is the seat
        # that will answer, and it is the id the canonical rows below are written
        # under -- so it runs the same filter seam as the websocket turn, the REST
        # transports, durable jobs and the routine turn. Input is asked before the
        # user row is written, so a withheld prompt costs no model call and leaves
        # no half-written turn behind. ``run_coro_sync`` is this view's existing way
        # to drive a coroutine from sync code, the same one that runs the turn below.
        filter_seats = _router_filter_seats(blueprint)
        from swarm.core.async_utils import run_coro_sync as _run_coro_sync
        from swarm.core.filter_turn import gate_turn_input

        refusal = _run_coro_sync(
            gate_turn_input(
                seat_id=agent_id, messages=messages, params=params, seats=filter_seats
            )
        )
        if refusal is not None:
            # 403 in this view's own wire format: it answers ``{"status": ...}``
            # rather than DRF's error body, and a withheld prompt is a refusal,
            # not a turn that produced nothing.
            return JsonResponse(
                {
                    "status": "error",
                    "error": refusal,
                    "withheld_by": "filter_in",
                    "persisted": False,
                },
                status=403,
            )

        user_message_id = _append_canonical_turn(owner, thread, agent_id, "user", message)
            
        # Run the blueprint
        collected_responses = []
        
        async def collect_responses():
            import asyncio
            async for chunk in blueprint.run(messages, stream=stream):
                collected_responses.append(chunk)
                
        # Run async function synchronously
        from swarm.core.async_utils import run_coro_sync
        run_coro_sync(collect_responses())
        
        if not collected_responses:
            return JsonResponse({
                "status": "error",
                "error": "No response from agent",
                "persisted": bool(user_message_id),
                "conversation_id": getattr(thread, "conversation_id", "") or "",
                "message_ids": {"user": user_message_id} if user_message_id else {},
            }, status=500)
            
        # Prepare response
        response_data = {
            "status": "success",
            "agent_id": agent_id,
            "agent": next((a["name"] for a in agents if a["agent_id"] == agent_id), "Unknown"),
            "responses": collected_responses
        }
        
        if collected_responses and len(collected_responses) == 1:
            response_data["response"] = collected_responses[0].get("content", "")

        # The text this turn will actually show and actually persist, derived
        # once: a single chunk answers directly, several are joined. Gating the
        # first chunk only would filter part of a reply, which is not the same
        # thing as filtering the reply.
        answer = str(response_data.get("response") or "")
        if not answer.strip() and len(collected_responses) > 1:
            answer = "\n\n".join(
                str(chunk.get("content") or "") for chunk in collected_responses
            ).strip()

        # #1743: output is asked before the assistant row is appended and before
        # the body is final, so a withheld reply reaches neither canonical
        # history nor the caller. The filter's own notice is published in its
        # place and the response names the filter, which is the truth about what
        # happened to the turn -- the same shape the REST transports persist.
        from swarm.core.filter_turn import gate_turn_output as _gate_turn_output

        answer, _withheld = _run_coro_sync(
            _gate_turn_output(
                seat_id=agent_id, text=answer, seats=filter_seats
            )
        )
        if _withheld:
            collected_responses = [{"content": answer}]
            response_data["responses"] = collected_responses
            response_data["response"] = answer
            response_data["withheld_by"] = "filter_out"

        if owner is None:
            response_data["persisted"] = False
            response_data["persist_reason"] = (
                "This request authenticated with a static API token, which the "
                "service resolves to an anonymous principal. An anonymous "
                "principal owns no conversation, so nothing was stored. Send "
                "from a signed-in session to get canonical history."
            )
        else:
            assistant_message_id = _append_canonical_turn(
                owner, thread, agent_id, "assistant", answer
            )
            response_data["persisted"] = bool(assistant_message_id)
            response_data["conversation_id"] = getattr(thread, "conversation_id", "") or ""
            response_data["message_ids"] = {
                key: value
                for key, value in (("user", user_message_id),
                                   ("assistant", assistant_message_id))
                if value
            }
            if not assistant_message_id:
                response_data["persist_reason"] = (
                    "The thread refused the assistant row, so the transcript holds "
                    "the question without an answer rather than a fabricated one."
                )
            
        return JsonResponse(response_data)
        
    except json.JSONDecodeError:
        return JsonResponse({
            "status": "error", 
            "error": "Invalid JSON in request body"
        }, status=400)
    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": str(e),
            "agent_id": agent_id
        }, status=500)


def _canonical_turn_owner(request, conversation_id: str):
    """``(owner, error_response)`` for a canonical write from this request.

    The owner is the request's own authenticated user and nothing else. A static
    API token resolves to ``AnonymousUser`` -- ``auth.StaticTokenAuthentication``
    returns the credential as ``request.auth`` precisely so the two identities
    stay distinguishable -- and an anonymous principal owns no conversation, so
    it gets ``(None, None)`` and the caller keeps the historical stateless
    behaviour, reported honestly in the response rather than faked.
    """
    user = getattr(request, "user", None)
    if user is None or not getattr(user, "is_authenticated", False):
        return None, None
    if conversation_id:
        from django.core.exceptions import ValidationError as DjangoValidationError
        from rest_framework.exceptions import NotFound, PermissionDenied

        from swarm.core.chat_jobs import owned_conversation

        try:
            owned_conversation(user, conversation_id)
        except (NotFound, PermissionDenied, DjangoValidationError) as exc:
            detail = str(getattr(exc, "detail", None) or exc)
            return None, JsonResponse(
                {
                    "status": "error",
                    "error": (
                        f"Conversation {conversation_id!r} is not yours: {detail} "
                        "Omit conversation_id to start a new thread."
                    ),
                },
                status=404 if isinstance(exc, NotFound) else 403,
            )
    return user, None


def _canonical_turn_thread(owner, agent_id: str, conversation_id: str):
    """The conversation this turn appends to, or a refusal response.

    A supplied id was already checked for ownership by
    :func:`_canonical_turn_owner`. A conversation is bound to exactly one seat,
    so the seat check is delegated to the write itself:
    ``ChatRepository.append_message`` refuses a mismatched ``agent_id`` and this
    turns that into an explicit conflict instead of a silently dropped turn. With
    no id a fresh thread is minted for this user by the existing owner
    ``agent_sessions.mint_user_session_id``, not by string construction here.
    """
    from swarm.core.agent_sessions import get_or_create_session, mint_user_session_id
    from swarm.core.chat_db import conversation_agent_mismatch

    cid = conversation_id or mint_user_session_id(owner, agent_id)
    try:
        row = get_or_create_session(owner, cid, agent_id=agent_id)
    except PermissionError as exc:
        return JsonResponse(
            {
                "status": "error",
                "error": f"Conversation {cid!r} belongs to another user: {exc}",
            },
            status=403,
        )
    if conversation_agent_mismatch(row, agent_id):
        return JsonResponse(
            {
                "status": "error",
                "error": (
                    f"Conversation {cid!r} belongs to seat "
                    f"{str(getattr(row, 'agent_id', '') or '')!r}, not {agent_id!r}; "
                    "a conversation is bound to one seat."
                ),
            },
            status=409,
        )
    return row


def _append_canonical_turn(owner, thread, agent_id: str, role: str, content: str):
    """Insert one turn through ``ChatRepository``; the row id, or ``None``."""
    if owner is None or thread is None:
        return None
    if not str(content or "").strip():
        return None
    from swarm.core.chat_repository import ChatRepository

    created = ChatRepository.append_message(
        owner, agent_id, getattr(thread, "conversation_id", ""),
        {"role": role, "content": content},
    )
    return getattr(created, "pk", None)


@require_http_methods(["GET"])
def get_agent_status_view(request, agent_id):
    """Get operational status and context for an agent."""
    try:
        blueprint = get_agent_router_blueprint()
        status_info = _run_sync(blueprint.get_agent_status(agent_id))
        return JsonResponse({
            "status": "success",
            "data": status_info
        })
    except KeyError:
        return JsonResponse({
            "status": "error",
            "error": f"Agent '{agent_id}' not found"
        }, status=404)
    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": str(e)
        }, status=500)


@enforce_api_auth
@require_http_methods(["POST"])
def delegate_agent_view(request, agent_id):
    """
    Delegate a task to target agent_id from another agent.
    
    Request body:
        {
            "from_agent": "router|researcher|...",
            "message": "Task description",
            "context": {}
        }
    """
    try:
        body = json.loads(request.body)
        from_agent = body.get("from_agent", "router")
        message = body.get("message", "")
        context = body.get("context", {})

        if not message:
            return JsonResponse({
                "status": "error",
                "error": "Message is required for delegation"
            }, status=400)

        blueprint = get_agent_router_blueprint()
        result = _run_sync(blueprint.delegate_to_agent(
            from_agent=from_agent,
            to_agent=agent_id,
            message=message,
            context=context
        ))
        return JsonResponse({
            "status": "success",
            "data": result
        })
    except KeyError as e:
        return JsonResponse({
            "status": "error",
            "error": str(e)
        }, status=404)
    except json.JSONDecodeError:
        return JsonResponse({
            "status": "error",
            "error": "Invalid JSON in request body"
        }, status=400)
    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": str(e)
        }, status=500)


@enforce_api_auth
@require_http_methods(["GET", "POST"])
def agent_conversations_view(request):
    """List or initiate conversations with agents."""
    blueprint = get_agent_router_blueprint()
    if request.method == "GET":
        return JsonResponse({
            "status": "success",
            "conversations": blueprint.list_conversations()
        })
    
    try:
        body = json.loads(request.body)
        agent_id = body.get("agent_id")
        message = body.get("message", "")
        if not agent_id or not message:
            return JsonResponse({
                "status": "error",
                "error": "agent_id and message are required"
            }, status=400)

        conv = _run_sync(blueprint.start_conversation(agent_id, message))
        return JsonResponse({
            "status": "success",
            "conversation": conv
        })
    except KeyError as e:
        return JsonResponse({
            "status": "error",
            "error": str(e)
        }, status=404)
    except json.JSONDecodeError:
        return JsonResponse({
            "status": "error",
            "error": "Invalid JSON in request body"
        }, status=400)
    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": str(e)
        }, status=500)


@enforce_api_auth
@require_http_methods(["GET", "POST"])
def agent_context_view(request, agent_id):
    """Get or update context for a specific agent."""
    blueprint = get_agent_router_blueprint()
    try:
        if request.method == "GET":
            ctx = _run_sync(blueprint.get_agent_context(agent_id))
            return JsonResponse({
                "status": "success",
                "agent_id": agent_id,
                "context": ctx
            })
        
        body = json.loads(request.body)
        context_data = body.get("context", {})
        _run_sync(blueprint.set_agent_context(agent_id, context_data))
        return JsonResponse({
            "status": "success",
            "agent_id": agent_id,
            "message": "Context updated successfully"
        })
    except KeyError:
        return JsonResponse({
            "status": "error",
            "error": f"Agent '{agent_id}' not found"
        }, status=404)
    except json.JSONDecodeError:
        return JsonResponse({
            "status": "error",
            "error": "Invalid JSON in request body"
        }, status=400)
    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": str(e)
        }, status=500)


@require_http_methods(["GET"])
def agent_delegations_view(request):
    """List inter-agent delegation events for communication popups and audit timelines."""
    blueprint = get_agent_router_blueprint()
    return JsonResponse({
        "status": "success",
        "delegations": blueprint.get_delegations()
    })


@enforce_api_auth
@require_http_methods(["POST"])
def generate_agent_quickstarts(request):
    """Rewrite the four onboarding pills for an agent via the default LLM."""
    from swarm.core.llm_assist import generate_quickstarts

    try:
        body = json.loads(request.body or b"{}")
    except json.JSONDecodeError:
        body = {}
    name = str((body or {}).get("name") or "").strip()[:80]
    system_prompt = str((body or {}).get("system_prompt") or (body or {}).get("purpose") or "").strip()[:4000]
    items = generate_quickstarts(name or "this agent", system_prompt)
    return JsonResponse({"status": "success", "quickstarts": items})


@enforce_api_auth
@require_http_methods(["POST"])
def assist_draft_view(request):
    """AI-draft a system instruction from a short brief (+ current text).

    Never errors on LLM outage — degrades to a heuristic template so the
    popup's overlay can always apply something.
    """
    from swarm.core.llm_assist import draft_system_instruction

    try:
        body = json.loads(request.body or b"{}")
    except json.JSONDecodeError:
        body = {}
    if not isinstance(body, dict):
        body = {}
    name = str(body.get("name") or "").strip()[:80]
    brief = str(body.get("brief") or body.get("purpose") or "").strip()[:2000]
    current = str(body.get("current") or body.get("system_prompt") or "").strip()[:4000]
    draft_status, draft = draft_system_instruction(name=name, brief=brief, current=current)
    return JsonResponse({"status": draft_status, "draft": draft})


@require_http_methods(["GET"])
def list_remote_catalog(request):
    """Remote agentic frameworks that can sit on the team like any other agent."""
    from swarm.core.remote_teams import catalog_frameworks

    return JsonResponse({"status": "success", "frameworks": catalog_frameworks()})


@enforce_api_auth
@require_http_methods(["POST"])
def launch_remote_framework(request):
    """Start a local remote framework (currently DeepSeek Harness via ollama launch dsh)."""
    from swarm.core.remote_teams import launch_dsh, normalize_framework

    try:
        body = json.loads(request.body or b"{}")
    except json.JSONDecodeError:
        body = {}
    fid = normalize_framework(str((body or {}).get("framework") or "dsh")) or "dsh"
    if fid != "dsh":
        return JsonResponse(
            {"status": "error", "error": f"no launcher for framework {fid}"},
            status=400,
        )
    result = launch_dsh()
    status = 200 if result.get("ok") else 503
    return JsonResponse({"status": "success" if result.get("ok") else "error", **result}, status=status)


@require_http_methods(["GET"])
def list_llm_profiles(request):
    """Named LLM profiles from the swarm_config SoT (never secrets)."""
    from swarm.core.remotes import load_raw_config
    from swarm.settings import ENABLE_API_AUTH
    from swarm.utils.env_utils import get_default_llm

    profiles = []
    seen = set()
    default_name = get_default_llm() or ""
    try:
        cfg, _path = load_raw_config()
        llm = cfg.get("llm") if isinstance(cfg, dict) else {}
        if not isinstance(llm, dict):
            llm = {}
        settings = cfg.get("settings") if isinstance(cfg.get("settings"), dict) else {}
        if not default_name:
            default_name = str(settings.get("default_llm_profile") or "")
        iterable = llm.get("profiles") if isinstance(llm.get("profiles"), dict) else llm
        if not isinstance(iterable, dict):
            iterable = {}
        for name, data in iterable.items():
            if name in seen or name == "profiles" or not isinstance(data, dict):
                continue
            if not data.get("provider") and not data.get("model"):
                continue
            seen.add(name)
            profiles.append({
                "name": name,
                "provider": data.get("provider") or "litellm",
                "model": data.get("model") or name,
                "base_url": data.get("base_url") or "",
                "description": data.get("description") or "",
            })
    except Exception:
        profiles = []
    if not default_name and profiles:
        default_name = next((p["name"] for p in profiles if p["name"] in ("auxiliary", "default")), profiles[0]["name"])
    return JsonResponse({
        "status": "success",
        "default": default_name,
        "profiles": profiles,
        "auth_required": bool(ENABLE_API_AUTH),
    })


@require_http_methods(["GET"])
def list_cli_catalog(request):
    """Catalog CLIs the designer can attach to a simple (non-openai-agents) agent."""
    from swarm.core.cli_catalog import CLI_MODELS, CATALOG, MODEL_FLAG, catalog_names, installed_catalog_clis
    from swarm.core.cli_remote import remote_capability, remote_spec

    installed = set(installed_catalog_clis())
    clis = []
    for name in catalog_names():
        exe = CATALOG[name]["cmd"][0]
        spec = remote_spec(name) or {}
        clis.append({
            "name": name,
            "executable": exe,
            "installed": name in installed,
            "model_flag": MODEL_FLAG.get(name) or "",
            "models": list(CLI_MODELS.get(name) or []),
            "remote_capability": remote_capability(name),
            "remote_how": str(spec.get("how") or remote_capability(name)),
            "remote_default_port": spec.get("default_port"),
        })
    return JsonResponse({"status": "success", "clis": clis})


@enforce_api_auth
@require_http_methods(["GET"])
def list_designed_agents(request):
    """Fast rail feed of designer-created agents.

    Reads the designs file directly (no blueprint init), so the sidebar can
    list designed agents without paying the slow /v1/agents/ startup.
    """
    from swarm.core.router_designs import load_designs

    designs = load_designs()
    return JsonResponse({"object": "list", "data": designs})


@enforce_api_auth
@require_http_methods(["POST"])
def create_designed_agent(request):
    """Create a Swarm agent: personality, openai-agents swarm, or CLI."""
    from swarm.core.router_designs import upsert_design

    try:
        body = json.loads(request.body or b"{}")
    except json.JSONDecodeError:
        return JsonResponse({"status": "error", "error": "Invalid JSON"}, status=400)
    try:
        spec = upsert_design(body)
    except ValueError as exc:
        return JsonResponse({"status": "error", "error": str(exc)}, status=400)
    blueprint = get_agent_router_blueprint()
    if spec.get("kind") == "remote":
        cfg = dict(blueprint._config or {}) if isinstance(blueprint._config, dict) else {}
        fid = spec.get("framework") or spec.get("agent_id")
        if fid:
            teams = dict(cfg.get("remote_teams") or {})
            entry = dict(teams.get(fid) or {})
            if spec.get("base_url"):
                entry["base_url"] = spec["base_url"]
            if spec.get("model"):
                entry["model"] = spec["model"]
            if spec.get("target"):
                entry["target"] = spec["target"]
            if spec.get("name"):
                entry["name"] = spec["name"]
            teams[fid] = entry
            cfg["remote_teams"] = teams
            blueprint._config = cfg
    blueprint.load_designed_agents()
    payload = {"status": "success", "agent": spec}
    raw_plugins = body.get("plugins") if isinstance(body, dict) else None
    if raw_plugins:
        from swarm.core.agent_plugin_pack import apply_plugin_pack_on_create

        applied = apply_plugin_pack_on_create(str(spec.get("agent_id") or ""), raw_plugins)
        rows = applied.get("plugins") if isinstance(applied.get("plugins"), list) else []
        partial = applied.get("ok") is False or any(
            not isinstance(row, dict) or row.get("status") != "enabled" for row in rows
        )
        # Same report lifecycle create returns, plus partial. Do not drop code/error.
        payload["plugins"] = {**applied, "plugins": rows, "partial": partial}
    return JsonResponse(payload, status=201)


@enforce_api_auth
@require_http_methods(["DELETE"])
def delete_designed_agent(request, agent_id: str):
    """Remove a designer-created agent. Built-in agents cannot be deleted."""
    from swarm.core.router_designs import RESERVED_IDS, delete_design

    if agent_id in RESERVED_IDS:
        return JsonResponse(
            {"status": "error", "error": "Built-in agents cannot be deleted"},
            status=400,
        )
    if not delete_design(agent_id):
        return JsonResponse({"status": "error", "error": "Agent not found"}, status=404)
    blueprint = get_agent_router_blueprint()
    blueprint.load_designed_agents()
    return JsonResponse({"status": "success", "agent_id": agent_id})
"""slice 2 — stub / alt-provider responders, moved verbatim.

Demo, bootstrap, team stub and blueprint-dispatch responses. The big
``respond_with_blueprint`` turn-assembly engine lives here; the hot
turn path (``_run_serialised_chat_turn``) stays on the kernel class.
"""
from __future__ import annotations

import asyncio
import os


import importlib


class _ConsumersRef:
    """Late-bound swarm.consumers handle (import deferred)."""

    def __getattr__(self, name):
        return getattr(importlib.import_module("swarm.consumers"), name)


R = _ConsumersRef()

from swarm.core.speaker_attribution import (  # noqa: E402
    current_presenter,
    meta_producer,
    moved_presenter,
    normalize_id,
)


async def _with_server_section_principal(principal, operation, *args, **kwargs):
    """Bind the authenticated socket identity for a deferred async operation.

    This scope works even when the original turn has already reset its binding.
    The principal must be captured from server identity, never from params.
    """
    from swarm.core.agent_folder import bind_section_principal

    with bind_section_principal(principal):
        return await operation(*args, **kwargs)


class StubsMixin:
    """Mixin host for the moved stubs methods (MRO-merged into DjangoChatConsumer)."""

    async def _filter_in_blocks_prompt(self, blueprint_id, params=None, seats=None, *, messages=None):
        """#1743 — the refusal text if this rig's filter-in blocks, else ``None``.

        A **transport adapter**, not a second implementation: the decision is
        :func:`swarm.core.filter_turn.gate_turn_input`, which the OpenAI-compatible
        API, the async responses worker and durable jobs also execute, so one rig
        cannot be filtered on the websocket and unfiltered over REST. Only the
        two socket-specific things stay here — where a status line is sent, and
        that it is recorded through ``_record_status``, the existing owner for
        transient-but-visible turn lines.

        ``seats`` is the invocable-seat map for this turn and is **not** read off
        the consumer. It comes from the caller as
        ``turn_filter_seats(blueprint_instance)`` — the blueprint's own agents,
        the same source ``build_gate_session`` gives the sibling ``gate`` role.
        A consumer attribute cannot work here: nothing assigns one, so
        ``seats`` was always ``None`` in production, the seat never bound, and
        every prompt reached the main model regardless of the rig's filter.
        """
        from swarm.core.filter_turn import gate_turn_input

        async def _status_line(subject, verdict):
            line = R._filter_no_action_line(subject, verdict)
            try:
                await self.send(text_data=R._status_line_html(line))
            except Exception:
                R.logger.debug("filter status line could not be sent", exc_info=True)
            R._record_status(self, line, ts=R._message_ts())

        return await gate_turn_input(
            seat_id=blueprint_id,
            messages=getattr(self, "messages", None) if messages is None else messages,
            params=params,
            seats=seats,
            on_no_action=_status_line,
        )

    async def _filter_out_blocks_reply(self, blueprint_id, reply, params=None, seats=None):
        """#1743 — return the text to persist and show, given the rig's filter-out.

        The same adapter as :meth:`_filter_in_blocks_prompt`: the decision is
        :func:`swarm.core.filter_turn.gate_turn_output`, which every REST and
        durable-job transport also executes. Returns ``reply`` unchanged when the
        filter allowed it or took no action, and a refusal carrying the filter's
        own reason when it withheld. Called **before** the turn is recorded or
        sent, so a withheld reply never reaches ``_record_turn``, the
        transcript, or the database.

        ``seats`` is the caller's ``turn_filter_seats(blueprint_instance)``, the
        same source and for the same reason as ``_filter_in_blocks_prompt``.

        The streaming limit is real and is not worked around: a turn that
        streamed partials has already put bytes on the wire by the time this
        runs, and no gate can retract them. Non-streaming suppression is the hard
        property, and this placement is what gives it.
        """
        from swarm.core.filter_turn import gate_turn_output

        async def _status_line(subject, verdict):
            line = R._filter_no_action_line(subject, verdict)
            try:
                await self.send(text_data=R._status_line_html(line))
            except Exception:
                R.logger.debug("filter status line could not be sent", exc_info=True)
            R._record_status(self, line, ts=R._message_ts())

        text, _withheld = await gate_turn_output(
            seat_id=blueprint_id,
            text=reply,
            params=params,
            seats=seats,
            on_no_action=_status_line,
        )
        return text

    async def _emit_remote_notice(self, notice: str) -> None:
        """Persist a provider-side operational notice as transcript chrome only."""
        if not isinstance(notice, str) or not notice.strip():
            return
        await self.send(text_data=R._status_line_html(notice))
        R._record_status(self, notice, ts=R._message_ts())

    async def _emit_new_cli_session_notice(self, blueprint_id, params):
            """REQ-92: send ``Started a new {cli} session.`` before assistant_start.

            Resume / same-session turns stay quiet here. The blueprint still yields
            the honest resumed/fallback line after it knows the outcome.
            """
            try:
                from swarm.core import chat_store
                from swarm.core.chat_transcript import (
                    new_cli_session_notice_if_needed,
                    transcript_already_has_notice,
                )
                from swarm.core.transcript_roles import reconstruct_display

                user_key = None
                if getattr(self.user, "is_authenticated", False):
                    user_key = chat_store.user_key_for(self.user)
                thread_params = dict(params or {})
                thread_params.setdefault("agent", blueprint_id)
                thread_params.setdefault("agent_id", blueprint_id)
                thread_params.setdefault(
                    "conversation_id", getattr(self, "conversation_id", "") or ""
                )
                notice = new_cli_session_notice_if_needed(
                    blueprint_id=blueprint_id,
                    params=thread_params,
                    user_key=user_key,
                )
                if not notice:
                    return
                # A live ACP selection has no raw CLI resume token. Its absence
                # is not proof that a new process or session will be started.
                if blueprint_id in ("omp", "omp_agent") or thread_params.get("cli") == "omp":
                    from channels.db import database_sync_to_async

                    from swarm.core.omp_picker import can_have_selection, has_selection

                    cid = getattr(self, "conversation_id", "")
                    if can_have_selection(self.user, cid) and await database_sync_to_async(has_selection)(self.user, cid):
                        return
                if transcript_already_has_notice(R._display_rows(self), notice):
                    return
                # REQ-866: hop notice may have been persisted via REST while this
                # socket still holds the pre-hop in-memory transcript.
                persisted = R._load_agent_record(
                    self.user,
                    blueprint_id,
                    conversation_id=getattr(self, "conversation_id", "") or "",
                )
                persisted_rows = reconstruct_display(
                    persisted.get("messages") or [],
                    persisted.get("ui_events") or [],
                )
                if persisted_rows and transcript_already_has_notice(
                    persisted_rows, notice
                ):
                    return
                await self.send(text_data=R._status_line_html(notice))
                R._record_status(self, notice, ts=R._message_ts())
            except Exception:
                R.logger.debug("CLI new-session notice pre-emit skipped", exc_info=True)


    async def respond_with_team_stub(self, params, message_text, contents_div_id):
            """Stub team send-to-all / member-target runtime (REQ-23).

            Echoes ``[team:<id> target:<all|memberId>]`` so the compose path is
            exercisable without a multi-agent roster executor.
            """
            team = str(params.get("team") or "")
            target = str(params.get("target") or "all")
            from swarm.core.team_cos import team_run_context
            from swarm.core.team_rosters import get_roster

            roster = get_roster(team) if team else None
            ctx = team_run_context(
                roster,
                target,
                messages=[{"role": "user", "content": message_text}],
            )
            # REQ-107: CoS brief is injected into model context only (not the
            # user-visible transcript). Stub still echoes so the compose path
            # stays exercisable without a live host.
            canned = f"[team:{team} target:{target}] {message_text}"
            if ctx.get("brief_applied"):
                canned = f"[team:{team} target:{target} cos:{ctx.get('chief_of_staff_id')}] {message_text}"
            await self.send(text_data=R._oob_append_html(contents_div_id, canned))
            # Producer stays unresolved -- a canned echo was written by nobody --
            # but the presenter is the roster seat, which is a known fact.
            presenter = current_presenter(str(params.get("team") or ""))
            R._record_turn(
                self,
                "assistant",
                canned,
                speaker_agent_id=presenter,
            )
            await self._emit_teammate_task_cards(params, message_text)
            final_html = R.render_to_string(
                "websocket_partials/final_system_message.html",
                {
                    "contents_div_id": contents_div_id,
                    "message": canned,
                    "speaker_agent_id": presenter,
                },
            )
            await self.send(text_data=final_html)
            await self._persist_completed_turn()
            await self._emit_suggestions_if_enabled(None, reply_id=contents_div_id, params=params)


    async def respond_with_roster_run(self, params, message_text, contents_div_id, run):
            """render a real multi-member roster run.

            ``run`` is a :class:`swarm.core.team_roster_executor.RosterRun`
            whose ``combined`` text already labels each member's reply. Emits
            through the exact same wire path as ``respond_with_team_stub`` so
            the SPA does not need a second renderer.

            When the run streamed, ``combined`` is byte-identical to what the
            legs already appended into ``contents_div_id``, so this appends
            nothing: the final frame is the OOB replacement of the streamed
            bubble with the same words. Re-appending here would render every
            answer twice. ``run.leg_blocks`` is what distinguishes the two —
            it is populated only on a streamed run.
            """
            combined = str(getattr(run, "combined", "") or "").strip()
            if not combined:
                await self.respond_with_team_stub(params, message_text, contents_div_id)
                return
            if not getattr(run, "leg_blocks", None):
                await self.send(text_data=R._oob_append_html(contents_div_id, combined))
            # Deliberately unresolved. This row is the aggregate of every
            # member's answer, so it has N producers and therefore no producer
            # of its own; ``run.results`` names each member separately. Naming
            # the roster seat here would be exactly the guess this field exists
            # to refuse — the seat recorded the run, it did not write the text.
            presenter = current_presenter(str(params.get("team") or ""))
            # An external TASK receipt is restore metadata, not content: the
            # correlated upstream identity, the state at submission, and whether
            # upstream created the task or replayed one. It is written through
            # ``_record_turn``'s existing ``**extra`` so it lands in
            # ``ChatMessage.extra`` on the same write that stores the text —
            # one row, one fact, and the browser, the REST hydrate and the CLI
            # all read that one record rather than three renderings of it.
            receipt = getattr(run, "external_task", None)
            record_extra = {"external_task": receipt} if receipt else {}
            # External task receipts have a separate lifecycle. A finished
            # submission must never introduce a saved "Done" worker badge.
            results = getattr(run, "results", None)
            if getattr(run, "batch_id", "") and results and not any(leg.external_task for leg in results):
                # Preserve roster order, even when workers finish out of order.
                record_extra["team_run"] = {
                    "batch_id": run.batch_id,
                    "roster_id": run.roster_id,
                    "legs": [
                        {"id": leg.member_id, "label": leg.label, "status": leg.status}
                        for leg in results
                    ],
                }
            # A failed leg can include fatal CLI copy alongside real replies.
            # Preserve that outcome at the first-turn persistence decision;
            # it is not a new wire field or a native-session recovery.
            if getattr(run, "any_ok", False) is True:
                record_extra["_roster_has_reply"] = True
            R._record_turn(
                self,
                "assistant",
                combined,
                produced_by="",
                speaker_agent_id=presenter,
                **record_extra,
            )
            await self._emit_teammate_task_cards(params, message_text)
            final_html = R.render_to_string(
                "websocket_partials/final_system_message.html",
                {
                    "contents_div_id": contents_div_id,
                    "message": combined,
                    "speaker_agent_id": presenter,
                },
            )
            await self.send(text_data=final_html)
            await self._persist_completed_turn()
            await self._emit_suggestions_if_enabled(None, reply_id=contents_div_id, params=params)


    async def respond_with_demo(self, contents_div_id, message_text, params=None):
            """REQ-882: canned streaming demo — no LLM, no local CLI subprocess."""
            from swarm.demo import demo_chips_payload, demo_stream_delay_s, iter_demo_frames

            _ = params
            delay = demo_stream_delay_s()
            assembled: list[str] = []
            for frame in iter_demo_frames(message_text):
                if self._cancel_event().is_set():
                    break
                if delay:
                    await asyncio.sleep(delay)
                if frame.kind == "status":
                    await self.send(text_data=R._status_line_html(frame.text))
                    R._record_status(self, frame.text, ts=R._message_ts())
                elif frame.kind == "json" and frame.payload:
                    await self.emit_tool_event(frame.payload)
                elif frame.kind == "chunk":
                    assembled.append(frame.text)
                    await self.send(text_data=R._oob_append_html(contents_div_id, frame.text))
            canned = "".join(assembled)
            # Scripted demo frames: no model wrote this, so the producer is
            # unresolved. The presenter is still the seat.
            #
            # Read off the socket rather than taken as an argument: this
            # responder is dispatched without one (the caller resolves a
            # ``blueprint_id`` and does not pass it), so a name that only
            # ``respond_with_blueprint`` and ``respond_with_bootstrap`` bind is
            # a ``NameError`` here. The pair below is the one every other seat
            # lookup in this consumer uses.
            presenter = current_presenter(
                getattr(self, "active_agent", None) or getattr(self, "default_blueprint", None)
            )
            R._record_turn(
                self,
                "assistant",
                canned,
                ts=R._message_ts(),
                produced_by="",
                speaker_agent_id=presenter,
            )
            final_html = R.render_to_string(
                "websocket_partials/final_system_message.html",
                {
                    "contents_div_id": contents_div_id,
                    "message": canned,
                    "speaker_agent_id": presenter,
                },
            )
            await self.send(text_data=final_html)
            await self._persist_completed_turn()
            await self.emit_tool_event(demo_chips_payload())


    async def respond_with_bootstrap(
            self, blueprint_id, contents_div_id, message_text, params=None
        ):
            """Deterministic onboarding reply for the Admin bootstrap seat.

            No LLM inference is called. Intent is detected via keyword scan and a
            pre-written response is streamed character-by-character so the UI feels
            live.  Kickstart chips are emitted as a ``suggestions`` tool event after
            the text.
            """
            from swarm.core.bootstrap_provider import bootstrap_reply

            _ = blueprint_id  # reserved for future per-agent customisation
            _ = params
            response = bootstrap_reply(message_text or "")
            text: str = response["text"]
            chips: list[str] = response.get("chips", [])

            # Stream the reply in small chunks (word-by-word) for a live feel.
            words = text.split(" ")
            assembled: list[str] = []
            for i, word in enumerate(words):
                if self._cancel_event().is_set():
                    break
                chunk = (word + " ") if i < len(words) - 1 else word
                assembled.append(chunk)
                await self.send(text_data=R._oob_append_html(contents_div_id, chunk))
                await asyncio.sleep(0.015)

            full_text = "".join(assembled)
            # Pre-written onboarding copy: no model produced it, so the producer
            # is unresolved. The presenter is still this seat.
            presenter = current_presenter(blueprint_id)
            R._record_turn(
                self,
                "assistant",
                full_text,
                ts=R._message_ts(),
                produced_by="",
                speaker_agent_id=presenter,
            )
            final_html = R.render_to_string(
                "websocket_partials/final_system_message.html",
                {
                    "contents_div_id": contents_div_id,
                    "message": full_text,
                    "speaker_agent_id": presenter,
                },
            )
            await self.send(text_data=final_html)
            await self._persist_completed_turn()

            if chips:
                await self.emit_tool_event({"type": "suggestions", "suggestions": chips})


    async def respond_with_subagent_stub(
            self, blueprint_id, contents_div_id, message_text, spawn_ctx
        ):
            """Deterministic fan-out when ``SWARM_SUBAGENT_STUB=1``.

            Children still run through ``spawn_subagents`` so the real WS path
            emits started, then per-child finished, then one parent follow-up.
            The receive handler returns after the started frame so the mux can
            flush it while the children are still running.
            """
            from swarm.core.spawn_subagents import parse_fan_out_prompt

            items = parse_fan_out_prompt(message_text)
            spawned = await spawn_ctx.spawn_subagents(items, wait=False)
            await asyncio.sleep(0)
            await self._persist_completed_turn()

            async def _complete() -> None:
                waited = await spawn_ctx.wait_subagents()
                names = [
                    str(child.get("name") or "").strip()
                    for child in (waited.get("children") or [])
                    if str(child.get("name") or "").strip()
                ]
                if not names:
                    names = [item["name"] for item in items]
                from swarm.core.subagent_lifecycle import join_english

                follow = (
                    f"{join_english(names)} finished. "
                    "The stub children returned canned notes."
                )
                presenter = current_presenter(blueprint_id)
                R._record_turn(
                    self,
                    "assistant",
                    follow,
                    ts=R._message_ts(),
                    produced_by="",
                    speaker_agent_id=presenter,
                )
                final_html = R.render_to_string(
                    "websocket_partials/final_system_message.html",
                    {
                        "contents_div_id": contents_div_id,
                        "message": follow,
                        "speaker_agent_id": presenter,
                    },
                )
                await self.send(text_data=final_html)
                await self._persist_completed_turn()

            task = asyncio.create_task(_complete(), name="subagent-stub-follow-up")
            pending = getattr(self, "_subagent_stub_tasks", None)
            if pending is None:
                pending = set()
                self._subagent_stub_tasks = pending
            pending.add(task)
            task.add_done_callback(pending.discard)
            _ = spawned

    async def respond_with_blueprint(self, blueprint_id, contents_div_id, params=None):
            """Generate the assistant reply by running a discovered blueprint."""
            from swarm.chat.helpers import ProviderGateTimeout

            turn = getattr(self, "_current_turn", lambda: None)()
            focused = getattr(turn, "focused_messages", None)

            try:
                await R._gate_provider_rate_limit(self, params=params, blueprint_id=blueprint_id)
            except ProviderGateTimeout as exc:
                # the gate's verdict is honored — a throttled provider
                # fails the turn honestly instead of proceeding silently after
                # an unbounded wait inside the agent lock.
                await self.send_error_message(contents_div_id, f"Error: {exc}")
                return

            # In test mode, skip slow blueprint instantiation and return canned output.
            if os.environ.get("SWARM_TEST_MODE"):
                from pathlib import Path as _Path

                from django.conf import settings as _settings
                bp_dir = _Path(getattr(_settings, "BLUEPRINT_DIRECTORY", "src/swarm/blueprints"))
                known = {d.name for d in bp_dir.iterdir() if d.is_dir() and not d.name.startswith("_")} if bp_dir.is_dir() else set()
                from swarm.core.cli_catalog import cli_from_rail_id
                if blueprint_id not in known and not cli_from_rail_id(blueprint_id):
                    await self.send_error_message(
                        contents_div_id,
                        f"Error: blueprint '{blueprint_id}' not found.",
                    )
                    return
                instruction = self.messages[-1]["content"] if self.messages else ""
                canned = f"[TEST-MODE] Jeeves at your service. You said: '{instruction}'" if blueprint_id == "jeeves" else f"[TEST-MODE] {blueprint_id} at your service. You said: '{instruction}'"
                await self.send(text_data=R._oob_append_html(contents_div_id, canned))
                R._record_turn(
                    self,
                    "assistant",
                    canned,
                    ts=R._message_ts(),
                    produced_by="",
                    speaker_agent_id=current_presenter(blueprint_id),
                )
                final_html = R.render_to_string(
                    "websocket_partials/final_system_message.html",
                    {
                        "contents_div_id": contents_div_id,
                        "message": canned,
                        "speaker_agent_id": current_presenter(blueprint_id),
                    },
                )
                await self.send(text_data=final_html)
                await self._persist_completed_turn()
                if focused is None:
                    await self._emit_suggestions_if_enabled(blueprint_id, reply_id=contents_div_id, params=params)
                return

            # a remote seat whose gateway is *down* fails fast, visibly.
            # The pre-flight probe (≤3s, thread-offloaded) runs before the
            # harness LLM hop so a sub-second connectivity failure is not
            # masked behind a spinner that outlives it. Any other state
            # (AUTH/UNKNOWN/probe crash) proceeds exactly as before.
            remote_name = ""
            if isinstance(params, dict) and str(params.get("op") or "send") == "send":
                remote_name = str(params.get("remote") or params.get("name") or "").strip()
            if remote_name:
                from swarm.core import remotes as _remotes

                preflight_text = await asyncio.to_thread(
                    _remotes.remote_down_preflight, remote_name
                )
                if preflight_text:
                    R.logger.info("remote %s down at pre-flight: %s", remote_name, preflight_text)
                    await self.send_error_message(contents_div_id, preflight_text)
                    return

            from swarm.views.chat_views import (
                _chunk_is_final,
                _extract_message_from_chunk,
            )

            try:
                from swarm.core.cli_catalog import cli_from_rail_id
                from swarm.views.utils import get_blueprint_instance

                from swarm.core.inference_list import (
                    failover_notice,
                    is_config_failure,
                    is_rate_limit,
                    normalize_inference_list,
                    pick_scale_out,
                    seat_id,
                    seat_kind,
                )

                cli_name = None
                if isinstance(params, dict):
                    raw_cli = params.get("cli")
                    if isinstance(raw_cli, str) and raw_cli.strip():
                        cli_name = raw_cli.strip()
                if not cli_name:
                    cli_name = cli_from_rail_id(blueprint_id)
                inference_seats = normalize_inference_list(
                    params.get("inference_list") if isinstance(params, dict) else None
                )
                scale_out = bool(params and params.get("scale_out"))
                if scale_out and inference_seats:
                    raw_idx = params.get("inference_index") if isinstance(params, dict) else 0
                    try:
                        idx = int(raw_idx or 0)
                    except (TypeError, ValueError):
                        idx = 0
                    chosen = pick_scale_out(inference_seats, idx)
                    inference_seats = [chosen] if chosen else []
                from swarm.core.agent_kind import API_AGENT_RAIL_ID, resolve_chat_blueprint_id

                profile = None
                if isinstance(params, dict):
                    raw_model = params.get("model") or params.get("llm_profile")
                    if isinstance(raw_model, str) and raw_model.strip() and raw_model.strip() != "default":
                        profile = raw_model.strip()
                    # a stamped company route is the request default when
                    # the turn did not already name a model. Seat / blueprint stay put.
                    if profile is None:
                        stamped = params.get("company_route_model")
                        if isinstance(stamped, str) and stamped.strip() and stamped.strip() != "default":
                            profile = stamped.strip()
                # An explicit dropdown pick (params.model / params.cli) wins over
                # the inference list (regression: a scale-out seat list cycled
                # claude → codex → gemini even when the user pinned agy/qwen in
                # the chat dropdown). Seats only fill values the user left open.
                explicit_model = bool(profile)
                explicit_cli = bool(cli_name)
                if inference_seats and not explicit_model:
                    first = inference_seats[0]
                    if seat_kind(first) == "llm":
                        profile = seat_id(first)
                if focused is not None:
                    run_id = resolve_chat_blueprint_id(blueprint_id)
                    blueprint_instance = turn.focused_blueprint
                elif str(blueprint_id).strip().lower() == API_AGENT_RAIL_ID:
                    run_id = resolve_chat_blueprint_id(blueprint_id)
                    # `seat_id`: the settings row is keyed by the rail id the
                    # operator edits, not by the recipe it resolves to. Without
                    # it a persisted `api_agent` default would be looked up under
                    # `chatbot` and never found.
                    blueprint_instance = await get_blueprint_instance(
                        run_id, seat_id=str(blueprint_id)
                    )
                else:
                    run_id = "cli_agent" if cli_name else blueprint_id
                    if (
                        inference_seats
                        and not explicit_cli
                        and seat_kind(inference_seats[0]) == "cli"
                    ):
                        cli_name = seat_id(inference_seats[0])
                        run_id = "cli_agent"
                    blueprint_instance = await get_blueprint_instance(
                        run_id, seat_id=str(blueprint_id)
                    )
                    if blueprint_instance is not None and cli_name and hasattr(
                        blueprint_instance, "set_params"
                    ):
                        blueprint_instance.set_params({"cli": cli_name})
                if blueprint_instance is not None and profile:
                    # `llm_profile_name` is always an API-namespace value: a
                    # request carrying a foreign id (e.g. a CLI model id) must
                    # not pin the seat — keep its resolved default.
                    from swarm.core.model_namespace import model_valid_for_provider

                    if model_valid_for_provider(
                        "api",
                        "",
                        profile,
                        config=getattr(blueprint_instance, "_config", None),
                    ):
                        blueprint_instance.llm_profile_name = profile
                    else:
                        R.logger.info(
                            "Ignoring model %r not valid for an API seat; keeping default",
                            profile,
                        )
            except Exception:
                R.logger.error(
                    f"Error loading blueprint '{blueprint_id}'", exc_info=True
                )
                blueprint_instance = None

            if blueprint_instance is None:
                # (2): the error must not be a dead-end string. This text
                # lands as an assistant message, so the SPA renders it through
                # `renderSafeMarkdown` and `lib/settingsLinks.ts` intercepts the
                # `settings:` deep link to open that pane in-app — one click to
                # the surface that repairs it, no reload. `settings:<section>` is
                # explicitly allow-listed by `htmlSafe.isSafeUrl` (REQ-868).
                #
                # The link is correct *because* the seat could not be
                # instantiated: there is no branch here where the operator has
                # already done this, so the guidance cannot be wrong.
                await self.send_error_message(
                    contents_div_id,
                    f"Error: blueprint '{blueprint_id}' was not found or could not be "
                    "initialized. [Manage blueprints](settings:blueprint)",
                )
                return

            if isinstance(params, dict) and "custom_model_id" in params:
                from channels.db import database_sync_to_async
                from swarm.core.custom_api_model import CustomApiModelError, bind_custom_api_model

                try:
                    await database_sync_to_async(bind_custom_api_model)(
                        blueprint_instance, blueprint_id, run_id, params, self.user
                    )
                except CustomApiModelError as exc:
                    await self.send_error_message(contents_div_id, str(exc))
                    return

            if focused is not None:
                from swarm.core.reply_threads import supports_focused_blueprint

                if not supports_focused_blueprint(blueprint_instance):
                    await self.send_error_message(contents_div_id, "This route does not support focused replies.")
                    return

            self._blueprint_instance = blueprint_instance
            self._last_chat_params = params if isinstance(params, dict) else {}

            thread_params = {
                "conversation_id": getattr(self, "conversation_id", ""),
                "agent": blueprint_id,
                "agent_id": blueprint_id,
            }
            server_principal = ""
            if getattr(self.user, "is_authenticated", False):
                try:
                    from swarm.core import chat_store

                    thread_params["user_key"] = chat_store.user_key_for(self.user)
                    username = self.user.get_username()
                    if username:
                        server_principal = f"user:{username}"
                        thread_params["principal"] = server_principal
                except Exception:
                    R.logger.exception("Could not resolve chat user_key for CLI session")
            if isinstance(params, dict):
                thread_params.update(params)
            # ``principal`` selects whose section folder becomes the process
            # cwd. The signed-in user is the only source. A frame must not
            # replace it, and a signed-out turn must not invent one.
            thread_params.pop("principal", None)
            if server_principal:
                thread_params["principal"] = server_principal
            from swarm.core.native_task import NATIVE_TASK_PARAM
            from swarm.core.omp_picker import can_have_selection, selected_target

            pinned_omp = None
            cid = getattr(self, "conversation_id", "")
            if can_have_selection(self.user, cid) and (
                cli_name == "omp" or blueprint_id in ("omp_agent", "omp", "cli_agent")
            ):
                from channels.db import database_sync_to_async
                from rest_framework.exceptions import NotFound, ValidationError

                try:
                    pinned_omp = await database_sync_to_async(selected_target)(
                        self.user, blueprint_id, cid,
                    )
                except (NotFound, ValidationError):
                    await self.send_error_message(
                        contents_div_id, "The selected OMP session is unavailable. Select it again before retrying."
                    )
                    return
                if pinned_omp:
                    if cli_name != "omp" or not explicit_cli or cid != self.conversation_id:
                        await self.send_error_message(contents_div_id, "The selected OMP conversation changed.")
                        return
                    # The socket, not a submitted frame, owns the selected seat.
                    thread_params.update({
                        "cli": "omp", "agent": blueprint_id, "agent_id": blueprint_id,
                        "user_key": chat_store.user_key_for(self.user), "conversation_id": cid,
                        NATIVE_TASK_PARAM: pinned_omp,
                    })
            if hasattr(blueprint_instance, "set_params") and callable(blueprint_instance.set_params):
                existing = getattr(blueprint_instance, "_params", None)
                if not isinstance(existing, dict):
                    existing = {}
                # A cached blueprint may have served a different conversation.
                bound = {**existing, **thread_params}
                if pinned_omp is None:
                    bound.pop(NATIVE_TASK_PARAM, None)
                blueprint_instance.set_params(bound)
            # Remote seats whose impl can pause on an operator question get the
            # chat ask-user bridge on the instance (mirrors AskUserSession for
            # API seats). The consumer's per-turn gate wins; otherwise the
            # capability check covers roster/team remote turns too.
            remote_id = ""
            if isinstance(params, dict):
                remote_id = str(params.get("remote") or params.get("name") or "").strip()
            if remote_id:
                try:
                    from swarm.core.remote_harness import install_remote_ask_user_bridge

                    bridge = getattr(self, "_ask_user_bridge", None)
                    if bridge is None:
                        bridge = self.elicit_user_question
                    install_remote_ask_user_bridge(
                        blueprint_instance,
                        remote_id=remote_id,
                        elicit_fn=bridge,
                    )
                except Exception:
                    R.logger.exception("Failed to install remote ask-user bridge")
            from swarm.core.agent_mcp import apply_turn_plugin_tools

            cfg = getattr(blueprint_instance, "config", None)
            apply_turn_plugin_tools(
                blueprint_instance,
                str(blueprint_id or ""),
                params if isinstance(params, dict) else None,
                cfg if isinstance(cfg, dict) else None,
            )
            try:
                from swarm.core.agent_mailbox import install_mailbox_for_runtime

                from channels.db import database_sync_to_async

                await database_sync_to_async(install_mailbox_for_runtime)(
                    blueprint_instance,
                    caller_id=str(blueprint_id or ""),
                    user=getattr(self, "user", None),
                    params=params if isinstance(params, dict) else {},
                    conversation_id=str(getattr(self, "conversation_id", "") or ""),
                )
            except Exception:
                R.logger.exception("Failed to install peer mailbox tools")
            try:
                from swarm.core.agent_mcp import install_mcp_for_runtime

                install_mcp_for_runtime(
                    blueprint_instance,
                    caller_id=str(blueprint_id or ""),
                    params=params if isinstance(params, dict) else {},
                )
            except Exception:
                R.logger.exception("Failed to install agent MCP tools")
            try:
                from swarm.core.agent_lifecycle import install_lifecycle_for_runtime

                install_lifecycle_for_runtime(
                    blueprint_instance,
                    caller_id=str(blueprint_id or ""),
                    user=getattr(self, "user", None),
                    params=params if isinstance(params, dict) else {},
                )
            except Exception:
                R.logger.exception("Failed to install Support/CoS lifecycle tools")
            try:
                from swarm.core.cos_topology import install_topology_for_runtime

                install_topology_for_runtime(
                    blueprint_instance,
                    caller_id=str(blueprint_id or ""),
                    user=getattr(self, "user", None),
                    params=params if isinstance(params, dict) else {},
                )
            except Exception:
                R.logger.exception("Failed to install CoS section/topology tools")
            try:
                from swarm.core.primary_superpower import install_primary_superpower_for_runtime

                install_primary_superpower_for_runtime(
                    blueprint_instance,
                    caller_id=str(blueprint_id or ""),
                    user=getattr(self, "user", None),
                    params=params if isinstance(params, dict) else {},
                )
            except Exception:
                R.logger.exception("Failed to install Primary session review tools")
            _parent_turn_state = {
                "active": True,
                "pending_wake": None,
                "cancel_event": self._cancel_event(),
            }
            spawn_ctx = None

            async def _release_parent_wake(*, deliver: bool) -> None:
                # The completion callback writes the stash before it returns.
                # This read is on the turn that follows that callback, so a
                # batch that finished during finalization is already here.
                # Taking the list is sync: this delivery and a later callback
                # cannot both send the same batch.
                from swarm.core.spawn_subagents import without_waited_children

                _parent_turn_state["active"] = False
                pending = _parent_turn_state.get("pending_wake")
                _parent_turn_state["pending_wake"] = None
                if not deliver or not pending or spawn_ctx is None:
                    return
                pending = without_waited_children(spawn_ctx, pending)
                if not pending:
                    return
                if _parent_turn_state["cancel_event"].is_set():
                    return
                await _with_server_section_principal(
                    server_principal,
                    self._deliver_subagent_wake_followup,
                    blueprint_id,
                    blueprint_instance,
                    list(pending),
                    params=params,
                )

            try:
                from swarm.core.spawn_subagents import (
                    current_turn_cancel_key,
                    install_spawn_subagents_for_runtime,
                )

                async def _emit_spawn_payload(payload):
                    await self.emit_tool_event(payload)

                def _wake_idle_parent(_parent_id, results):
                    # Sync on purpose. Scheduling this as a task let finalization
                    # read the stash before the write ran, so the earlier batch
                    # was missing from the one follow-up.
                    from swarm.core.spawn_subagents import without_waited_children

                    ctx_ref = getattr(blueprint_instance, "_spawn_subagents_context", None)
                    results = without_waited_children(ctx_ref, results)
                    if _parent_turn_state["cancel_event"].is_set():
                        return None
                    if not results or all(
                        str(r.get("status") or "") == "cancelled" for r in results if isinstance(r, dict)
                    ):
                        return None
                    if _parent_turn_state["active"]:
                        # Two batches can finish before finalization ends.
                        # Replacing the stash kept only the later one.
                        pending = [
                            item
                            for item in (_parent_turn_state.get("pending_wake") or [])
                            if isinstance(item, dict)
                        ]
                        seen = {str(item.get("id") or "") for item in pending}
                        for item in results:
                            if not isinstance(item, dict):
                                pending.append(item)
                                continue
                            child_id = str(item.get("id") or "")
                            if child_id and child_id in seen:
                                continue
                            if child_id:
                                seen.add(child_id)
                            pending.append(item)
                        _parent_turn_state["pending_wake"] = pending
                        return None

                    async def _deliver_after_turn():
                        turn_lock_fn = getattr(self, "_turn_lock", None)
                        if callable(turn_lock_fn):
                            async with turn_lock_fn(blueprint_id):
                                await _with_server_section_principal(
                                    server_principal,
                                    self._deliver_subagent_wake_followup,
                                    blueprint_id,
                                    blueprint_instance,
                                    list(results),
                                    params=params,
                                )
                        else:
                            await _with_server_section_principal(
                                server_principal,
                                self._deliver_subagent_wake_followup,
                                blueprint_id,
                                blueprint_instance,
                                list(results),
                                params=params,
                            )

                    return _deliver_after_turn()

                spawn_ctx = install_spawn_subagents_for_runtime(
                    blueprint_instance,
                    caller_id=str(blueprint_id or ""),
                    params=params if isinstance(params, dict) else {},
                    emit=_emit_spawn_payload,
                    wake=_wake_idle_parent,
                    cancel_event=self._cancel_event(),
                    cancel_key=current_turn_cancel_key(),
                )
                blueprint_instance._spawn_subagents_context = spawn_ctx
            except Exception:
                R.logger.exception("Failed to install spawn_subagents tools")

            # #1743: the rig's ``filter_in`` seat may block the user's prompt
            # before the main model is reached at all.
            #
            # It runs *here* rather than before blueprint instantiation because the
            # invocable-seat map only exists once the instance does: it is read from
            # ``blueprint_instance.agents``, the same source ``build_gate_session``
            # gives the sibling ``gate`` role a few lines below. Placed earlier, the
            # only seat source available was a consumer attribute that nothing
            # assigns, so the seat never bound and every prompt reached the model.
            #
            # A blocked prompt still costs **no model call** — that is the property
            # #1743 Success 3 asks for, and instantiation makes no inference. With
            # no ``filter_in`` seat in this rig — the state of every install that
            # has not configured one — ``check_filter`` returns ``allow is None``,
            # this branch is not taken, and the pre-existing behaviour is unchanged.
            from swarm.core.filter_dispatch import turn_filter_seats

            filter_seats = turn_filter_seats(blueprint_instance)
            from swarm.core.role_pipeline import RoleTurn, RolePipelineError
            from swarm.core.filter_turn import FilterBlocked, gate_turn_output
            role_turn = None
            group_origin=str(params.get("team") or "").strip() if isinstance(params,dict) else ""
            if getattr(self.user,"is_authenticated",False):
                original_user=next((m for m in reversed(self.messages or []) if m.get("role")=="user"),{})
                addressed=getattr(self,"active_agent",None) or getattr(turn,"agent_id",None) or blueprint_id
                try:
                    role_turn=await RoleTurn.open_direct(self.user,cid,addressed,run_id,
                        getattr(blueprint_instance,"kind",None),group_origin,getattr(turn,"answer_prompt",""),original_user.get("content"))
                except RolePipelineError as exc:
                    await self.send_error_message(contents_div_id,str(exc))
                    await _release_parent_wake(deliver=False)
                    return
            blocked = await self._filter_in_blocks_prompt(
                blueprint_id, params, seats=filter_seats,
                **({"messages": focused} if focused is not None else {}),
            )
            if blocked is not None:
                if role_turn:
                    await role_turn.finish_pending("blocked")
                await self.send_error_message(contents_div_id, blocked)
                return

            from swarm.core.spawn_subagents import looks_like_fan_out, stub_enabled

            instruction = self.messages[-1]["content"] if self.messages else ""
            spawn_ctx = getattr(blueprint_instance, "_spawn_subagents_context", None)
            if (role_turn is None and focused is None and stub_enabled() and looks_like_fan_out(str(instruction or ""))
                    and spawn_ctx is not None and not spawn_ctx.requires_user_request):
                await _with_server_section_principal(
                    server_principal,
                    self.respond_with_subagent_stub,
                    blueprint_id,
                    contents_div_id,
                    str(instruction or ""),
                    spawn_ctx,
                )
                return

            final_message = None
            streamed_any = False
            durable_scope = None
            memory_user_turn = None
            token = None
            ask_token = None
            reaction_token = None
            reaction_session = None
            reaction_only_pending = None
            desktop_pool_lease_mgr = None
            section_binding = None
            # Turn-scoped, like the sessions below: a handoff inside the run moves
            # the pointer, and the next turn on this socket must not inherit it.
            speaker_token = R._install_speaker_pointer()
            try:
                from swarm.core.agent_folder import bind_section_principal

                # A principal minted from the authenticated socket user is
                # separate from client-controlled blueprint params. ContextVar
                # isolation also protects nested and concurrent async turns.
                section_binding = bind_section_principal(server_principal)
                section_binding.__enter__()
                try:
                    from swarm.core.desktop_pool import DesktopPoolTurnLease

                    desktop_pool_lease_mgr = DesktopPoolTurnLease(str(blueprint_id or ""))
                    await desktop_pool_lease_mgr.__aenter__()
                except Exception:
                    R.logger.warning("Failed to acquire desktop-pool lease for '%s'", blueprint_id, exc_info=True)
                    desktop_pool_lease_mgr = None
                from swarm.core.gate_dispatch import build_gate_session
                from swarm.core.safety import (
                    channel_for_runtime,
                    install_safety_session,
                )

                channel = channel_for_runtime(blueprint_id=blueprint_id)
                metadata = getattr(blueprint_instance, "metadata", None)
                if not isinstance(metadata, dict):
                    metadata = {}
                # Route a pending tool call to the ``gate`` seat of the rig this
                # seat sits in, so a ``gate`` role judges tool calls instead of
                # only labelling a rail row. Without this the approval barrier is
                # installed with no gate seat and every call takes the unwired
                # fail-open branch. With no gate in the rig it adds nothing, so
                # the documented default-open is untouched.
                async def emit_group_event(payload):
                    await self.emit_tool_event(payload, group_origin=group_origin)

                session = build_gate_session(
                    blueprint_id,
                    agents=filter_seats,
                    metadata=metadata,
                    channel=channel,
                    elicit_fn=self.elicit_tool_approval,
                    emit_fn=emit_group_event if group_origin else self.emit_tool_event,
                )
                token = install_safety_session(session)
                try:
                    from swarm.core.ask_user import (
                        AskUserSession,
                        elicit_questions_enabled,
                        install_ask_user_for_runtime,
                        install_ask_user_session,
                    )

                    runtime_params = params if isinstance(params, dict) else {}
                    if elicit_questions_enabled(runtime_params, channel=channel):
                        ask_session = AskUserSession(
                            agent_id=str(blueprint_id),
                            channel=channel,
                            elicit_fn=self.elicit_api_question,
                        )
                        ask_token = install_ask_user_session(ask_session)
                        install_ask_user_for_runtime(
                            blueprint_instance,
                            params=runtime_params,
                            channel=channel,
                        )
                except Exception:
                    R.logger.exception("Failed to install ask_user tools")
                try:
                    from swarm.core.message_reactions import (
                        ReactionSession,
                        install_reaction_for_runtime,
                        install_reaction_session,
                    )

                    async def _emit_reaction(event):
                        import json as _json

                        await self.send(text_data=_json.dumps(event))

                    theme = "speech"
                    if isinstance(params, dict):
                        from swarm.core.message_reactions import resolve_bubble_theme

                        theme = resolve_bubble_theme(params.get("bubble_theme"))
                    reaction_session = ReactionSession(
                        messages=self.messages,
                        agent_id=str(blueprint_id),
                        channel=channel,
                        bubble_theme=theme,
                        emit_fn=_emit_reaction,
                    )

                    async def _persist_reactions():
                        conversation_id = getattr(self, "conversation_id", None)
                        if conversation_id:
                            await self.save_conversation(
                                conversation_id, reaction_session.messages
                            )
                        reaction_session.messages = self.messages

                    reaction_session.persist_fn = _persist_reactions
                    reaction_token = install_reaction_session(reaction_session)
                    install_reaction_for_runtime(blueprint_instance, channel=channel, theme=theme)
                except Exception:
                    R.logger.exception("Failed to install add_reaction tools")
                if focused is not None:
                    model_messages = focused
                else:
                    compact_result = await R._auto_compress_before_send(self, params=params)
                    if compact_result is not None and compact_result.context and (
                        compact_result.acted or getattr(compact_result, "strategy", "") == "cull"
                    ):
                        model_messages = compact_result.context
                    else:
                        model_messages = await R._compacted_context(
                            self,
                            getattr(self, "conversation_id", ""),
                            self.messages,
                        )
                # Each transformed payload must pass the original input
                # gate before entering the next role or the main agent.
                if role_turn:
                    last_index=next((i for i in range(len(model_messages)-1,-1,-1)
                                     if model_messages[i].get("role")=="user"),None)
                    raw_user=model_messages[last_index].get("content") if last_index is not None else None
                    current_user=next((m for m in reversed(self.messages or []) if m.get("role")=="user"),{})
                    preserve=bool(getattr(turn,"decision_answer",False) or current_user.get("attachments"))
                    async def validate_input(text):
                        check=[dict(m) for m in model_messages]
                        check[last_index]["content"]=text
                        refusal=await self._filter_in_blocks_prompt(blueprint_id,params,seats=filter_seats,messages=check)
                        if refusal is not None:
                            raise FilterBlocked(refusal,"filter_in")
                    effective=await role_turn.run("input",raw_user,preserve=preserve,
                        cancel_check=self._cancel_event().is_set,validate=validate_input)
                    if self._cancel_event().is_set():
                        raise asyncio.CancelledError()
                    await role_turn.seal(effective_input_hash=effective)
                    if effective!=raw_user:
                        model_messages=[dict(m) for m in model_messages]
                        model_messages[last_index]["content"]=effective
                model_messages = await R._expand_model_messages(self, model_messages)
                model_messages = await R._attach_operator_profile(self, model_messages)
                # Check server_managed_context before attaching time awareness.
                # If the remote manages its own context, it should handle time awareness.
                server_managed = getattr(blueprint_instance, "server_managed_context", False)
                if not server_managed:
                    caps = getattr(blueprint_instance, "capabilities", None)
                    if isinstance(caps, dict):
                        server_managed = bool(caps.get("server_managed_context"))
                    elif hasattr(caps, "server_managed_context"):
                        server_managed = bool(caps.server_managed_context)
                if not server_managed and params and isinstance(params, dict):
                    remote_name = params.get("remote") or params.get("name")
                    if remote_name:
                        from swarm.core.remote_harness import capabilities_for

                        remote_caps = capabilities_for(str(remote_name))
                        server_managed = getattr(remote_caps, "server_managed_context", False)

                if not server_managed:
                    model_messages = await R._attach_time_awareness(self, model_messages)
                from swarm.core.agent_skills import skill_seat_from_params
                from swarm.core.skill_attach import (
                    apply_skills_to_messages,
                    attach_params_for_recipe,
                    blueprint_applies_own_skills,
                )

                # ``run_id`` is the recipe that executes (``api_agent`` →
                # ``chatbot``, a CLI seat → ``cli_agent``). Skills are stored
                # on the seat, which is the websocket blueprint id.
                recipe_id = run_id if "run_id" in locals() else blueprint_id
                client_params = params if isinstance(params, dict) else {}
                # Seat id is stamped on the blueprint (`agent` / `agent_id`).
                # Requested skills stay on this message only, so a reused
                # blueprint instance cannot replay a previous turn's skills.
                runtime_params = getattr(blueprint_instance, "_params", None)
                if not isinstance(runtime_params, dict):
                    runtime_params = client_params
                seat_id = skill_seat_from_params(runtime_params, blueprint_id)
                skill_params = attach_params_for_recipe(
                    client_params,
                    recipe_applies_own=blueprint_applies_own_skills(str(recipe_id or "")),
                )
                model_messages, applied_skills, missing_skills = apply_skills_to_messages(
                    model_messages, skill_params, agent_id=seat_id
                )
                for name in applied_skills:
                    await self.send(
                        text_data=R._oob_append_html(
                            contents_div_id,
                            f"_Applying skill `{name}` (`skills/{name}/SKILL.md`)…_",
                        )
                    )
                for name in missing_skills:
                    await self.send(
                        text_data=R._oob_append_html(
                            contents_div_id,
                            f"_Skill `{name}` not found — running without it._",
                        )
                    )
                if server_managed and model_messages:
                    last_user = next(
                        (
                            m
                            for m in reversed(model_messages)
                            if isinstance(m, dict) and m.get("role") == "user"
                        ),
                        model_messages[-1],
                    )
                    model_messages = (
                        [last_user]
                        if isinstance(last_user, dict)
                        else [{"role": "user", "content": str(last_user)}]
                    )

                streamed_any = False
                # Only ordinary API turns carry the server-owned memory scope.
                run_kwargs = {"role_pipeline_turn": True} if role_turn else {}
                if getattr(blueprint_instance, "kind", None) == "api":
                    run_kwargs["stream"] = not (role_turn and role_turn.has_output) and (params or {}).get("stream", True) is True
                    worker_request = getattr(self._current_turn(), "worker_request", None)
                    if focused is None and not group_origin and worker_request:
                        run_kwargs["explicit_worker_request"] = worker_request
                    if focused is None and not group_origin:
                        from swarm.core.durable_turn_memory import resolve_turn_scope
                        from swarm.middleware import is_shared_preview_user

                        if not is_shared_preview_user(self.user):
                            durable_scope = await resolve_turn_scope(
                                server_principal, blueprint_id, account_id=self.user.pk, conversation_id=cid,
                            )
                        if durable_scope is not None:
                            run_kwargs["durable_memory_scope"] = durable_scope
                            memory_user_turn = next(
                                (row for row in reversed(self.messages or []) if row.get("role") == "user"),
                                None,
                            )
                if focused is not None:
                    run_kwargs["focused_reply"] = True
                from swarm.utils.llm_stream import close_stream

                if role_turn and self._cancel_event().is_set():
                    raise asyncio.CancelledError()
                stream = blueprint_instance.run(model_messages, **run_kwargs)
                try:
                    async for chunk in stream:
                        # enter-to-interrupt — stop before processing the next
                        # chunk once a cancel was requested; finalization re-checks
                        # the event so a late cancel still closes as "Interrupted."
                        if self._cancel_event().is_set():
                            break
                        if isinstance(chunk, dict) and chunk.get("type") == "cli_session_notice":
                            notice = str(chunk.get("content") or "").strip()
                            if notice:
                                from swarm.core.chat_transcript import (
                                    transcript_already_has_notice,
                                )

                                if not transcript_already_has_notice(R._display_rows(self), notice):
                                    await self.send(text_data=R._status_line_html(notice))
                                    R._record_status(self, notice, ts=R._message_ts())
                            continue
                        if isinstance(chunk, dict) and chunk.get("type") == "fusion_progress":
                            # Bubble-less CLI/orchestration progress. `transient`
                            # lines (a CLI's own tool output) are shown but never
                            # recorded, so a transient trace cannot become history.
                            progress = str(chunk.get("content") or "").strip()
                            if progress:
                                await self.send(text_data=R._status_line_html(progress))
                                if not chunk.get("transient"):
                                    R._record_status(self, progress, ts=R._message_ts())
                            continue
                        message = _extract_message_from_chunk(chunk)
                        if message is None:
                            continue
                        final_message = message
                        if isinstance(chunk, dict) and isinstance(chunk.get("meta"), dict):
                            final_message = {**message, "_meta": chunk["meta"]}
                        piece = str(message.get("content") or "")
                        if piece and not _chunk_is_final(chunk) and not (role_turn and role_turn.has_output):
                            streamed_any = True
                            await self.send(
                                text_data=R._oob_append_html(contents_div_id, piece)
                            )
                        if _chunk_is_final(chunk):
                            break
                finally:
                    await close_stream(stream)
            except FilterBlocked as exc:
                if role_turn:
                    await role_turn.finish_pending("blocked")
                await self.send_error_message(contents_div_id,str(exc))
                await _release_parent_wake(deliver=False)
                return
            except asyncio.CancelledError:
                if role_turn:
                    await role_turn.finish_pending("cancelled")
                await self.send_error_message(contents_div_id,"Interrupted.")
                await _release_parent_wake(deliver=False)
                return
            except Exception as e:
                from swarm.core.api_transport_status import api_transport_status
                api_status = api_transport_status(e) if getattr(blueprint_instance, "kind", None) == "api" else None
                if api_status:
                    R.logger.error("Error running API blueprint %r: %s", blueprint_id, api_status)
                else:
                    R.logger.error(
                        f"Error running blueprint '{blueprint_id}': {e}", exc_info=True
                    )
                from swarm.core.inference_list import (
                    failover_notice,
                    is_config_failure,
                    is_rate_limit,
                    normalize_inference_list,
                    retry_params,
                    should_failover,
                )

                seats = normalize_inference_list(
                    params.get("inference_list") if isinstance(params, dict) else None
                )
                rest = seats[1:] if seats else []
                scale_out = bool(params and params.get("scale_out"))
                if pinned_omp:
                    # A different model cannot continue this particular session.
                    await self.send_error_message(
                        contents_div_id, "The selected OMP turn was not confirmed. Check the session before retrying."
                    )
                    await _release_parent_wake(deliver=focused is None)
                    return
                if role_turn:
                    await role_turn.finish_pending("interrupted")
                if role_turn is None and focused is None and should_failover(e, rest, scale_out=scale_out):
                    notice = failover_notice(seats[0], rest[0])
                    await self.send(text_data=R._status_line_html(notice))
                    R._record_status(self, notice, ts=R._message_ts())
                    await self.respond_with_blueprint(
                        blueprint_id,
                        contents_div_id,
                        params=retry_params(params, rest),
                    )
                    await _release_parent_wake(deliver=focused is None)
                    return
                if (
                    seats
                    and not rest
                    and not scale_out
                    and is_config_failure(e)
                    and not is_rate_limit(e)
                ):
                    notice = failover_notice(seats[0], None, exhausted=True)
                    await self.send(text_data=R._status_line_html(notice))
                    R._record_status(self, notice, ts=R._message_ts())
                from swarm.utils.env_utils import client_safe_error_message
                # API SDK exceptions are transport state, not assistant prose.
                # Even in debug mode, don't persist raw upstream bodies in chat.
                await self.send_error_message(
                    contents_div_id,
                    api_status or client_safe_error_message(
                        e,
                        public=f"Error: blueprint '{blueprint_id}' failed while generating a reply.",
                    ),
                )
                await _release_parent_wake(deliver=focused is None)
                return
            finally:
                if desktop_pool_lease_mgr is not None:
                    await desktop_pool_lease_mgr.__aexit__(None, None, None)
                if section_binding is not None:
                    section_binding.__exit__(None, None, None)
                # Resolve BEFORE the reset. The row is written and the final partial
                # rendered *after* this block, so a pointer cleared here first would
                # hand both the seat instead of the callee -- a frame announcing
                # `chatbot -> engineer` next to a row claiming `chatbot` answered.
                # These locals are what the finalization reads, and they are
                # assigned on every exit from here including the error returns, so
                # no path can read an unset name.
                handoff_producer = moved_presenter()
                presenter = current_presenter(blueprint_id)
                R._reset_speaker_pointer(speaker_token)
                if token is not None:
                    from swarm.core.safety import reset_safety_session

                    reset_safety_session(token)
                if ask_token is not None:
                    from swarm.core.ask_user import reset_ask_user_session

                    reset_ask_user_session(ask_token)
                if reaction_session is not None:
                    reaction_only_pending = reaction_session.reaction_only
                if reaction_token is not None:
                    from swarm.core.message_reactions import reset_reaction_session

                    reset_reaction_session(reaction_token)

            # a cancel that landed mid-turn (possibly with partial chunks
            # already streamed, or the generator having stopped on its own cancel
            # check) closes the turn as "Interrupted." — never as a partial
            # assistant reply, and never persisted. The event is authoritative:
            # turns are serialised, so it can only refer to this turn. The final
            # partial (not a bare chunk) so the SPA clears its streaming state and
            # the queued-send drain can promote the next message.
            if self._cancel_event().is_set():
                if role_turn:
                    await role_turn.finish_pending("cancelled")
                await self.send_error_message(contents_div_id, "Interrupted.")
                await _release_parent_wake(deliver=False)
                return

            from swarm.core.model_text import (
                error_body_message,
                sanitize_model_text,
            )

            raw_content = (
                final_message.get("content") if isinstance(final_message, dict) else None
            )
            full_message = (
                sanitize_model_text(raw_content) if isinstance(raw_content, str) else ""
            )
            from swarm.core.cli_session_error import DISPATCH_FAILED_KEY

            if isinstance(final_message, dict) and (final_message.get("_meta") or {}).get(DISPATCH_FAILED_KEY):
                if role_turn:
                    await role_turn.finish_pending("blocked")
                message = full_message or "The selected CLI could not answer."
                await self.send_error_message(contents_div_id, message)
                await _release_parent_wake(deliver=False)
                return
            # a theme reaction can be the entire turn — no assistant text.
            if reaction_only_pending and not full_message:
                if role_turn:
                    await role_turn.finish_pending("blocked")
                import json as _json

                from swarm.core.message_reactions import (
                    reaction_only_record,
                    reaction_turn_event,
                )

                record = reaction_only_record(
                    emoji=reaction_only_pending["emoji"],
                    actor=reaction_only_pending["actor"],
                )
                R._record_turn(
                    self,
                    "assistant",
                    "",
                    ts=R._message_ts(),
                    reaction_only=True,
                    reactions=record["reactions"],
                )
                await self.send(
                    text_data=_json.dumps(
                        reaction_turn_event(
                            message_id=contents_div_id,
                            emoji=reaction_only_pending["emoji"],
                            reactions=record["reactions"],
                        )
                    )
                )
                await self._persist_completed_turn()
                await _release_parent_wake(deliver=focused is None)
                return

            if not isinstance(final_message, dict) or final_message.get("content") is None:
                if role_turn:
                    await role_turn.finish_pending("blocked")
                await self.send_error_message(
                    contents_div_id,
                    f"Error: blueprint '{blueprint_id}' did not return a reply.",
                )
                await _release_parent_wake(deliver=focused is None)
                return

            if not full_message:
                if role_turn:
                    await role_turn.finish_pending("blocked")
                await self.send_error_message(
                    contents_div_id,
                    "Error: the model returned no usable text (empty or tokenizer leftovers).",
                )
                await _release_parent_wake(deliver=focused is None)
                return

            # gateways answer HTTP 200 with an OpenAI-compatible JSON error
            # body (or its head) instead of raising; never persist that as a
            # "successful" assistant reply. Name the LLM profile so the user knows
            # which profile's model/base_url to check in Settings. Check the
            # sanitized text so ANSI/special-token-prefixed bodies are caught too.
            chunk_meta = final_message.get("_meta") if isinstance(final_message, dict) else None
            remote_error = chunk_meta.get("remote_send_error") if isinstance(chunk_meta, dict) else None
            if blueprint_id == "remote_harness" and isinstance(remote_error, str) and remote_error:
                await self.send_error_message(contents_div_id, remote_error)
                await _release_parent_wake(deliver=False)
                return
            remote_notice = chunk_meta.get("remote_notice") if isinstance(chunk_meta, dict) else None
            if blueprint_id == "remote_harness" and isinstance(remote_notice, str) and remote_notice:
                await self._emit_remote_notice(remote_notice)
            error_text = error_body_message(full_message)
            if error_text:
                if role_turn:
                    await role_turn.finish_pending("blocked")
                profile_hint = ""
                if isinstance(params, dict):
                    raw = params.get("model") or params.get("llm_profile")
                    if isinstance(raw, str) and raw.strip():
                        profile_hint = f" (LLM profile '{raw.strip()}')"
                await self.send_error_message(
                    contents_div_id,
                    "Error: "
                    + error_text
                    + profile_hint
                    + ". Check the profile's model/base_url in Settings → LLM profiles.",
                )
                await _release_parent_wake(deliver=focused is None)
                return
            # #1743: the rig's ``filter_out`` seat may withhold this reply. It
            # runs here — after the text is sanitized and error-checked, and
            # *before* the reply is appended, recorded or sent — so a blocked
            # reply is never written to the transcript, never persisted to the
            # database, and never put on the wire as the user-visible answer.
            # Partials already streamed by a genuinely streaming seat cannot be
            # retracted; that is the documented limit, and non-streaming
            # suppression is the property this placement buys.
            if role_turn and role_turn.has_output:
                try:
                    checked,withheld=await gate_turn_output(seat_id=blueprint_id,text=full_message,params=params,seats=filter_seats)
                    if withheld:
                        await role_turn.finish_pending("blocked")
                        raise FilterBlocked(checked,"filter_out")
                    await role_turn.seal(raw_output_hash=checked)
                    async def validate_output(text):
                        gate_text,withheld=await gate_turn_output(seat_id=blueprint_id,text=text,params=params,seats=filter_seats)
                        if withheld:
                            raise FilterBlocked(gate_text,"filter_out")
                    full_message=await role_turn.run("output",checked,validate=validate_output,cancel_check=self._cancel_event().is_set)
                    if self._cancel_event().is_set():
                        raise asyncio.CancelledError()
                    await role_turn.seal(final_output_hash=full_message)
                except asyncio.CancelledError:
                    await role_turn.finish_pending("cancelled")
                    await self.send_error_message(contents_div_id,"Interrupted.")
                    await _release_parent_wake(deliver=False)
                    return
                except (RolePipelineError,FilterBlocked) as exc:
                    await role_turn.finish_pending("blocked")
                    await self.send_error_message(contents_div_id,str(exc))
                    await _release_parent_wake(deliver=False)
                    return
            else:
                full_message=await self._filter_out_blocks_reply(blueprint_id,full_message,params=params,seats=filter_seats)
                if role_turn:
                    try:
                        await role_turn.seal(final_output_hash=full_message)
                    except RolePipelineError as exc:
                        await self.send_error_message(contents_div_id,str(exc))
                        await _release_parent_wake(deliver=False)
                        return
            if role_turn and self._cancel_event().is_set():
                await role_turn.finish_pending("cancelled")
                await self.send_error_message(contents_div_id,"Interrupted.")
                await _release_parent_wake(deliver=False)
                return
            if not streamed_any:
                await self.send(text_data=R._oob_append_html(contents_div_id, full_message))

            from swarm.core.cli_session_error import fatal_config_error_extra

            # The PRODUCER of this row's text. ``blueprint_id`` is the seat the
            # operator opened; a seat graph can answer as one of its nodes, so a
            # blueprint that knows speaks for itself on the chunk ``meta``.
            # Falling back to ``blueprint_id`` is not a guess -- this responder ran
            # that seat's turn, so that seat produced the text when nothing else
            # claimed it.
            # Three rungs, each a runtime fact, best first: the blueprint named
            # its producer; a handoff in this run moved control (and the SDK
            # continues the run *as the callee*, so the callee produced this
            # text); the seat that ran the turn produced it otherwise.
            # Three rungs, each a runtime fact, best first: the blueprint named
            # its producer; a handoff in this run moved control (and the SDK
            # continues the run *as the callee*, so the callee produced this text);
            # the seat that ran the turn produced it otherwise. The middle rung is
            # why ``KindBase.run`` discarding ``RunResult.last_agent`` costs
            # nothing here.
            producer = (
                meta_producer(chunk_meta)
                or normalize_id(handoff_producer)
                or normalize_id(blueprint_id)
            )
            from swarm.core.transcript_roles import cli_provenance

            provenance = cli_provenance((chunk_meta or {}).get("cli_provenance"))
            from swarm.core.decision_attention import pending_decision

            decision = pending_decision(full_message) if (
                focused is None and (getattr(blueprint_instance, "kind", None) == "api" or blueprint_id == "support")
            ) else None
            role_extra={}
            if role_turn:
                role_extra={"role_pipeline_turn_id":role_turn.turn.turn_id,
                            "role_pipeline_main_producer":producer}
                producer=role_turn.last_output_agent or producer
            recorded = R._record_turn(
                self,
                "assistant",
                full_message,
                cli_provenance=provenance or None,
                dispatch_failed=(chunk_meta or {}).get("dispatch_failed") is True,
                ts=R._message_ts(),
                _track_decision=bool(decision),
                produced_by=producer,
                speaker_agent_id=presenter,
                **role_extra,
                **fatal_config_error_extra(full_message, chunk_meta if isinstance(chunk_meta, dict) else None),
            )
            await self._emit_pr_opened_from_text(full_message)

            final_message_html = R.render_to_string(
                "websocket_partials/final_system_message.html",
                {
                    "contents_div_id": contents_div_id,
                    "message": full_message,
                    "link": recorded.get("reply_link"),
                    # The same ``producer`` the row above was written with, so
                    # the live frame and the rehydrated row cannot disagree.
                    # Empty renders no attribute at all.
                    "produced_by": producer,
                    "speaker_agent_id": presenter,
                    "cli_provider": provenance.get("provider"),
                },
            )
            if focused is None:
                await self.send(text_data=final_message_html)
            saved = await self._persist_completed_turn()
            if role_turn and saved is True:
                from channels.db import database_sync_to_async
                from swarm.core.role_pipeline import attach_reply_link
                linked=await database_sync_to_async(attach_reply_link)(role_turn.turn.pk,self.user.pk,cid,
                    role_turn.agent,(recorded.get("reply_link") or {}).get("id",""),role_extra.get("role_pipeline_main_producer",""))
                if not linked:
                    R.logger.warning("Role pipeline assistant linkage unavailable for saved turn.")
            if focused is not None:
                # The final frame tells the focused pane to reload durable rows.
                if saved is True:
                    await self.send(text_data=final_message_html)
                else:
                    await self.send_error_message(contents_div_id, "Could not confirm the saved response. Reopen the conversation.")
            if decision and saved is True:
                await self.send(text_data='{"type":"decision_attention_changed"}')
            if focused is not None:
                await _release_parent_wake(deliver=False)
                return
            if saved and durable_scope is not None:
                from swarm.core.durable_turn_memory import ingest_completed_turn

                await ingest_completed_turn(durable_scope, cid, memory_user_turn, recorded)
            await self._emit_suggestions_if_enabled(
                blueprint_id, blueprint=blueprint_instance, reply_id=contents_div_id, params=params
            )
            await self._emit_advisor_followup(blueprint_id, full_message, params=params)
            # wired skeptic audits the reply and can auto-prompt bounded rework.
            user_prompt = ""
            for row in reversed(self.messages or []):
                if row.get("role") == "user":
                    user_prompt = str(row.get("content") or "")
                    break
            await self._run_skeptic_rework_loop(blueprint_id, user_prompt, full_message, params=params)
            await _release_parent_wake(deliver=focused is None)

    async def _deliver_subagent_wake_followup(
        self, blueprint_id, blueprint_instance, results, params=None
    ):
        """Wake an idle parent when spawned children complete without wait_subagents."""
        import uuid as _uuid

        from swarm.core.model_text import sanitize_model_text
        from swarm.core.spawn_subagents import format_subagent_wake_message
        from swarm.views.chat_views import _chunk_is_final, _extract_message_from_chunk

        wake_prompt = format_subagent_wake_message(results)
        follow_text = ""
        try:
            wake_messages = [
                *list(getattr(self, "messages", None) or []),
                {"role": "user", "content": wake_prompt},
            ]
            run_kwargs = (
                {"stream": (params or {}).get("stream", True) is True}
                if getattr(blueprint_instance, "kind", None) == "api"
                else {}
            )
            last_msg = None
            async for chunk in blueprint_instance.run(wake_messages, **run_kwargs):
                msg = _extract_message_from_chunk(chunk)
                if msg is None:
                    continue
                last_msg = msg
                if _chunk_is_final(chunk):
                    break
            raw = last_msg.get("content") if isinstance(last_msg, dict) else None
            if isinstance(raw, str):
                follow_text = sanitize_model_text(raw).strip()
        except Exception:
            R.logger.debug("subagent wake continuation failed", exc_info=True)
        if not follow_text:
            return
        followup_div_id = f"message-response-{_uuid.uuid4().hex}"
        presenter = current_presenter(blueprint_id)
        producer = normalize_id(blueprint_id)
        start_html = R.render_to_string(
            "websocket_partials/system_message.html",
            {"contents_div_id": followup_div_id},
        )
        await self.send(text_data=start_html)
        await self.send(text_data=R._oob_append_html(followup_div_id, follow_text))
        R._record_turn(
            self,
            "assistant",
            follow_text,
            ts=R._message_ts(),
            produced_by=producer,
            speaker_agent_id=presenter,
        )
        final_html = R.render_to_string(
            "websocket_partials/final_system_message.html",
            {
                "contents_div_id": followup_div_id,
                "message": follow_text,
                "produced_by": producer,
                "speaker_agent_id": presenter,
            },
        )
        await self.send(text_data=final_html)
        await self._persist_completed_turn()

"""slice 2 — conversation persistence methods, moved verbatim.

fetch/save/delete/apply_message_edit: transcript storage + edit replay.
``apply_message_reaction`` only refuses frames: reactions are written by the
agent tool, never by the operator.
``@database_sync_to_async`` stays a direct import (no test patches it; an R-routed decorator would touch the deferred import at class-body time — a deadlock if the mixin is imported first).
"""
from __future__ import annotations

from channels.db import database_sync_to_async


import importlib


class _ConsumersRef:
    """Late-bound swarm.consumers handle (import deferred)."""

    def __getattr__(self, name):
        return getattr(importlib.import_module("swarm.consumers"), name)


R = _ConsumersRef()


def _publish_saved_conversation(consumer, chat, conversation_id, agent_id, turns, events, cache_key):
    from swarm.core.agent_sessions import touch_session

    if any(turn.get("native_prefix") for turn in turns):
        # Match the repository's clear fence in the socket and reconnect cache.
        chat.refresh_from_db(fields=["context_meta"])
        if (chat.context_meta or {}).get("native_history_cleared"):
            turns = [turn for turn in turns if not turn.get("native_prefix")]
            consumer.messages = list(turns)
    try:
        touch_session(chat, turns, agent_id=str(agent_id or ""))
    except Exception:
        R.logger.exception("Failed to touch Django session %s", conversation_id)
    from swarm.core.chat_db import load_db_thread

    # repro C: this socket's ``consumer.messages`` is the snapshot it
    # hydrated with. Anything another writer appended in the meantime is
    # not in it, so publishing that list *alone* truncated the thread
    # for every later reconnect. The database is canonical — re-read it
    # and add the rows this snapshot predates.
    #
    # Additive, not a replacement: the socket's own turn dicts carry the
    # metadata it was given (a client ``ts``, a title), and a
    # ``load_db_thread`` projection re-derives those from the row.
    # Concatenation keeps both, and can only ever make the cache
    # longer, which is the safe direction for a cache.
    canonical = load_db_thread(consumer.user, conversation_id)
    # A disconnect following a save-only edit must not start inference.
    from swarm.core.agent_sessions import schedule_session_retitle

    turn = getattr(consumer, "_current_turn", lambda: None)()
    saved_turns = canonical[0] if canonical else turns
    if not getattr(turn, "focused_reply", False) and (turn is not None or not any(row.get("edited") for row in saved_turns)):
        schedule_session_retitle(chat, messages=turns)
    cached_turns = list(turns)
    if canonical:
        for row in list(canonical[0])[len(cached_turns) :]:
            cached_turns.append(row)
    R.IN_MEMORY_CONVERSATIONS[cache_key] = cached_turns
    R.IN_MEMORY_UI_EVENTS[cache_key] = list(events)


class ConversationsMixin:
    """Mixin host for the moved conversations methods (MRO-merged into DjangoChatConsumer)."""

    async def apply_message_edit(self, edit):
            """Replace one transcript turn and persist it (REQ-49)."""
            from swarm.core.agent_kind import can_edit_agent_messages

            agent = getattr(self, "active_agent", None) or getattr(self, "default_blueprint", None)
            if not can_edit_agent_messages(agent):
                R.logger.info("Ignoring message edit on non-API agent %s", agent)
                return
            if not isinstance(edit, dict):
                R.logger.warning("Ignoring malformed chat edit frame: %.200r", edit)
                return
            index = edit.get("index")
            content = edit.get("content")
            if type(index) is not int or not isinstance(content, str):
                R.logger.warning("Ignoring malformed chat edit frame: %.200r", edit)
                return
            if index < 0 or index >= len(self.messages):
                R.logger.warning(
                    "Ignoring chat edit index %s (transcript length %s)",
                    index,
                    len(self.messages),
                )
                return
            conversation_id = getattr(self, "conversation_id", None)
            if conversation_id:
                from swarm.core.message_edits import edit_saved_message, publish_edit

                source = self.messages[index]
                try:
                    await database_sync_to_async(edit_saved_message)(
                        self.user, conversation_id, agent, source, index, content,
                    )
                    self.messages, self.ui_events = await database_sync_to_async(publish_edit)(
                        self.user, conversation_id, agent,
                    )
                except (LookupError, ValueError):
                    R.logger.info("Ignoring edit of an unavailable or changed chat message")

    async def apply_message_reaction(self, reaction):
            """Toggle one user emoji reaction on a transcript turn.

            Mux turns run off the socket read loop, so this waits for every
            in-flight turn lock before it mutates or saves the transcript.
            """
            from swarm.core.message_reactions import (
                normalize_emoji,
                reactions_enabled,
            )

            if not reactions_enabled():
                R.logger.info(
                    "Chat reactions disabled by configuration; ignoring reaction frame: %.200r",
                    reaction,
                )
                return

            if not isinstance(reaction, dict):
                R.logger.warning("Ignoring malformed chat reaction frame: %.200r", reaction)
                return

            index = reaction.get("index")
            emoji = normalize_emoji(reaction.get("emoji"))
            if type(index) is not int or emoji is None:
                R.logger.warning("Ignoring malformed chat reaction frame: %.200r", reaction)
                return

            while True:
                ids = self._transcript_lock_ids()
                acquired = []
                try:
                    for agent_id in ids:
                        lock = self._agent_lock(agent_id)
                        await lock.acquire()
                        acquired.append(lock)
                    if self._transcript_lock_ids() != ids:
                        continue
                    await self._apply_message_reaction_body(reaction)
                    return
                finally:
                    for lock in reversed(acquired):
                        lock.release()

    async def _apply_message_reaction_body(self, reaction):
            import json as _json

            from swarm.core.message_reactions import (
                ACTOR_USER,
                normalize_emoji,
                reaction_event,
                toggle_reaction,
            )

            index = reaction.get("index")
            emoji = normalize_emoji(reaction.get("emoji"))
            if type(index) is not int or emoji is None:
                return
            if index < 0 or index >= len(self.messages):
                R.logger.warning(
                    "Ignoring chat reaction index %s (transcript length %s)",
                    index,
                    len(self.messages),
                )
                return
            current = dict(self.messages[index])
            if current.get("role") != "assistant":
                return
            allowed = None
            user = getattr(self, "user", None)
            if user:
                from swarm.core.user_preferences import get_user_reaction_emojis
                allowed = await database_sync_to_async(get_user_reaction_emojis)(user)
            rows = toggle_reaction(current, emoji, ACTOR_USER, allowed_emojis=allowed)
            if rows is None:
                return
            self.messages[index] = current
            conversation_id = getattr(self, "conversation_id", None)
            if conversation_id:
                await self.save_conversation(conversation_id, self.messages)
            event = reaction_event(
                index=index,
                emoji=emoji,
                actor=ACTOR_USER,
                reactions=rows or [],
                agent_id=str(
                    getattr(self, "active_agent", None)
                    or getattr(self, "default_blueprint", None)
                    or ""
                ),
            )
            try:
                await self.send(text_data=_json.dumps(event))
            except Exception:
                R.logger.debug("Failed to emit reaction event", exc_info=True)



    @database_sync_to_async
    def fetch_conversation(self, conversation_id):
            """Fetch transcript: cache, then Django, then one-way JSON migrate.

            Load order matches ``GET /chat/thread/`` (``swarm.core.thread_load``):

            0. On-mode mint (REQ-171C-4) — refuse reuse before any row load.
            1. In-memory cache keyed by ``(user_id, conversation_id)``.
            2. Django rows (source of truth) — keeps ``ts`` / ``edited``.
            3. JSON disk when Django is empty (one-way migrate onto Django).

            Always returns a COPY: two tabs sharing a conversation must not mutate
            each other's in-flight transcript list (interleaved appends previously
            corrupted both and double-persisted merged turns on disconnect).
            """
            from swarm.core import chat_store
            from swarm.core.session_policy import resolve_on_mode_conversation
            from swarm.core.thread_load import load_thread

            agent_id = getattr(self, "default_blueprint", None) or getattr(
                self, "active_agent", None
            )
            from swarm.core.native_session_history import socket_seat

            agent_id = socket_seat(conversation_id, agent_id)
            # REQ-171C-4 / C-H7: mint or refuse reuse before loading the old Django row.
            if agent_id:
                minted = resolve_on_mode_conversation(self.user, agent_id, conversation_id, persist=False)
                if minted is not None:
                    self.conversation_id = minted.conversation_id
                    conversation_id = minted.conversation_id
                    cache_key = R._conversation_cache_key(self.user, conversation_id)
                    R.IN_MEMORY_CONVERSATIONS[cache_key] = []
                    R.IN_MEMORY_UI_EVENTS[cache_key] = []
                    self.ui_events = []
                    return []

            cache_key = R._conversation_cache_key(self.user, conversation_id)
            if agent_id == "remote_harness" or str(conversation_id).startswith("remote-"):
                from swarm.core.native_session_history import clear_revision

                # A different worker may have cleared this conversation. An
                # in-process snapshot alone cannot prove the generation.
                self._remote_snapshot = (conversation_id, clear_revision(self.user, conversation_id))
            elif cache_key in R.IN_MEMORY_CONVERSATIONS:
                self.ui_events = list(R.IN_MEMORY_UI_EVENTS.get(cache_key, []))
                return list(R.IN_MEMORY_CONVERSATIONS[cache_key])

            on_mode = False
            default_cid = ""
            try:
                from swarm.core.agent_settings import is_new_chat_per_task

                if agent_id:
                    default_cid = chat_store.conversation_id_for(self.user, agent_id)
                    on_mode = bool(is_new_chat_per_task(agent_id))
            except Exception:
                R.logger.debug("new-chat-per-task check failed; using reuse fallback", exc_info=True)

            session_id = ""
            if conversation_id and (conversation_id != default_cid or on_mode):
                session_id = conversation_id

            loaded = load_thread(
                self.user,
                agent_id or "",
                requested_cid=conversation_id,
                session_id=session_id,
                default_cid=default_cid,
                fresh_task=on_mode,
            )
            if loaded.turns or loaded.events:
                R.IN_MEMORY_CONVERSATIONS[cache_key] = list(loaded.turns)
                R.IN_MEMORY_UI_EVENTS[cache_key] = list(loaded.events)
                self.ui_events = list(loaded.events)
                return list(loaded.turns)
            self.ui_events = []
            return []


    @database_sync_to_async
    def save_conversation(self, conversation_id, new_messages):
            """Insert new tail rows and update edited turns in place.

            A composer send adds exactly one ``ChatMessage``. Disconnect
            persists the same transcript again without inserting duplicates.

            Lookup is by conversation_id PK only (avoids IntegrityError when the
            row exists for another student); ownership is then validated.

            A trashed thread loads as empty. Disconnect must not write that
            empty memory back over the canonical rows.
            """
            from swarm.core.chat_db import conversation_is_trashed

            if conversation_is_trashed(self.user, conversation_id):
                return False

            from swarm.core.transcript_roles import split_store

            cache_key = R._conversation_cache_key(self.user, conversation_id)
            from swarm.core.agent_sessions import get_or_create_session

            agent_id = getattr(self, "active_agent", None) or getattr(self, "default_blueprint", None)
            from swarm.core.native_session_history import socket_seat

            agent_id = socket_seat(conversation_id, agent_id)
            events = list(getattr(self, "ui_events", None) or [])
            turns, events = split_store(new_messages, events, stamp_seq=False)
            self.messages = list(turns)
            self.ui_events = list(events)
            turn = getattr(self, "_current_turn", lambda: None)()
            focused_reply = getattr(turn, "focused_reply", False)
            protected_composer = getattr(turn, "protected_composer", False)
            decision_answer = getattr(turn, "decision_answer", False)
            try:
                if protected_composer and not focused_reply:
                    from swarm.core.agent_sessions import is_webhook_conversation
                    from swarm.models import ChatConversation

                    if is_webhook_conversation(conversation_id):
                        return False
                    chat, _ = ChatConversation.objects.get_or_create(
                        pk=conversation_id,
                        defaults={"student": self.user, "agent_id": agent_id},
                    )
                    if chat.student_id != self.user.pk or chat.agent_id != agent_id:
                        return False
                elif focused_reply or decision_answer:
                    from swarm.core.chat_db import _resolve_thread_conversation

                    chat = _resolve_thread_conversation(
                        self.user, conversation_id, strict=True, agent_id=agent_id, require_owner=True,
                    )
                    if chat is None or chat.agent_id != agent_id:
                        return False
                else:
                    chat = get_or_create_session(
                        self.user,
                        conversation_id,
                        agent_id=str(agent_id or ""),
                    )
            except PermissionError:
                R.logger.warning(
                    "Refusing to save conversation %s: owned by another user (requested by %s)",
                    conversation_id,
                    self.user,
                )
                return False

            from swarm.core.chat_repository import sync_transcript
            from swarm.core.native_session_history import NativeHistoryUnavailable

            snapshot = getattr(self, "_remote_snapshot", None)
            expected = None
            if agent_id == "remote_harness":
                expected = snapshot[1] if snapshot and snapshot[0] == conversation_id else False
            try:
                sync_transcript(
                    self.user,
                    conversation_id,
                    turns,
                    agent_id=str(agent_id or ""),
                    ui_events=events,
                    expected_clear=expected,
                    **({"require_existing": True} if focused_reply or protected_composer or decision_answer else {}),
                )
            except (NativeHistoryUnavailable, PermissionError):
                return False

            # Post-commit cache and title work cannot turn a committed send
            # into a refusal. Retrying it would duplicate the user's turn.
            from swarm.core.reply_threads import mark_saved

            for item in turns:
                mark_saved(item)
            try:
                _publish_saved_conversation(self, chat, conversation_id, agent_id, turns, events, cache_key)
            except Exception:
                R.logger.exception("Post-commit chat refresh failed for %s", conversation_id)
            return True


    @database_sync_to_async
    def delete_conversation(self, conversation_id):
            """
            Delete the conversation from DB if empty.
            """
            cache_key = R._conversation_cache_key(self.user, conversation_id)
            from django.db import transaction

            try:
                with transaction.atomic():
                    chat = R.ChatConversation.objects.select_for_update().get(
                        conversation_id=conversation_id, student=self.user
                    )
                    seat = getattr(self, "active_agent", None) or getattr(self, "default_blueprint", None)
                    from swarm.core.native_session_history import socket_seat

                    seat = socket_seat(conversation_id, seat)
                    if "remote_harness" in (seat, chat.agent_id) and chat.agent_id != seat:
                        return
                    # A retired row or a deliberately empty transcript carries
                    # state even when every message has been removed.
                    if chat.trashed_at or chat.purged_at or (chat.context_meta or {}).get("native_history_cleared"):
                        return
                    if not chat.messages.exists():
                        from swarm.core.omp_picker import retain_empty_conversation

                        from swarm.core.pi_picker import retain_empty_binding

                        if retain_empty_conversation(self.user, chat) or retain_empty_binding(self.user, chat):
                            return
                        chat.delete()
                        R.IN_MEMORY_CONVERSATIONS.pop(cache_key, None)
                        R.IN_MEMORY_UI_EVENTS.pop(cache_key, None)
            except R.ChatConversation.DoesNotExist:
                R.logger.warning(f"Attempted to delete non-existent conversation: {conversation_id} for user: {self.user}")

"""Owner-only OpenRig remote adapter and native queue API dispatcher.

The standard chat/health UI is deliberately disabled until it can represent
native task receipts, not acknowledgements as assistant speech.
"""

from __future__ import annotations

import asyncio
import math

from channels.db import database_sync_to_async

from swarm.core.remotes import HealthResult, OperateResult
from swarm.remotes.base import RemoteAdapter
from swarm.remotes.openrig_native import (
    OpenRigError,
    _operate_session,
    connection_for,
    native_session,
    offered_tools,
)
from swarm.remotes.openrig_receipts import (
    admit_request,
    claim_native_create,
    list_saved_requests,
    persist_receipt,
)
from swarm.remotes.registry import register_remote_adapter


def operate_owner(spec, config, user, op, body):
    from swarm.core.chat_store import user_key_for

    try:
        connection = connection_for(
            spec, config, user_key_for(user), require_token=op != "openrig-requests"
        )
        if op == "openrig-requests":
            return OperateResult(
                spec.id,
                op,
                True,
                "Saved owned OpenRig receipts.",
                data=list_saved_requests(connection, spec, user),
            )
        workspace_ops = {"openrig-inbox", "openrig-questions", "openrig-answer"}
        if (
            op
            not in {"openrig-team", "openrig-submit", "openrig-result"} | workspace_ops
        ):
            raise OpenRigError(
                "openrig_capability", "This OpenRig operation is not supported."
            )
        timeout = body.get("timeout", 15)
        if (
            isinstance(timeout, bool)
            or not isinstance(timeout, (int, float))
            or not math.isfinite(timeout)
            or not 0 < timeout <= 60
        ):
            raise OpenRigError(
                "openrig_timeout", "Use a finite timeout between 0 and 60 seconds."
            )
        marker, ref, allow_create = (
            (None, "", False)
            if op == "openrig-team" or op in workspace_ops
            else admit_request(connection, spec, user, op, body)
        )

        # The sync ASGI view already occupies Django's thread-sensitive
        # executor. Use a separate DB read here; re-entering it deadlocks.
        def still_authorized():
            from django.contrib.auth import get_user_model

            from swarm.core import remotes
            from swarm.remotes.openrig_setup import owns_connection

            current_user = get_user_model().objects.filter(pk=user.pk).first()
            current_config = remotes.load_raw_config()[0]
            current_spec = remotes.load_remote(spec.id, current_config)
            return (
                owns_connection(current_spec, current_config, current_user)
                and connection_for(
                    current_spec, current_config, user_key_for(current_user)
                )
                == connection
            )

        recheck_authority = database_sync_to_async(
            still_authorized, thread_sensitive=False
        )

        async def bounded():
            # Catch protocol errors inside the SDK context, whose task-group
            # closure can otherwise wrap them in an ExceptionGroup.
            failure = None
            async with asyncio.timeout(timeout):
                async with native_session(connection, timeout) as session:
                    try:
                        if op in workspace_ops:
                            from swarm.remotes.openrig_workspace import (
                                answer_native_question,
                                native_capabilities,
                                read_native_inbox,
                                read_native_questions,
                            )

                            caps = native_capabilities(
                                connection, await offered_tools(session)
                            )
                            if op == "openrig-inbox" and caps["can_native_inbox"]:
                                return await read_native_inbox(session, connection)
                            if op == "openrig-questions" and caps["can_read_questions"]:
                                return await read_native_questions(
                                    session,
                                    connection,
                                    can_answer=caps["can_answer_questions"],
                                )
                            if op == "openrig-answer" and caps["can_answer_questions"]:
                                return await answer_native_question(
                                    session, connection, body, recheck_authority
                                )
                            raise OpenRigError(
                                "openrig_capability",
                                "This scoped native capability is not enabled.",
                            )
                        return await _operate_session(
                            session,
                            connection,
                            op,
                            body.get("target", ""),
                            body.get("prompt", ""),
                            ref,
                            allow_create,
                            lambda: claim_native_create(marker, user, spec, connection),
                        )
                    except OpenRigError as exc:
                        failure = exc
            if failure:
                raise failure

        data = asyncio.run(bounded())
        if marker is not None:
            persist_receipt(marker, user, data)
        return OperateResult(
            spec.id,
            op,
            True,
            "Native OpenRig receipt."
            if op != "openrig-team"
            else "Scoped OpenRig team.",
            data=data,
        )
    except OpenRigError as exc:
        return OperateResult(spec.id, op, False, str(exc), gap=exc.code)
    except Exception:
        # Transport failures can occur after submission. Preserve uncertainty.
        return OperateResult(
            spec.id,
            op,
            False,
            "OpenRig operation unconfirmed; check the same request ID."
            if op == "openrig-submit"
            else "OpenRig answer unconfirmed; refresh the question before any new answer."
            if op == "openrig-answer"
            else "OpenRig connection could not be read.",
            gap="openrig_unknown",
        )


@register_remote_adapter("openrig")
class OpenRigAdapter(RemoteAdapter):
    def list(self, timeout, query=""):
        del timeout, query
        return OperateResult(
            self.spec.id, "list", False, "Use the owner-scoped OpenRig team operation."
        )

    def send(self, prompt, timeout, *, target="", session_id=None):
        del prompt, timeout, target, session_id
        return OperateResult(
            self.spec.id,
            "send",
            False,
            "OpenRig accepts native queue requests, not generic chat.",
        )

    def health(self, timeout, config=None):
        del timeout, config
        return HealthResult(
            self.spec.id,
            False,
            "UNKNOWN",
            "OpenRig is only probed through owner-scoped team discovery.",
        )

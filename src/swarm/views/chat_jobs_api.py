"""Authenticated start and reattachment for server-owned chat jobs."""
from uuid import UUID

from rest_framework.exceptions import NotFound, PermissionDenied, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.core.chat_jobs import (
    cancel_job,
    expire_jobs,
    owned_conversation,
    payload,
    start_job,
)
from swarm.models import ChatJob
from swarm.views.composer_receipts import draft_owner


class ChatJobsView(APIView):
    permission_classes = [IsAuthenticated]

    @staticmethod
    def _check_draft_owner(request):
        expected = request.headers.get("X-Chat-Draft-Owner")
        if expected is not None and expected != draft_owner(request.user):
            raise PermissionDenied("The draft account changed.")

    def get(self, request):
        self._check_draft_owner(request)
        cid = request.query_params.get("conversation_id")
        if not cid:
            raise ValidationError("conversation_id is required.")
        owned_conversation(request.user, cid)
        query = ChatJob.objects.filter(owner=request.user, conversation_id=cid)
        request_id = request.query_params.get("request_id")
        if request_id:
            try:
                query = query.filter(request_id=UUID(request_id))
            except ValueError as exc:
                raise ValidationError("request_id must be a UUID.") from exc
        expire_jobs(query)
        return Response({"jobs": [payload(job) for job in query.select_related("conversation").order_by("-created_at")[:50]]})

    def post(self, request):
        self._check_draft_owner(request)
        data = request.data
        create_from_draft = isinstance(data, dict) and data.get("create_from_draft") is True
        if create_from_draft and request.headers.get("X-Chat-Draft-Owner") != draft_owner(request.user):
            raise PermissionDenied("Sign in to verify the account that owns this draft.")
        return Response(payload(start_job(request.user, data, create_from_draft=create_from_draft)), status=202)


class NativeChatJobsView(APIView):
    """Submit one exact native continuation through the existing job owner."""

    permission_classes = [IsAuthenticated]

    def post(self, request):
        from swarm.core.chat_store import normalize_agent_id
        from swarm.core.llm_task_routing import load_swarm_config
        from swarm.core.native_task import NATIVE_TASK_PARAM, NativeTaskTarget, exact_provider, resolve_native_task

        body = request.data
        if not isinstance(body, dict):
            raise ValidationError("A task object is required.")
        if body.keys() - {
            "agent_id", "provider", "native_session_id", "input", "request_id", "cwd",
            "expected_conversation_id", "expected_binding_tag",
        }:
            raise ValidationError("Unexpected native task fields.")
        agent = body.get("agent_id")
        if not isinstance(agent, str) or not agent or normalize_agent_id(agent) != agent:
            raise ValidationError("An exact CLI seat id is required.")
        configured = (load_swarm_config() or {}).get("cli_agents") or {}
        provider = exact_provider(agent, configured, body)
        session_id = body.get("native_session_id")
        try:
            request_id = UUID(str(body.get("request_id", "")))
        except ValueError as exc:
            raise ValidationError("request_id must be a UUID.") from exc
        # Retry using the original workspace even after the provider closes.
        # start_job verifies the full fingerprint before returning a receipt
        # and revalidates new dispatches under the conversation lock.
        prior = ChatJob.objects.filter(owner=request.user, request_id=request_id).first()
        binding = (prior.params or {}).get(NATIVE_TASK_PARAM) if prior else None
        if binding:
            target = NativeTaskTarget(prior.conversation_id, session_id, binding["workspace"])
        else:
            target = resolve_native_task(request.user, agent, provider, session_id)
        # An interactive picker has seen both IDs. If the process has since
        # rebound, refuse before the job owner can accept a different thread.
        expected = body.get("expected_conversation_id")
        if "expected_conversation_id" in body and (
            provider not in {"omp", "pi"} or not isinstance(expected, str) or not expected.strip()
            or expected != target.conversation_id
        ):
            raise NotFound("The selected conversation is no longer available.")
        if "expected_binding_tag" in body or (provider == "pi" and expected):
            from swarm.core.pi_picker import binding_tag, require_file

            if provider != "pi" or not expected or body.get("expected_binding_tag") != binding_tag(target):
                raise NotFound("The selected Pi session or workspace has changed.")
            if not binding:
                require_file(target, configured)
        params = {"cli": provider}
        if "cwd" in body:
            if not isinstance(body["cwd"], str) or not body["cwd"].strip():
                raise ValidationError("cwd must be a non-empty path.")
            params["cwd"] = body["cwd"]
        job = start_job(request.user, {
            "agent_id": agent,
            "conversation_id": target.conversation_id,
            "model": "cli_agent",
            "input": body.get("input"),
            "request_id": body.get("request_id"),
            "params": params,
        }, native_target=target)
        return Response(payload(job), status=202)


class ChatJobDetailView(APIView):
    permission_classes = [IsAuthenticated]

    def job(self, request, job_id):
        query = ChatJob.objects.filter(owner=request.user, pk=job_id)
        expire_jobs(query)
        job = query.select_related("conversation").first()
        if job is None:
            raise NotFound("Job not found.")
        owned_conversation(request.user, job.conversation_id)
        return job

    def get(self, request, job_id):
        return Response(payload(self.job(request, job_id)))


class ChatJobCancelView(ChatJobDetailView):
    def post(self, request, job_id):
        return Response(payload(cancel_job(self.job(request, job_id))))

"""One exact native continuation through the same durable API as oswarm task."""

from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID, uuid4

from swarm.cli.chat_jobs import ACTIVE_STATUSES, SUCCESS_STATUS
from swarm.tui import client


@dataclass(frozen=True)
class Binding:
    native_id: str
    conversation_id: str
    provider: str = "omp"
    tag: str = ""


def available(agent: str, base_url: str, provider: str = "omp") -> list[Binding]:
    if provider == "omp":
        rows = client.list_live_omp_sessions(agent, base_url=base_url)
    else:
        rows = client.list_bound_sessions(agent, provider, base_url=base_url)
    bindings = []
    native_ids: set[str] = set()
    conversations: set[str] = set()
    for row in rows:
        sid, cid = row.get("id"), row.get("conversation_id")
        if (
            not all(isinstance(v, str) and v and v.isprintable() and v.strip() == v for v in (sid, cid))
            or sid in native_ids or cid in conversations
        ):
            raise client.SwarmApiError("The session list is ambiguous or incomplete.")
        native_ids.add(sid)
        conversations.add(cid)
        bindings.append(Binding(sid, cid, provider, row["binding_tag"] if provider == "pi" else ""))
    return bindings


def transcript(agent: str, base_url: str, binding: Binding) -> list[client.ThreadMessage]:
    if binding.provider == "pi" and binding not in available(agent, base_url, "pi"):
        raise client.SwarmApiError("The selected Pi session is busy or unavailable.")
    thread = client.fetch_thread(
        agent=agent, conversation_id=binding.conversation_id, base_url=base_url,
    )
    if thread.session_missing or thread.agent_id != agent or thread.conversation_id != binding.conversation_id:
        raise client.SwarmApiError("Could not reopen this exact session.")
    return thread.messages


@dataclass
class Turn:
    """An uncertain submission must not be replayed by refreshing the UI."""

    agent: str
    base_url: str
    binding: Binding
    request_id: str = ""
    job_id: str = ""
    status: str = ""
    reply: str = ""
    failure: str = ""

    def _accept(self, receipt: dict) -> None:
        job_id = str(receipt.get("id") or receipt.get("job_id") or "")
        try:
            UUID(job_id)
        except ValueError:
            raise client.SwarmApiError("Missing or invalid job ID.") from None
        if (
            (self.job_id and job_id != self.job_id)
            or receipt.get("request_id") != self.request_id
            or receipt.get("agent_id") != self.agent
            or receipt.get("native_provider") != self.binding.provider
            or receipt.get("kind") != "cli"
            or receipt.get("conversation_id") != self.binding.conversation_id
        ):
            raise client.SwarmApiError("The receipt does not match this native session.")
        self.job_id = job_id
        self.status = str(receipt.get("status") or "")
        if self.status == SUCCESS_STATUS:
            answer = receipt.get("output_text")
            if not isinstance(answer, str) or not answer.strip():
                raise client.SwarmApiError("No completed reply was returned.")
            self.reply = answer
        elif self.status in {"failed", "cancelled", "interrupted"}:
            self.failure = " ".join(str(receipt.get("error") or "").split())[:320] or self.status
        elif self.status not in ACTIVE_STATUSES:
            raise client.SwarmApiError("The job status is unknown.")

    def submit(self, text: str) -> None:
        if self.request_id:
            raise client.SwarmApiError("Submission already attempted. Check its receipt.")
        self.request_id = str(uuid4())
        self._accept(client.create_native_chat_job({
            "agent_id": self.agent,
            "provider": self.binding.provider,
            **({"expected_binding_tag": self.binding.tag} if self.binding.provider == "pi" else {}),
            "native_session_id": self.binding.native_id,
            "expected_conversation_id": self.binding.conversation_id,
            "request_id": self.request_id,
            "input": text,
        }, base_url=self.base_url))

    def check(self) -> None:
        if not self.job_id:
            raise client.SwarmApiError("No confirmed job ID. Verify the history before retrying.")
        self._accept(client.fetch_chat_job(self.job_id, base_url=self.base_url))

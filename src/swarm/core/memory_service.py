"""Zep-backed global and project memory service for API agents (REQ-2592).

Enforces:
1. Global memory — shared across API seats for the operator.
2. Per-project memory — scoped to workspace/section folder.
3. Provider constraint — only for agents using the api provider (KindBase.api).
4. Safe failover — operates locally in Django DB when getzep is unconfigured or unreachable.
"""
from __future__ import annotations

import hashlib
import logging
from pathlib import Path
from typing import Any

import httpx
from django.conf import settings

from swarm.core.agent_kind import classify_agent_kind
from swarm.core.user_preferences import (
    django_user_principal,
    strict_section_folder_for_agent,
)

logger = logging.getLogger(__name__)


def account_memory_principal(account_id: Any) -> str:
    """Use the immutable Django account ID, never reassignable username text."""
    return f"account:{account_id}"


class ZepMemoryClient:
    """Lightweight HTTP client wrapper for Zep REST API."""

    def __init__(self, api_url: str | None = None, api_key: str | None = None, timeout: float = 5.0):
        url = api_url if api_url is not None else getattr(settings, "GETZEP_API_URL", "")
        key = api_key if api_key is not None else getattr(settings, "GETZEP_API_KEY", "")
        self.api_url = (url or "").strip().rstrip("/")
        self.api_key = (key or "").strip()
        self.timeout = timeout

    @property
    def is_configured(self) -> bool:
        return bool(self.api_url)

    def _headers(self) -> dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        if self.api_key:
            headers["Authorization"] = f"Api-Key {self.api_key}"
        return headers

    def add_memory(self, session_id: str, content: str, metadata: dict[str, Any] | None = None) -> dict[str, Any] | None:
        if not self.is_configured:
            return None
        payload = {
            "messages": [
                {
                    "role": "user",
                    "content": content,
                    "metadata": metadata or {},
                }
            ]
        }
        url = f"{self.api_url}/api/v1/sessions/{session_id}/memory"
        try:
            with httpx.Client(timeout=self.timeout) as client:
                res = client.post(url, json=payload, headers=self._headers())
                if res.status_code in (200, 201, 202):
                    return res.json()
                logger.warning("Zep add_memory returned status %s: %s", res.status_code, res.text)
        except Exception as exc:
            logger.warning("Failed to contact Zep service at %s: %s", self.api_url, exc)
        return None

    def search_memory(self, session_id: str, query: str, limit: int = 10) -> list[dict[str, Any]]:
        if not self.is_configured or not query.strip():
            return []
        url = f"{self.api_url}/api/v1/sessions/{session_id}/search"
        payload = {"text": query.strip(), "limit": limit}
        try:
            with httpx.Client(timeout=self.timeout) as client:
                res = client.post(url, json=payload, headers=self._headers())
                if res.status_code == 200:
                    data = res.json()
                    return data.get("results") or []
                logger.warning("Zep search_memory returned status %s: %s", res.status_code, res.text)
        except Exception as exc:
            logger.warning("Failed to search Zep service at %s: %s", self.api_url, exc)
        return []

    def delete_memory(self, session_id: str) -> bool:
        if not self.is_configured:
            return False
        url = f"{self.api_url}/api/v1/sessions/{session_id}/memory"
        try:
            with httpx.Client(timeout=self.timeout) as client:
                res = client.delete(url, headers=self._headers())
                return res.status_code in (200, 204)
        except Exception as exc:
            logger.warning("Failed to delete memory in Zep at %s: %s", self.api_url, exc)
        return False


class MemoryService:
    """Service layer orchestrating local DB persistence and remote getzep sync."""

    def __init__(self, zep_client: ZepMemoryClient | None = None):
        self.client = zep_client or ZepMemoryClient()

    @staticmethod
    def resolve_principal(user_or_principal: Any) -> str:
        if isinstance(user_or_principal, str) and user_or_principal.strip():
            return user_or_principal.strip()
        return django_user_principal(user_or_principal)

    @classmethod
    def derive_project_id(
        cls,
        agent_id: str | None,
        principal: str | None = None,
    ) -> str:
        """Derive a workspace key from the account's stored Section folder.

        Existing named project entries remain addressable by their original
        keys. A legacy basename does not establish a folder identity.
        """
        folder = strict_section_folder_for_agent(principal or "", agent_id)
        if not folder:
            return ""
        path = Path(folder.strip()).expanduser()
        if not path.is_absolute():
            raise ValueError("Memory workspace must be absolute.")
        canonical = path.resolve().as_posix()
        return "workspace:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    @classmethod
    def is_api_seat(cls, agent_id: str | None) -> bool:
        if not agent_id:
            return True
        kind = classify_agent_kind(agent_id)
        return kind in ("api", "blueprint")

    def ingest_turn(
        self,
        user_or_principal: Any,
        content: str,
        agent_id: str = "",
        project_id: str = "",
        is_api_seat: bool | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        """Ingest turn content into global and/or project memory for API seats only."""
        if not content or not str(content).strip():
            return None

        # Check provider constraint
        if is_api_seat is False:
            return None
        if is_api_seat is None and agent_id and not self.is_api_seat(agent_id):
            return None

        principal = self.resolve_principal(user_or_principal)
        clean_text = str(content).strip()
        meta = dict(metadata or {})
        if agent_id:
            meta["agent_id"] = agent_id

        from swarm.models.memory import GlobalMemory, ProjectMemory

        result: dict[str, Any] = {"principal": principal}
        proj = (project_id or "").strip()

        if proj:
            # Scoped project memory
            proj_row = ProjectMemory.objects.create(
                principal=principal,
                project_id=proj,
                agent_id=agent_id,
                content=clean_text,
                metadata=meta,
            )
            result["project_memory"] = {
                "id": str(proj_row.id),
                "project_id": proj_row.project_id,
                "content": proj_row.content,
                "created_at": proj_row.created_at.isoformat(),
            }
            if self.client.is_configured:
                session_id = f"{principal}__proj__{proj}"
                self.client.add_memory(session_id, clean_text, meta)
        else:
            # Global memory entry
            glob_row = GlobalMemory.objects.create(
                principal=principal,
                content=clean_text,
                metadata=meta,
            )
            result["global_memory"] = {
                "id": str(glob_row.id),
                "content": glob_row.content,
                "created_at": glob_row.created_at.isoformat(),
            }
            if self.client.is_configured:
                session_id = f"{principal}__global"
                self.client.add_memory(session_id, clean_text, meta)

        return result

    def retrieve_global(
        self,
        user_or_principal: Any,
        query: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        principal = self.resolve_principal(user_or_principal)
        from swarm.models.memory import GlobalMemory

        qs = GlobalMemory.objects.filter(principal=principal).order_by("-created_at")
        if query and query.strip():
            qs = qs.filter(content__icontains=query.strip())
        entries = qs[:limit]
        return [
            {
                "id": str(row.id),
                "principal": row.principal,
                "content": row.content,
                "metadata": row.metadata,
                "created_at": row.created_at.isoformat(),
            }
            for row in entries
        ]

    def retrieve_project(
        self,
        user_or_principal: Any,
        project_id: str,
        query: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        principal = self.resolve_principal(user_or_principal)
        proj = (project_id or "").strip()
        if not proj:
            return []

        from swarm.models.memory import ProjectMemory

        qs = ProjectMemory.objects.filter(principal=principal, project_id=proj).order_by("-created_at")
        if query and query.strip():
            qs = qs.filter(content__icontains=query.strip())
        entries = qs[:limit]
        return [
            {
                "id": str(row.id),
                "principal": row.principal,
                "project_id": row.project_id,
                "agent_id": row.agent_id,
                "content": row.content,
                "metadata": row.metadata,
                "created_at": row.created_at.isoformat(),
            }
            for row in entries
        ]

    def delete_entry(self, user_or_principal: Any, entry_id: str) -> bool:
        principal = self.resolve_principal(user_or_principal)
        from swarm.models.memory import GlobalMemory, ProjectMemory

        glob_deleted, _ = GlobalMemory.objects.filter(principal=principal, id=entry_id).delete()
        if glob_deleted:
            return True
        proj_deleted, _ = ProjectMemory.objects.filter(principal=principal, id=entry_id).delete()
        return bool(proj_deleted)

    def retrieve_context_for_prompt(
        self,
        user_or_principal: Any,
        agent_id: str = "",
        project_id: str = "",
        limit_per_scope: int = 5,
    ) -> str:
        """Format durable memory items for context injection into turn preparation."""
        if agent_id and not self.is_api_seat(agent_id):
            return ""

        principal = self.resolve_principal(user_or_principal)
        global_items = self.retrieve_global(principal, limit=limit_per_scope)
        project_items = self.retrieve_project(principal, project_id, limit=limit_per_scope) if project_id else []

        from swarm.core.memory_scrubber import reject_credentials

        def safe_items(items):
            result = []
            remaining = 3000
            for item in items:
                if not remaining:
                    break
                try:
                    text = reject_credentials(item["content"], "memory")[:min(remaining, 1600)]
                except ValueError:
                    continue
                result.append(text)
                remaining -= len(text)
            return result

        global_text = safe_items(global_items)
        project_text = safe_items(project_items)
        if not global_text and not project_text:
            return ""

        lines = ["[Durable Memory Context]"]
        if global_text:
            lines.append("Global Memories:")
            lines.extend(f"- {text}" for text in global_text)
        if project_text:
            lines.append("Project Memories:")
            lines.extend(f"- {text}" for text in project_text)

        return "\n".join(lines)


# Shared singleton default service instance
memory_service = MemoryService()

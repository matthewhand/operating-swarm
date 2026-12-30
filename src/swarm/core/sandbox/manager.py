"""Sandbox manager: factory, configuration, and openai-agents tool adapter."""

from __future__ import annotations

import logging
import os
from collections.abc import Callable
from pathlib import Path
from typing import Any

from .base import SandboxBackend, SandboxConfig, SandboxExecutionResult
from .disabled_sandbox import DisabledSandbox, UnavailableSandbox, unavailable_provider_status
from .langchain_sandbox import LangChainSandboxHarness
from .local_sandbox import LocalSubprocessSandbox
from .mock_sandbox import MockSandbox

logger = logging.getLogger(__name__)

# REQ-860: Settings-facing provider names map to backend types.
# "none" is the default (no execution tools), "bare_metal" is the honest
# name for direct host execution (dangerous).
SANDBOX_PROVIDER_ALIASES: dict[str, str] = {
    "none": "none",
    "bare_metal": "local",
    "local": "local",
    "mock": "mock",
}

# Fresh installs attach no execution tools (REQ-863).
DEFAULT_SANDBOX_PROVIDER = "none"

# Every provider / backend name this build can construct. Anything else is
# treated as ``none`` (see ``from_config``).
_KNOWN_BACKEND_TYPES = frozenset(SANDBOX_PROVIDER_ALIASES) | {
    "langchain_repl",
    "docker",
    "e2b",
}

_DEFAULT_MANAGER: SandboxManager | None = None


def _raw_provider_name(raw_config: dict[str, Any]) -> str:
    """Settings ``provider`` or legacy ``backend_type`` / ``backend``."""
    for key in ("provider", "backend_type", "backend"):
        value = raw_config.get(key)
        if value is not None and str(value).strip():
            return str(value).strip().lower()
    return ""


def _command_allowlist_denial(command: str) -> str | None:
    """Return an audit-friendly denial string when *command* is not allowed.

    Uses the active safety session's agent id. Never raises: storage/runtime
    problems degrade to the pre- behaviour (no policy → allow).
    """
    try:
        from swarm.core import command_allowlist

        verdict = command_allowlist.check_runtime_command(
            command, tool_name="sandbox_run_bash"
        )
    except Exception:  # pragma: no cover - must never break execution
        logger.debug("command allowlist check skipped", exc_info=True)
        return None
    if verdict.outcome == command_allowlist.OUTCOME_DENY:
        return command_allowlist.denial_message(verdict, command=command)
    return None


def _resolve_sandbox_work_dir(raw_config: dict[str, Any], raw_name: str, backend_type: str) -> str:
    """Resolve the local work dir, preferring a persistent per-bot VM.

    An explicit ``work_dir``/``workspace`` always wins. Otherwise a
    ``local``/``bare_metal`` backend gets the stable per-bot VM dir when the
    agent-run path has bound an owner/bot context; without one (unit callers,
    empty config) it keeps the legacy ``os.getcwd()`` behaviour.
    """
    explicit = raw_config.get("work_dir") or raw_config.get("workspace")
    if explicit:
        return str(explicit)
    if backend_type == "local" and raw_name in ("local", "bare_metal"):
        try:
            from .vm_registry import current_bot_context, resolve_bot_vm_dir

            ctx = current_bot_context()
        except Exception:  # pragma: no cover - resolution must never break build
            logger.debug("sandbox VM context lookup failed", exc_info=True)
            ctx = None
        if ctx is not None:
            return str(resolve_bot_vm_dir(ctx.owner_key, ctx.bot_id))
    return os.getcwd()


class SandboxManager:
    """Orchestrates sandbox backend instantiation and provides agent tool adapters.

    By default, executes locally on bare metal in the designated host workspace,
    with a pluggable backend interface supporting LangChain harnesses, mock backends,
    and a roadmap for Docker/E2B containerization.
    """

    def __init__(self, config: SandboxConfig | None = None, backend: SandboxBackend | None = None) -> None:
        self.config = config or SandboxConfig(backend_type="local")
        self._backend = backend or self._init_backend(self.config)

    @classmethod
    def from_config(cls, raw_config: dict[str, Any] | None = None) -> SandboxManager:
        """Create a SandboxManager instance from a dictionary config block.

        An empty dict keeps the legacy ``local`` backend (tests / explicit
        callers). Settings-driven construction uses :meth:`from_settings`,
        which defaults to ``none``.
        """
        if not raw_config:
            raw_config = {}

        raw_name = _raw_provider_name(raw_config)
        # Empty explicit config → legacy local. Settings path always passes provider.
        if raw_name and raw_name not in _KNOWN_BACKEND_TYPES:
            # A retired or unknown provider (e.g. a persisted selection of a
            # provider this build no longer ships) must never silently become
            # host execution: degrade to the disabled ``none`` backend.
            logger.warning(
                "Unknown sandbox provider %r; treating it as 'none' (no execution tools)",
                raw_name,
            )
            raw_name = "none"
        b_type = SANDBOX_PROVIDER_ALIASES.get(raw_name, raw_name) if raw_name else "local"
        is_bare_metal = raw_name == "bare_metal" or bool(
            raw_config.get("unrestricted_host") or raw_config.get("dangerous_confirmed")
        )
        timeout = raw_config.get("timeout_seconds") or raw_config.get("timeout") or 30
        work_dir = _resolve_sandbox_work_dir(raw_config, raw_name, b_type)
        allowed = raw_config.get("allowed_paths") or [work_dir]
        env_vars = raw_config.get("env_vars") or {}
        inherit_env = bool(raw_config["inherit_env"]) if "inherit_env" in raw_config else True
        sanitize_env = (
            bool(raw_config["sanitize_env"]) if "sanitize_env" in raw_config else (not is_bare_metal)
        )
        fallback_to_mock = bool(raw_config.get("fallback_to_mock", True))
        extra = dict(raw_config.get("extra_options") or {})
        extra.setdefault("provider", raw_name or b_type)
        if is_bare_metal:
            extra["unrestricted_host"] = True
            extra["bare_metal"] = True
            extra["dangerous_confirmed"] = True

        cfg = SandboxConfig(
            backend_type=b_type,
            timeout_seconds=int(timeout),
            work_dir=str(work_dir),
            allowed_paths=[str(p) for p in allowed],
            env_vars=env_vars,
            inherit_env=inherit_env,
            sanitize_env=sanitize_env,
            fallback_to_mock=fallback_to_mock,
            docker_image=raw_config.get("docker_image", "python:3.12-slim"),
            e2b_api_key=raw_config.get("e2b_api_key"),
            extra_options=extra,
            unrestricted_host=is_bare_metal,
        )
        return cls(config=cfg)

    @classmethod
    def from_option(cls, option: Any) -> SandboxManager:
        """One blueprint/child adapter; only legacy boolean True means local."""
        if isinstance(option, cls):
            return option
        if isinstance(option, dict):
            return cls.from_config(option) if option else cls.from_config({"provider": "none"})
        if option is True:
            return cls.from_config({"backend_type": "local"})
        if isinstance(option, str) and option.strip():
            return cls.from_config({"provider": option})
        return cls.from_config({"provider": "none"})

    @classmethod
    def from_settings(cls, config: dict[str, Any] | None = None) -> SandboxManager:
        """Build a manager from ``settings.sandbox`` (default provider ``none``)."""
        raw: dict[str, Any] = {}
        cfg = config
        if cfg is None:
            try:
                from swarm.core.remotes import load_raw_config

                cfg = load_raw_config()[0]
            except Exception:
                cfg = {}
        if isinstance(cfg, dict):
            settings = cfg.get("settings") if isinstance(cfg.get("settings"), dict) else {}
            block = settings.get("sandbox") if isinstance(settings.get("sandbox"), dict) else {}
            raw = dict(block) if isinstance(block, dict) else {}
        provider = _raw_provider_name(raw) or DEFAULT_SANDBOX_PROVIDER
        from .opt_in import ALLOWED_PROVIDERS

        # Legacy backend aliases are for explicit callers, never persisted settings.
        raw["provider"] = (provider if provider in ALLOWED_PROVIDERS or unavailable_provider_status(provider)
                           else DEFAULT_SANDBOX_PROVIDER)
        return cls.from_config(raw)

    def _init_backend(self, cfg: SandboxConfig) -> SandboxBackend:
        """Instantiate the configured execution backend."""
        if cfg.backend_type == "none":
            return DisabledSandbox(cfg)
        if cfg.backend_type == "mock":
            return MockSandbox(cfg)
        elif cfg.backend_type == "langchain_repl":
            return LangChainSandboxHarness(cfg)
        elif unavailable_provider_status(cfg.backend_type):
            logger.warning("Requested isolated sandbox provider %r is unavailable; refusing execution", cfg.backend_type)
            return UnavailableSandbox(cfg)
        if cfg.backend_type in ("local", "bare_metal"):
            return LocalSubprocessSandbox(cfg)
        return DisabledSandbox(cfg)

    @property
    def backend(self) -> SandboxBackend:
        return self._backend

    def execute_python(self, code: str, timeout: int | None = None) -> SandboxExecutionResult:
        try:
            return self._backend.execute_python(code, timeout=timeout)
        except Exception as exc:
            result = self._not_configured_result()
            result.error = str(exc) if self._backend.is_available() else result.error
            return result

    def execute_bash(self, command: str, timeout: int | None = None) -> SandboxExecutionResult:
        if isinstance(self._backend, UnavailableSandbox):
            return self._backend.execute_bash(command, timeout=timeout)
        # last line of defence — an active per-bot command allowlist is
        # enforced here, at the actual OS execution point, even if a caller
        # bypassed the generic tool dispatcher.
        denial = _command_allowlist_denial(command)
        if denial:
            return SandboxExecutionResult(
                stdout="",
                stderr="",
                exit_code=126,
                success=False,
                error=denial,
            )
        try:
            return self._backend.execute_bash(command, timeout=timeout)
        except Exception as exc:
            result = self._not_configured_result()
            result.error = str(exc) if self._backend.is_available() else result.error
            return result

    def _not_configured_result(self) -> SandboxExecutionResult:
        """the honest degrade — an explicit message, never a raise."""
        return SandboxExecutionResult(
            stdout="",
            stderr="",
            exit_code=1,
            success=False,
            error=(
                "Sandbox not configured — select a sandbox provider in Settings "
                "(or set this agent's sandbox opt-in) and check the provider configuration."
            ),
        )

    def _backend_available(self) -> bool:
        available = getattr(self._backend, "is_available", None)
        return bool(available()) if callable(available) else True

    def _backend_upload(self, path: str, data: bytes) -> bool:
        """Upload bytes via the backend when supported; honest False otherwise."""
        available = getattr(self._backend, "is_available", None)
        if callable(available) and not available():
            return False
        uploader = getattr(self._backend, "upload_bytes", None)
        if not callable(uploader):
            return False
        try:
            return bool(uploader(path, data))
        except Exception as exc:
            logger.debug("sandbox upload failed: %s", exc)
            return False

    def _backend_download(self, path: str) -> bytes | str:
        """Download bytes via the backend; an explicit error string on failure."""
        downloader = getattr(self._backend, "download_bytes", None)
        if not callable(downloader):
            return "[Download Error: sandbox backend does not support file download]"
        try:
            out = downloader(path)
            return out if isinstance(out, bytes) else f"[Download Error: {out}]"
        except Exception as exc:
            return f"[Download Error: {exc}]"

    def read_file(self, path: str) -> str:
        return self._backend.read_file(path)

    def write_file(self, path: str, content: str) -> bool:
        return self._backend.write_file(path, content)

    def _attach_file_to_chat(self, path: str, name: str | None = None, ctx: Any = None) -> str:
        """register a sandbox file with the chat attachment store.

        Confined to the sandbox workspace (never a traversal, even in
        unrestricted bare-metal mode), size-limited to
        ``chat_attachments.MAX_ATTACHMENT_BYTES``, and only usable inside a
        chat turn (owner + conversation bound). File bytes are never echoed in
        the returned text.
        """
        if ctx is None:
            from .vm_registry import current_bot_context

            ctx = current_bot_context()

        raw = str(path or "").strip()
        if not raw:
            return "[Attach Error: path is required]"

        if ctx is None or ctx.user is None:
            return (
                "[Attach Error: no active chat session — sandbox_attach_file is "
                "only available during a chat turn]"
            )

        work_dir = Path(self.config.work_dir or os.getcwd()).resolve()
        candidate = Path(raw) if Path(raw).is_absolute() else work_dir / raw
        try:
            resolved = candidate.resolve()
        except OSError as exc:
            return f"[Attach Error: {exc}]"
        if resolved != work_dir and work_dir not in resolved.parents:
            return "[Attach Error: path escapes the sandbox VM workspace]"

        result = self._backend_download(str(resolved))
        if isinstance(result, str):
            return f"[Attach Error: {result}]"
        data = result
        if not data:
            return "[Attach Error: empty file]"

        from swarm.core import chat_attachments

        if len(data) > chat_attachments.MAX_ATTACHMENT_BYTES:
            return (
                "[Attach Error: file too large (max "
                f"{chat_attachments.MAX_ATTACHMENT_BYTES} bytes)]"
            )

        display = chat_attachments.safe_display_name(name or Path(raw).name)
        content_type = chat_attachments.guess_content_type(display)
        try:
            row = chat_attachments.store_for_user(
                ctx.user,
                ctx.conversation_id,
                display,
                content_type,
                data,
            )
        except Exception:
            logger.debug("sandbox attach failed", exc_info=True)
            return "[Attach Error: could not store file]"
        return (
            f"Attached {row.original_name} "
            f"({chat_attachments.format_size(row.size)}) as attachment {row.id}"
        )

    def get_raw_tools(self) -> dict[str, Callable[..., Any]]:
        """Return the un-wrapped callable tool functions."""
        def sandbox_run_python(code: str) -> str:
            """Execute Python code in the sandbox and return stdout/stderr."""
            res = self.execute_python(code)
            return res.output

        def sandbox_run_bash(command: str) -> str:
            """Execute a bash shell command in the sandbox and return stdout/stderr."""
            res = self.execute_bash(command)
            return res.output

        def sandbox_read_file(path: str) -> str:
            """Read file contents from the sandbox workspace."""
            try:
                return self.read_file(path)
            except Exception as e:
                return f"[Read Error: {e}]"

        def sandbox_write_file(path: str, content: str) -> str:
            """Write file contents into the sandbox workspace."""
            try:
                ok = self.write_file(path, content)
                return "File written successfully" if ok else "[Write Failed]"
            except Exception as e:
                return f"[Write Error: {e}]"

        def sandbox_upload_file(path: str, content_b64: str) -> str:
            """Upload base64-encoded bytes to a path in the sandbox."""
            try:
                import base64

                data = base64.b64decode(content_b64, validate=True)
            except Exception as e:
                return f"[Upload Error: invalid base64: {e}]"
            if not self._backend_available():
                return "[Upload Error: sandbox not configured or backend unavailable]"
            ok = self._backend_upload(path, data)
            return f"Uploaded {len(data)} bytes to {path}" if ok else "[Upload Failed]"

        def sandbox_download_file(path: str) -> str:
            """Download a file from the sandbox as base64 text."""
            result = self._backend_download(path)
            if isinstance(result, bytes):
                import base64

                return base64.b64encode(result).decode("ascii")
            return result

        def sandbox_attach_file(path: str, name: str | None = None) -> str:
            """Attach a file from the sandbox VM to the current chat as an attachment.

            The file must live inside this sandbox's workspace; paths that
            escape it are refused. Oversize files are rejected with the same
            limit as a composer upload. Only usable during a chat turn.
            """
            return self._attach_file_to_chat(path, name)

        tools: dict[str, Callable[..., Any]] = {
            "sandbox_run_python": sandbox_run_python,
            "sandbox_run_bash": sandbox_run_bash,
            "sandbox_read_file": sandbox_read_file,
            "sandbox_write_file": sandbox_write_file,
            "sandbox_upload_file": sandbox_upload_file,
            "sandbox_download_file": sandbox_download_file,
            "sandbox_attach_file": sandbox_attach_file,
        }
        # attach browser/computer-control tools for capable backends.
        tools.update(self._browser_tools())
        return tools

    def _browser_tools(self) -> dict[str, Callable[..., Any]]:
        """browser/computer-control tools, only for capable backends."""
        from .browser import browser_tools

        return browser_tools(self._backend)

    def _attach_async_tool(self, raw_fn: Callable[..., Any]) -> Callable[..., Any]:
        """Async wrapper for the attach tool.

        The raw tool stays synchronous so direct callers/tests keep working.
        openai-agents runs sync tools inside the event loop, where the Django
        ORM refuses synchronous access (``SynchronousOnlyOperation``); offload
        the DB write to a worker thread and pass the bound owner/bot context
        explicitly (no ContextVar reliance).
        """

        async def _attach(path: str, name: str | None = None) -> str:
            from asgiref.sync import sync_to_async

            from .vm_registry import current_bot_context

            ctx = current_bot_context()
            return await sync_to_async(
                self._attach_file_to_chat, thread_sensitive=False
            )(path, name, ctx)

        _attach.__name__ = "sandbox_attach_file"
        _attach.__doc__ = getattr(raw_fn, "__doc__", None) or (
            "Attach a file from the sandbox VM to the current chat."
        )
        return _attach

    def as_function_tools(self) -> list[Any]:
        """Wrap sandbox operations into openai-agents FunctionTools for Agent(tools=[...]).

        This is the central integration bridge: the openai-agent() handles reasoning,
        message looping, and tool selection, while delegating tool execution
        safely into this sandbox harness.
        """
        if not self.tools_enabled():
            return []
        raw_tools = self.get_raw_tools()
        # the attach tool touches the DB, which is unsafe inline in the
        # event loop — expose it as an async tool that offloads the write.
        prepared = [
            self._attach_async_tool(fn) if name == "sandbox_attach_file" else fn
            for name, fn in raw_tools.items()
        ]

        try:
            from agents import function_tool
            return [function_tool(fn) for fn in prepared]
        except Exception:  # pragma: no cover
            logger.debug("openai-agents SDK not available; returning raw callables")
            return list(prepared)

    def cleanup(self) -> None:
        self._backend.cleanup()

    def tools_enabled(self) -> bool:
        """False for the default ``none`` / DisabledSandbox provider."""
        return not isinstance(self._backend, DisabledSandbox)


def get_default_sandbox_manager() -> SandboxManager:
    """Return or initialize the process-wide default SandboxManager.

    Driven by ``settings.sandbox`` so a fresh install stays on ``none``.
    """
    global _DEFAULT_MANAGER
    if _DEFAULT_MANAGER is None:
        _DEFAULT_MANAGER = SandboxManager.from_settings()
    return _DEFAULT_MANAGER


def reset_default_sandbox_manager() -> None:
    """Reset the global default SandboxManager (useful in tests)."""
    global _DEFAULT_MANAGER
    if _DEFAULT_MANAGER is not None:
        _DEFAULT_MANAGER.cleanup()
        _DEFAULT_MANAGER = None


def _tool_name(tool: Any) -> str:
    return str(getattr(tool, "name", None) or getattr(tool, "__name__", "") or "")


def sandbox_function_tools(*, config: dict[str, Any] | None = None) -> list[Any]:
    """openai-agents tools for the configured provider, or ``[]`` when ``none``."""
    manager = SandboxManager.from_settings(config)
    if not manager.tools_enabled():
        return []
    return manager.as_function_tools()


def merge_sandbox_tools(
    tools: list[Any] | None,
    *,
    config: dict[str, Any] | None = None,
) -> list[Any]:
    """Append sandbox tools that are not already present (matched by name)."""
    merged = list(tools or [])
    extra = sandbox_function_tools(config=config)
    if not extra:
        return merged
    existing = {_tool_name(t) for t in merged}
    for tool in extra:
        name = _tool_name(tool)
        if name and name in existing:
            continue
        merged.append(tool)
        if name:
            existing.add(name)
    return merged


def attach_sandbox_tools_to_agent(agent: Any, *, config: dict[str, Any] | None = None) -> Any:
    """Mutate ``agent.tools`` in place when a real sandbox provider is selected."""
    extra = sandbox_function_tools(config=config)
    if not extra or agent is None:
        return agent
    current = list(getattr(agent, "tools", None) or [])
    existing = {_tool_name(t) for t in current}
    changed = False
    for tool in extra:
        name = _tool_name(tool)
        if name and name in existing:
            continue
        current.append(tool)
        if name:
            existing.add(name)
        changed = True
    if not changed:
        return agent
    try:
        agent.tools = current
    except Exception:
        try:
            object.__setattr__(agent, "tools", current)
        except Exception:
            logger.debug("Could not attach sandbox tools to agent %r", agent, exc_info=True)
    return agent

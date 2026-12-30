"""Disabled sandbox (REQ-860): the default ``provider: "none"``.

Returns honest "sandboxing disabled" results for every operation. The
Settings surface attaches **no** execution tools when this provider is
selected — this backend exists so a misconfigured ``from_config`` path still
behaves predictably instead of silently executing on the host.
"""

from __future__ import annotations

from .base import SandboxBackend, SandboxConfig, SandboxExecutionResult

_DISABLED_DETAIL = (
    'Sandboxing is disabled (provider "none"). '
    "Enable a provider in Settings → Sandboxes to attach execution tools."
)


class DisabledSandbox(SandboxBackend):
    """No-op backend backing the default ``none`` provider."""

    def __init__(self, config: SandboxConfig | None = None) -> None:
        self.config = config or SandboxConfig(backend_type="none")

    def execute_python(self, code: str, timeout: int | None = None) -> SandboxExecutionResult:
        return SandboxExecutionResult(
            stdout="",
            stderr=_DISABLED_DETAIL,
            exit_code=-1,
            success=False,
            error="sandbox_disabled",
        )

    def execute_bash(self, command: str, timeout: int | None = None) -> SandboxExecutionResult:
        return SandboxExecutionResult(
            stdout="",
            stderr=_DISABLED_DETAIL,
            exit_code=-1,
            success=False,
            error="sandbox_disabled",
        )

    def read_file(self, path: str) -> str:
        return f"[Read Error: {_DISABLED_DETAIL}]"

    def write_file(self, path: str, content: str) -> bool:
        return False

    def is_available(self) -> bool:
        # The disabled backend always "works" — it honestly refuses.
        return True


# These names have parsers but no isolated runtime implementation in this build.
UNAVAILABLE_ISOLATED_PROVIDERS = {"docker": "Docker", "e2b": "E2B"}


def unavailable_provider_status(provider: str) -> dict[str, str] | None:
    label = UNAVAILABLE_ISOLATED_PROVIDERS.get(provider)
    if label is None:
        return None
    return {
        "id": provider,
        "label": label,
        "detail": f"{label} sandbox is not available in this build. Execution tools are disabled; host execution was not substituted.",
        "operator_hint": "Configure and verify an isolated runtime integration, or explicitly choose None. Bare metal is direct, unisolated host execution.",
    }


class UnavailableSandbox(DisabledSandbox):
    """A requested isolation provider without a real runtime; never execute."""
    def __init__(self, config: SandboxConfig) -> None:
        super().__init__(config)
        self.status = unavailable_provider_status(config.backend_type)
        assert self.status is not None

    def execute_python(self, code: str, timeout: int | None = None) -> SandboxExecutionResult:
        return self._refusal()

    def execute_bash(self, command: str, timeout: int | None = None) -> SandboxExecutionResult:
        return self._refusal()

    def _refusal(self) -> SandboxExecutionResult:
        return SandboxExecutionResult(stdout="", stderr=self.status["detail"], exit_code=-1,
                                      success=False, error="sandbox_provider_unavailable")

    def read_file(self, path: str) -> str:
        return f"[Read Error: {self.status['detail']}]"

    def is_available(self) -> bool:
        return False

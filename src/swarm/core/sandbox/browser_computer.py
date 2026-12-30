"""Ephemeral browser-computer leases in the owning ASGI worker."""

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
import re
from secrets import token_urlsafe
from time import monotonic

from .base import SandboxExecutionResult

HEARTBEAT_SECONDS = 2
HEARTBEAT_TIMEOUT = 7
IDLE_TIMEOUT = 120
MAX_LIFETIME = 900
COMMAND_TIMEOUT = 20
GUEST_RAM_MIB = 128
SUPPORTED_SEATS = frozenset({"chatbot", "api_agent"})
DISCONNECTED = "Browser computer disconnected. Ask the operator to attach it again."
SCREEN = re.compile(r"(?:[ .:\-=+*#%@]{24}\n){15}[ .:\-=+*#%@]{24}")
_leases: dict[tuple[str, str], "BrowserComputerLease"] = {}


@dataclass
class BrowserComputerLease:
    owner: str
    agent: str
    guest: str
    send: Callable[[dict], Awaitable[None]]
    token: str = field(default_factory=lambda: token_urlsafe(24))
    created: float = field(default_factory=monotonic)
    heartbeat: float = field(default_factory=monotonic)
    activity: float = field(default_factory=monotonic)
    revoked: asyncio.Event = field(default_factory=asyncio.Event)
    pending: tuple[str, asyncio.Future] | None = None
    delivery: asyncio.Task | None = None

    @property
    def key(self):
        return self.owner, self.agent

    def live(self):
        now = monotonic()
        return (
            not self.revoked.is_set() and _leases.get(self.key) is self
            and now - self.heartbeat < HEARTBEAT_TIMEOUT
            and now - self.activity < IDLE_TIMEOUT
            and now - self.created < MAX_LIFETIME
        )

    def register(self):
        previous = _leases.get(self.key)
        if previous and previous.live():
            return False
        if previous:
            previous.revoke()
        if len(_leases) >= 64 or sum(owner == self.owner for owner, _ in _leases) >= 2:
            return False
        if any(lease.owner == self.owner and lease.guest == self.guest for lease in _leases.values()):
            return False
        _leases[self.key] = self
        return True

    def revoke(self):
        self.revoked.set()
        if _leases.get(self.key) is self:
            del _leases[self.key]
        if self.delivery and not self.delivery.done():
            self.delivery.cancel()
        if self.pending and not self.pending[1].done():
            self.pending[1].set_result(self.unavailable())

    @staticmethod
    def unavailable(reason=DISCONNECTED):
        return SandboxExecutionResult(success=False, exit_code=-1, error=reason)

    def result(self, message) -> bool:
        if not self.live() or self.pending is None:
            return False
        request, future = self.pending
        if future.done() or message.get("request") != request:
            return False
        stdout, stderr, code = (message.get(key) for key in ("stdout", "stderr", "exit_code"))
        if type(code) is not int or not -1 <= code <= 255:
            return False
        if not all(isinstance(value, str) and len(value) <= 4096 for value in (stdout, stderr)):
            return False
        screen = message.get("screen", "")
        if not isinstance(screen, str) or (screen and not SCREEN.fullmatch(screen)):
            return False
        future.set_result(SandboxExecutionResult(
            stdout=stdout, stderr=stderr, exit_code=code, success=code == 0,
            metadata={"framebuffer": screen},
        ))
        return True

    async def smoke(self):
        if not self.live():
            return self.unavailable()
        if self.pending:
            return self.unavailable("The browser computer already has a pending command.")
        ident = token_urlsafe(16)
        future = asyncio.get_running_loop().create_future()
        self.pending = (ident, future)
        self.activity = monotonic()
        try:
            async with asyncio.timeout(COMMAND_TIMEOUT):
                self.delivery = asyncio.create_task(self.send({
                    "type": "smoke", "lease": self.token, "request": ident,
                }))
                try:
                    await self.delivery
                except asyncio.CancelledError:
                    if not self.revoked.is_set():
                        raise
                result = await future
            return result if self.live() else self.unavailable()
        except (TimeoutError, OSError):
            self.revoke()
            return self.unavailable()
        except asyncio.CancelledError:
            self.revoke()
            raise
        finally:
            self.pending = None
            self.delivery = None


def browser_computer_agent_tools():
    """Attach only the approved operation to the default API agent running the turn."""
    from agents import function_tool
    from swarm.core.safety import current_safety_session
    from .vm_registry import current_bot_context

    ctx = current_bot_context()
    user = ctx.user if ctx else None
    if not user or not user.is_authenticated or ctx.browser_seat not in SUPPORTED_SEATS:
        return []
    lease = _leases.get((str(user.pk), ctx.browser_seat))
    if lease and (ctx.browser_lease != lease.token or not lease.live()):
        lease = None

    @function_tool
    async def sandbox_browser_computer_smoke() -> str:
        """Run the approved Linux browser-computer smoke command and report its result."""
        # A turn holding this tool can never address a replacement guest.
        if current_bot_context() is not ctx or lease is None or not lease.live():
            return DISCONNECTED
        safety = current_safety_session()
        if safety is None:
            return "Browser computer command was not approved."
        async with asyncio.TaskGroup() as group:
            approval = group.create_task(safety.approve_async(
                "sandbox_browser_computer_smoke", {"command": "browser-computer-smoke"}
            ))
            disconnected = group.create_task(lease.revoked.wait())
            await asyncio.wait((approval, disconnected), return_when=asyncio.FIRST_COMPLETED)
            if not lease.live():
                approval.cancel()
            disconnected.cancel()
        if not lease.live():
            return DISCONNECTED
        if not approval.result().approved:
            return "Browser computer command was not approved."
        result = await lease.smoke()
        text = f"{result.output}\nExit status: {result.exit_code}"
        if result.metadata.get("framebuffer"):
            text += "\nGuest framebuffer (24 × 16 luminance):\n" + result.metadata["framebuffer"]
        return text

    # A lease-bound approval and its result belong to the foreground turn.
    sandbox_browser_computer_smoke.backgroundable = False
    return [sandbox_browser_computer_smoke]

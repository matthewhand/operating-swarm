"""Authenticated WebUI transport for a disposable browser guest."""

import asyncio
from contextlib import suppress
import json
import re
from time import monotonic
from urllib.parse import urlsplit

from channels.generic.websocket import AsyncWebsocketConsumer
from django.conf import settings

from swarm.core.sandbox.browser_computer import (
    BrowserComputerLease, GUEST_RAM_MIB, HEARTBEAT_SECONDS, HEARTBEAT_TIMEOUT, IDLE_TIMEOUT, SUPPORTED_SEATS,
)
from swarm.middleware import is_shared_preview_user

GUEST_ID = re.compile(r"[a-f0-9]{32}")


def _same_origin(scope):
    headers = dict(scope.get("headers", []))
    scheme = "https" if scope.get("scheme") == "wss" else "http"
    # Use the same explicit TLS termination contract as Django's HTTP views.
    if (settings.SECURE_PROXY_SSL_HEADER == ("HTTP_X_FORWARDED_PROTO", "https")
            and headers.get(b"x-forwarded-proto") == b"https"):
        scheme = "https"
    try:
        origin = urlsplit(headers.get(b"origin", b"").decode("ascii"))
        host = urlsplit(f"{scheme}://{headers[b'host'].decode('ascii')}")
        default = 443 if scheme == "https" else 80
        return (
            origin.scheme == scheme and origin.hostname is not None
            and origin.hostname == host.hostname and (origin.port or default) == (host.port or default)
            and not (origin.username or origin.password or origin.path or origin.query or origin.fragment)
        )
    except (KeyError, ValueError):
        return False


class BrowserComputerConsumer(AsyncWebsocketConsumer):
    async def connect(self):
        self.lease = None
        self.watchdog = None
        self.operator_run = None
        self.attach_deadline = monotonic() + HEARTBEAT_TIMEOUT
        user = self.scope.get("user")
        if not user or not user.is_authenticated or is_shared_preview_user(user) or not _same_origin(self.scope):
            await self.close(code=4403)
            return
        self.owner = str(user.pk)
        await self.accept()
        self.watchdog = asyncio.create_task(self._watchdog())

    async def send_message(self, message):
        await self.send(text_data=json.dumps(message))

    async def _watchdog(self):
        while True:
            lease = self.lease
            live = lease.live() if lease else monotonic() < self.attach_deadline
            if not live:
                break
            await asyncio.sleep(0.25)
        await self._disconnect_guest()

    async def _disconnect_guest(self):
        if self.attach_deadline == 0:
            return
        self.attach_deadline = 0
        if self.lease:
            self.lease.revoke()
        await self.close(code=4001)

    async def disconnect(self, code):
        if self.lease:
            self.lease.revoke()
        for task in (self.watchdog, self.operator_run):
            if task:
                task.cancel()
                with suppress(asyncio.CancelledError, OSError):
                    await task

    async def receive(self, text_data=None, bytes_data=None):
        if not text_data or len(text_data) > 65536:
            await self._disconnect_guest()
            return
        try:
            message = json.loads(text_data)
        except ValueError:
            await self._disconnect_guest()
            return
        if not isinstance(message, dict):
            await self._disconnect_guest()
            return
        action = message.get("type")
        if self.lease is None:
            if action == "attach":
                await self._attach(message)
            else:
                await self._disconnect_guest()
            return
        lease = self.lease
        if not lease.live() or message.get("lease") != lease.token:
            await self._disconnect_guest()
            return
        if action == "heartbeat":
            lease.heartbeat = monotonic()
            await self.send_message({"type": "heartbeat", "lease": lease.token})
        elif action == "stop":
            await self._disconnect_guest()
        elif action == "result":
            if lease.result(message):
                await self.send_message({
                    "type": "completed", "lease": lease.token, "request": message["request"],
                })
        elif action == "run_smoke" and (self.operator_run is None or self.operator_run.done()):
            self.operator_run = asyncio.create_task(self._run_smoke(lease))

    async def _attach(self, message):
        agent, guest = message.get("agent"), message.get("guest")
        if (
            not isinstance(agent, str) or agent not in SUPPORTED_SEATS
            or not isinstance(guest, str) or not GUEST_ID.fullmatch(guest)
            or monotonic() >= self.attach_deadline
        ):
            await self._disconnect_guest()
            return
        lease = BrowserComputerLease(self.owner, agent, guest, self.send_message)
        if not lease.register():
            await self._disconnect_guest()
            return
        self.lease = lease
        await self.send_message({
            "type": "attached", "agent": agent, "guest": guest, "lease": lease.token,
            "heartbeat_seconds": HEARTBEAT_SECONDS, "heartbeat_timeout": HEARTBEAT_TIMEOUT,
            "idle_seconds": IDLE_TIMEOUT, "ram_mib": GUEST_RAM_MIB,
        })

    async def _run_smoke(self, lease):
        result = await lease.smoke()
        if lease.live():
            await self.send_message({"type": "smoke_result", "lease": lease.token, **result.to_dict()})

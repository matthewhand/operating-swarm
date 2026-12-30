"""The opt-in exact native session view for oswarm tui. No local or default conversation."""

from __future__ import annotations

import asyncio

from rich.text import Text
from textual.app import App, ComposeResult
from textual.binding import Binding
from textual.containers import VerticalScroll
from textual.widgets import Input, Select, Static

from swarm.tui import client, omp_live


class LiveOmpApp(App[None]):
    """Choose a live binding, hydrate it, then enable only its own composer."""

    TITLE = "Operating Swarm"
    BINDINGS = [
        Binding("ctrl+q", "quit", "Quit", priority=True),
        ("ctrl+r", "refresh", "Refresh"),
        ("ctrl+l", "relist", "List sessions"),
    ]
    CSS = """
    #thread {height: 1fr; padding: 0 1;}
    #notice {height: auto; padding: 0 1; color: $text-muted;}
    #identity {height: 1; background: $primary; text-style: bold;}
    """

    def __init__(self, agent: str, base_url: str, provider: str = "omp") -> None:
        super().__init__()
        if provider not in {"pi", "omp"}:
            raise ValueError("Expected Pi or OMP")
        self.provider = provider
        self.label = "Pi" if provider == "pi" else "OMP"
        self.agent = agent
        self.origin = base_url
        self.current: omp_live.Binding | None = None
        self.drafts: dict[omp_live.Binding, str] = {}
        self.pending: dict[omp_live.Binding, omp_live.Turn] = {}
        self.busy = False

    def compose(self) -> ComposeResult:
        yield Static(f" {self.label}  ·  {self.agent}  ·  {self.origin}", id="identity", markup=False)
        yield Select([], prompt="Select a session", id="sessions", disabled=True)
        with VerticalScroll(id="thread"):
            yield Static("", id="messages", markup=False)
        yield Static("", id="notice", markup=False)
        yield Input(placeholder="Choose a session first", id="message", disabled=True)
        yield Static(" Ctrl+R refresh  ·  Ctrl+L list sessions  ·  Ctrl+Q quit")

    def on_mount(self) -> None:
        self.action_relist()

    def _notice(self, text: str) -> None:
        self.query_one("#notice", Static).update(text)

    def _show(self, text: str) -> None:
        self.query_one("#messages", Static).update(text)
        self.query_one("#thread", VerticalScroll).scroll_end(animate=False)

    def _begin(self) -> None:
        self.busy = True
        self.query_one(Select).disabled = True
        self.query_one(Input).disabled = True

    def _restore(self, *, writable: bool = False) -> None:
        self.busy = False
        sessions = self.query_one(Select)
        sessions.disabled = False
        message = self.query_one(Input)
        message.disabled = not writable
        message.placeholder = f"Send to selected {self.label} session" if writable else "Waiting for a verified session"
        if writable:
            message.focus()
        else:
            sessions.focus()

    def _choose(self, binding: omp_live.Binding | None) -> None:
        message = self.query_one(Input)
        if self.current is not None:
            self.drafts[self.current] = message.value
        self.current = binding
        message.value = self.drafts.get(binding, "") if binding else ""
        self._show("")

    def action_relist(self) -> None:
        if self.busy:
            return
        self._begin()
        self._choose(None)
        self.run_worker(self._list())

    async def _list(self) -> None:
        self._notice(f"Finding available {self.label} sessions…")
        sessions = self.query_one(Select)
        sessions.set_options([])
        try:
            rows = await asyncio.to_thread(omp_live.available, self.agent, self.origin, self.provider)
            sessions.set_options([(Text(f"{row.native_id}  ·  {row.conversation_id}"), row) for row in rows])
            self._notice("Select a session to read its history." if rows else f"No available {self.label} sessions for this seat.")
        except client.SwarmApiError as exc:
            self._notice(str(exc))
        finally:
            self._restore()

    def on_select_changed(self, event: Select.Changed) -> None:
        if self.busy or event.value != self.query_one(Select).value:
            return
        if not isinstance(event.value, omp_live.Binding):
            if self.current is not None:
                self._choose(None)
                self._restore()
                self._notice("Select a session to read its history.")
            return
        self._choose(event.value)
        self.action_refresh()

    def action_refresh(self) -> None:
        if self.busy:
            return
        if self.current is None:
            self.action_relist()
            return
        self._begin()
        self.run_worker(self._read(self.current))

    def on_input_submitted(self, event: Input.Submitted) -> None:
        binding = self.current
        if self.busy or not binding or binding in self.pending or event.input.disabled or not event.value.strip():
            return
        self._begin()
        self.pending[binding] = omp_live.Turn(self.agent, self.origin, binding)
        self.run_worker(self._read(binding, submit=event.value))

    async def _read(self, binding: omp_live.Binding, *, submit: str | None = None) -> None:
        turn = self.pending.get(binding)
        writable = False
        self._notice("Sending to the selected session…" if submit else "Checking session…")
        try:
            if turn and submit is not None:
                await asyncio.to_thread(turn.submit, submit)
            if turn and turn.job_id and not (turn.reply or turn.failure):
                # Poll only the acknowledged job. Refresh never resubmits input.
                for _ in range(30 if submit else 1):
                    await asyncio.to_thread(turn.check)
                    if turn.reply or turn.failure:
                        break
                    await asyncio.sleep(0.5)
            rows = await asyncio.to_thread(omp_live.transcript, self.agent, self.origin, binding)
            self._show("\n\n".join(f"{m.role}  {m.content}" for m in rows) or "No messages yet.")
            if turn and turn.failure:
                # A stopped worker may already have executed. Keep its draft
                # read-only while still allowing history to be refreshed.
                uncertain = turn.status == "interrupted"
                if not uncertain:
                    del self.pending[binding]
                advice = "May have run. Check history." if uncertain else "Ctrl+R to review before retry."
                self._notice(f"Job {turn.job_id} {turn.status}. {turn.failure} Draft retained. {advice}")
                return
            if turn and not turn.reply:
                self._notice(f"Unconfirmed request {turn.request_id}. Check history. No resend.")
                return
            if turn:
                if not any(
                    m.role == "assistant" and m.message_id == turn.job_id.replace("-", "") and m.content == turn.reply
                    for m in rows
                ):
                    self._notice(f"Job {turn.job_id} completed. Waiting for saved history. Ctrl+R to check.")
                    return
                del self.pending[binding]
                self.query_one(Input).value = ""
                self._notice(f"Completed job {turn.job_id}.")
            else:
                self._notice(f"Ready  ·  {binding.native_id}")
            writable = True
        except client.SwarmApiError as exc:
            if turn and submit and not turn.job_id and isinstance(exc, client.SwarmApiStatusError) and (
                exc.status in (400, 403, 404, 409)
            ):
                # Explicit pre-dispatch rejection. Refresh must still verify the thread.
                del self.pending[binding]
                turn = None
            detail = f" Request {turn.request_id}. No resend." if turn else ""
            self._notice(f"{exc}{detail} Draft retained. Ctrl+R to check.")
        finally:
            self._restore(writable=writable)

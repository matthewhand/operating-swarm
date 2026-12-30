"""A delegated ``cli:`` leg must carry the thread's native session, both ways.

Measured RED against ``aa0dbd250`` on 2026-10-03 before this file existed.

``core/team_roster_executor._run_cli_member`` called ``adapter.run(prompt)`` with
no session identity at all. Two consequences, both about the operator's own top
priority (a real mixed-roster delegation through OS):

1. **Nothing was replayed.** The leg could not continue the native thread the
   conversation already had for that CLI, so every delegation started a fresh
   host session and the member's history was invisible to it.
2. **Nothing was recorded.** ``CliResult.session_id`` was parsed by the adapter
   and then dropped on the floor, so the id the leg *did* mint was never stored.
   The next leg had nothing to find and minted another one: an unbounded series
   of orphaned native sessions, none of them reachable from the UI.

The direct seat send already does both halves through
``blueprints/cli_agent._stored_session`` / ``_remember_session`` and
``core.session_policy.resume_cli_session_id``. This file pins the delegated leg
to the same two owners rather than a second, divergent copy of the rule.

Hermetic: the adapter is a fake, no subprocess, no network, no paid provider.
"""

from __future__ import annotations

import os
from types import SimpleNamespace

import pytest

from swarm.core import cli_sessions
from swarm.core import team_roster_executor as ex

pytestmark = pytest.mark.asyncio


OWNER = {"user_key": "u1", "agent_id": "chief", "conversation_id": "c-1"}


@pytest.fixture(autouse=True)
def _isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    from swarm.core import agent_settings

    agent_settings.reset_agent_settings_cache()
    yield
    agent_settings.reset_agent_settings_cache()


class _Adapter:
    """Records what a leg handed the harness and mints a fresh session id."""

    def __init__(self, *, name="grok", resumable=True, session_id="sess-fresh-1"):
        self.name = name
        self._resumable = resumable
        self._session_id = session_id
        self.seen: list[dict] = []

    def can_resume(self):
        return self._resumable

    async def run(self, prompt, **kwargs):
        self.seen.append({"prompt": prompt, **kwargs})
        return SimpleNamespace(
            ok=True,
            text=f"reply:{prompt}",
            error=None,
            stderr="",
            session_id=self._session_id,
        )


def _registry(monkeypatch, adapter):
    import swarm.blueprints.common.cli_fusion_support as support

    class _Registry:
        def get(self, _name):
            return adapter

    monkeypatch.setattr(support, "build_registry", lambda _config: _Registry())


@pytest.mark.django_db(transaction=True)
async def test_a_stored_session_is_replayed_on_the_next_leg(monkeypatch):
    """A leg continues the thread instead of minting a stranger every time."""
    adapter = _Adapter()
    _registry(monkeypatch, adapter)
    cli_sessions.put_cli_session(
        "u1", "chief", "grok", "sess-stored-1", conversation_id="c-1"
    )

    await ex._run_cli_member("grok", "hi", config={}, owner=dict(OWNER))

    assert adapter.seen[0]["session_id"] == "sess-stored-1"


@pytest.mark.django_db(transaction=True)
async def test_a_leg_records_the_session_it_minted(monkeypatch):
    """The id the harness minted must be findable by the next leg."""
    adapter = _Adapter(session_id="sess-minted-9")
    _registry(monkeypatch, adapter)

    await ex._run_cli_member("grok", "hi", config={}, owner=dict(OWNER))

    stored = cli_sessions.get_cli_session("u1", "chief", "grok", conversation_id="c-1")
    assert stored == "sess-minted-9"


async def test_the_recorded_workspace_travels_with_the_id(monkeypatch, tmp_path):
    """An id is only replayable inside the directory it was minted in."""
    workspace = tmp_path / "run-42"
    workspace.mkdir()
    adapter = _Adapter(session_id="sess-minted-w")
    _registry(monkeypatch, adapter)
    monkeypatch.chdir(workspace)
    from swarm.core.agent_settings import set_folder

    set_folder("grok", str(workspace))

    await ex._run_cli_member("grok", "hi", config={}, owner=dict(OWNER))

    recorded = cli_sessions.get_cli_session_workspace(
        "u1", "chief", "grok", conversation_id="c-1"
    )
    assert recorded == str(workspace)


async def test_the_second_leg_resumes_what_the_first_one_recorded(monkeypatch, tmp_path):
    """End to end: two legs in an explicit persistent Folder, one native thread."""
    from swarm.core.agent_settings import set_folder

    set_folder("grok", str(tmp_path))
    first = _Adapter(session_id="sess-chain-1")
    _registry(monkeypatch, first)
    await ex._run_cli_member("grok", "one", config={}, owner=dict(OWNER))

    second = _Adapter(session_id="sess-chain-2")
    _registry(monkeypatch, second)
    await ex._run_cli_member("grok", "two", config={}, owner=dict(OWNER))

    assert first.seen[0]["session_id"] is None
    assert second.seen[0]["session_id"] == "sess-chain-1"


@pytest.mark.django_db(transaction=True)
async def test_no_stored_session_means_no_id_is_invented(monkeypatch):
    """Nothing to replay must stay nothing: the first leg is unchanged."""
    adapter = _Adapter()
    _registry(monkeypatch, adapter)

    await ex._run_cli_member("grok", "hi", config={}, owner=dict(OWNER))

    assert adapter.seen[0]["session_id"] is None


@pytest.mark.django_db(transaction=True)
async def test_a_harness_that_cannot_resume_is_never_given_an_id(monkeypatch):
    """``CliAdapter.can_resume`` is the declared-capability owner."""
    adapter = _Adapter(resumable=False)
    _registry(monkeypatch, adapter)
    cli_sessions.put_cli_session("u1", "chief", "grok", "sess-stored-2", conversation_id="c-1")

    await ex._run_cli_member("grok", "hi", config={}, owner=dict(OWNER))

    assert adapter.seen[0]["session_id"] is None


@pytest.mark.django_db(transaction=True)
async def test_a_gone_workspace_drops_the_id_instead_of_failing_the_leg(
    monkeypatch, tmp_path
):
    """Replaying an id whose directory is gone produces a failed turn."""
    dead = tmp_path / "gone"
    dead.mkdir()
    adapter = _Adapter()
    _registry(monkeypatch, adapter)
    cli_sessions.put_cli_session(
        "u1",
        "chief",
        "grok",
        "sess-stored-3",
        conversation_id="c-1",
        workdir=str(dead),
    )
    dead.rmdir()
    assert not os.path.isdir(dead)

    await ex._run_cli_member("grok", "hi", config={}, owner=dict(OWNER))

    assert adapter.seen[0]["session_id"] is None
    stored = cli_sessions.get_cli_session("u1", "chief", "grok", conversation_id="c-1")
    assert stored == "sess-fresh-1", "the dead id is dropped and the fresh one recorded"


@pytest.mark.django_db(transaction=True)
async def test_a_one_writer_refusal_is_reported_not_retried_fresh(monkeypatch):
    """The leg must surface the guard's reason, never paper over it.

    A locked native thread refuses a second writer. Falling back to a fresh
    session would silently produce a second, disconnected history for the same
    member — the exact thing the refusal exists to prevent.
    """
    refusal = "Codex writer lock is held; refusing a second writer. Select observe, or fork."

    class _Refusing(_Adapter):
        async def run(self, prompt, **kwargs):
            self.seen.append({"prompt": prompt, **kwargs})
            return SimpleNamespace(
                ok=False, text="", error=refusal, stderr="", session_id=None
            )

    adapter = _Refusing()
    _registry(monkeypatch, adapter)
    cli_sessions.put_cli_session("u1", "chief", "grok", "sess-locked-1", conversation_id="c-1")

    with pytest.raises(RuntimeError, match="writer lock is held"):
        await ex._run_cli_member("grok", "hi", config={}, owner=dict(OWNER))

    assert len(adapter.seen) == 1, "a refusal must not be retried on a fresh session"
    assert adapter.seen[0]["session_mode"] == "resume"


@pytest.mark.django_db(transaction=True)
async def test_a_failed_leg_records_nothing(monkeypatch):
    """A leg that did not answer has no session to remember."""
    class _Failing(_Adapter):
        async def run(self, prompt, **kwargs):
            self.seen.append({"prompt": prompt, **kwargs})
            return SimpleNamespace(
                ok=False, text="", error="boom", stderr="", session_id="sess-bogus"
            )

    adapter = _Failing()
    _registry(monkeypatch, adapter)

    with pytest.raises(RuntimeError, match="boom"):
        await ex._run_cli_member("grok", "hi", config={}, owner=dict(OWNER))

    assert cli_sessions.get_cli_session("u1", "chief", "grok", conversation_id="c-1") is None


@pytest.mark.django_db(transaction=True)
async def test_a_new_chat_per_task_thread_never_replays(monkeypatch):
    """On-mode means a fresh transcript per task; a replay would fake one."""
    adapter = _Adapter()
    _registry(monkeypatch, adapter)
    cli_sessions.put_cli_session("u1", "chief", "grok", "sess-stored-4", conversation_id="c-1")
    monkeypatch.setattr(
        "swarm.core.agent_settings.is_new_chat_per_task", lambda _agent: True
    )
    monkeypatch.setattr(
        "swarm.core.session_policy.is_new_chat_per_task", lambda _agent: True
    )

    await ex._run_cli_member("grok", "hi", config={}, owner=dict(OWNER))

    assert adapter.seen[0]["session_id"] is None


@pytest.mark.django_db(transaction=True)
async def test_no_owner_means_the_leg_is_left_alone(monkeypatch):
    """A caller with no turn identity cannot have a session resolved."""
    adapter = _Adapter()
    _registry(monkeypatch, adapter)

    await ex._run_cli_member("grok", "hi", config={})

    assert adapter.seen[0]["session_id"] is None


async def test_execute_roster_hands_the_leg_the_turns_own_identity(monkeypatch):
    """The call site must supply the outer thread, not the member's name.

    Attribution and storage are different keys: the leg is attributed to the
    member so the run registry can name the seat that made it, but the native
    session belongs to the conversation the delegation happened in.
    """
    from swarm.core.cli_run_registry import bind_run_owner, reset_run_owner

    seen: list[dict] = {}

    async def fake_cli(cli_name, _prompt, *, brief=None, owner=None, **_kwargs):
        seen["cli"] = cli_name
        seen["brief"] = brief
        seen["owner"] = owner
        return "ok"

    monkeypatch.setattr(ex, "_run_cli_member", fake_cli)
    roster = {
        "id": "t1",
        "name": "Team One",
        "members": [
            {
                "id": "grok",
                "name": "Grok",
                "kind": "cli",
                "role": "default",
                "source": "cli:grok",
            }
        ],
    }
    monkeypatch.setattr(ex, "resolve_roster", lambda _rid: roster)

    token = bind_run_owner(
        {"user_key": "u9", "agent_id": "chief", "conversation_id": "c-9"}
    )
    try:
        run = await ex.execute_roster("t1", "all", "do the thing")
    finally:
        reset_run_owner(token)

    assert run.results[0].ok is True
    assert seen["cli"] == "grok"
    assert seen["owner"] == {
        "user_key": "u9",
        "agent_id": "chief",
        "conversation_id": "c-9",
    }

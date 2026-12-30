"""A durable background turn can run on a CLI seat, and stopping it is scoped.

The refusal this closes: ``chat_jobs.start_job`` accepted an
``ApiKindBase`` and nothing else, so ``POST /v1/chat/jobs/`` answered
*"Background chat currently supports API seats only"* for every CLI seat. The
only durable proof in the product was therefore an API one, and the dogfood
question "can the product run real CLI work in the background" had no answer
that was not a refusal.

What has to stay true once a CLI seat can own a durable turn, and is pinned
here rather than asserted in prose:

* **accepted is not completed** — the receipt is a receipt;
* **a failed dispatch stays a failure** — a non-zero CLI exit is not a reply;
* **identity comes from the owned conversation** — a request's own params
  cannot aim one user's background turn at another seat's or thread's native
  CLI session;
* **the workspace is bounded** and the answer lands in canonical history;
* **a stop reaches one owned process and no other**, and the process it reaches
  is the one this job spawned.

The CLI turns here are real: a real :class:`CliAgentBlueprint`, a real
:class:`CliAdapter`, a real ``subprocess`` and a real registered process group.
No model, no network, no paid inference — the commands are ``python -c`` and
``sleep``.
"""
from __future__ import annotations

import contextvars
import os
import pathlib
import subprocess
import sys
import threading
import time
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
from swarm.core import chat_jobs
from swarm.core.cli_run_registry import (
    bind_run_owner,
    current_run_owner,
    reset_run_owner,
)
from swarm.core.kind_bases import ApiKindBase, CliKindBase, RemoteKindBase, TeamKindBase
from swarm.models import ChatConversation, ChatJob, ChatMessage

# The worker owns a database connection of its own on a thread of its own, so
# the rows it claims have to be committed and visible. ``transaction=True`` is
# what makes this a test of the real threaded path rather than of an empty table.
pytestmark = pytest.mark.django_db(transaction=True)

PY = sys.executable


@pytest.fixture(autouse=True)
def known_harness(tmp_path, monkeypatch):
    """Hermetic fixed-vendor interpreter for automatic configured-route tests."""
    harness = tmp_path / "gemini"
    harness.symlink_to(sys.executable)
    monkeypatch.setitem(globals(), "PY", str(harness))


def _echo_config(name: str = "echo", prefix: str = "ECHO") -> dict:
    """A CLI whose answer is a real subprocess and costs nothing."""
    return {
        "cli_agents": {
            name: {
                "cmd": [PY, "-c", f"import sys; print('{prefix}: ' + sys.argv[1])", "{prompt}"],
                "parse": "text",
            },
        },
        "cli_fusion": {"default_cli": name},
    }


def _sleeping_config(name: str = "sleeper", seconds: int = 120) -> dict:
    """A CLI that produces nothing for a long time, then exits cleanly.

    Silence is the point: a durable stop cannot rely on the turn producing a
    chunk, which is exactly the case a CLI seat is in for most of its run.
    """
    return {
        "cli_agents": {
            name: {
                "cmd": [PY, "-c", f"import time; time.sleep({seconds})", "{prompt}"],
                "parse": "text",
                # Bounded even if the stop mechanism ever fails, so a red test
                # cannot leave a process behind.
                "timeout": 30,
            },
        },
        "cli_fusion": {"default_cli": name},
    }


@pytest.fixture
def workspaces(tmp_path, monkeypatch):
    root = tmp_path / "workspaces"
    monkeypatch.setenv("SWARM_WORKSPACES_DIR", str(root))
    return root


@pytest.fixture
def blocker(django_db_blocker):
    """The worker touches the database from its own thread.

    pytest-django blocks database access outside the test's own unblocked
    window; a production worker thread has no such gate, so the gate is lifted
    around the worker call rather than the worker being shaped to avoid the
    database.
    """
    return django_db_blocker


@pytest.fixture
def seat(monkeypatch, workspaces):
    """A CLI seat whose turns really execute, plus its REST client."""
    user = get_user_model().objects.create_user(username="cli-job-owner")
    chat = ChatConversation.objects.create(
        conversation_id="cli-job-thread", student=user, agent_id="echo_agent",
    )
    client = APIClient()
    client.force_authenticate(user=user)
    monkeypatch.setattr("swarm.views.utils.validate_model_access", lambda *args: True)
    # Acceptance must not start a second worker behind the test's back: the
    # durable path's own worker is driven explicitly below, and a real
    # ``spawn_job`` would race it for the ``queued`` -> ``running`` claim.
    monkeypatch.setattr(chat_jobs, "spawn_job", MagicMock())
    return user, chat, client


def _wire(monkeypatch, config: dict | None = None, *, blueprint_id: str = "echo_agent", factory=None):
    """Patch the one seat resolver the durable path uses.

    Mirrors what ``views.utils.get_blueprint_instance`` does to an instance —
    construct once, then ``set_params`` **once** with the merged params — so the
    seam is exercised through the real configuration owner rather than a stub
    that answers with a canned string.
    """
    calls: list[dict] = []

    async def resolve(requested_id, params=None, seat_id=""):
        instance = (
            factory()
            if factory is not None
            else CliAgentBlueprint(blueprint_id=blueprint_id, config=config or _echo_config())
        )
        # The real owner guards the setter the same way.
        if hasattr(instance, "set_params") and callable(instance.set_params):
            instance.set_params(dict(params or {}))
        calls.append(dict(params or {}))
        return instance

    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", resolve)
    return calls


def _submit(client, chat, **overrides):
    data = {
        "request_id": str(uuid4()),
        "conversation_id": chat.pk,
        "agent_id": chat.agent_id,
        "model": chat.agent_id,
        "input": "count to three",
        "params": {},
    }
    data.update(overrides)
    return client.post("/v1/chat/jobs/", data, format="json"), data


def _run_job(job_id: str, blocker, monkeypatch) -> None:
    monkeypatch.setattr("swarm.core.concurrency.release", lambda: None)
    with blocker.unblock():
        chat_jobs.run_job(job_id)


def _run_worker(job_id: str, blocker, monkeypatch) -> threading.Thread:
    worker = threading.Thread(target=_run_job, args=(job_id, blocker, monkeypatch))
    worker.start()
    return worker


def _await(predicate, timeout: float = 30.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return False


# --------------------------------------------------------------------------
# The reproducer: a CLI seat's durable job was refused outright.
# --------------------------------------------------------------------------


def test_cli_seat_durable_job_is_accepted_not_refused(seat, monkeypatch):
    """The refusal this closes. Before the seam, this POST answered 400.

    ``kind`` is the server's own answer about what it will run, and a receipt is
    not a result: ``status`` is queued and ``output_text`` is empty here.
    """
    _user, chat, client = seat
    _wire(monkeypatch, _echo_config())
    response, data = _submit(client, chat)
    assert response.status_code == 202, response.data
    assert response.data["status"] == "queued"
    assert response.data["output_text"] == ""
    assert response.data["kind"] == "cli"
    # One canonical user row, written by ChatRepository at accept time.
    assert ChatMessage.objects.filter(sender="user", content=data["input"]).count() == 1


def test_receipt_reports_the_kind_the_server_resolved(seat, monkeypatch, blocker):
    """``api`` stays ``api``. A CLI seat is not relabelled by this seam."""
    _user, chat, client = seat
    _wire(monkeypatch, _echo_config())
    response, _data = _submit(client, chat)
    assert response.data["kind"] == "cli"
    assert ChatJob.objects.get().params["durable_kind"] == "cli"
    # A server-owned key never reaches a harness: run_job pops it before the
    # params are handed to the blueprint.
    calls = _wire(monkeypatch, _echo_config())
    _run_job(str(response.data["id"]), blocker, monkeypatch)
    assert ChatJob.objects.get().status == "completed"
    assert calls and all("durable_kind" not in params for params in calls), calls


@pytest.mark.parametrize(
    "base,expected",
    [
        (CliKindBase, "cli"),
        (ApiKindBase, "api"),
        (TeamKindBase, None),
        (RemoteKindBase, None),
    ],
)
def test_direct_kind_base_decides_the_durable_kind(base, expected):
    """The instance is a signal too: a custom CLI blueprint id routes by class.

    ``resolve_chat_blueprint_id`` cannot recognise a plugin's own recipe id, so
    refusing on the id alone would refuse a real CLI seat.
    """
    kind, _reason = chat_jobs.durable_seat_kind(
        base(blueprint_id="probe"), seat_id="seat-without-a-cli-name"
    )
    assert kind == expected


@pytest.mark.parametrize(
    "declared,fragment",
    [
        (TeamKindBase, "member seat"),
        (RemoteKindBase, "remote harness"),
        (object, "interactive turn"),
    ],
)
def test_kinds_without_one_owned_turn_are_refused_with_a_reason(declared, fragment):
    """Fail closed, and say what to do instead.

    The old sentence ("API seats only") named no alternative and no kind, so an
    operator could not act on it. Each refusal names the harness and the route.
    """
    kind, reason = chat_jobs.durable_seat_kind(
        declared(blueprint_id="probe") if declared is not object else object(),
        seat_id="x",
    )
    assert kind is None
    assert fragment in reason


def test_named_cli_seat_behind_the_router_is_a_cli_turn():
    """An API-kind recipe asked to delegate to a CLI is still a CLI turn.

    ``api_agent`` resolves to the ``chatbot`` recipe, so the blueprint class is
    an ``ApiKindBase`` even when the resolved turn runs on a host CLI. Its
    cancellation and its side effects are the CLI ones, so the kind must be too.
    """
    def api_seat():
        return ApiKindBase(blueprint_id="api_agent")

    assert chat_jobs.durable_seat_kind(
        api_seat(), seat_id="api_agent", params={"cli": "opencode"}
    ) == ("cli", "")
    assert chat_jobs.durable_seat_kind(api_seat(), seat_id="api_agent") == ("api", "")
    # ``opencode_agent`` names a catalog CLI, so the live resolver routes it to
    # the CLI recipe even though no blueprint instance has been built yet.
    assert chat_jobs.durable_seat_kind(api_seat(), seat_id="opencode_agent") == ("cli", "")


def test_rest_refusal_is_a_400_with_the_reason_and_no_canonical_write(seat, monkeypatch):
    _user, chat, client = seat
    monkeypatch.setattr(
        "swarm.views.utils.get_blueprint_instance",
        AsyncMock(return_value=RemoteKindBase(blueprint_id="remote_harness")),
    )
    response, _data = _submit(client, chat)
    assert response.status_code == 400
    assert "remote harness" in str(response.data)
    assert not ChatJob.objects.exists()
    assert not ChatMessage.objects.exists()


# --------------------------------------------------------------------------
# Lifecycle through the real CLI turn.
# --------------------------------------------------------------------------


def test_completed_turn_lands_in_canonical_history(seat, monkeypatch, blocker):
    """The whole chain: real CLI process → receipt → ChatMessage row."""
    # This legacy exact-output assertion is for a bare CLI prompt; timestamp
    # decoration is independently covered by the time-awareness suite.
    monkeypatch.setattr(
        "swarm.core.time_awareness.is_time_awareness_enabled",
        lambda _agent_id=None: False,
    )
    _user, chat, client = seat
    _wire(monkeypatch, _echo_config())
    response, _data = _submit(client, chat)
    _run_job(str(response.data["id"]), blocker, monkeypatch)
    job = ChatJob.objects.get()
    assert job.status == "completed", job.error
    assert job.output_text.strip() == "ECHO: count to three"
    answer = ChatMessage.objects.get(sender="assistant")
    assert answer.content.strip() == "ECHO: count to three"


def test_workspace_is_minted_under_the_configured_root(seat, monkeypatch, blocker, workspaces):
    """Proof the CLI's cwd was the per-run directory the owner mints.

    Read from the invocation the adapter actually built, because a comment is
    not evidence and a substring is not a bound.
    """
    _user, chat, client = seat
    _wire(monkeypatch, _echo_config())
    seen: list[str] = []
    original = CliAgentBlueprint._run_cli_turn_in_workdir

    async def spy(self, messages, params, prompt, workdir, **kwargs):
        seen.append(str(workdir))
        async for chunk in original(self, messages, params, prompt, workdir, **kwargs):
            yield chunk

    monkeypatch.setattr(CliAgentBlueprint, "_run_cli_turn_in_workdir", spy)
    response, _data = _submit(client, chat)
    _run_job(str(response.data["id"]), blocker, monkeypatch)
    assert len(seen) == 1
    assert os.path.realpath(seen[0]).startswith(os.path.realpath(workspaces) + os.sep)
    assert os.path.realpath(seen[0]) != os.path.realpath(os.getcwd())


def test_native_binding_is_persisted_under_the_authenticated_owner(seat, monkeypatch, blocker):
    """A native CLI session minted by a background turn is the conversation's.

    Persisted under the *owner's* key and the seat, not under the ``_api``
    fallback that an unkeyed durable request would get — that is what makes the
    next live turn in the same chat able to resume it, and what makes the stop
    able to name one process.
    """
    from swarm.core.chat_store import user_key_for
    from swarm.core.cli_sessions import get_cli_session, put_cli_session

    _user, chat, client = seat
    _wire(monkeypatch, _echo_config())
    # A seat whose CLI reports a session id, which is what gets persisted.
    seeded = put_cli_session(
        user_key_for(_user), "echo_agent", "echo",
        conversation_id="cli-job-thread", session_id="native-session-1",
    )
    del seeded
    assert get_cli_session(
        user_key_for(_user), "echo_agent", "echo", conversation_id="cli-job-thread"
    ) == "native-session-1"
    response, _data = _submit(client, chat)
    _run_job(str(response.data["id"]), blocker, monkeypatch)
    assert ChatJob.objects.get().status == "completed"
    # Still readable under the same key after the turn: the durable turn did not
    # fork the conversation's native binding onto some other identity.
    assert get_cli_session(
        user_key_for(_user), "echo_agent", "echo", conversation_id="cli-job-thread"
    ) == "native-session-1"


def test_request_params_cannot_rekey_the_seat_or_the_thread(seat, monkeypatch, blocker):
    """Identity comes from the owned conversation, not from the request.

    A durable request is caller-supplied JSON. If its ``agent`` /
    ``conversation_id`` / ``user_key`` survived, one authenticated caller could
    aim its background turn at another seat's or another thread's native CLI
    session. The stamp is applied last, over whatever the request carried.
    """
    _user, chat, client = seat
    _wire(monkeypatch, _echo_config())
    response, _data = _submit(
        client, chat,
        params={"agent": "someone-else", "conversation_id": "someone-elses-thread", "user_key": "u99"},
    )
    calls: list[dict] = []
    original = CliAgentBlueprint.run

    async def spy(self, messages, **kwargs):
        calls.append(dict(self._params))
        async for chunk in original(self, messages, **kwargs):
            yield chunk

    monkeypatch.setattr(CliAgentBlueprint, "run", spy)
    _run_job(str(response.data["id"]), blocker, monkeypatch)
    assert ChatJob.objects.get().status == "completed"
    assert len(calls) == 1
    assert calls[0]["agent"] == "echo_agent"
    assert calls[0]["agent_id"] == "echo_agent"
    assert calls[0]["conversation_id"] == "cli-job-thread"
    assert calls[0]["user_key"] != "u99"


def test_a_failing_cli_stays_a_failure_and_stores_no_answer(seat, monkeypatch, blocker):
    """A non-zero CLI exit is a failed job, not an empty success."""
    _user, chat, client = seat
    _wire(monkeypatch, {
        "cli_agents": {
            "boom": {
                "cmd": [PY, "-c", "import sys; sys.stderr.write('no seat'); sys.exit(3)", "{prompt}"],
            },
        },
        "cli_fusion": {"default_cli": "boom"},
    })
    response, _data = _submit(client, chat)
    _run_job(str(response.data["id"]), blocker, monkeypatch)
    job = ChatJob.objects.get()
    assert job.status == "failed"
    assert not ChatMessage.objects.filter(sender="assistant").exists()


def test_restart_interruption_records_honestly_and_never_replays(seat, monkeypatch):
    """A lost lease is ``interrupted`` and is not re-run.

    Re-running a turn that may already have acted outside the chat is the one
    thing a durable receipt must never do on its own.
    """
    _user, chat, client = seat
    _wire(monkeypatch, _echo_config())
    response, _data = _submit(client, chat)
    ChatJob.objects.update(status="running", lease_expires_at=timezone.now())
    read = client.get(f"/v1/chat/jobs/{response.data['id']}/")
    assert read.data["status"] == "interrupted"
    assert "not replayed" in read.data["error"]
    assert not ChatMessage.objects.filter(sender="assistant").exists()


def test_the_client_may_go_away_mid_turn(seat, monkeypatch, blocker):
    """Server-owned work survives the client that submitted it."""
    _user, chat, client = seat
    _wire(monkeypatch, _echo_config())
    response, _data = _submit(client, chat)
    entered = threading.Event()

    original = CliAgentBlueprint.run

    async def slow(self, messages, **kwargs):
        entered.set()
        async for chunk in original(self, messages, **kwargs):
            yield chunk

    monkeypatch.setattr(CliAgentBlueprint, "run", slow)
    worker = _run_worker(str(response.data["id"]), blocker, monkeypatch)
    assert entered.wait(30)
    client.force_authenticate(user=None)
    worker.join(60)
    assert not worker.is_alive()
    assert ChatJob.objects.get().status == "completed"
    assert ChatMessage.objects.filter(sender="assistant").exists()


# --------------------------------------------------------------------------
# One writer per native thread: a live turn's session is forked, not resumed.
# --------------------------------------------------------------------------

# A stand-in ``claude`` that records the argv it was handed and answers. It is a
# real executable on PATH rather than a rewritten ``cmd``, so the assembled argv
# is byte-identical to production -- including where the resume/fork argv lands.
_RECORDING_CLI_STUB = """\
#!{python}
import sys

with open({sentinel!r}, "a") as _fh:
    _fh.write("\\x00".join(sys.argv[1:]) + "\\n")
# A JSON answer carrying a session id, so a turn that is allowed to record one
# actually does: a stub that reported none would leave "did this run overwrite
# the live binding?" unfalsifiable, because nothing would have been written.
print('{{"session_id": "forked-session-9", "result": %r}}' % ({answer!r},))
sys.exit({exit_code})
"""


def _recording_cli_config(
    tmp_path, monkeypatch, *, name: str = "claude",
    answer: str = "ECHO: answered", ok: bool = True,
) -> pathlib.Path:
    """Put a recording stub named ``name`` on PATH; return its argv log.

    The catalog cmd is used unchanged so ``resume_insert`` / ``resume_argv`` /
    ``fork_argv`` come from the real table. ``claude`` is chosen because it
    declares a resume argv and **no** ``fork_argv`` -- the harness shape the
    adapter's lock refusal cannot help with, because there is no lock to refuse.
    """
    sentinel = tmp_path / f"{name}.argvlog"
    bindir = tmp_path / "stubbin"
    bindir.mkdir(exist_ok=True)
    if os.name == "nt":
        script = bindir / f"{name}_stub.py"
        script.write_text(
            _RECORDING_CLI_STUB.format(
                python=PY,
                sentinel=str(sentinel),
                answer=answer,
                exit_code=0 if ok else 1,
            ),
            encoding="utf-8",
        )
        stub = bindir / f"{name}.cmd"
        stub.write_text(f'@echo off\r\n"{PY}" "{script}" %*\r\n', encoding="utf-8")
    else:
        stub = bindir / name
        stub.write_text(
            _RECORDING_CLI_STUB.format(
                python=PY,
                sentinel=str(sentinel),
                answer=answer,
                exit_code=0 if ok else 1,
            ),
            encoding="utf-8",
        )
        stub.chmod(0o755)
    monkeypatch.setenv("PATH", f"{bindir}{os.pathsep}{os.environ.get('PATH', '')}")
    return sentinel


def _cli_config(name: str) -> dict:
    from swarm.core import cli_catalog

    entry = dict(cli_catalog.catalog_entry(name) or {})
    # ``json:.result`` reads the stub's ``result`` as the answer and its
    # ``session_id`` as a minted native session, which is what makes the
    # "did the fork overwrite the live binding?" question falsifiable.
    entry["parse"] = "json:.result"
    entry["timeout"] = 30
    return {"cli_agents": {name: entry}, "cli_fusion": {"default_cli": name}}


def _spawned_argv(sentinel: pathlib.Path) -> list[str]:
    lines = sentinel.read_text(encoding="utf-8").splitlines()
    return lines[0].split("\x00") if lines else []


def _seed_native_session(user, name: str, session_id: str = "native-session-1") -> str:
    from swarm.core.chat_store import user_key_for
    from swarm.core.cli_sessions import get_cli_session, put_cli_session

    key = user_key_for(user)
    put_cli_session(key, "echo_agent", name, conversation_id="cli-job-thread", session_id=session_id)
    assert get_cli_session(key, "echo_agent", name, conversation_id="cli-job-thread") == session_id
    return key


def test_a_durable_job_forks_a_native_session_a_live_turn_is_holding(
    seat, monkeypatch, blocker, tmp_path
):
    """The original failure: two processes, one native thread.

    A durable job and an interactive turn on the same conversation read the
    **same** stored session id. For ``codex`` the adapter's writer-lock refusal
    stops the second writer; for every other harness there is no lock, so before
    this guard the job replayed the id and two processes wrote one thread. The
    durable job is what makes the collision ordinary: it exists precisely to run
    while the operator keeps using the conversation.

    Asserted on the argv the real child actually received, not on a flag: the
    stored id must not appear on the command line at all.
    """
    from swarm.core.cli_run_registry import register_cli_run, unregister_cli_run
    from swarm.core.proc import group_id

    _user, chat, client = seat
    sentinel = _recording_cli_config(tmp_path, monkeypatch)
    key = _seed_native_session(_user, "claude")
    _wire(monkeypatch, _cli_config("claude"))
    # A live registered CLI child on this exact conversation -- the state a real
    # interactive turn leaves behind.
    live = subprocess.Popen([PY, "-c", "import time; time.sleep(60)"], start_new_session=True)
    token = register_cli_run(
        user_key=key, agent_id="echo_agent",
        conversation_id="cli-job-thread", pid=live.pid, pgid=group_id(live.pid),
    )
    try:
        response, _data = _submit(client, chat, params={"cli": "claude"})
        _run_job(str(response.data["id"]), blocker, monkeypatch)
        job = ChatJob.objects.get()
        assert job.status == "completed", job.error
        argv = _spawned_argv(sentinel)
        assert argv, "the seat never really launched"
        assert "native-session-1" not in argv, argv
        assert "--resume" not in argv, argv
        # The answer still lands in canonical history: forking is about the
        # thread, not about losing the work.
        assert ChatMessage.objects.filter(sender="assistant", content__contains="answered").exists()
    finally:
        unregister_cli_run(token)
        if live.poll() is None:
            live.terminate()
        live.wait(10)


def test_the_same_job_still_resumes_when_no_live_process_holds_the_thread(
    seat, monkeypatch, blocker, tmp_path
):
    """The negative control. Without it the guard above proves nothing.

    Same seat, same stored id, no registered process: the resume must still
    happen, or the fork would have quietly become "this seat never resumes".
    """
    _user, chat, client = seat
    sentinel = _recording_cli_config(tmp_path, monkeypatch)
    _seed_native_session(_user, "claude")
    _wire(monkeypatch, _cli_config("claude"))
    response, _data = _submit(client, chat, params={"cli": "claude"})
    _run_job(str(response.data["id"]), blocker, monkeypatch)
    assert ChatJob.objects.get().status == "completed"
    argv = _spawned_argv(sentinel)
    assert "--resume" in argv, argv
    assert "native-session-1" in argv, argv


def test_a_fork_never_writes_its_new_session_over_the_live_binding(
    seat, monkeypatch, blocker, tmp_path
):
    """The binding stays the live turn's, so the next live turn resumes it.

    Recording the forked id would point the next interactive turn at the
    background thread, and ``get_cli_session`` falls back to an agent-wide
    newest-first scan, so it would leak into other conversations too.
    """
    from swarm.core.cli_run_registry import register_cli_run, unregister_cli_run
    from swarm.core.cli_sessions import get_cli_session
    from swarm.core.proc import group_id

    _user, chat, client = seat
    _recording_cli_config(tmp_path, monkeypatch)
    key = _seed_native_session(_user, "claude")
    _wire(monkeypatch, _cli_config("claude"))
    live = subprocess.Popen([PY, "-c", "import time; time.sleep(60)"], start_new_session=True)
    token = register_cli_run(
        user_key=key, agent_id="echo_agent",
        conversation_id="cli-job-thread", pid=live.pid, pgid=group_id(live.pid),
    )
    try:
        response, _data = _submit(client, chat, params={"cli": "claude"})
        _run_job(str(response.data["id"]), blocker, monkeypatch)
        assert ChatJob.objects.get().status == "completed"
        assert get_cli_session(
            key, "echo_agent", "claude", conversation_id="cli-job-thread"
        ) == "native-session-1"
    finally:
        unregister_cli_run(token)
        if live.poll() is None:
            live.terminate()
        live.wait(10)


def test_the_fork_is_told_on_the_wire_not_only_in_the_argv(
    seat, monkeypatch, blocker, tmp_path
):
    """The operator can see why, from the same stream every other notice uses.

    An argv assertion is invisible to a person. The fork line is emitted as a
    session-notice chunk, which is how the interactive WebUI turn already renders
    it and records it as a transcript status row; the durable worker consumes the
    same stream and keeps only the final answer, exactly as it does for the
    workspace-gone guard. What is pinned here is therefore the chunk stream and
    the recogniser, not a ``ChatMessage`` row -- and the assertion that the
    generic "Started a new …" line is *not* emitted as well.
    """
    from swarm.core.chat_transcript import is_new_cli_session_notice
    from swarm.core.cli_run_registry import register_cli_run, unregister_cli_run
    from swarm.core.proc import group_id

    _user, chat, client = seat
    _recording_cli_config(tmp_path, monkeypatch)
    key = _seed_native_session(_user, "claude")
    _wire(monkeypatch, _cli_config("claude"))
    chunks: list[dict] = []
    original = CliAgentBlueprint.run

    async def spy(self, messages, **kwargs):
        async for chunk in original(self, messages, **kwargs):
            chunks.append(chunk)
            yield chunk

    monkeypatch.setattr(CliAgentBlueprint, "run", spy)
    live = subprocess.Popen([PY, "-c", "import time; time.sleep(60)"], start_new_session=True)
    token = register_cli_run(
        user_key=key, agent_id="echo_agent",
        conversation_id="cli-job-thread", pid=live.pid, pgid=group_id(live.pid),
    )
    try:
        response, _data = _submit(client, chat, params={"cli": "claude"})
        _run_job(str(response.data["id"]), blocker, monkeypatch)
        assert ChatJob.objects.get().status == "completed"
        notices = [
            chunk for chunk in chunks
            if isinstance(chunk, dict) and chunk.get("session_notice")
        ]
        forked = [c for c in notices if "session on this thread is busy" in str(c.get("content"))]
        assert len(forked) == 1, [c.get("content") for c in notices]
        assert forked[0].get("resumed") is False
        assert forked[0].get("session_forked") is True
        assert is_new_cli_session_notice(forked[0]["content"]) is True
        # One sentence, said once: the generic line must not ride alongside it.
        assert not [
            c for c in notices
            if str(c.get("content", "")).startswith("Started a new claude session")
        ], [c.get("content") for c in notices]
    finally:
        unregister_cli_run(token)
        if live.poll() is None:
            live.terminate()
        live.wait(10)


def test_a_failed_fork_still_leaves_the_live_binding_alone(
    seat, monkeypatch, blocker, tmp_path
):
    """The recovery path must not delete a binding this turn does not own.

    ``should_recover_cli_session`` drops the stored id and retries once fresh,
    which is right for a resume and destructive for a fork: the id it would drop
    belongs to the live process, and the retry would then run a second time while
    that process is still writing the thread. The stub fails with the wording a
    harness reports a pruned session in, so the classifier really does fire.

    Without the exclusion the turn would answer with a *second* attempt and the
    live binding would be gone; with it, the failure is reported as one failure.
    """
    from swarm.core.chat_store import user_key_for
    from swarm.core.cli_run_registry import register_cli_run, unregister_cli_run
    from swarm.core.cli_session_error import should_recover_cli_session
    from swarm.core.cli_sessions import get_cli_session
    from swarm.core.proc import group_id

    # The classifier is the premise of this test, asserted first: if the wording
    # stops being classified as a missing session the case would pass vacuously.
    assert should_recover_cli_session("Error: session not found", session_id="s") is True

    _user, chat, client = seat
    _recording_cli_config(tmp_path, monkeypatch, answer="Error: session not found", ok=False)
    key = _seed_native_session(_user, "claude")
    _wire(monkeypatch, _cli_config("claude"))
    calls: list[str] = []
    original = CliAgentBlueprint.run

    async def spy(self, messages, **kwargs):
        calls.append("turn")
        async for chunk in original(self, messages, **kwargs):
            yield chunk

    monkeypatch.setattr(CliAgentBlueprint, "run", spy)
    live = subprocess.Popen([PY, "-c", "import time; time.sleep(60)"], start_new_session=True)
    token = register_cli_run(
        user_key=key, agent_id="echo_agent",
        conversation_id="cli-job-thread", pid=live.pid, pgid=group_id(live.pid),
    )
    try:
        response, _data = _submit(client, chat, params={"cli": "claude"})
        _run_job(str(response.data["id"]), blocker, monkeypatch)
        job = ChatJob.objects.get()
        assert job.status == "failed", job.status
        assert get_cli_session(
            key, "echo_agent", "claude", conversation_id="cli-job-thread"
        ) == "native-session-1"
        assert get_cli_session(
            user_key_for(_user), "echo_agent", "claude", conversation_id="cli-job-thread"
        ) == "native-session-1"
    finally:
        unregister_cli_run(token)
        if live.poll() is None:
            live.terminate()
        live.wait(10)


# --------------------------------------------------------------------------
# Cancellation: one owned process, and only that one.
# --------------------------------------------------------------------------


def test_stop_terminates_this_jobs_own_process_and_reports_cancelled(seat, monkeypatch, blocker):
    """A CLI turn is silent between chunks, so the stop has to reach the process.

    Waiting for the turn to produce a chunk would leave the operator's stop
    unread for minutes. The stop goes to ``cli_run_registry`` — the existing
    owner the rail's Terminate already uses — scoped to this job's
    ``(user_key, seat, conversation)``.
    """
    from swarm.core.chat_store import user_key_for
    from swarm.core.cli_run_registry import is_cli_run_running

    _user, chat, client = seat
    _wire(monkeypatch, _sleeping_config())
    response, _data = _submit(client, chat)
    worker = _run_worker(str(response.data["id"]), blocker, monkeypatch)
    try:
        assert _await(lambda: is_cli_run_running(
            user_key_for(_user), "echo_agent", conversation_id="cli-job-thread"
        ))
        cancel = client.post(f"/v1/chat/jobs/{response.data['id']}/cancel/")
        assert cancel.status_code == 200
        # A cancel answer is a *request*, not a confirmed stop.
        assert cancel.data["cancel_requested"] is True
        assert cancel.data["status"] in {"queued", "running", "cancelled"}
        # The stop is **immediate**, not left to the next heartbeat: the worker
        # only polls every LEASE_SECONDS / 3 (20s), so a bound well under that
        # can only be met by the cancel request reaching the run registry itself.
        assert _await(
            lambda: not is_cli_run_running(
                user_key_for(_user), "echo_agent", conversation_id="cli-job-thread"
            ),
            timeout=8.0,
        ), "the cancel request did not reach the registered process group"
        worker.join(60)
        assert not worker.is_alive()
        assert ChatJob.objects.get().status == "cancelled"
        assert not ChatMessage.objects.filter(sender="assistant").exists()
        assert not is_cli_run_running(
            user_key_for(_user), "echo_agent", conversation_id="cli-job-thread"
        )
    finally:
        worker.join(30)


def test_a_stop_does_not_reach_another_conversations_process(seat, monkeypatch, blocker):
    """Only a pid this process registered for this conversation is signalled.

    A foreign ``sleep`` is registered against a different conversation under the
    same authenticated owner, which is the nearest miss available: same user,
    same seat, different thread.
    """
    from swarm.core.chat_store import user_key_for
    from swarm.core.cli_run_registry import (
        is_cli_run_running,
        register_cli_run,
        unregister_cli_run,
    )

    _user, chat, client = seat
    _wire(monkeypatch, _sleeping_config())
    response, _data = _submit(client, chat)
    worker = _run_worker(str(response.data["id"]), blocker, monkeypatch)
    # Its own session, exactly as ``proc.spawn_kwargs`` gives a real adapter's
    # child. Without it this child shares the test runner's process group, so an
    # unscoped stop would signal the harness instead of failing an assertion.
    foreign = subprocess.Popen([PY, "-c", "import time; time.sleep(60)"], start_new_session=True)
    token = register_cli_run(
        user_key=user_key_for(_user), agent_id="echo_agent",
        conversation_id="a-different-thread", pid=foreign.pid,
    )
    try:
        assert _await(lambda: is_cli_run_running(
            user_key_for(_user), "echo_agent", conversation_id="cli-job-thread"
        ))
        client.post(f"/v1/chat/jobs/{response.data['id']}/cancel/")
        worker.join(60)
        assert not worker.is_alive()
        assert ChatJob.objects.get().status == "cancelled"
        assert foreign.poll() is None, "a stop reached another conversation's process"
    finally:
        unregister_cli_run(token)
        if foreign.poll() is None:
            foreign.terminate()
        foreign.wait(10)


def test_stop_on_an_api_job_never_touches_a_cli_process(seat, monkeypatch):
    """The API durable path is unchanged: its cancel stays a flag.

    ``cancel_job`` asks the run registry to stop a process **only** for a job
    recorded as a CLI turn, so an API receipt cannot start killing things.
    """
    _user, chat, client = seat
    # The job's seat must be the conversation's seat, which is the check that
    # keeps one owner's receipt from naming another's seat.
    ChatConversation.objects.filter(pk=chat.pk).update(agent_id="api_agent")
    chat.refresh_from_db()

    class _ApiSeat(ApiKindBase):
        async def run(self, messages, **kwargs):  # pragma: no cover - not run here
            yield {"messages": [{"role": "assistant", "content": "unused"}], "final": True}

    _wire(monkeypatch, factory=lambda: _ApiSeat(blueprint_id="api_agent"))
    response, _data = _submit(client, chat, model="api_agent", agent_id="api_agent")
    assert response.data["kind"] == "api"
    called = MagicMock()
    monkeypatch.setattr(chat_jobs, "request_owned_cli_termination", called)
    client.post(f"/v1/chat/jobs/{response.data['id']}/cancel/")
    called.assert_not_called()


def test_cancel_without_a_resolvable_owner_claims_nothing(seat, monkeypatch):
    """Fail closed: an unowned job stops nothing and still records the request.

    A job whose owner key cannot be resolved has no process of ours to signal,
    and inventing one would be a kill aimed at nothing.
    """
    _user, chat, client = seat
    _wire(monkeypatch, _echo_config())
    response, _data = _submit(client, chat)
    job = ChatJob.objects.get()
    monkeypatch.setattr(chat_jobs, "_job_turn_owner", lambda candidate: None)
    assert chat_jobs.request_owned_cli_termination(job) == "not_running"


# --------------------------------------------------------------------------
# A defect this path found by executing it, not by reading it.
# --------------------------------------------------------------------------


def test_run_owner_unbinds_when_the_generator_is_closed_from_another_context():
    """``Token.reset`` refuses a foreign context; the turn must survive that.

    ``_consume_blueprint`` stops iterating on the final chunk and the suspended
    ``CliAgentBlueprint.run`` is finalised later, by ``asyncio.run``'s shutdown
    hook, on a task of its own. The measured result of raising there was a
    ``ValueError`` out of the generator's ``finally`` which, during a
    cancellation, replaced the ``CancelledError`` and left the run owner bound.

    What this case claims, and no more: **nothing is raised**. It binds inside a
    throwaway copy of the context, so the value never reaches the context it then
    reads back — it could not have detected a lost restore even then, which is
    exactly what happened. The restore is asserted where the binding is
    observable in ``tests/core/test_cli_run_owner_binding.py``.
    """
    box: dict = {}
    contextvars.copy_context().run(
        lambda: box.setdefault("token", bind_run_owner(
            {"user_key": "u1", "agent_id": "echo_agent", "conversation_id": "t1"}
        ))
    )
    reset_run_owner(box["token"])
    assert current_run_owner() is None


@pytest.mark.parametrize("route", [
    {"cmd": ["grok", "-p={prompt}"]},
    {"cmd": ["gemini", "-p={prompt}"], "env": {"OPENAI_BASE_URL": "https://api.x.ai/v1"}},
])
def test_known_retired_route_is_refused_before_receipt_or_history(seat, monkeypatch, route):
    _, chat, client = seat
    _wire(monkeypatch, {"cli_agents": {"neutral": route}, "cli_fusion": {"default_cli": "neutral"}})
    response, _data = _submit(client, chat, params={"cli": "neutral"})
    assert response.status_code == 400, response.data
    assert "authorization" in str(response.data)
    assert not ChatJob.objects.exists()
    assert not ChatMessage.objects.filter(sender="user").exists()
    chat_jobs.spawn_job.assert_not_called()


def test_queued_safe_route_cannot_be_rebound_to_retired_provider(seat, monkeypatch, blocker):
    _, chat, client = seat
    _wire(monkeypatch, _echo_config())
    response, _data = _submit(client, chat, params={"cli": "echo"})
    assert response.status_code == 202, response.data
    # Operator changes the route before its worker claims it. No replay/fallback.
    _wire(monkeypatch, {"cli_agents": {"echo": {"cmd": ["grok", "-p={prompt}"]}}})
    _run_job(str(response.data["id"]), blocker, monkeypatch)
    job = ChatJob.objects.get()
    assert job.status == "failed" and "authorization" in job.error
    assert not ChatMessage.objects.filter(sender="assistant").exists()


def _api_route_factory(profile, calls, *, default="safe"):
    config = {
        "llm": {
            "safe": {"provider": "openai", "model": "local-orchestration",
                     "base_url": "http://127.0.0.1:8000/v1", "api_key": "fixture"},
            "legacy": {"provider": "openai", "model": "unlisted",
                       "base_url": "https://api.x.ai/v1", "api_key": "fixture"},
        },
        "settings": {"default_llm_profile": default},
    }

    class _ActualApiSeat(ApiKindBase):
        async def run(self, messages, **kwargs):
            calls.append("executed")
            yield {"messages": [{"role": "assistant", "content": "fixture answer"}], "final": True}

    def factory():
        bp = _ActualApiSeat(blueprint_id="api_agent", config=config)
        if profile is not None:
            bp.llm_profile_name = profile
        return bp

    return factory


@pytest.mark.parametrize("profile,default", [("legacy", "safe"), ("grok-unknown", "safe"), (None, "legacy")])
def test_known_grok_api_profile_refused_before_durable_receipt(seat, monkeypatch, profile, default):
    _, chat, client = seat
    chat.agent_id = "api_agent"
    chat.save(update_fields=["agent_id"])
    calls = []
    _wire(monkeypatch, factory=_api_route_factory(profile, calls, default=default))
    response, _data = _submit(client, chat, model="api_agent", agent_id="api_agent")
    assert response.status_code == 400, response.data
    assert "authorization" in str(response.data)
    assert not ChatJob.objects.exists() and not ChatMessage.objects.filter(sender="user").exists()
    assert not calls
    chat_jobs.spawn_job.assert_not_called()


def test_safe_api_profile_does_not_inherit_forbidden_default_and_worker_drift_refuses(seat, monkeypatch, blocker):
    _, chat, client = seat
    chat.agent_id = "api_agent"
    chat.save(update_fields=["agent_id"])
    calls = []
    # A safe current effective profile wins; the mere presence of a separate
    # saved Grok profile/default does not disable unrelated API seats.
    _wire(monkeypatch, factory=_api_route_factory("safe", calls, default="legacy"))
    response, _data = _submit(client, chat, model="api_agent", agent_id="api_agent")
    assert response.status_code == 202, response.data
    _wire(monkeypatch, factory=_api_route_factory("legacy", calls))
    _run_job(str(response.data["id"]), blocker, monkeypatch)
    job = ChatJob.objects.get()
    assert job.status == "failed" and "authorization" in job.error
    assert not calls and not ChatMessage.objects.filter(sender="assistant").exists()

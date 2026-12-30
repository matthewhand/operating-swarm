"""A CLI seat must run the CLI its rail id addresses, on every API surface.

``get_blueprint_instance`` is the one owner of per-request seat configuration: it
merges the caller's params with the seat's own answers — the CLI named by
``cli_from_rail_id``, designed-seat routing (``target_agent`` /
``routing_strategy``), a catalog remote's ``name`` / ``remote`` / ``op`` and the
seat's persisted sandbox opt-in — and hands the result to ``set_params`` once.

A second ``set_params`` call from an API view, carrying only the raw request
params, does not add anything: it replaces that merged dict. ``CliAgentBlueprint``
(and every other blueprint with this setter) then selects its adapter from a dict
with no ``cli`` key, so ``select_single_cli`` falls through to
``cli_fusion.default_cli`` — the installation default, not the seat the user
addressed. The same overwrite discards designed-seat, remote and sandbox defaults.

These tests drive the real resolver and a real HTTP request with a fake host CLI,
so "which CLI ran" is read from the argv the fake actually received rather than
inferred from the code. No paid model, no network.
"""

from __future__ import annotations

import json
import sys
from dataclasses import dataclass
from pathlib import Path

import pytest
from asgiref.sync import sync_to_async
from django.test import AsyncClient
from django.urls import reverse

from swarm.core import cli_catalog
from swarm.views import responses_views as rv
from swarm.views import utils as view_utils

# The CLI the rail id addresses, and a different one standing in for the
# installation's ``cli_fusion.default_cli``. Naming the default something other
# than the seat is what makes the overwrite observable: the two must never be
# confusable.
SEAT_CLI = "gemini"
DEFAULT_CLI = "codex"
SEAT_RAIL_ID = f"{SEAT_CLI}_agent"

# A fake host CLI. It records the argv it was handed under its own name, then
# answers in the shape the catalog's parse spec expects. The log path is baked
# into the script because the adapter trims the child environment to an
# allowlist, so an env var would not survive to the process.
_FAKE_CLI = '''\
import json, sys

LOG = {log!r}
NAME = {name!r}
with open(LOG, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"cli": NAME, "argv": sys.argv[1:]}}) + "\\n")

body = "RAN " + NAME
sid = "fake-" + NAME
blob = {{
    "session_id": sid, "sessionId": sid, "session": sid, "id": sid,
    "conversation_id": sid, "conversationId": sid, "thread_id": sid,
    "text": body, "response": body, "result": body, "message": body,
    "content": body, "output": body, "answer": body, "status": "ok",
}}
print(json.dumps(blob))
'''


@dataclass(frozen=True)
class CliHost:
    """A two-CLI host whose installation default is not the addressed seat."""

    log: Path
    workdir: Path

    def names(self) -> list[str]:
        """Which fake CLI ran, in order, read from their own argv logs."""
        if not self.log.is_file():
            return []
        return [
            json.loads(line)["cli"]
            for line in self.log.read_text(encoding="utf-8").splitlines()
            if line
        ]


def _fake_host_cli(tmp_path: Path, name: str, log: Path) -> dict:
    """A catalog-shaped entry whose binary is a local script that logs its argv.

    The catalog ``cmd`` is reused except for argv[0], so the argv the fake sees
    is the argv production would build for that CLI.
    """
    script = tmp_path / f"{name}.py"
    script.write_text(
        f"#!{sys.executable}\n" + _FAKE_CLI.format(log=str(log), name=name),
        encoding="utf-8",
    )
    script.chmod(0o755)
    exe_path = script
    if sys.platform == "win32":
        wrapper = tmp_path / f"{name}.cmd"
        wrapper.write_text(
            f'@echo off\r\n"{sys.executable}" "{script}" %*\r\n',
            encoding="utf-8",
        )
        exe_path = wrapper
    catalog = cli_catalog.CATALOG[name]
    entry = {
        "cmd": [str(exe_path), *catalog["cmd"][1:]],
        "parse": catalog.get("parse", "text"),
    }
    if catalog.get("prompt_mode"):
        entry["prompt_mode"] = catalog["prompt_mode"]
    if catalog.get("env_allowlist"):
        entry["env_allowlist"] = list(catalog["env_allowlist"])
    return entry


def _publish_blueprints(monkeypatch, table: dict) -> None:
    """Make ``table`` this host's blueprint discovery, isolated from real state."""

    # The seam is the accessor ``get_blueprint_instance`` reads the map through.
    # It is the sync accessor: the awaited ``@sync_to_async`` wrapper cannot be
    # reached from a Django sync view, because the view already runs on asgiref's
    # CurrentThreadExecutor and the wrapper would submit onto the thread it is
    # already on. See A-090 and views/utils.py::get_blueprint_instance.
    monkeypatch.setattr(view_utils, "get_available_blueprints_sync", lambda: table)
    monkeypatch.setattr(view_utils, "get_available_blueprints",
                        sync_to_async(lambda: table, thread_sensitive=True))
    monkeypatch.setattr(view_utils, "load_dynamic_registry", lambda: {})
    for module in ("swarm.views.responses_views", "swarm.views.chat_views"):
        monkeypatch.setattr(f"{module}.validate_model_access", lambda *a, **k: True)
    monkeypatch.setenv("SWARM_TEST_MODE", "1")
    monkeypatch.setenv("DJANGO_ALLOW_ASYNC_UNSAFE", "true")


@pytest.fixture
def responses_dir(tmp_path, monkeypatch):
    """Keep the persisted response records inside this test's tmp dir."""
    path = tmp_path / "responses"
    monkeypatch.setenv("SWARM_RESPONSES_DIR", str(path))
    return path


@pytest.fixture
def cli_host(tmp_path, monkeypatch):
    """A CLI host whose ``cli_fusion.default_cli`` differs from the seat's CLI."""
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint

    log = tmp_path / "argv.log"
    config = {
        "cli_agents": {
            SEAT_CLI: _fake_host_cli(tmp_path, SEAT_CLI, log),
            DEFAULT_CLI: _fake_host_cli(tmp_path, DEFAULT_CLI, log),
        },
        "cli_fusion": {"default_cli": DEFAULT_CLI},
    }

    def factory(*, blueprint_id):
        return CliAgentBlueprint(blueprint_id=blueprint_id, config=config)

    _publish_blueprints(
        monkeypatch,
        {"cli_agent": {"class_type": factory, "metadata": {"name": "cli_agent", "tags": []}}},
    )

    # A workspace that outlives the run: several catalog CLIs scope their
    # sessions to the workdir, and a per-run directory would make a stored id
    # unresumable for reasons that have nothing to do with CLI selection.
    workdir = tmp_path / "workspaces" / "seat"
    workdir.mkdir(parents=True)
    monkeypatch.setenv("SWARM_WORKSPACES_DIR", str(workdir.parent))
    return CliHost(log=log, workdir=workdir)


class _RecordingBlueprint:
    """A blueprint whose real setter shape replaces its params, and records them."""

    calls: list = []
    seen: dict | None = None

    def __init__(self, blueprint_id, config=None, **_kwargs):
        self.blueprint_id = blueprint_id
        self._config = config
        self.llm_profile_name = ""

    def set_params(self, params):
        type(self).calls.append(dict(params) if params is not None else None)
        self._params = dict(params or {})

    async def run(self, messages, **_kwargs):
        type(self).seen = dict(self._params)
        from swarm.blueprints.common.cli_fusion_support import message_chunk

        yield message_chunk("recorded", final=True)


@pytest.fixture
def recording(monkeypatch):
    """Publish ``_RecordingBlueprint`` under an id that resolves to itself."""
    _RecordingBlueprint.calls = []
    _RecordingBlueprint.seen = None
    _publish_blueprints(
        monkeypatch,
        {"plain_seat": {"class_type": _RecordingBlueprint, "metadata": {"name": "plain_seat", "tags": []}}},
    )
    return _RecordingBlueprint


def _record_params_of(real_class, seen: list):
    """A ``run`` stand-in that snapshots the params the real setter left behind."""

    async def fake_run(self, messages, **_kwargs):
        seen.append(dict(self._params))
        from swarm.blueprints.common.cli_fusion_support import message_chunk

        yield message_chunk("recorded turn", final=True)

    return fake_run


def _pin_llm_profile(monkeypatch, tmp_path) -> None:
    """Give API-backed blueprints a profile they can construct from.

    A placeholder provider profile, written to this test's own tmp dir. No
    credentials: the key is a literal, and no test in this file opens a socket.
    """
    config = {
        "llm": {
            "default": {
                "provider": "openai",
                "model": "gpt-4o-mini",
                "api_key": "sk-hermetic-seat-selection",
            }
        },
        "settings": {"default_llm_profile": "default"},
    }
    path = tmp_path / "swarm_config.json"
    path.write_text(json.dumps(config), encoding="utf-8")
    monkeypatch.setenv("SWARM_CONFIG_PATH", str(path))


async def _post_responses(**payload):
    client = AsyncClient()
    return await client.post(
        reverse("responses"),
        data=json.dumps(payload),
        content_type="application/json",
        SERVER_NAME="localhost",
    )


async def _post_completions(**payload):
    client = AsyncClient()
    return await client.post(
        reverse("chat_completions"),
        data=json.dumps(payload),
        content_type="application/json",
        SERVER_NAME="localhost",
    )


@pytest.mark.django_db(transaction=True)
class TestSeatCliSelection:
    """Every surface that runs a turn must keep the resolver's configuration."""

    @pytest.mark.asyncio
    async def test_chat_completions_runs_the_addressed_cli(self, cli_host):
        """The control: this view configures the instance exactly once."""
        response = await _post_completions(
            model=SEAT_RAIL_ID,
            messages=[{"role": "user", "content": "ping"}],
            stream=False,
            params={"workdir": str(cli_host.workdir)},
        )

        assert response.status_code == 200, response.content
        assert cli_host.names() == [SEAT_CLI]

    @pytest.mark.asyncio
    async def test_inline_responses_runs_the_addressed_cli(self, cli_host, responses_dir):
        response = await _post_responses(
            model=SEAT_RAIL_ID,
            input="ping",
            params={"workdir": str(cli_host.workdir)},
        )

        assert response.status_code == 200, response.content
        assert cli_host.names() == [SEAT_CLI]

    def test_background_responses_runs_the_addressed_cli(self, cli_host, responses_dir):
        """The durable/background worker resolves its own instance."""
        rv._run_background_response(
            "resp_seatcli",
            "seatcli",
            SEAT_RAIL_ID,
            [{"role": "user", "content": "ping"}],
            {"workdir": str(cli_host.workdir)},
            None,
        )

        assert cli_host.names() == [SEAT_CLI]

    @pytest.mark.asyncio
    async def test_inline_responses_honours_an_explicit_request_cli(
        self, cli_host, responses_dir
    ):
        """A caller-supplied ``cli`` still wins — the fix must not pin the seat."""
        response = await _post_responses(
            model=SEAT_RAIL_ID,
            input="ping",
            params={"cli": DEFAULT_CLI, "workdir": str(cli_host.workdir)},
        )

        assert response.status_code == 200, response.content
        assert cli_host.names() == [DEFAULT_CLI]


@pytest.mark.django_db(transaction=True)
class TestViewDoesNotReconfigureTheResolver:
    """The view must not configure the instance a second time.

    The resolver already applied the request params, so a second ``set_params``
    from the view can only discard what the resolver added.
    """

    @pytest.mark.asyncio
    async def test_inline_responses_sets_params_once(self, recording, responses_dir):
        await _post_responses(model="plain_seat", input="ping")

        assert len(recording.calls) == 1, recording.calls

    @pytest.mark.asyncio
    async def test_chat_completions_sets_params_once(self, recording):
        await _post_completions(
            model="plain_seat",
            messages=[{"role": "user", "content": "ping"}],
            stream=False,
        )

        assert len(recording.calls) == 1, recording.calls

    def test_background_responses_sets_params_once(self, recording, responses_dir):
        rv._run_background_response(
            "resp_once",
            "once",
            "plain_seat",
            [{"role": "user", "content": "ping"}],
            None,
            None,
        )

        assert len(recording.calls) == 1, recording.calls


@pytest.mark.django_db(transaction=True)
class TestResolverConfigurationSurvives:
    """What the resolver resolved is what the turn runs with."""

    @pytest.mark.asyncio
    async def test_designed_seat_routing_survives_to_the_turn(
        self, tmp_path, monkeypatch, responses_dir
    ):
        """A designed personality seat loses its direct target on the overwrite.

        The same defect with a wider blast radius than the CLI: without
        ``target_agent`` the router has no seat to bind and falls back to its own
        roster resolution.
        """
        from swarm.blueprints.agent_router.blueprint_agent_router import AgentRouterBlueprint

        # The router resolves an API profile before it will construct. Point it
        # at a hermetic fixture config; nothing here reaches a provider because
        # run() is replaced below.
        _pin_llm_profile(monkeypatch, tmp_path)
        seat = "api-demo-litellm"
        designs = tmp_path / "router_designs.json"
        designs.write_text(
            json.dumps(
                {
                    "agents": [
                        {
                            "agent_id": seat,
                            "name": "Demo Litellm",
                            "kind": "personality",
                            "instructions": "Be brief.",
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        monkeypatch.setenv("SWARM_ROUTER_DESIGNS", str(designs))
        seen: list[dict] = []
        monkeypatch.setattr(AgentRouterBlueprint, "run", _record_params_of(AgentRouterBlueprint, seen))
        _publish_blueprints(
            monkeypatch,
            {"agent_router": {"class_type": AgentRouterBlueprint, "metadata": {"name": "agent_router", "tags": []}}},
        )

        response = await _post_responses(
            model=seat, input="ping", params={"workdir": "/srv"}
        )

        assert response.status_code == 200, response.content
        assert len(seen) == 1, seen
        assert seen[0]["target_agent"] == seat
        assert seen[0]["routing_strategy"] == "direct"
        # The caller's own params survive too: the resolver merges, it does not
        # choose the request over the seat.
        assert seen[0]["workdir"] == "/srv"

    @pytest.mark.asyncio
    async def test_remote_seat_target_survives_to_the_turn(
        self, monkeypatch, responses_dir
    ):
        """A catalog remote id loses ``name`` / ``remote`` / ``op`` on the overwrite."""
        from swarm.blueprints.remote_harness.blueprint_remote_harness import (
            RemoteHarnessBlueprint,
        )

        seen: list[dict] = []
        monkeypatch.setattr(RemoteHarnessBlueprint, "run", _record_params_of(RemoteHarnessBlueprint, seen))
        _publish_blueprints(
            monkeypatch,
            {"remote_harness": {"class_type": RemoteHarnessBlueprint, "metadata": {"name": "remote_harness", "tags": []}}},
        )

        response = await _post_responses(model="hermes", input="ping")

        assert response.status_code == 200, response.content
        assert len(seen) == 1, seen
        assert seen[0]["remote"] == "hermes"
        assert seen[0]["name"] == "hermes"
        assert seen[0]["op"] == "send"

    @pytest.mark.asyncio
    async def test_seat_sandbox_opt_in_survives_to_the_turn(
        self, monkeypatch, responses_dir
    ):
        """The seat's persisted sandbox opt-in is resolver-owned configuration too."""
        from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint

        seat_sandbox = {"enabled": True, "image": "seat-image"}
        monkeypatch.setattr(
            view_utils,
            "_persisted_sandbox_param",
            lambda blueprint_id: dict(seat_sandbox),
        )
        seen: list[dict] = []
        monkeypatch.setattr(CliAgentBlueprint, "run", _record_params_of(CliAgentBlueprint, seen))
        _publish_blueprints(
            monkeypatch,
            {"cli_agent": {"class_type": CliAgentBlueprint, "metadata": {"name": "cli_agent", "tags": []}}},
        )

        response = await _post_responses(model=SEAT_RAIL_ID, input="ping")

        assert response.status_code == 200, response.content
        assert len(seen) == 1, seen
        assert seen[0]["sandbox"] == seat_sandbox
        # The CLI the rail id addressed, in the same dict.
        assert seen[0]["cli"] == SEAT_CLI


@pytest.mark.django_db(transaction=True)
class TestDurableChatJobKeepsResolverConfiguration:
    """The background job runner is the one surface left that reconfigured the instance.

    ``core.chat_jobs.run_job`` resolved its own instance through
    ``get_blueprint_instance`` — which merges the seat's own answers into
    ``effective_params`` and calls ``set_params`` once — and then called
    ``set_params(job.params)`` again with the raw request params. That second
    call adds nothing and can only replace the merged dict, so a designed seat
    lost its ``target_agent`` / ``routing_strategy`` and the job ran on the
    router's own roster resolution instead of the seat the operator addressed.

    This is the durable-job twin of the defect already fixed in
    ``responses_views``: same owner (``views.utils.get_blueprint_instance`` is the
    single configuration owner), same property, one call site left.
    """

    @staticmethod
    def _designed_seat(tmp_path, monkeypatch) -> str:
        """A designed personality seat whose routing the resolver must supply."""
        from swarm.blueprints.agent_router.blueprint_agent_router import AgentRouterBlueprint

        _pin_llm_profile(monkeypatch, tmp_path)
        seat = "api-demo-litellm"
        designs = tmp_path / "router_designs.json"
        designs.write_text(
            json.dumps(
                {
                    "agents": [
                        {
                            "agent_id": seat,
                            "name": "Demo Litellm",
                            "kind": "personality",
                            "instructions": "Be brief.",
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        monkeypatch.setenv("SWARM_ROUTER_DESIGNS", str(designs))
        _publish_blueprints(
            monkeypatch,
            {
                "agent_router": {
                    "class_type": AgentRouterBlueprint,
                    "metadata": {"name": "agent_router", "tags": []},
                }
            },
        )
        return seat

    @staticmethod
    def _job(seat: str, params: dict | None = None):
        """One queued durable job for the designed seat, owned by a real user."""
        import uuid
        from datetime import timedelta

        from django.contrib.auth import get_user_model
        from django.utils import timezone

        from swarm.models import ChatConversation, ChatJob

        user = get_user_model().objects.create_user(username=f"job-{uuid.uuid4().hex[:8]}")
        chat = ChatConversation.objects.create(
            conversation_id=f"job-chat-{uuid.uuid4().hex[:8]}",
            student=user,
            agent_id=seat,
        )
        return ChatJob.objects.create(
            owner=user,
            conversation=chat,
            request_id=uuid.uuid4(),
            fingerprint="f" * 64,
            model=seat,
            params=params or {},
            messages=[{"role": "user", "content": "ping"}],
            lease_expires_at=timezone.now() + timedelta(seconds=90),
        )

    def test_designed_seat_routing_survives_into_the_background_job(
        self, tmp_path, monkeypatch
    ):
        from swarm.blueprints.agent_router.blueprint_agent_router import AgentRouterBlueprint
        from swarm.core import chat_jobs

        seat = self._designed_seat(tmp_path, monkeypatch)
        calls: list[dict] = []
        original = AgentRouterBlueprint.set_params

        def counting(self, params):
            calls.append(dict(params or {}))
            return original(self, params)

        monkeypatch.setattr(AgentRouterBlueprint, "set_params", counting)
        seen: list[dict] = []
        monkeypatch.setattr(
            AgentRouterBlueprint, "run", _record_params_of(AgentRouterBlueprint, seen)
        )
        job = self._job(seat, params={"workdir": "/srv"})

        chat_jobs.run_job(job.pk)

        # The resolver is the only owner of seat configuration, so it configures
        # once and the turn keeps the merged dict.
        assert len(calls) == 1, calls
        assert len(seen) == 1, seen
        assert seen[0]["target_agent"] == seat
        assert seen[0]["routing_strategy"] == "direct"
        # The caller's own params survive too.
        assert seen[0]["workdir"] == "/srv"
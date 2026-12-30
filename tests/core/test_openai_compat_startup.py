"""Exercise OpenAI-compatible startup in fresh processes with synthetic credentials."""

import os
import subprocess
import sys
import textwrap
from pathlib import Path
from unittest.mock import Mock

import pytest

ROOT = Path(__file__).resolve().parents[2]
GENERIC = {
    "OPENAI_COMPAT_MODEL": "synthetic-generic-model",
    "OPENAI_COMPAT_API_BASE": "https://generic.example.invalid/v1",
    "OPENAI_COMPAT_API_KEY": "synthetic-generic-key",
}
LEGACY = {
    "OPENAI_BASE_URL": "https://legacy.example.invalid/v1",
    "OPENAI_API_KEY": "synthetic-legacy-key",
    "LITELLM_BASE_URL": "https://gateway.example.invalid/v1",
    "LITELLM_API_KEY": "synthetic-gateway-key",
}
MISSING_DIAGNOSTIC = (
    "Incomplete OpenAI-compatible connection. Set OPENAI_COMPAT_MODEL, OPENAI_COMPAT_API_BASE"
)


def _fresh_python(source, home, generic, expected):
    env = {
        "PATH": os.defpath,
        "HOME": str(home),
        "XDG_CONFIG_HOME": str(home / "config"),
        "XDG_DATA_HOME": str(home / "data"),
        "PYTHONPATH": str(ROOT / "src"),
        "PYTHONDONTWRITEBYTECODE": "1",
        "DJANGO_SETTINGS_MODULE": "swarm.settings",
        "DJANGO_DEBUG": "true",
        "SWARM_SKIP_DOTENV": "1",
        "SWARM_SKIP_DB_HEALTH": "1",
        "SWARM_PROCESS_ROLE": "command",
        "SWARM_ENABLE_AGENT_TRACING": "1",
        "EXPECTED_DIAGNOSTIC": expected,
        **__import__("tests.helpers.swarm_subprocess", fromlist=["windows_swarm_paths"]).windows_swarm_paths(home),
        **{k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP") if k in os.environ},
        **LEGACY,
        **generic,
    }
    result = subprocess.run(
        [sys.executable, "-c", textwrap.dedent(source)],
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=25,
    )
    output = result.stdout + result.stderr
    assert result.returncode == 0, output
    assert expected in output
    for value in (*LEGACY.values(), *generic.values()):
        assert value not in output


@pytest.mark.parametrize(
    ("generic", "diagnostic"),
    [
        ({"OPENAI_COMPAT_API_KEY": GENERIC["OPENAI_COMPAT_API_KEY"]}, MISSING_DIAGNOSTIC),
        (
            {**GENERIC, "OPENAI_COMPAT_API_BASE": "https://[synthetic-invalid-secret"},
            "OPENAI_COMPAT_API_BASE must be an HTTP(S) API base URL without user information.",
        ),
        (
            {**GENERIC, "OPENAI_COMPAT_API_BASE": "https://generic.example.invalid:bad-port/v1"},
            "OPENAI_COMPAT_API_BASE must be an HTTP(S) API base URL without user information.",
        ),
        (
            {**GENERIC, "OPENAI_COMPAT_API_BASE": "https://generic.😀.invalid/v1"},
            "OPENAI_COMPAT_API_BASE must be an HTTP(S) API base URL without user information.",
        ),
        (
            {**GENERIC, "OPENAI_COMPAT_API_BASE": "https://synthetic-user:synthetic-key@generic.example.invalid/v1"},
            "OPENAI_COMPAT_API_BASE must be an HTTP(S) API base URL without user information.",
        ),
        (
            {**GENERIC, "OPENAI_COMPAT_API_KEY": "synthetic-first\nsynthetic-second"},
            "OPENAI_COMPAT_API_KEY must use visible ASCII without whitespace.",
        ),
    ],
    ids=[
        "incomplete", "invalid-api-base", "invalid-api-base-port", "invalid-api-base-host",
        "invalid-api-base-userinfo", "invalid-key",
    ],
)
def test_malformed_environment_keeps_named_runner_and_blocks_default_runner(tmp_path, generic, diagnostic):
    _fresh_python(
        """
        import asyncio
        import logging
        import os
        import socket

        import httpx
        from agents import Agent, Runner
        from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
        from agents.tracing import get_trace_provider
        from openai import AsyncOpenAI, BadRequestError

        expected = os.environ["EXPECTED_DIAGNOSTIC"]

        def forbid_network(*args, **kwargs):
            raise AssertionError("A synthetic test must never connect to an external host")

        socket.create_connection = forbid_network
        socket.getaddrinfo = forbid_network
        logging.basicConfig(level=logging.WARNING, force=True)
        httpx.HTTPTransport.handle_request = forbid_network
        httpx.AsyncHTTPTransport.handle_async_request = forbid_network

        from swarm.core.blueprint_base import BlueprintBase, configure_openai_client_from_env
        from swarm.core.llm_assist import default_chat

        try:
            configure_openai_client_from_env()
        except ValueError as exc:
            assert expected in str(exc)
        else:
            raise AssertionError("An explicit environment setup must stay strict")

        try:
            default_chat([{"role": "user", "content": "synthetic input"}])
        except ValueError as exc:
            assert expected in str(exc)
        else:
            raise AssertionError("An auxiliary call cannot borrow legacy credentials")

        # The SDK enters tracing before attempting a request. Its configured
        # exporter must remain silent even with the operator opt-in present.
        exported_span = get_trace_provider().create_trace("synthetic")
        assert type(exported_span).__name__ == "NoOpTrace"

        def named_reply(request):
            assert request.url.host == "named.example.invalid"
            assert request.headers["authorization"] == "Bearer synthetic-named-key"
            return httpx.Response(200, json={
                "id": "synthetic",
                "object": "chat.completion",
                "created": 1,
                "model": "synthetic-named",
                "choices": [{
                    "index": 0,
                    "message": {"role": "assistant", "content": "named inference works"},
                    "finish_reason": "stop",
                }],
            })

        async def run():
            try:
                await Runner.run(Agent(name="bare", model="synthetic-bare"), "test")
            except BadRequestError as exc:
                assert expected in str(exc)
                assert exc.status_code == 400
                assert exc.code == "invalid_openai_compat_environment"
                assert exc.request.url.host == "unconfigured.example.invalid"
                assert exc.request.headers["authorization"] == "Bearer unavailable"
            else:
                raise AssertionError("A default SDK route must fail closed")

            async with AsyncOpenAI(
                api_key="synthetic-named-key",
                base_url="https://named.example.invalid/v1",
                http_client=httpx.AsyncClient(
                    transport=httpx.MockTransport(named_reply), trust_env=False
                ),
            ) as client:
                model = OpenAIChatCompletionsModel(model="synthetic-named", openai_client=client)
                result = await Runner.run(Agent(name="named", model=model), "test")
                assert result.final_output == "named inference works"

        asyncio.run(run())
        """,
        tmp_path,
        generic,
        diagnostic,
    )


def test_partial_environment_keeps_cli_django_and_generated_named_blueprint_usable(tmp_path):
    _fresh_python(
        """
        import asyncio
        import logging
        from types import SimpleNamespace
        from unittest.mock import patch

        import httpx
        from django.urls import get_resolver
        from typer.testing import CliRunner

        def forbid_network(*args, **kwargs):
            raise AssertionError("A synthetic test must never reach the network")

        logging.basicConfig(level=logging.WARNING, force=True)
        httpx.HTTPTransport.handle_request = forbid_network
        httpx.AsyncHTTPTransport.handle_async_request = forbid_network

        from swarm.core.swarm_cli import app

        cli = CliRunner()
        for argv in (
            ["--help"],
            ["config", "list"],
            ["wizard", "--non-interactive", "--name", "Test Team", "--output-dir", "."],
        ):
            result = cli.invoke(app, argv)
            assert result.exit_code == 0, result.exception

        from swarm.blueprints.suggestion.suggestion_cli import main
        from swarm.asgi import application
        assert callable(application)
        assert get_resolver().url_patterns
        from swarm.wsgi import application as wsgi_application
        assert callable(wsgi_application)

        from swarm.views.chat_views import HealthCheckView
        assert HealthCheckView().get(None).data["status"] == "ok"
        from swarm.views.blueprint_library_views import generate_blueprint_code

        namespace = {}
        exec(generate_blueprint_code("Synthetic", "Named route", "custom", [], "", kind="api"), namespace)
        profile = {
            "provider": "openai",
            "model": "synthetic-named-model",
            "base_url": "https://named.example.invalid/v1",
            "api_key": "synthetic-named-key",
        }
        blueprint = namespace["SyntheticBlueprint"](
            config={"llm": {"default": profile}, "settings": {"default_llm_profile": "default"}},
        )

        async def pieces():
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="synthetic reply"))])

        async def completions(**kwargs):
            assert kwargs["model"] == profile["model"]
            return pieces()

        def named_client(**kwargs):
            assert kwargs == {"base_url": profile["base_url"], "api_key": profile["api_key"]}
            return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=completions)))

        async def run():
            with patch.dict(namespace, {"AsyncOpenAI": named_client}):
                messages = [chunk async for chunk in blueprint.run([{"role": "user", "content": "test"}])]
            assert "synthetic reply" in str(messages)

        asyncio.run(run())
        """,
        tmp_path,
        {"OPENAI_COMPAT_API_KEY": GENERIC["OPENAI_COMPAT_API_KEY"]},
        MISSING_DIAGNOSTIC,
    )


@pytest.mark.parametrize("generic", [False, True], ids=["legacy", "generic"])
def test_default_client_observability_preserves_legacy_and_keeps_generic_private(
    monkeypatch, capsys, generic
):
    from agents import _config

    from swarm.core import blueprint_base

    for name in GENERIC:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("SWARM_DEBUG", "1")
    private_base = "https://generic.example.invalid/v1?token=synthetic-token"
    credentials = {**LEGACY, **GENERIC, "OPENAI_COMPAT_API_BASE": private_base} if generic else LEGACY
    for name, value in credentials.items():
        monkeypatch.setenv(name, value)
    set_tracing_key = Mock()
    monkeypatch.setattr(_config, "set_tracing_export_api_key", set_tracing_key)
    set_sdk_client = Mock()
    monkeypatch.setattr(_config._openai_shared, "set_default_openai_client", set_sdk_client)
    fake_sdk_client = Mock(api_key=credentials["OPENAI_COMPAT_API_KEY" if generic else "LITELLM_API_KEY"])
    constructor = Mock(return_value=fake_sdk_client)
    monkeypatch.setattr(blueprint_base, "AsyncOpenAI", constructor)

    blueprint_base.configure_openai_client_from_env()

    output = capsys.readouterr().out
    set_sdk_client.assert_called_once_with(fake_sdk_client)
    if generic:
        assert constructor.call_args.kwargs["base_url"] == private_base
        set_tracing_key.assert_not_called()
        assert "Set default OpenAI-compatible client" in output
        for secret in ("synthetic-token", GENERIC["OPENAI_COMPAT_API_KEY"]):
            assert secret not in output
    else:
        set_tracing_key.assert_called_once_with(LEGACY["LITELLM_API_KEY"])
        assert LEGACY["LITELLM_BASE_URL"] in output

"""Preferences use the shared authenticated HTTP client and CLI exit classes."""
import json

import httpx
import pytest
from typer import Exit

from swarm.cli.preferences import show_preferences
from swarm.tui.client import request_preferences


def test_preferences_patch_uses_the_canonical_resource_and_shared_bearer(respx_mock):
    body = {"values": {"chat_width": {"uncapped": True, "percent": 75}}}
    saved = {"object": "user_preferences", "values": body["values"], "empty": False}
    route = respx_mock.patch("https://operator.test/v1/preferences/").respond(json=saved)
    assert request_preferences(body, base_url="https://operator.test/", token="fixture-only") == saved
    request = route.calls.last.request
    assert request.headers["Authorization"] == "Bearer fixture-only"
    assert json.loads(request.content) == body


@pytest.mark.parametrize("status, exit_code", [(401, 3), (403, 3), (400, 4), (500, 5)])
def test_preferences_refusal_uses_shared_exit_classes_and_keeps_stdout_empty(respx_mock, capsys, status, exit_code):
    respx_mock.get("https://operator.test/v1/preferences/").respond(status, json={"error": "refused"})
    with pytest.raises(Exit) as raised:
        show_preferences(base_url="https://operator.test", timeout=15, as_json=True, no_input=True)
    output = capsys.readouterr()
    assert raised.value.exit_code == exit_code
    assert output.out == ""
    assert output.err


def test_preferences_transport_failure_is_nonzero_and_does_not_echo_inline_credentials(respx_mock, capsys):
    respx_mock.get("https://operator.test/v1/preferences/").mock(side_effect=httpx.ConnectError("unavailable"))
    with pytest.raises(Exit) as raised:
        show_preferences(base_url="https://person:fixture-password@operator.test", timeout=15, as_json=True, no_input=True)
    output = capsys.readouterr()
    assert raised.value.exit_code == 5
    assert output.out == ""
    assert "fixture-password" not in output.err

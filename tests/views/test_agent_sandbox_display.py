"""#720 — per-agent sandbox display endpoint for the computer pane.

GET /v1/agents/<id>/sandbox-display/ returns an honest, secret-free display
payload for the agent's effective sandbox. No remaining provider offers a
remote preview, so the payload is always an honest empty state:

- provider ``none`` (or a persisted provider this build no longer offers)
  → ``{"display": None, "reason": "no_sandbox_configured", "provider": "none"}``
- ``bare_metal`` → ``{"display": None, "reason": "no_preview_available"}``

Never echoes API keys or tokens, and never fabricates a screenshot. The
resolver lives in ``swarm.core.sandbox.display`` so the endpoint stays a
thin shell.
"""

import pytest
from django.urls import reverse

from swarm.core.sandbox.display import resolve_sandbox_display
from swarm.core.sandbox.manager import SandboxManager
from swarm.core.sandbox.mock_sandbox import MockSandbox

pytestmark = pytest.mark.django_db


def test_resolver_none_provider_is_honest_empty():
    payload = resolve_sandbox_display({"settings": {"sandbox": {"provider": "none"}}})
    assert payload["display"] is None
    assert payload["reason"] == "no_sandbox_configured"
    assert payload["provider"] == "none"
    assert payload["available"] is False


def test_resolver_absent_block_is_none():
    payload = resolve_sandbox_display({})
    assert payload["provider"] == "none"
    assert payload["reason"] == "no_sandbox_configured"


def test_resolver_bare_metal_reports_no_preview():
    payload = resolve_sandbox_display({"settings": {"sandbox": {"provider": "bare_metal"}}})
    assert payload["display"] is None
    assert payload["provider"] == "bare_metal"
    assert payload["reason"] == "no_preview_available"


def test_resolver_retired_provider_reads_as_none():
    payload = resolve_sandbox_display({"settings": {"sandbox": {"provider": "retired_cloud"}}})
    assert payload["provider"] == "none"
    assert payload["reason"] == "no_sandbox_configured"
    assert payload["display"] is None


def test_resolver_never_surfaces_a_preview_from_an_injected_backend():
    sandbox = MockSandbox()
    sandbox.preview_url = "https://example.invalid/preview/"  # type: ignore[attr-defined]
    manager = SandboxManager(backend=sandbox)
    payload = resolve_sandbox_display(
        {"settings": {"sandbox": {"provider": "bare_metal"}}},
        manager=manager,
    )
    assert payload["display"] is None
    assert payload["sandbox"] is None


def test_resolver_never_echoes_secrets(monkeypatch):
    monkeypatch.setenv("SWARM_TEST_SECRET", "sk-super-secret")
    payload = resolve_sandbox_display(
        {"settings": {"sandbox": {"provider": "retired_cloud", "api_key": "sk-super-secret"}}}
    )
    assert "sk-super-secret" not in repr(payload)


def test_endpoint_returns_display_payload(api_client):
    url = reverse("agent-sandbox-display", kwargs={"agent_id": "example_api_minimal"})
    response = api_client.get(url)
    assert response.status_code == 200
    body = response.json()
    assert set(body) >= {"agent_id", "provider", "display"}
    # Honest empty state, never a fabricated screenshot.
    assert body["display"] is None
    assert body["reason"] in {"no_sandbox_configured", "no_preview_available"}


@pytest.mark.parametrize("provider",["docker","e2b"])
def test_unimplemented_configured_provider_reports_unavailable_not_unconfigured(provider):
    payload=resolve_sandbox_display({"settings":{"sandbox":{"provider":provider,"token":"fixture-secret"}}})
    assert payload["provider"]==provider
    assert payload["display"] is None and not payload["available"]
    assert payload["reason"]=="sandbox_provider_unavailable"
    assert not payload["probe"]["ok"]
    assert "fixture-secret" not in repr(payload)

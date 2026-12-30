"""Sandbox provider probe: honest results for the providers this build ships,
and a clean "unknown" answer for a retired provider.

Replaces the retired cloud-provider probe classification suite: the probe
endpoint stays, but only ``none`` and ``bare_metal`` are probeable.
"""

from __future__ import annotations

import pytest
from django.urls import reverse
from rest_framework.test import APIClient

from swarm.views.sandbox_settings_api import probe_sandbox_provider

pytestmark = pytest.mark.django_db


def test_probe_none_reports_disabled():
    result = probe_sandbox_provider("none")
    assert result["ok"] is True
    assert result["provider"] == "none"


def test_probe_bare_metal_runs_python():
    result = probe_sandbox_provider("bare_metal")
    assert result["ok"] is True
    assert isinstance(result["latency_ms"], int)


@pytest.mark.parametrize("provider", ["retired_cloud", "chaos", "RETIRED_CLOUD"])
def test_probe_retired_or_unknown_provider_is_reported_unknown(provider):
    result = probe_sandbox_provider(provider)
    assert result["ok"] is False
    assert "Unknown provider" in result["detail"]


def test_probe_endpoint_retired_provider_does_not_error():
    client = APIClient()
    response = client.post(
        reverse("sandbox-settings-test"), {"provider": "retired_cloud"}, format="json"
    )
    assert response.status_code == 200
    assert response.json()["ok"] is False

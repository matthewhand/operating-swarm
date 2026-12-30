"""Vendor defaults cannot repair explicit invalid connections or leak credentials."""

from unittest.mock import Mock

import pytest

from swarm.core.config_loader import get_resolved_llm_profile
from swarm.core.llm_provider import profile_client_kwargs

BASE = "https://api.mistral.ai/v1"


@pytest.fixture(autouse=True)
def vendor_key(monkeypatch):
    monkeypatch.setenv("MISTRAL_API_KEY", "test-only-vendor-key")
    monkeypatch.delenv("UNSET_VENDOR_TEST_VALUE", raising=False)


@pytest.mark.parametrize("field", ["base_url", "api_key"])
@pytest.mark.parametrize("invalid", [None, "", "  ", "${UNSET_VENDOR_TEST_VALUE}"])
def test_explicit_invalid_vendor_connection_fails_before_sdk(field, invalid):
    profile = {
        "provider": "mistral",
        "model": "test-model",
        "base_url": BASE,
        "api_key": "test-only-explicit-key",
        field: invalid,
    }
    constructor = Mock()
    with pytest.raises(ValueError):
        resolved = get_resolved_llm_profile({"llm": {"default": profile}})
        constructor(**profile_client_kwargs(resolved))
    constructor.assert_not_called()


def test_custom_vendor_endpoint_does_not_inherit_official_key():
    resolved = get_resolved_llm_profile({"llm": {"default": {
        "provider": "mistral",
        "model": "test-model",
        "base_url": "https://example.invalid/custom/v1",
    }}})
    assert not resolved.get("api_key")
    with pytest.raises(ValueError, match="api_key"):
        profile_client_kwargs(resolved)


@pytest.mark.parametrize("base", [None, BASE, BASE + "/"])
def test_vendor_default_key_is_allowed_at_its_own_endpoint(base):
    profile = {"provider": "mistral", "model": "test-model"}
    if base is not None:
        profile["base_url"] = base
    resolved = get_resolved_llm_profile({"llm": {"default": profile}})
    kwargs = profile_client_kwargs(resolved)
    assert kwargs["api_key"] == "test-only-vendor-key"
    assert kwargs["base_url"].rstrip("/") == BASE


def test_explicit_vendor_key_reference_still_authorizes_custom_endpoint():
    resolved = get_resolved_llm_profile({"llm": {"default": {
        "provider": "mistral",
        "model": "test-model",
        "base_url": "https://example.invalid/custom/v1",
        "api_key": "${MISTRAL_API_KEY}",
    }}})
    kwargs = profile_client_kwargs(resolved)
    assert kwargs["api_key"] == "test-only-vendor-key"
    assert kwargs["base_url"] == "https://example.invalid/custom/v1"


@pytest.mark.parametrize("field", ["base_url", "api_key"])
@pytest.mark.parametrize("invalid", [None, "", "  "])
def test_system1_defaults_preserve_explicit_invalid_fields(monkeypatch, field, invalid):
    monkeypatch.setenv("SYSTEM1_BASE_URL", "https://example.invalid/primary/v1")
    monkeypatch.setenv("SYSTEM1_API_KEY", "test-only-system1-key")
    profile = {
        "provider": "system1",
        "base_url": "${SYSTEM1_BASE_URL}",
        "api_key": "${SYSTEM1_API_KEY}",
        field: invalid,
    }
    resolved = get_resolved_llm_profile({"llm": {"default": profile}})
    assert resolved[field] == invalid


def test_system1_custom_endpoint_does_not_inherit_default_key(monkeypatch):
    monkeypatch.setenv("SYSTEM1_BASE_URL", "https://example.invalid/primary/v1")
    monkeypatch.setenv("SYSTEM1_API_KEY", "test-only-system1-key")
    resolved = get_resolved_llm_profile({"llm": {"default": {
        "provider": "system1",
        "base_url": "https://example.invalid/secondary/v1",
    }}})
    assert "api_key" not in resolved


def test_explicit_system1_endpoint_reference_resolves_its_own_key(monkeypatch):
    monkeypatch.setenv("SYSTEM1_BASE_URL", "https://example.invalid/primary/v1")
    monkeypatch.setenv("SYSTEM1_API_KEY", "test-only-system1-key")
    resolved = get_resolved_llm_profile({"llm": {"default": {
        "provider": "system1",
        "base_url": "${SYSTEM1_BASE_URL}",
    }}})
    assert resolved["base_url"] == "https://example.invalid/primary/v1"
    assert resolved["api_key"] == "test-only-system1-key"

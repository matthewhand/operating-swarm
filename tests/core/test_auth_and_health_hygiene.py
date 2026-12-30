"""Regression tests for StaticTokenAuthentication log hygiene, /health preview middleware, and blueprint PrivateGPT parity."""

from __future__ import annotations

import logging
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from django.test import RequestFactory, override_settings

from swarm.auth import StaticTokenAuthentication
from swarm.blueprints.jeeves.blueprint_jeeves import JeevesBlueprint
from swarm.blueprints.poets.blueprint_poets import PoetsBlueprint
from swarm.blueprints.stewie.blueprint_stewie import StewieBlueprint
from swarm.core.privategpt_client import PrivateGPTMessagesModel
from swarm.middleware import AllowAnonymousPreviewMiddleware


@override_settings(SWARM_API_KEY="", SWARM_API_KEYS=[])
def test_static_token_without_headers_does_not_log_error(caplog):
    rf = RequestFactory()
    request = rf.get("/health")
    with caplog.at_level(logging.ERROR, logger="swarm.auth"):
        result = StaticTokenAuthentication().authenticate(request)
    assert result is None
    assert [r for r in caplog.records if r.levelno >= logging.ERROR] == []


@override_settings(SWARM_API_KEY="", SWARM_API_KEYS=[])
def test_static_token_with_header_and_no_configured_keys_logs_error(caplog):
    rf = RequestFactory()
    request = rf.get("/v1/agents/", HTTP_AUTHORIZATION="Bearer some-token")
    with caplog.at_level(logging.ERROR, logger="swarm.auth"):
        result = StaticTokenAuthentication().authenticate(request)
    assert result is None
    assert any("SWARM_API_KEY(S) not set" in r.getMessage() for r in caplog.records)


def test_allow_anonymous_preview_skips_login_on_health_paths(monkeypatch):
    monkeypatch.setenv("SWARM_ALLOW_ANONYMOUS", "1")
    rf = RequestFactory()
    inner = MagicMock(return_value="ok")
    mw = AllowAnonymousPreviewMiddleware(inner)

    with (
        patch("swarm.middleware.get_or_create_preview_user") as mock_user,
        patch("django.contrib.auth.login") as mock_login,
    ):
        for path in ("/health", "/health/", "/v1/health", "/healthz"):
            req = rf.get(path, REMOTE_ADDR="127.0.0.1")
            req.user = SimpleNamespace(is_authenticated=False)
            assert mw(req) == "ok"
        mock_user.assert_not_called()
        mock_login.assert_not_called()

        root_req = rf.get("/", REMOTE_ADDR="127.0.0.1")
        root_req.user = SimpleNamespace(is_authenticated=False)
        assert mw(root_req) == "ok"
        mock_user.assert_called_once()
        mock_login.assert_called_once()


def test_jeeves_poets_stewie_support_privategpt_provider():
    config = {
        "llm": {
            "pgpt": {
                "provider": "privategpt",
                "base_url": "http://localhost:8080/v1",
                "model": "auto",
                "collection": "operating_swarm",
            }
        }
    }
    for cls, bp_id in (
        (JeevesBlueprint, "jeeves"),
        (PoetsBlueprint, "poets"),
        (StewieBlueprint, "stewie"),
    ):
        bp = cls(blueprint_id=bp_id, config=config)
        inst = bp._get_model_instance("pgpt")
        assert isinstance(inst, PrivateGPTMessagesModel)
        assert inst.model == "auto"
        assert inst.base_url == "http://localhost:8080/v1"
        assert inst.collection == "operating_swarm"
        assert bp._get_model_instance("pgpt") is inst

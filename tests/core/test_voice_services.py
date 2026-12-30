"""Offline voice workflow inventory; no service or inference calls."""

import json
from unittest.mock import patch

import pytest

from swarm.core.voice_services import PIPECAT_BASE_URL_ENV, voice_services


def test_independent_voice_workflows_without_pipecat():
    services = voice_services({})
    assert services["transcription"] == {
        "settings_key": "stt",
        "interaction": "paste_text",
        "requires_realtime_service": False,
    }
    assert services["read_aloud"] == {
        "settings_key": "tts",
        "interaction": "speak_text",
        "requires_realtime_service": False,
    }
    assert services["realtime"]["status"] == "off"
    assert services["realtime"]["configured"] is False
    assert services["realtime"]["session_supported"] is False


def test_configured_is_not_healthy_or_session_ready():
    with patch(
        "socket.socket", side_effect=AssertionError("No network during inventory")
    ):
        services = voice_services(
            {PIPECAT_BASE_URL_ENV: "https://voice.example.invalid/service/"}
        )
    realtime = services["realtime"]
    assert realtime["base_url"] == "https://voice.example.invalid/service"
    assert realtime["configured"] is True
    assert realtime["status"] == "unknown"
    assert realtime["health_checked"] is False
    assert realtime["session_supported"] is False
    assert services["transcription"] == voice_services({})["transcription"]
    assert services["read_aloud"] == voice_services({})["read_aloud"]


@pytest.mark.parametrize(
    "value",
    [
        "voice.example.invalid",
        "ftp://voice.example.invalid",
        "https://",
        "https://name:secret@voice.example.invalid",
        "https://name@voice.example.invalid",
        "https://voice.example.invalid?token=secret",
        "https://voice.example.invalid#secret",
        "https://voice.example.invalid:bad",
        "https://voice.example.invalid:99999",
        "https://[broken",
        "https://%zz",
        "https://voice.example.invalid/bad path",
        "https://voice.example.invalid/\npath",
        "https://voice.example.invalid/\\path",
    ],
)
def test_invalid_config_is_reported_without_echoing_secrets(value):
    realtime = voice_services({PIPECAT_BASE_URL_ENV: value})["realtime"]
    assert realtime["configured"] is True
    assert realtime["status"] == "invalid"
    assert realtime["base_url"] == ""
    assert "secret" not in json.dumps(realtime)
    assert realtime["health_checked"] is False
    assert realtime["session_supported"] is False


def test_empty_explicit_mapping_does_not_inherit_process_environment(monkeypatch):
    monkeypatch.setenv(PIPECAT_BASE_URL_ENV, "https://voice.example.invalid")
    assert voice_services()["realtime"]["configured"] is True
    assert voice_services({})["realtime"]["configured"] is False


@pytest.mark.parametrize("probe", ["0", "1"])
@pytest.mark.parametrize(
    ("value", "configured", "status"),
    [
        ("https://voice.example.invalid/private-route", True, "unknown"),
        ("https://voice.example.invalid?token=synthetic-secret", True, "invalid"),
        ("", False, "off"),
    ],
)
def test_api_exposes_status_only_in_both_probe_modes(
    probe, value, configured, status, monkeypatch, settings
):
    from rest_framework.test import APIClient

    from swarm.core.speech import SpeechSettings

    settings.ENABLE_API_AUTH = False
    settings.SWARM_API_KEY = ""
    settings.SWARM_API_KEYS = []
    monkeypatch.setenv(PIPECAT_BASE_URL_ENV, value)
    spec = SpeechSettings()
    with (
        patch("swarm.core.speech.load_settings", return_value=spec),
        patch(
            "swarm.core.speech.probe_status", return_value=spec.public_dict()
        ) as probe_status,
        patch("socket.socket", side_effect=AssertionError("No network")),
    ):
        response = APIClient().get(f"/v1/speech/?probe={probe}")
    assert response.status_code == 200
    services = response.json()["services"]
    assert services["realtime"] == {
        "provider": "pipecat",
        "configured": configured,
        "status": status,
        "health_checked": False,
        "session_supported": False,
    }
    assert "voice.example.invalid" not in response.content.decode()
    assert "synthetic-secret" not in response.content.decode()
    assert services["read_aloud"]["requires_realtime_service"] is False
    assert probe_status.call_count == int(probe)


def test_saving_speech_does_not_change_optional_service(tmp_path, monkeypatch, settings):
    from rest_framework.test import APIClient

    from swarm.core.speech import SpeechSettings

    settings.ENABLE_API_AUTH = False
    settings.SWARM_API_KEY = ""
    settings.SWARM_API_KEYS = []
    cfg = tmp_path / "speech.json"
    cfg.write_text("{}")
    monkeypatch.setenv("SWARM_CONFIG_PATH", str(cfg))
    url = "https://voice.example.invalid/private-route"
    monkeypatch.setenv(PIPECAT_BASE_URL_ENV, url)
    spec = SpeechSettings()
    with (
        patch("swarm.core.speech.probe_status", return_value=spec.public_dict()),
        patch("socket.socket", side_effect=AssertionError("No network")),
    ):
        response = APIClient().patch(
            "/v1/speech/", {"tts": {"source": "system"}}, format="json"
        )
    assert response.status_code == 200
    assert response.json()["services"]["realtime"] == {
        "provider": "pipecat",
        "configured": True,
        "status": "unknown",
        "health_checked": False,
        "session_supported": False,
    }
    assert "voice.example.invalid" not in response.content.decode()
    assert voice_services()["realtime"]["base_url"] == url
    assert PIPECAT_BASE_URL_ENV not in cfg.read_text()
    assert "voice.example.invalid" not in cfg.read_text()

# Independent voice service configuration

The microphone's transcription path pastes text into the composer. Read-aloud
speaks existing text through the independent TTS path, including an
OpenAI-compatible audio.cpp service. Neither operation requires Pipecat.
A realtime conversation is a third workflow with its own optional service.

## Configuration inventory

`GET /v1/speech/?probe=0` now includes `services` alongside the existing canonical
`stt` and `tts` settings. `transcription.settings_key` and
`read_aloud.settings_key` point at those owners rather than duplicating them.
Both declare `requires_realtime_service: false`.

The optional `SPEECH_PIPECAT_BASE_URL` environment variable supplies the realtime
service's HTTP(S) base URL. There is no default. Empty means `off`; a valid value
means `configured: true`, `status: unknown`, and `health_checked: false`.
Malformed URLs report `invalid` without echoing possible credentials. Credentials,
query strings, and fragments are not permitted in this configuration value.
The API returns only realtime status metadata. The configured endpoint stays on
the server, including when API authentication is disabled.

A configured service is **not** a proven healthy service or a working browser
session. `session_supported` remains false: this change does not implement a
Pipecat session adapter, a wavy-lines button, or realtime audio. The metadata is
also included when STT/TTS probing is requested, but that does not probe Pipecat.
Saving existing STT/TTS settings returns the same inventory and does not modify
the independent environment configuration.

## Settings UI

The Speech settings pane presents microphone transcription, read-aloud, and the
optional Pipecat realtime service as separate workflows. STT and TTS keep their
existing independent source controls and are the only fields submitted by Save
speech. Pipecat configuration remains environment-owned, not a third editable
endpoint in that form.

Realtime metadata is displayed as not configured, invalid configuration, or
configured but not checked. Older servers and unsupported or contradictory
metadata show inventory unavailable rather than implying that Pipecat is off or
healthy. Loading and failed requests do not manufacture an inventory state.
The UI does not display raw realtime URLs or server detail strings, so invalid
configuration cannot echo a pasted credential. No realtime session control,
health probe, or discovery request is added.

## Deployment values

Use the operator's ignored environment file for endpoint values. Docker Compose
uses its project `.env` for interpolation; that does not automatically inject all
values into a container. In an operator-owned override, either explicitly map
`SPEECH_PIPECAT_BASE_URL` under the application's `environment`, or list the
intended environment file under `env_file`. Map STT/TTS variables separately.
No deployment-specific addresses belong in tracked examples.

Explicit LAN configuration remains present even when the service is unreachable.
This inventory does not make a network request, infer health, scan ports, or
replace configuration with a discovered endpoint. User-requested bounded local
service discovery remains separate pending an explicit protocol/port allowlist
and a health contract. The earlier blanket no-discovery policy should not be
mistaken for rejecting that newer direction; this patch leaves routing unchanged.

## Verification boundary

`tests/core/test_voice_services.py` covers independent defaults, configured versus
healthy state, invalid URL redaction, environment isolation, and both API probe
modes with sockets prohibited. These are offline contract tests, not deployment,
real microphone, synthesis, browser, or realtime session acceptance evidence.

The frontend parser and pane tests cover unavailable or malformed metadata,
independent edits, failed saves, and dismissal while a request is in flight.
The built-browser check also covers narrow screens with enlarged text. Collapsed
mobile navigation is scrollable and limited to half the sheet, preserving room
for the active form; the expanded index is unchanged.

See internal reference omitted from source export
for measured results and the remaining type-check resource limit.

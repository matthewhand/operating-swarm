# Android Web Secure-Origin Access (#2380) and Open-Source Voice Companion (#2374)

**Status:** Wave 1 Architecture & Readiness Specification
**Related Tickets:** [#2374](https://github.com/matthewhand/open-swarm-private/issues/2374), [#2380](https://github.com/matthewhand/open-swarm-private/issues/2380), [#2373](https://github.com/matthewhand/open-swarm-private/issues/2373)

## Contents

- [1. Android Web Secure-Origin Decision Matrix (#2380)](#1-android-web-secure-origin-decision-matrix-2380)
- [2. Secure-Origin, Microphone, and WSS Readiness Contract](#2-secure-origin-microphone-and-wss-readiness-contract)
- [3. Open-Source Android Voice Companion Evaluation (#2374)](#3-open-source-android-voice-companion-evaluation-2374)
- [4. Companion Foreground Service, Wake-Word, and Reconnect Protocol](#4-companion-foreground-service-wake-word-and-reconnect-protocol)

---

## 1. Android Web Secure-Origin Decision Matrix (#2380)

Modern Android browsers (Chrome, DuckDuckGo, Firefox) refuse `navigator.mediaDevices.getUserMedia({ audio: true })` and downgrade or block `wss://` WebSockets on untrusted or plain-HTTP origins (except `http://localhost` / `127.0.0.1`).

| Strategy | Trust Mechanism | SAN / Hostname Support | Android Browser `getUserMedia` | WSS Compatibility | Operational Tradeoffs | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| **A. Private Mesh / DNS-01 ACME Certificate** | Publicly trusted CA (Let's Encrypt) via DNS-01 or Tailscale `cert` | DNS hostname in SAN (`DNS:*.example.ts.net` or internal split-DNS domain) | Immediate trust without custom root CA install | Full native `wss://` trust | Requires DNS-01 token or mesh magic-DNS | **Recommended primary** when split-DNS or mesh DNS is enabled |
| **B. Private Root CA + Leaf SAN Certificate (`mkcert` / Smallstep)** | Private root CA installed in Android *Settings -> Security -> Encryption & credentials -> Install a certificate -> CA certificate*; leaf cert signed with explicit `subjectAltName` | Supports both DNS names and LAN IP SANs (`IPAddress` + `DNS`) | Trusted in Chrome/Firefox once root CA is in user/system store and leaf validity $\le$ 398 days | Full `wss://` when leaf SAN matches origin host | Must install root CA on each Android device; leaf must include SAN (CN-only certs are rejected by BoringSSL) | **Recommended offline/air-gapped LAN path** |
| **C. Self-Signed Leaf Certificate (Click-Through Warning)** | Untrusted self-signed leaf without installed CA | Any | Frequently fails on WebSocket (`wss://`) handshake or resets mic permission across sessions | Subresource `wss://` often blocked silently even after HTML click-through | Fragile; breaks background reconnects and service workers | **Rejected** |
| **D. TLS Verification Bypass (`InsecureSkipVerify` / `onReceivedSslError -> proceed()`)** | Disables certificate validation | Any | Vulnerable to active MITM on audio and room control | Insecure | Violates Operating Swarm security policy | **Strictly Forbidden** |

---

## 2. Secure-Origin, Microphone, and WSS Readiness Contract

Implemented in [`src/swarm/core/android_companion.py`](../../src/swarm/core/android_companion.py) (`AndroidSecureOriginValidator`):

1. **Zero TLS Bypass:** Any configuration setting `allow_insecure_tls=True` fails closed immediately with diagnostic code `TLS_BYPASS_FORBIDDEN`.
2. **Origin & WSS Alignment:** Non-loopback origins must use `https://` paired with `wss://`. Mixed `https://` + `ws://` is rejected (`INSECURE_WS_ON_HTTPS_ORIGIN`).
3. **Certificate SAN & CA Chain Verification:** Leaf certificates must never rely on `CommonName` alone; the origin host must match an explicit `subjectAltName` entry (`SAN_MISMATCH`), and the issuer chain must be anchored in a trusted CA (`UNTRUSTED_CA_CHAIN`).
4. **Foreground vs. Background Browser Boundary:** Mobile browsers may suspend `getUserMedia` capture when the screen locks or another app takes foreground focus. Browser web voice is certified for **foreground cockpit use** (#2380); **locked-screen / background wake-word** requires the native Android foreground service companion (#2374).

---

## 3. Open-Source Android Voice Companion Evaluation (#2374)

To avoid building an Android audio/wake-word stack from scratch, Wave 1 evaluates open-source Android foundations with OSI-approved permissive licenses:

| Candidate Foundation | License | Wake-Word & Audio Stack | Foreground Service Architecture | Swarm Integration Effort | Recommendation |
| --- | --- | --- | --- | --- | --- |
| **1. Sherpa-ONNX / OpenWakeWord Kotlin Android Reference + Minimal Swarm Service** | `Apache-2.0` | Local ONNX wake-word spotting + VAD (`RECORD_AUDIO` + `FOREGROUND_SERVICE_MICROPHONE`) | Lightweight single-module Kotlin service with persistent notification mute/stop action | Low: clean WebSocket room client + Android `VoiceInteractionService` / Intent bridge | **Primary fork/template target** for dedicated Swarm voice companion |
| **2. Rhasspy Mobile / Wyoming Android Satellite** | `MIT` | Local wake-word + streaming PCM/Opus over WebSocket | Dedicated foreground service with wake-word state machine | Low-Medium: adapt Wyoming frame envelope to Swarm room `UtteranceSession` | **Strong secondary option** |
| **3. Home Assistant Android Companion (`assist` module)** | `Apache-2.0` | Android `VoiceInteractionService` + wake-word support | Production-hardened foreground service, wear/automotive hooks | Medium-High: large multi-module Gradle build with HA-specific account scaffolding | Reference for `VoiceInteractionService` manifest & Bluetooth SCO routing |
| **4. Unverified "Hark / Jarvis" Ad-Hoc Repositories** | Unverified / mixed | Often depend on proprietary wake-word keys or deprecated Android `<34` background services | Missing Android 14+ `foregroundServiceType="microphone"` compliance | High risk | **Do not fork without verified OSI license** |

---

## 4. Companion Foreground Service, Wake-Word, and Reconnect Protocol

Implemented in [`src/swarm/core/android_companion.py`](../../src/swarm/core/android_companion.py) (`AndroidCompanionSessionManager`):

1. **License Gate:** Companion builds must declare an approved open-source license (`Apache-2.0`, `MIT`, or `BSD-3-Clause`). Unlicensed or proprietary blobs are rejected.
2. **Explicit Foreground Privacy State:**
   - States: `IDLE`, `WAKE_WORD_ARMED`, `CAPTURING_UTTERANCE`, `PAUSED_PRIVACY`.
   - Entering `WAKE_WORD_ARMED` or `CAPTURING_UTTERANCE` requires `foreground_notification_visible=True` and `mic_permission_granted=True` (enforcing Android 14+ `FOREGROUND_SERVICE_MICROPHONE` disclosure).
3. **Monotonic Generation-ID Reconnect:**
   - Every companion WebSocket attach carries a monotonically increasing `generation_id`.
   - If a delayed packet or reconnect arrives with `generation_id <= current_generation_id`, it is rejected as `STALE_GENERATION_ID` so an old mobile radio socket can never clobber a newer room session.
4. **Swarm Intent Dispatch:**
   - Spoken or Android assistant intents such as `"launch Operating Swarm"`, `"open Operating Swarm room studio"`, or `"ask architect in Operating Swarm"` parse deterministically into structured `SwarmCompanionIntent` actions (`ATTACH_ROOM`, `DIRECT_UTTERANCE`, `PAUSE_MIC`, `STOP_SPEAKING`).

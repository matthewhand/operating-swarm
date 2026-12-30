# Synchronized Three-Screen Swarm Cockpit (#2379) and Optional Physical Mount & Power Spec (#2381)

**Status:** Wave 1 Architecture & Hardware Safety Specification
**Related Tickets:** [#2379](https://github.com/matthewhand/open-swarm-private/issues/2379), [#2381](https://github.com/matthewhand/open-swarm-private/issues/2381), [#2370](https://github.com/matthewhand/open-swarm-private/issues/2370), [#2371](https://github.com/matthewhand/open-swarm-private/issues/2371)

## Contents

- [1. Synchronized Multi-Screen Cockpit Topology (#2379)](#1-synchronized-multi-screen-cockpit-topology-2379)
- [2. Three Distinct Interruption & Emergency Stop Controls](#2-three-distinct-interruption--emergency-stop-controls)
- [3. Input Sharing & Display Transport Matrix (#2381)](#3-input-sharing--display-transport-matrix-2381)
- [4. Parametric 3D-Printable Mount & Safe Power Protocol (#2381)](#4-parametric-3d-printable-mount--safe-power-protocol-2381)

---

## 1. Synchronized Multi-Screen Cockpit Topology (#2379)

All attached cockpit screens bind to the same server-authoritative `VoiceRoomState` (#2370) and converge via monotonic `seq` cursors (`CockpitScreenSynchronizer` in [`src/swarm/core/cockpit_sync.py`](../../src/swarm/core/cockpit_sync.py)):

| Screen Surface | Typical Viewport | Primary Cockpit Role | Synchronized State Displayed |
| --- | --- | --- | --- |
| **1. Primary Host Display** (Linux laptop / desktop) | $\ge 1280\text{ px}$ wide | Deep work, code/diff review, full conversation transcript, routing & lease inspector | Canonical transcript, active tasks, per-capability `LOCAL`/`HYBRID`/`CLOUD` routing table |
| **2. Auxiliary Touch Slate** (Tablet via web or VNC) | $768\text{--}1200\text{ px}$ touch | Room roster, floor queue (`RESULT_READY`), task handoff approval, touch action deck ($\ge 44\times 44\text{ px}$ targets) | 12-state participant badges, active speaker indicator, one-tap handoff/lease approvals |
| **3. Pocket Companion** (Android phone web or native companion) | $< 600\text{ px}$ portrait | Push-to-talk / wake-word control, active speaker pill, privacy mode badge, emergency stop bar | Floor owner, `LOCAL`/`HYBRID`/`CLOUD` summary pill, distinct Mute / Cancel Task / E-Stop buttons |

### Convergence & Exactly-Once Action Deduplication

- Closing or refreshing any single screen tab never terminates background agent jobs or room state on the server.
- Every interactive touch action carries a `client_action_id`. Re-submitted or cross-screen duplicate `client_action_id` tokens return the original receipt without double-executing state transitions.

---

## 2. Three Distinct Interruption & Emergency Stop Controls

The cockpit never conflates silencing audio with cancelling work or halting physical hardware:

1. **`MUTE_AUDIO` (Room Audio Mute):**
   - Silences TTS playback and/or microphone capture for the selected participant and releases the speaking floor if currently `SPEAKING`.
   - **Preserves** all running background tasks (`WORKING`) and device/robot leases.
2. **`STOP_AGENT_TASK` (Scoped Task Cancellation):**
   - Cancels the targeted agent's active/pending room tasks (`CANCELLED`).
   - **Preserves** participant audio mute state and does not trigger hardware e-stop on unrelated robots.
3. **`HARDWARE_ESTOP` (Physical & Room Emergency Stop):**
   - Immediately triggers `trigger_estop()` across all attached `RobotMcpAdapter` instances, revokes all active `DeviceAgentBroker` control/exclusive leases, and interrupts active room speech.

---

## 3. Input Sharing & Display Transport Matrix (#2381)

| Workflow | Transport / Tool | Direction | Wayland / Hyprland Compatibility | Security Boundary |
| --- | --- | --- | --- | --- |
| **Cockpit UI on Tablet & Phone** | HTTPS + WSS browser client (#2380) | Bi-directional room state | Compositor-independent | Authenticated room session; no host desktop input injection |
| **Phone Screen Mirroring on Desktop** | `scrcpy` over USB or authorized ADB TCP | Desktop controls phone window | Native Wayland SDL window | Optional operator convenience; distinct from agent ADB MCP (#2375) |
| **Clipboard & Media Sync** | KDE Connect daemon (`kdeconnectd`) | Bi-directional notifications/media | Works headless via D-Bus on Hyprland; pointer injection requires explicit portal | Scoped to paired operator devices; never auto-executes shell commands |
| **Tablet as Extended Linux Monitor** | WayVNC / virtual output + VNC client (#2288) | Tablet views/touches virtual workspace | Supported via headless wlroots output | Scoped to dedicated virtual output |

---

## 4. Parametric 3D-Printable Mount & Safe Power Protocol (#2381)

Implemented and validated in [`src/swarm/core/cockpit_sync.py`](../../src/swarm/core/cockpit_sync.py) (`PhysicalCockpitValidator`):

1. **Parametric Modular Pockets (No Hardcoded Device Dimensions):**
   - Device cradles are parameterized by `(width_mm, thickness_mm, bezel_lip_mm, clearance_mm)` with a mandatory $\ge 0.6\text{ mm}$ tolerance clearance, $\ge 2.4\text{ mm}$ structural wall thickness, $\ge 25\%$ rear ventilation cutout ratio, and dedicated USB-C bottom/side strain-relief channels.
2. **USB-C Power & Thermal Safety Gate:**
   - Companion tablets (such as the original Lenovo Chromebook Duet) must **not** draw unverified high-current charge loads from an unpowered laptop USB-C port.
   - A power configuration is marked safe only when `source_max_watts >= device_draw_watts * 1.2` (20% headroom), `sustained_temp_c <= 45.0`, and `powered_hub_used=True` whenever total auxiliary draw exceeds a single host port's rated budget.

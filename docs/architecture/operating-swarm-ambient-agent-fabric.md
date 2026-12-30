# Operating Swarm — ambient multi-agent operating environment

**Status:** proposed architecture / Wave 1 specification of record, 2026-10-13. **Implementation not authorized by this document.**
**Owner:** Operating Swarm product. **Repository:** private source of truth. **Companion:** [diagrams](operating-swarm-ambient-fabric-diagrams.md), [coverage and ticket reconciliation](operating-swarm-wave1-coverage.md).

## 1. Product thesis and boundaries

Operating Swarm should become a persistent, distributed, voice-native agent operating environment across laptops, Android, tablets, on-prem inference workers, Home Assistant and embodied robots. An operator can address a room of specialist agents as if they are in a meeting. Those agents can perform parallel work, converse with distinct voices, transfer responsibility, selectively use devices, and manifest through robot speakers and actuators. The conversation continues as backend tasks even when a browser disconnects.

This is **one system with several interfaces**, not independent chatbots installed on every device. A Samsung browser, an Android companion, a Duet display, a Linux/Omarchy workstation, and robot endpoints attach to a shared session/event contract. The server orchestrates authorized MCP tools, compute providers, and presence devices.

The design is additive. It must preserve existing chat/conversation, team, routing, permissions, voice, agent settings, and provider infrastructure. A room is a runtime/participation abstraction, not a replacement for stored ChatConversation, ChatMessage, team rosters, or existing agents.

### Non-goals / prohibitions

- Do not make Home Assistant a mandatory media or robot control gateway.
- Do not give every room participant unrestricted MCP/ADB/ROS 2 access.
- Do not centralize millisecond-scale safety/motor control or robot reflexes in the LLM.
- Do not interpret an LLM text suggestion as an approved hardware actuation.
- Do not assume a browser tab can continuously capture audio while Android is backgrounded/locked.
- Do not infer remote endpoint credentials, LAN details, or publicly available ports.
- Do not automatically switch PRIVATE sessions to a cloud processor on error.
- Do not implement a second canonical transcript, second model-provider registry, or competing chat router.

## 2. Architecture at a glance

Five independent but connected planes:

1. **Interaction plane:** web voice/text, Android companion, hardware microphones/speakers, synchronized screens; secure capture and playback; explicit user intent.
2. **Room and coordination plane:** durable conversation identity, participants, floor arbitration, address routing, jobs, responsibility, handoff, approvals, events, replay.
3. **Capability and AI compute plane:** models and workers (LLM, decision/System-1, STT, TTS, vision, embeddings, reranking), per-capability selection, local/cloud policy, failure control.
4. **Device / embodiment plane:** agent-scoped MCP tools; ADB on phone; VNC/X11/Wayland or approved OS bridges on computers; ROS 2 / robot-specific endpoints; Reachy Subconscious.
5. **Environmental plane:** Home Assistant presence and sensors, MQTT environmental/control notifications, automations; not in the robot's direct hardware path.

Separating these planes allows an agent to keep its identity while its model, voice output, screen, camera, or physical embodiment moves between hosts.

## 3. Canonical entities and identity

- **room_id:** durable logical conversation container. Does not equal a WebSocket, device session, agent or team.
- **conversation_id:** existing authoritative conversation/thread identity; room maps to it or builds atop it without duplicate message stores. Map rules are an implementation decision after source inspection.
- **participant_id:** membership instance in a room; references a real agent/seat or operator/client, with join/leave times.
- **agent_id / seat id:** durable agent identity; persona, kind, MCP authorizations, per-agent voice bind and role are its own properties.
- **task_id / turn_id:** distinct execution and conversational identifiers; job can outlive UI connection and hold many tool calls.
- **responsible_agent_id:** accountability owner distinct from executor(s), current speaker and host.
- **capability_id / worker_id:** advertised inference or hardware capability; not a participant identity.
- **endpoint_id:** physical presence/client/media endpoint (browser, phone companion, robot).
- **event_seq:** ordered per-room cursor for snapshot/replay.
- **approval_id / lease_id:** narrowly scoped authorization tokens for an action or physical device control window.

User tenancy, room membership, device authorization and tool arguments must be checked server-side on every relevant action. Frontend controls are informational, not security barriers.

## 4. Persistent multi-agent voice rooms

### 4.1 Agent states and nonblocking orchestration

Useful normalized states: AVAILABLE, LISTENING, SPEAKING, THINKING, WORKING, WAITING_TOOL, WAITING_USER, PAUSED, HANDING_OFF, DISCONNECTED, FAILED, LEAVING. A state may be multi-dimensional (speech state versus task state) if existing models demand it.

**Hard invariant: AGENT BUSY != ROOM BUSY.** An agent performing a five-minute tool operation cannot block the operator from consulting a different agent. Voice latency should not be serially coupled to background task latency.

Multiple agents may participate, each with a distinct audible voice and display identity. Join/leave/invite/mute are explicit actions subject to room policy. Default floor ownership initially favors the first host or operator, but host is not superuser and host transfer is supported.

### 4.2 Floor control and speaking policy

User speech is highest normal priority. Explicit address such as “Samsung”, “Duet”, “Surface”, “Coordinator”, “Team”, “everyone” resolves a participant/roster; if multiple or low confidence, request clarification or use reversible dispatch defaults. Addressing never bypasses capability policy.

An agent that wants to speak emits a request; room arbiter grants, queues or refuses floor. Event examples:
ROOM_CREATED; PARTICIPANT_JOINED/LEFT; USER_SPEECH_STARTED/ENDED; FLOOR_REQUESTED/GRANTED/RELEASED/INTERRUPTED; TASK_CREATED/STARTED/PROGRESS/COMPLETED/FAILED; RESULT_READY; RESPONSIBILITY_ASSIGNED/TRANSFER_REQUESTED/TRANSFERRED/ORPHANED.

Prevent crosstalk and starvation. If a slow agent completes during an active conversation with another agent, store RESULT_READY and speak only at a natural opening or when explicitly solicited. Prioritized interruption exists for urgent safety/status only within operator policy. Include barge-in and cancellation semantics in the voice transport's own phase, not as assumed browser support.

### 4.3 Parallel tasks, ownership, and leaving

The coordinator may fan work out to independent eligible agents and continue receiving new turns. Track the target, executor, responsible owner, deadlines, approvals, cancellation, result, and cleanup.

A leaving participant may not silently abandon active responsibility:
1. mark HANDING_OFF;
2. create structured summary of objective, state, completed and outstanding steps, approvals (references, not credential replication), artifacts, leases, cleanup, blockers;
3. check successor eligibility;
4. successor explicitly accepts;
5. atomically change owner and audit the transition;
6. permit departure.

Crash/reboot or disconnection marks active responsibility ORPHANED; fail closed for unsafe continuation until a coordinator/operator assigns an eligible replacement. Orphaned results remain visible, not fabricated.

Separate “conversation host” authority (invite/mute/floor controls) from capability permission and task responsibility. Existing openai-agents blueprint handoffs, group roster fan-out, task routing/consensus, and mailbox should be consumed/adapted, never duplicated.

### 4.4 Durable room and multi-client continuity

Persist participant list, room configuration, canonical transcript, task receipts/references, ownership, event cursor, pending approvals, and queued results. A client authenticates, binds room, gets snapshot and replay after cursor, then live events. Duplicate delivery is idempotent via event IDs, and the server is source of truth for authorization.

Same chat sent from Samsung should appear on Duet and Surface with origin and current responder, and vice versa. Clients can choose different layouts and whether to play a particular TTS stream, but all observe the same canonical state. Externally disconnected devices must catch up later.

This is distinct from a socket-owned live turn: existing durable background chat jobs are the first building block, and their explicit seat-kind limitations remain in force until tested and widened.

## 5. Voice transport and client continuum

### 5.1 Web/browser path

Bluetooth headset -> secure Android browser microphone -> authenticated Operating Swarm web endpoint -> live audio/utterance session -> STT -> addressed agent(s) -> chosen LLM/model -> TTS -> headset. WebSockets are useful for bidirectional room events and streamed media; HTTPS APIs remain suitable for speech batch requests and settings. Direct browser-to-provider media is a possible optimization only with secure scoped credentials, egress policy and backend authorization; default route is brokered by Swarm.

Browser getUserMedia generally requires a secure context, valid trusted HTTPS certificate/SAN and user microphone permission. A bypassed certificate warning is not a trusted origin contract. Investigate private CA trust on Android, Tailscale/valid host certificate, or domain/ACME solution; do not weaken browser TLS flags or expose private services publicly just to get microphone access. Establish exact scheme/host, certificate chain and WSS behavior before selecting solution.

Browser audio capture in the background/with Android screen locked is **not guaranteed**. The web UI is the initial foreground MVP; true persistent background listening/wake-word should be a native Android foreground-service companion with visible mic use, consent, battery/OS constraints and privacy indicator.

### 5.2 Realtime voice progression

Reuse existing browser SpeechRecognition/speechSynthesis and configured OpenAI-compatible STT/TTS endpoints/per-agent speech bind. A server-owned voice session should preserve room_id, addressed agent, model routing and transcript references. Suggested progression:
A. foreground push-to-talk, one utterance -> STT -> async agent -> TTS;
B. streamed STT partials, VAD, endpointing, incremental TTS and floor control;
C. true duplex turn-taking, barge-in and graceful speaker switches with measurable latency budgets;
D. Android native companion for background/wake-word and mobile quick actions.

Audio packets are volatile media; store transcript and minimal metadata by explicit retention policy, not raw private audio by default. No unauthenticated or unbounded WebSocket media path; enforce per-connection limits and disconnection cleanup.

### 5.3 Open-source companion evaluation

Assess existing forkable open-source Android voice assistants (the conversation referred to Hark and a “Jarvis assistant” candidate; **exact upstream identity, license, maintained state and feature support are unverified**). Compare Kotlin/native Android, open source license suitable for forking, wake word offline ability, reliable foreground microphone service, configurable self-hosted URL, streaming client, reconnect, battery use, privacy, security maintenance. An intent such as “launch Operating Swarm” is a valid minimal companion action. Reuse upstream where proven; do not prematurely fork unknown code.

## 6. Agent-specific device access via MCP

Expected specialist agents: Samsung/Android, Duet/ChromeOS, Surface/Omarchy or other Linux host, plus robots. A coordinating seat knows peer capabilities and can delegate to eligible specialists even if it lacks direct tools.

Device permissions should be explicit (examples: samsung.adb.observe, samsung.adb.control, duet.vnc.observe/control, surface.shell.read/execute, robot.camera.capture, robot.arm.move). Reuse the existing ADB MCP restricted interface, VNC MCP work and Linux X11/desktop adapters; Wayland/Hyprland requires a compatible authorized bridge, not an assumption that X11 input automatically controls every Wayland surface.

Use lease classes OBSERVE, CONTROL, EXCLUSIVE where needed, with expiry and loss-of-controller safe behavior. Require approval for destructive shell actions, installations, accessibility escalations, file deletions or physical movement according to policy.

Device-to-device actions may include OPEN_URL, MOVE_WORKFLOW, PAUSE_MEDIA, PLAY_MEDIA, TYPE_TEXT, KEY, POINTER, CLIPBOARD, MIRROR, NOTIFY and COMMAND. “MOVE_WORKFLOW” means launch context at destination, confirm handoff, and then pause/close source as safe; do not claim live process migration.

A lightweight browser-based remote text field on a phone/Duet may forward IME/swipe text to an authorized Linux input broker; scrcpy mirrors **phone to computer**, while VNC controls **computer from client**. Both are useful and distinct.

## 7. Heterogeneous AI capability fabric

### 7.1 Advertisements and composition

Agents are roles/identities, not GPU workers. Workers advertise capability classes LLM, SYSTEM1, STT, TTS, VISION, EMBEDDINGS, RERANKING and future sensors. Workers may be available on multiple local computers, robot Pis, private gateways, or approved cloud services.

Advertise stable identity, model/service profile, locality, health age, capacity and concurrency, latency measurements where available, owner/tenant policy and credential reference **not secret values**. A single agent can use a remote LLM, local STT, different LAN TTS, robot-camera vision, and decision model without being reborn as a new agent.

### 7.2 Local / cloud selectors

Global policy:
- **PRIVATE:** only local eligible services; egress denied.
- **HYBRID:** independent per-capability provider policy, e.g. cloud LLM but LAN audio and vision.
- **PERFORMANCE:** choose approved faster cloud resources where constraints and consent permit.

Per request hard constraints: privacy, minimum capability, budget, model compatibility, tenant, device affinity and optional latency. Rank only after eligibility and health. Fallback rechecks every hard constraint. Unknown health or speed data is “unknown”, not proof of readiness; no fabricated tokens/sec or worker health. Display selected worker and reason in UI.

Existing REQ-43 per-task LLM profiles, provider rate limits and health; REQ-77 custom speech settings; per-agent voice binds; and existing vision path are integration points. Do not create parallel settings.

### 7.3 Scheduling and performance

Prioritize safety/reflex and active voice above background inference. A user's interactive voice request should avoid resource-starvation from bulk inference. Route by actual available worker capacity; preserve resource budgets. Local models may vary by specialty and size; System-1 fast classifiers may decide target/intent, but do not bypass human approvals.

## 8. Embodied presence and direct robot control

Treat robot bodies as independently routable physical endpoints with microphone, speaker, camera, sensors, locomotion, head, arm and local compute. An agent may be “present” on a robot without owning its low-level servo loop.

**Direct control is a primary path.** Robot MCP should provide curated bounded actions via ROS 2 topics/services/actions **where actually supported**, or a robot-specific SDK/endpoint otherwise. Do not assume Reachy Mini or each Waveshare Pi already runs an accessible ROS 2 graph; inspect first.

Agent-facing operations include capture_frame, observe_telemetry, move_head, pan_tilt, arm_primitive, bounded_drive, stop_motion, set_posture, and robot presence status. Real names/schemas depend on hardware audit. Image/video bytes can stream directly to a selected vision worker under policy, not through Home Assistant. Do not expose unrestricted ROS 2 publish/subscribe/call to agents. Enforce limits, collision/safety policies, leases, rate caps, emergency stop, audit and physical failsafe on disconnect.

Reachy Mini is assumed to run the operator's **Reachy Subconscious**. It retains control of its emotion/affect, attention/engagement state and *local selection* of expressive animations. Swarm sets a high-level emotional state through its actual API/endpoint after discovery, rather than selecting animation frames one by one. Maintain parallel paths: Reachy Agent -> Subconscious (affect); Reachy Agent -> Robot MCP -> ROS 2/SDK (bounded motion); camera -> direct adapter -> vision worker -> agent. Exact Subconscious endpoint **must be inspected; do not invent an API**.

Two Waveshare robots with Raspberry Pi 5-class compute, cameras/speakers/mics and differing arm/PTZ and wheeled/tracked locomotion are candidate endpoints. They may contribute spare local STT/TTS/vision/system1/LLM capacity when safe. **Local safety/reflex workloads always preempt borrowed inference**. Inspect actual device interfaces and network/software before designing drivers.

## 9. Home Assistant and MQTT, first integration priority

Home Assistant (HA) is the preferred normalized **environment** source. Ingest room occupancy/presence, entity availability, sensor state and automation context; start with a read-only bridge. MQTT is a suitable pub/sub control/event lane, while HA websocket/event subscriptions or REST APIs may be more appropriate for HA-native entity state and secure action invocation.

Potential topics: swarm/presence/+, swarm/robot/+/availability, swarm/device/+/state, swarm/environment/+, swarm/agent/+/state. Define version, source, timestamp, idempotency, expiry/TTL, auth and schema before live use. Never interpret an untrusted sensor message as an unreviewed robot actuator command.

**MQTT is not the authoritative durable task queue.** Room/job state remains in Swarm's existing persisted executor. WebSocket is for live events/media; REST for CRUD/settings/status; MCP for permissioned agent tools; SSH for diagnostics and emergency administration, not an always-on audio stream.

HA optional reverse control is an operator decision after read-only environmental integration; it may mirror robot entities but need not carry direct ROS 2 image/control traffic.

## 10. Synchronized cockpit and physical UI

The same room may be opened on multiple screens: Samsung portrait, Lenovo Duet landscape, Microsoft Surface Book/Omarchy landscape (or other desktops). Server-persisted transcript/events synchronize across tabs/devices, independent of selected current agent or locally focused editor. Input sent anywhere arrives once, with correct identity and event ordering.

Recommended responsive variants:
- **Phone:** mic/wake/mute, active speaker, small roster, quick device actions, reconnect.
- **Duet:** agent roster, progress, compact timeline and touch controls.
- **Main laptop:** whole cockpit, task supervision, device topology, provider privacy controls, approvals and activity/audit.

Use large genuine touch targets; distinguish server action from UI-only selection. Visualize room participants (speaking/listening/busy), tasks and handoffs, physical device/robot state, compute worker health, and obvious LOCAL / HYBRID / CLOUD indicators. Provide floor/invite/mute/remove/handoff controls and emergency stop; avoid confusing a mute with stopping an unsafe motor.

Physical accessory concept (secondary, optional): 3D-printable modular support placing Duet above the Surface screen and Samsung in portrait beside it, with guarded detachable cradles, cable/USB power clearance and optional wireless charging. Original Duet can remain a low-power always-on endpoint while its screen/input are borrowed. Verify geometry, electrical power/current and safe thermal use empirically; the mount is not required for the Swarm backend MVP.

## 11. Event/data plane contracts

Room and device events should be typed/versioned with room_id, event_id, event_seq, timestamp, principal/actor and authorizing context. Task mutations need idempotency keys and immutable audit linking user -> addressed agent -> executor -> MCP/provider -> target device -> approval and responsibility owner.

Separately handle:
- **Transient media:** bounded, encrypted and consented streams.
- **Durable decisions/results:** canonical conversation/task/event references.
- **Environmental telemetry:** TTL-bound observations, possibly high volume, not conversational messages by default.
- **Physical control commands:** authenticated, bounded, expiring and acknowledged, safe stop on lease or connection loss.

No user secrets, provider tokens, live IP inventories, personal photos, household location or private sensor events in GitHub docs or example payloads.

## 12. Threat model and safety guarantees

Cross-room and cross-tenant access; confused deputy delegation; forged MQTT events; malicious tool output/prompt injection; stale device lease; camera privacy; unauthorized physical movement; audio eavesdropping; cloud egress of images/transcripts; compromised companion; websocket flooding; reconnect replay duplication; unsafe failure recovery.

Mitigations:
- explicit permission and actor scope at every boundary;
- device/robot allowlisted actions with bounds and independent safety logic;
- user-approved destructive actions and time-limited control leases;
- certificate validation, token/session scoping, correct hostname SAN, origin/CSRF controls and rate limits;
- no “room host = all powers” privilege escalation;
- clear media/presence indicators and retention;
- server-enforced PRIVATE mode and cloud egress transparency;
- full audit of requests, decisions and hardware actions;
- global Stop, Stop [agent/device], Mute all; distinguish cancel voice vs stop physical motion.

## 13. Failure and recovery guarantees

- Network disconnect/browser reload: room persists, state rehydrates; native companion reconnects.
- Agent failure: peers still usable; owner jobs become ORPHANED or handed off safely.
- Device loss: capabilities disappear/expire; leases revoked; dependent actions fail honestly.
- Local provider down: fallback only to eligible worker; PRIVATE never falls back to cloud.
- HA down: robot MCP/control remains available where direct connection survives; environmental facts become stale/unknown, not false.
- ROS 2 or robot adapter down: motion fails safe; no direct arbitrary low-level fallback.
- TTS/STT down: degrade to text if possible; preserve user control.

## 14. Implementation stages and review gates

**Wave 1 — specification and reconciliation:** document all product decisions, source evidence and unknowns; link existing work and create only missing issues. No code/device changes.

**Wave 2 — environmental read foundation:** HA adapter and optional MQTT event normalization with no write-capable robot actions, read-only synthetic validations.

**Wave 3 — persistent room and live voice:** canonical room identity, durable job references, participant registry, floor arbitration, addressed speech and reconnection, initially browser foreground.

**Wave 4 — capability fabrics and device agents:** scope existing MCPs by seat; System-1 and multimodal worker registry, LOCAL/HYBRID/PERFORMANCE policy; control leases and shared-screen events.

**Wave 5 — Android companion and embodied robots:** fork evaluation, approved background wake session, robot-presence adapter, ROS 2/SDK inventory and bounded control, Subconscious high-level emotion API.

**Wave 6 — cockpit and optimization:** multi-display supervision, real performance/latency evidence, local/cloud switches, telemetry and accessibility.

**Hard gates:** source and concurrency verification before any coding; explicit approval for live inference, audio/video capture, device/robot actuation, privilege changes, installing dependencies, cloud egress, network exposure, merges or deployment. Isolate changes in new worktrees; do not trigger hosted CI unless separately authorized.

## 15. Measurable product acceptance

1. User converses with agent B while A is still working; A result waits for floor without loss.
2. A room survives disconnect and later shows the same canonical transcript, queued results and responsible agents on three screens.
3. Permissionless coordinator delegates to a specialist without gaining its ADB/VNC/robot capabilities.
4. Safe handoff prevents deleting a responsible agent mid-task; crash generates an orphan requiring recovery.
5. Swapping local/cloud LLM changes compute selection only; identity/voice/permissions remain constant and local-only content never egresses.
6. HA presence event can trigger an authorized Reachy expression via Subconscious without HA forwarding motion/camera bytes.
7. Authorized robot agent can obtain one synthetic/nonpersonal robot camera frame directly and request a bounded actuator motion only after hardware safety approval.
8. Web voice works in supported foreground Android secure origins; background limitation is accurately disclosed; native companion can be evaluated without weakening TLS.
9. All actions/audit records identify room, initiating principal, selected agent, worker, endpoint, permissions, approvals and outcome.
10. Robot local reflexes remain operational if the Swarm controller or network is unavailable.

## 16. Design questions that must remain open until investigation

- Which existing ChatConversation and team structures should map to a room? What is the migration and snapshot strategy?
- Will voice floor be server authoritative across web and presence endpoints? How is multi-client echo avoidance handled?
- Exact interfaces and versions of Home Assistant, MQTT broker, reachable ROS 2 nodes and Reachy Subconscious are **not yet verified**.
- Android fork candidate names/licensing and always-on background behavior require actual source/OS testing.
- Hardware mounts/USB power viability and device-specific protocols require bench checks.
- The first production control capability set, approval levels and physical emergency stop policy require explicit operator approval.

The linked coverage inventory owns these open questions and attaches ticket ownership rather than silently treating them as shipped.

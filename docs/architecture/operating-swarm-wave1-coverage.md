# Operating Swarm — Wave 1 requirements coverage and issue reconciliation

**Status:** Wave 1 traceability record (2026-10-13). **Source of truth:** private repository; this is planning/documentation, not a claim of shipped behavior.
**Primary design:** [Operating Swarm ambient agent fabric](operating-swarm-ambient-agent-fabric.md) · [visual architecture/sequence diagrams](operating-swarm-ambient-fabric-diagrams.md).

## 1. Coverage audit methodology

This record reconciles the operator's extended voice-led design discussion with accessible private repository source, existing architecture notes, GitHub issues and new Wave 1 implementation tickets. It distinguishes **verified prior capability/document** from **proposed new contract**. A closed issue or a feature-status claim is prior art, **not** live runtime proof. No production endpoints or hardware were exercised during this pass.

Key inspected reference documents:
- docs/research/issue-1378-realtime-voice.md — research, explicitly not shipped continuous duplex;
- docs/architecture/durable-background-chat-entry.md — server-owned async chat jobs vs socket-owned turns;
- docs/adr/017-concurrent-per-agent-turns.md — per-agent concurrency feasibility; investigation record;
- docs/architecture/turn-routing-and-consensus.md and docs/DECISION_ROUTING_AND_CONSENSUS.md — chat variants and existing team fanout;
- docs/adr/016-seat-capabilities.md — declared capability doctrine, not kind-name UI guesses;
- docs/adb_device_mcp.md — restricted ADB MCP;
- docs/adr/008-3d-robot-avatar-theme.md — virtual robot avatar; not physical robot control;
- FEATURE_STATUS.md — REQ-43 provider task mapping, REQ-77 speech, per-provider throttling, existing attachment vision.

**Known incompleteness:** Live reachability/health of operators' services, current robot firmware and ROS 2 graph, Reachy Subconscious API, Android companion upstream licenses, exact microphone/TLS/Android behavior, and physical mount dimensions are not verified by this documentation pass. Discovery is explicitly assigned to tickets.

## 2. New Wave 1 issue set

Umbrella tracker: [#2382 — Wave 1 ambient Operating Swarm architecture](https://github.com/matthewhand/open-swarm-private/issues/2382).

| Issue | Work package | Dependency / complement | Priority |
| --- | --- | --- | --- |
| [#2370](https://github.com/matthewhand/open-swarm-private/issues/2370) | Persistent multi-agent voice room, floor, task responsibility and handoff | Existing durable chat, teams, ChatMessage, #1255, #1097, #2347 | Foundation |
| [#2371](https://github.com/matthewhand/open-swarm-private/issues/2371) | Local/cloud heterogeneous AI worker fabric | REQ-43, REQ-77, #116, provider health and rate caps | Foundation |
| [#2372](https://github.com/matthewhand/open-swarm-private/issues/2372) | Read-only-first Home Assistant / MQTT environment bridge | #2370 event envelope; #2378 presence consumers | Early |
| [#2373](https://github.com/matthewhand/open-swarm-private/issues/2373) | Live room voice media broker, incremental STT/TTS, VAD and barge-in | #1378 spike; REQ-77; #116; #2370 | Early |
| [#2374](https://github.com/matthewhand/open-swarm-private/issues/2374) | Evaluate/fork Android wake-word voice companion, foreground service and room reconnect | #2373, #2380; upstream license gate | Medium |
| [#2375](https://github.com/matthewhand/open-swarm-private/issues/2375) | Scoped Samsung/Duet/Surface MCP specialist agents, delegation and device leases | docs/adb_device_mcp.md; #2288; #2370 | Early |
| [#2376](https://github.com/matthewhand/open-swarm-private/issues/2376) | Curated ROS 2/native hardware adapter; bounded motor control, direct vision | #2375 policy; hardware discovery and physical safety gate | Medium |
| [#2377](https://github.com/matthewhand/open-swarm-private/issues/2377) | Reachy Subconscious affect and locally chosen animation bridge | Source/API discovery; distinct from #2376 actuation | Medium |
| [#2378](https://github.com/matthewhand/open-swarm-private/issues/2378) | Robot presence connectors, audio/camera endpoint routing and spare compute priority | #2370/#2371/#2373/#2376/#2377 | Medium |
| [#2379](https://github.com/matthewhand/open-swarm-private/issues/2379) | Three-screen synchronized responsive cockpit | #2370 room; #2371 routing; #2375 agents | Medium |
| [#2380](https://github.com/matthewhand/open-swarm-private/issues/2380) | Trusted Android HTTPS/mic/WSS access strategy | #2373 voice foreground; #2374 for background | Early |
| [#2381](https://github.com/matthewhand/open-swarm-private/issues/2381) | Optional 3D-printable three-screen mount, power and input sharing | #2379; hardware measurement approval | Optional |

**Scope-control:** This is deliberately 12 work packages (#2370 through #2381 under umbrella epic #2382), rather than one monolithic PR or 12 disjoint architectures. Each ticket builds on one canonical room, one capability surface and existing chat/provider infrastructure.

## 3. Operator requirements — complete traceability by topic

### Conversation, team and coordination

| Requirement from discussion | Issue(s) | Preserved behavior and verification gate |
| --- | --- | --- |
| Persistent conversation room independent of an agent or browser | #2370 | Use canonical ChatMessage / conversation; compare durable job API |
| Join arbitrary number of agents with distinct voices | #2370 #2373 | Reuse #116 per-agent voice, verify audio routing |
| Speak to another agent while first works for minutes | #2370 #2373 | ADR-017 concurrency; work vs floor separated |
| Talk to team, specific agent, or everyone by voice | #2370 #2373 | Reuse team rosters and #2096 routed group doctrine |
| Idle-time floor takeovers without crosstalk | #2370 #2373 | Arbitration; no arbitrary turn interruption |
| Completed background agent can request speaking time | #2370 #2373 | RESULT_READY queued; floor grant |
| First participant/host can invite/mute/remove peers | #2370 #2379 | Host authority is bounded, not root/device permission |
| Transfer task ownership before an agent leaves | #2370 | Atomic accepted handoff, not silent responsibility drop |
| Fail/restart with tasks and conversation recovered | #2370 | Orphans + durable job state + replay |
| Specialist agent passes to another specialist | #2370 #2375 | Existing mailbox #1255 and conversation handoff #1681 |
| Parallel agents/team roles and OpenAI Agents patterns | #2370 | Existing two coordination paradigms, don't rewrite |
| Scoped interruption / stop each agent | #2370 #2373 | Separate task cancellation from audio mute |
| Explicit A2A urgent vs quiet messaging | existing #2347 | Preserve; do not duplicate with floor queue |

### Compute, privacy and decision models

| Requirement | Issue(s) | Contract |
| --- | --- | --- |
| Multiple LAN hosts contribute AI providers | #2371 | Worker advertisement/health/capability; no agent identity coupling |
| Mix LLM, System-1/decision, STT, TTS, vision | #2371 | Independent per-capability eligibility/routing |
| Use local network workers first | #2371 | PRIVATE default and honest worker health |
| Cloud option for very high output speed | #2371 | PERFORMANCE opt-in; no fabricated token rate |
| Toggle STT/TTS/vision/LLM independently | #2371 #2379 | HYBRID per capability; privacy UI |
| Borrow spare Raspberry Pi robot inference compute | #2371 #2378 | Safety/reflex priority preempts inference |
| User can choose provider per agent/task | #2371 | Extend REQ-43 mappings, server health, per-agent bind |
| Structured classifier chooses specialist recipient | #2370 #2371 | Existing #2096 decision-routed plan and #1743 System1 seats |
| Credentials/keys not copied across workers | #2371 | env/secret refs only; never plaintext GitHub examples |
| Fault/fallback doesn't silently contact cloud | #2371 | hard egress constraints checked every retry |

### Android, web voice and multi-screen devices

| Requirement | Issue(s) | Contract |
| --- | --- | --- |
| Trusted self-signed HTTPS or DNS/Tailscale alternative | #2380 | Verify SAN/chain/secure origin, no TLS bypass |
| Bluetooth headset to Swarm web voice | #2373 #2380 | foreground mic permission and secure WSS |
| DuckDuckGo/Chrome voice continues after app switch? | #2373 #2374 | browser background not guaranteed, native service route |
| Always available wake-word control on phone | #2374 | open-source fork evaluation; mic privacy/foreground service |
| Existing Hark / “Jarvis assistant” candidates | #2374 | names and licenses unverified; discovery, no false fork claim |
| Intent “launch Operating Swarm” | #2374 | local companion action to attach room |
| ADB agent for Samsung | #2375 | existing restricted ADB MCP; no full shell escalation |
| VNC for Duet/spare desktop | #2375 | #2288 prior work; verify compatible server |
| X11/Wayland controls Surface/Omarchy | #2375 | Hyprland needs compatible input bridge |
| Coordinator delegates to agents with appropriate tools | #2370 #2375 | least-privilege capability discovery |
| Shared room chat shown on phone, Duet and Surface | #2370 #2379 | server-persisted state and event cursor |
| Input sent on any screen appears on all others | #2379 | authoritative send and exactly-once UI display |
| Use phone/Duet touchscreen/IME as Linux input | #2375 #2381 | controlled input broker, no unrestricted keystroke injection |
| Open URLs, clipboard, media and move workflow | #2375 | open destination, confirm, then optionally pause source |
| Android phone mirrored on Linux with scrcpy | #2381 | optional one-way phone-to-PC control, separate VNC direction |
| KDE Connect media and clipboard under Hyprland | #2381 | evaluate actual support; not assume full KDE desktop |

### Embodied robots and Home Assistant

| Requirement | Issue(s) | Contract |
| --- | --- | --- |
| Reachy Mini plus two distinct Waveshare robots participate | #2378 | dynamic endpoints, hardware inventory first |
| ROS 2 preferred between MCP and robot controls | #2376 | when actual ROS 2 present; bounded topic/service/action adapter |
| MCP controls motors, arm, wheels/tracks, PTZ | #2376 | leases, bounds, watchdog and approval |
| MCP camera images directly, not via Home Assistant | #2376 #2378 | direct secure still/stream -> vision routing |
| Reachy Subconscious installed and controls expression | #2377 | inspect actual code/API before naming endpoint |
| Set emotion, attention, engagement, not animation frames | #2377 | Subconscious chooses local animation |
| Robot voices/microphones are room entry/output endpoints | #2373 #2378 | dynamic audio endpoint, floor/echo policy |
| Robot local vision and audio reflexes preserved | #2378 | local loops preempt Swarm inference; safe offline |
| Home Assistant existing presence detectors | #2372 | environmental event ingestion first |
| MQTT used for state/control signals | #2372 | pub/sub with schema/TTL/auth; not durable tasks |
| WebSocket preferred for live voice/vision/status | #2373 #2378 | auth, flow control, bounded buffering |
| REST for settings/richer state, SSH for diagnostics | #2372 #2376 | SSH not live audio/control transport |
| Home Assistant optional for controlling robots | #2372 #2376 | direct robot MCP is first-class |
| Enter room -> robot can animate/orient | #2372 #2376 #2377 | event context then auth/policy; no untrusted direct actuation |

### Product UX, hardware and assurance

| Requirement | Issue(s) | Contract |
| --- | --- | --- |
| Interactive touch controls rather than text-only choices | #2379 | authentic actions, big targets, accessible focus |
| Architecture/topology diagram reflecting real connections | #2379 | use diagrams as design, not invented live status |
| Agent status and task timeline on all screens | #2370 #2379 | agreed event model / lifecycle |
| Local vs cloud speed/privacy selectors | #2371 #2379 | user-controlled per capability and truthful status |
| Robot emotion and avatar shown in UI | #2377 #2379 | virtual avatar is distinct from physical robot |
| Emergency stop, audit and approval boundaries | #2370 #2375 #2376 #2378 | safe policies apply across every device |
| Physical modular 3D-printable mount | #2381 | removable pockets; no assumed device dimensions |
| Use laptop power/USB cautiously for original Duet | #2381 | current/charge/thermal experiment, no unproven sustain claim |
| Safeguard concurrent branches/worktrees and avoid hosted CI | all | isolated branch + local docs commit with [skip ci]; GitHub issues only |
| Save source of truth in repo, not just chat artifact | Wave 1 docs | docs/architecture/ files and commit; push separately gated |

## 4. Reconciled existing tickets — extend, do not duplicate

| Existing | Verified issue state / purpose | Wave 1 action |
| --- | --- | --- |
| [#116](https://github.com/matthewhand/open-swarm-private/issues/116) | Closed, per-agent voice bind | Reuse #2370/#2373/#2377, no second voice registry |
| [#1378](https://github.com/matthewhand/open-swarm-private/issues/1378) | Closed research, realtime voice options only | Implementation follow-on #2373 |
| [#1322](https://github.com/matthewhand/open-swarm-private/issues/1322) | Closed, audio voice notes | Preserve distinct from live voice and raw audio retention |
| [#2235](https://github.com/matthewhand/open-swarm-private/issues/2235) / [PR #2245](https://github.com/matthewhand/open-swarm-private/pull/2245) | Closed, readable voice history canonical ChatMessage | No parallel transcript; #2370/#2373 use canonical state |
| [#1097](https://github.com/matthewhand/open-swarm-private/issues/1097) | Closed feasibility research; ADR-017 concurrent turns | Implement #2370 without declaring research shipped |
| [#1255](https://github.com/matthewhand/open-swarm-private/issues/1255) | Closed, team mailbox/list_agents/send_message | Reuse team messaging; do not duplicate |
| [#1681](https://github.com/matthewhand/open-swarm-private/issues/1681) | Closed, conversation list/handoff req | Reuse existing conversation identity, verify actual landing |
| [#2096](https://github.com/matthewhand/open-swarm-private/issues/2096) | Closed design for ordinary, fan-out, decision, consensus | Preserve roster/dispatch semantics, no new “voice chat kind” |
| [#2347](https://github.com/matthewhand/open-swarm-private/issues/2347) | Open, urgent vs held inter-agent notes | Link #2370 floor/room lifecycle but don't replace |
| [#1743](https://github.com/matthewhand/open-swarm-private/issues/1743) | Closed System-1 filter/suggestion seats | Use when evaluating decision model worker compatibility |
| [#551](https://github.com/matthewhand/open-swarm-private/issues/551) / ADR-016 | Closed seat capability doctrine | Advertise capabilities instead of UI kind-name checks |
| [#813](https://github.com/matthewhand/open-swarm-private/issues/813) | Closed TeamKindBase | Preserve team kind/runtime roles |
| [#2288](https://github.com/matthewhand/open-swarm-private/issues/2288) | Closed VNC MCP path | Reuse in #2375; no duplicate VNC implementation issue |
| [#1941](https://github.com/matthewhand/open-swarm-private/issues/1941) | Closed ADB computer control pane | Reuse UI/source; no broad phone control assumption |
| [#1306](https://github.com/matthewhand/open-swarm-private/issues/1306) | Closed Omarchy systray | Complement, not replace multi-screen cockpit |
| [#1831](https://github.com/matthewhand/open-swarm-private/issues/1831) | Closed provider health UX | Reuse for #2371; health probes time-stamped and honest |
| [#1817](https://github.com/matthewhand/open-swarm-private/issues/1817) | Closed provider connection UX | Extend, don't create second connections panel |

**Caution:** Some GitHub issues describe intended behavior despite being closed. Before coding, confirm exact commit/test/runtime behavior and whether it is still present in active HEAD. Docs prove *design intent*, not hardware reachability.

## 5. Explicit decisions already resolved

1. **Core product = agent room + capability fabric, not an Android LLM app.**
2. **User may speak to a different agent while another works** and get queued results later.
3. **Different participant voices** and manual invite/remove/host/floor controls.
4. **Agent delegation / responsibility transfer are separate from authorization**; host cannot seize all tools.
5. **Existing team and OpenAI Agents style handoffs** are blueprint inspiration, not a mandate to discard existing Swarm execution.
6. **Keep system private-first**, but allow selected capabilities to use explicitly enabled cloud providers, e.g. cloud LLM while local STT/TTS/vision.
7. **Home Assistant first for environmental context**, not as a required camera/motor interface.
8. **MQTT for lightweight events**, WebSocket for live room/media, REST for configuration, MCP for agent tools, SSH for maintenance.
9. **Direct ROS 2 through a curated MCP adapter where feasible**; hardware graph must be verified.
10. **Reachy Subconscious sets local expressive animations** from high-level Swarm-provided emotion/engagement.
11. **Robots' safety/reflex loop stays local**; their compute can be borrowed only when safely idle.
12. **One synchronized shared room across three screens**; continue backend work when a tab closes.
13. **Native Android companion is the credible background wake-word path**; HTTPS alone does not guarantee locked-background browser mic.
14. **Open-source fork preference**, contingent on real license/source check.
15. **No deploy, no inference or real hardware control in Wave 1.**

## 6. Decisions needing evidence (not blockers for documentation)

| Decision | Owned by | Read-only evidence to collect |
| --- | --- | --- |
| Exact Swarm room/storage integration | #2370 | inspect current models/consumers/jobs |
| Existing source-only voice latency and DSP path | #2373 | inspect speechRuntime, endpoints and #1378 |
| HA authenticated transport versus MQTT subscriptions | #2372 | current HA version/integrations and broker health |
| Model worker discoverability and routing API | #2371 | current LLM profile/provider files and active host inventory |
| Android HTTPS certificate strategy | #2380 | origin, current cert SAN/chain, DNS/Tailscale feasibility |
| Android companion upstream and fork viability | #2374 | official repos, licenses, background service code |
| Device connectors on Duet and Hyprland | #2375 | existing MCP contract, display server and permitted APIs |
| Actual Reachy Subconscious endpoint/state model | #2377 | running/source code inspection, no secret access |
| ROS 2 topic/service/action inventories | #2376 | no-device first then authorization to inspect active robot |
| Actual available robot compute vs safety workload | #2378 | low-load telemetry and timing/priority measurements |
| Touch/UI visual regression acceptance | #2379 | isolated mocked browser validation with approval |
| Original Duet USB charging / physical dimensions | #2381 | non-destructive measurements, print only after approval |

## 7. Wave 1 completion criteria and provenance

Wave 1 can be **documentation complete** when:
- product spec describes every row of this traceability matrix;
- diagrams depict room, compute, direct robot path vs optional HA, voice, handoff and phases;
- every non-shipped feature has an owned ticket (existing or new) with testable acceptance and safety gates;
- duplicated implementation paths are linked back to existing sources rather than reopened;
- specs/diagrams/inventory are committed on one isolated **local** branch, no active worktree modified;
- GitHub issues are published; **repository docs are not presumed remote-visible until the branch is pushed**;
- no hosted CI, network exposure, production service, physical device or model workload is activated.

No assertion of live production readiness follows from Wave 1. Independent implementation design/review and operator approvals still precede any code that changes device, audio, network, model, robot or cloud behavior.

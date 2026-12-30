# Desktop Pool

Use the Desktop Pool to assign authorized VNC, RDP or ADB desktops to an eligible Operating Swarm bot. The pool hub owns device connections and leases; Operating Swarm stores the assignment, performs a server-side authenticated request to the hub, and renders the available screen preview.

## Connect the hub

In global Settings, open **Desktop Pool** and enter the authorized hub's URL and bearer credential. Use the built-in connectivity test before saving. Keep credentials in the configured server-side secret store; the browser receives token presence and a masked preview, never the raw token.

A configured endpoint reports its physical desktop inventory and state. A successful inventory request establishes connectivity, not that a particular desktop accepts mouse or keyboard input. Check its driver capabilities and input policy.

## Assign a bot

Open the bot's Preferences → Computer → Manage Desktop Pool assignment. The current assignment modes are:

| Mode | Behavior |
|---|---|
| Off | No Desktop Pool assignment. |
| Fixed | Choose one or more registered desktops. The turn tries eligible selections in order. |
| Auto-select idle | Claim an available matching desktop, with optional desktop, driver and OS filters. |

Set the lease TTL (10–3600 seconds), then save the assignment. A saved assignment is not an active lease. For eligible chat execution, the server acquires a lease at turn start, renews it when necessary and releases it at turn end. Fixed/Auto assignments replace conflicting direct desktop-x11 grants rather than simultaneously driving two desktop paths.

Computer control shows the eligible assignment and offered screenshot. The exact frame consumed by an agent and a fresh live capture are distinct sources. A registered desktop may be offline, leased by a different caller or require authentication; select another available authorized desktop or resolve its state rather than treating missing pixels as successful input.

## Operator API

| Endpoint | Purpose |
|---|---|
| `GET /v1/settings/desktop-pool/` | Read effective URL, credential presence and sources. |
| `PATCH /v1/settings/desktop-pool/` | Save URL or hub credential. |
| `POST /v1/settings/desktop-pool/test/` | Test connectivity and authentication without persisting settings. |
| `GET/PATCH /v1/agents/<agent_id>/desktop-pool/` | Read or update a bot assignment. |
| `GET /v1/desktop-pool/desktops/` | List the configured hub inventory through the server. |
| `GET /v1/desktop-pool/desktops/<desktop_id>/screenshot/` | Capture an authorized screen. |

The Desktop Pool endpoints are restricted to host operators. Protect the hub with its own authentication and suitable network controls, and never publish its credential in frontend code or an example.

## Distinguish execution environments

Desktop Pool assignment, native remote computer-control APIs and the configured sandbox execution provider are different contracts. Do not infer support for one from another. The current release source exposes physical VNC/RDP/ADB assignments; on-demand Docker desktop templates are a separately reviewed future addition until their hub and Operating Swarm changes are integrated and enabled. The existing Docker sandbox-provider design is a separate internal reference omitted from source export.

Code owners: [assignment and lease manager](../../src/swarm/core/desktop_pool.py), [operator REST proxy](../../src/swarm/views/desktop_pool_api.py) and [hub settings](../../src/swarm/views/desktop_pool_settings_api.py).

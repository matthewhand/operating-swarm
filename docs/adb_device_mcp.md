# Android devices over MCP (`adb`)

An agent in Operating Swarm can be given a **stdio MCP server** that drives a
connected Android device over `adb`: read the screen, read the accessibility
tree, press things, type, and run a small set of read-only diagnostics.

The point of this is layout and hit-target work. Every box is zero-sized in
jsdom — overflow, overlap, hit-target size and viewport height are invisible to
a DOM-level tool. A real display answers them.

**This is not a shell.** An agent handed unrestricted `adb shell` plus
`adb install` can do anything the person holding the phone can, so the server
exposes a fixed tool set and an allowlist of read-only command shapes. What it
refuses is listed below, and the refusals are asserted in tests.

## Attach it to an agent

A stdio server is a `command`, so the entry goes wherever that agent's
`mcp_servers` lives — a blueprint's `agents[].mcp_servers`, or a
`swarm_config.json` `mcpServers` row.

```json
{
  "mcpServers": {
    "adb-device": {
      "command": "python",
      "args": ["-m", "swarm.core.adb_mcp_server"],
      "env": {
        "SWARM_ADB_SERIAL": "<your device serial>"
      }
    }
  }
}
```

Required:

| Field | Why |
|---|---|
| `command` | The interpreter that can import `swarm`. |
| `args` | `["-m", "swarm.core.adb_mcp_server"]` — the module is the entry point. |

Recommended:

| Field | Why |
|---|---|
| `env.SWARM_ADB_SERIAL` | Pins the device bare calls use. Without it a call is only unambiguous when exactly one device is attached (see below). |
| `env.SWARM_ADB_BIN` | Absolute path to the `adb` binary, if it is not on the server process's `PATH`. |

Optional, and the only thing that widens the surface:

| Field | Effect |
|---|---|
| `env.SWARM_ADB_ALLOW_MUTATE` | `1` adds `app_install`, `app_uninstall`, `device_reboot`. Absent otherwise. |

Use the same interpreter as the rest of your install (`uv run python -m …`, or
the venv's `python`) so `swarm` resolves. The server needs no API key and no
network; it needs the `adb` binary and a device that `adb devices` lists.

### Configuration

| Variable | Purpose | Default |
|---|---|---|
| `SWARM_ADB_SERIAL` | The device bare calls bind to. | unset |
| `SWARM_ADB_BIN` | The `adb` binary. | `adb` (from `PATH`) |
| `SWARM_ADB_ALLOW_MUTATE` | Opt in to the mutating tools. Fail-closed: only `1`, `true`, `t`, `yes`, `y`, `on` enable it. | off |

**Device addresses belong in your configuration, not in this repository.** No
serial, hostname, port or model string appears in the server, its tests or its
documentation. The tests use synthetic fixtures.

## The serial is resolved, never guessed

`adb shell` with no `-s` targets whichever device `adb` happens to prefer and
prints nothing about it. Two attached devices is the normal state of a rig with
a phone and a tablet, and a write to the wrong one is indistinguishable from a
device that ignored the agent.

So resolution is:

1. `serial=` on the call — reported as `argument`.
2. Otherwise `SWARM_ADB_SERIAL` — reported as `configured-default`.
3. Otherwise **exactly one** usable device — reported as `sole-attached-device`.
4. Otherwise the call is **refused**, with the list of what is attached and the
   two ways to fix it. There is no fifth branch that picks one.

Every response carries `device: {serial, model, resolved_from}`, so "which
phone did that?" is answerable from the response instead of from archaeology.

## What an agent can do

| Tool | What it does |
|---|---|
| `list_devices` | Attached devices with serial, state, model. |
| `screencap` | The display, as a PNG image block. |
| `ui_dump` | The uiautomator/accessibility tree, filtered to nodes an agent can act on, each with `bounds` and a `center` to pass to `input_tap`. |
| `display_info` | Display size, density, Android version. Physical pixels ÷ (density/160) = CSS px. |
| `input_tap` | Press at a coordinate. Defaults to a **1200 ms long press**, because a plain `input tap` was measured to do nothing useful on the primary target; `duration_ms=0` is a plain tap. |
| `input_text` | Insert ASCII into the focused field. Spaces are transported by the server. |
| `input_keyevent` | A key by `KEYCODE_` name or numeric code. |
| `app_launch` | Launch a package. A fixed four-token `monkey` shape built from a validated package name — no agent-supplied flag can reach it. |
| `shell` | Allowlisted read-only diagnostics (below). |

Read-only commands `shell` will run:

```
getprop …      dumpsys …     settings get …   pm list …      pm path …
logcat -d …    cat …         ls …            stat …         df …
id             date          wm size         wm density     service list
am get-current-user           cmd uimode
```

`settings get` rather than `settings`, and `wm size` / `wm density` **with no
further arguments**: the same binary with a value appended rewrites device
state, so the arity, not the name, decides.

## What an agent cannot do

Always refused, on every surface:

- **Any mutating command through `shell`.** `rm`, `reboot`, `install`,
  `push`, `root`, `remount`, `dd`, `mount`, `chmod`, `su`, `curl`, `sh` — and
  anything not on the list above, because the allowlist is fail-closed.
- **Shell metacharacters.** `; | & $ \` < >`, a newline or a backslash anywhere
  in the command. `adb shell` payloads reach the device's shell, so a payload
  containing these is a program, not a command.
- **`adb root`.** Not behind the opt-in, not at all. Escalating the daemon is
  useful to an attacker and to nothing this server is for.
- **Filesystem or app changes of any kind**, until `SWARM_ADB_ALLOW_MUTATE=1`.

Behind `SWARM_ADB_ALLOW_MUTATE=1`, three tools appear: `app_install`,
`app_uninstall`, `device_reboot`. They are *absent* rather than denied while the
flag is off — an absent tool is a capability an agent cannot discover, whereas
a denied one it keeps retrying. Enabling the flag does **not** widen `shell`.

Two more limits worth knowing:

- **Non-ASCII text cannot be inserted.** `input text` injects as ASCII; the
  server rejects anything else and names the offending characters, because a
  half-typed field looks like a broken implementation rather than a refusal.
- **Nothing confirms text landed.** `input_text` returning success means the
  command ran. `ui_dump` is the only way to know what the field now says.

## Screenshots are data

A screenshot contains whatever is on the display, including anything the user
has open. The `screencap` tool description says so, so an agent reads it
before deciding where the image goes. Forward it only where the user asked.

## adb is not CDP

Two different instruments, and this server is only one of them:

- **adb reaches the device.** The whole OS, whatever app is in front, whatever
  the browser is doing. This is the fallback and the outer shell.
- **CDP (Chrome DevTools Protocol) reaches the browser inside the device.**
  With a forwarded DevTools socket it can evaluate JS, read computed styles,
  dispatch real touch input and screenshot at DOM level — which for *layout*
  work on a web page is strictly the better instrument, because it gives CSS
  pixels and the box model rather than physical pixels and a screenshot.

They are not conflated here, and this server does not expose CDP: an agent doing
layout work on a web page should reach for CDP, and an agent doing anything else
on the device (or anything at all on a non-browser screen) should reach for
these tools. Two tools worth knowing when combining them: `ui_dump` gives
physical-pixel `bounds` to convert with `display_info`'s density, and
`screencap` is the same display CDP would screenshot, so the two can be
compared directly.

## Prove it against your device

```bash
python scripts/prove_adb_mcp_live.py
```

Launches the server as an MCP child through Operating Swarm's own client
(`agents.mcp.MCPServerStdio`) and checks the handshake, the tool list,
`list_devices`, `display_info`, a PNG round-trip, a parsed accessibility tree,
input that measurably changes device state, both `shell` refusals, an
allowlisted command, and how a bare call resolved its serial. It drives
Settings — local and offline — and puts the device back to sleep.

If the device is showing a secure keyguard the interactive leg reports that it
was not exercised rather than pretending otherwise; everything else still runs.

## Tests

```bash
pytest tests/core/test_adb_device.py tests/core/test_adb_mcp_server.py
```

No test needs a device. The unit tests inject a recording runner, and the
server tests launch the real process against a fake `adb` executable on `PATH`
and drive it with the MCP client SDK — a tool list that has never travelled
over a protocol is a proposal, not a server.
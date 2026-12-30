# ADR-016: Seat capabilities are declared by the kind base and published as data

**Status:** Accepted (#551, implementing ADR-005's doctrine)

## The rule

> A control appears because the seat **advertises the capability** — never
> because a string compared equal to `'api'`.

`BlueprintBase` stays kind-neutral. Each kind base declares its defaults;
an individual recipe may override a **single axis** on its own subclass with
no frontend change and no new conditional anywhere.

## The vocabulary (declared today)

| Capability | Question | API default | CLI default | Remote default |
|---|---|---|---|---|
| `attach` | may the user attach files? | ✅ | ❌ *File attachments aren't supported for CLI seats* | ❌ *…for remote seats* |
| `compact` | may the thread be summarised? | ✅ | ❌ *needs a default API profile or a provider `cli_compact` hook* | ❌ *the transcript belongs to the remote provider* |
| `plugins` | may the agent use plugin tools? | ✅ | ❌ *available on API and blueprint seats* | ❌ *available on API and blueprint seats* |
| `routines` | may the agent be scheduled? | ✅ | ❌ *routines drive swarm-side scheduling* | ❌ *routines drive swarm-side scheduling* |
| `coordination` | may the seat coordinate cross-agent work — roster, strategy, chief-of-staff? | ❌ *a single API seat has nobody to coordinate* | ❌ *a CLI host is one seat* | ❌ *the remote owns its own agents* |
| `parallel_fan_out` | may one turn launch concurrent legs (team roster fan-out), with Running cards? | ✅ | ❌ *a CLI host is process-at-a-time* | ❌ *the turn belongs to the remote provider* |
| `interrupt` | may the operator stop this turn? | ✅ *cooperative — the answer stops streaming, the model call in flight runs to its own end* | ✅ *cooperative — OS stops reading the turn; not the rail's Terminate* | ✅ *cooperative — OS stops polling, the remote's own generation keeps running* |
| `background` | may this seat take work that outlives the browser tab? | ✅ *a durable turn runs on the server, so it survives the browser* | ✅ *a durable turn runs the host CLI in a workspace, and a stop reaches its process* | ❌ *background work is not available for remote seats — the remote provider owns its execution* |

`background` is declared `False` for **team** seats for a reason the table's five
columns cannot carry: *a roster fans a turn out across members, so there is no
single background turn to own*. That default lives in
`TeamKindBase.seat_capabilities`, and `/v1/seat-capabilities/` is what a reader
checks, so the code remains the source of truth for that cell.

`interrupt` and `background` are independent axes, and the distinction is the
load-bearing one on a CLI seat. `interrupt` is the operator stopping *this turn*
and is **cooperative** — `src/swarm` terminates no process for it. `background` is
a durable turn the service owns, and stopping *that* legitimately reaches its
process group, because the worker asks `cli_run_registry.terminate_cli_runs` —
the same owner the rail's Terminate uses — for the run **it** registered. Both
statements are true at once, and
`tests/core/test_interrupt_capability_2169.py` pins the seam between them.

A capability outside this vocabulary resolves to **not offered** (rule 4) —
a surface probing an unknown name can never receive "on".

The table is pinned to the code by
`tests/core/test_seat_capability_vocabulary_docs.py`, which reads the declared
names out of `kind_bases._capability_names()` rather than out of this document.
It had drifted: `coordination` has been declared by `TeamKindBase` since #813 and
was absent here, so the document claimed a team seat's cross-agent coordination
was not part of the vocabulary while `/v1/seat-capabilities/` published it.

### `interrupt` is declared, and it is deliberately not a hard kill

Every streaming row has carried a Stop control since #1371 while **no**
capability declared it — the control was offered universally and its effect was
asserted nowhere. #2169 closes that by declaring the axis, and the interesting
part is what the declaration is allowed to claim:

- `cancel_turn` reaches `consumers._cancel_current_turn`, which sets an asyncio
  `cancel_event` on the turn and resolves that turn's parked elicit / tool
  approval futures as `interrupted`. **That path terminates nothing.**
- OS *does* own process termination — `core/proc.terminate_subprocess`,
  `core/cli_run_registry.terminate_process_group` — but from two other seams:
  the rail's **Terminate** endpoint (`views/cli_runs_api.py` →
  `terminate_cli_runs`) and a run's own cleanup inside `CliAdapter.stream_run`
  (timeout / `aclose` / `CancelledError`). So Stop and Terminate are different
  controls with different reach, and only the first one is on every row.
- The effect is therefore **cooperative and kind-dependent**: API seats stop
  streaming at the next chunk boundary, a CLI seat stops OS's reading of the
  subprocess stream, a remote seat stops OS's polling between GET slices, a team
  seat stops each fan-out leg. What keeps running differs by kind, so the table's
  cells say so instead of claiming one universal interrupt.
- An `enabled` row may therefore carry its `reason`: for this axis that is the
  effect sentence, and it is published as the Stop control's accessible
  description. `reason` stays explanatory text, never a second enable flag.
- `interrupt` is **not** in `engine_switch_capabilities._SEAT_AXES`. Every kind
  declares it, so scoring it on an engine switch could only invent a loss.

## Declaration site

`src/swarm/core/kind_bases.py`:

```python
class CliKindBase(KindBase):
    seat_capabilities: ClassVar[dict[str, SeatCapability]] = {
        "attach": _cap(False, "File attachments aren't supported for CLI seats"),
        ...
    }

# A single recipe that genuinely differs overrides one axis:
class AttachyCli(CliKindBase):
    attach = {"enabled": True}
```

## Resolution order (`seat_capability(base, name)`)

1. a per-axis class attribute on the seat's own class;
2. the kind base's `seat_capabilities` declaration dict;
3. **not offered** — a capability nobody declared is never invented.

## Publication

`GET /v1/cli-agents/` carries `seat_capabilities`:

```json
{
  "api":     { "attach": {"enabled": true, "reason": ""}, … },
  "cli":     { "attach": {"enabled": false, "reason": "…"}, … },
  "remote":  { … }
}
```

The frontend consumes `declaredCapabilities` (via `composerMenuCapabilities`)
and defers to it; when the payload is absent (older backend), the previous
kind-derived gates remain as the fallback so an older payload can never
silently **widen** a seat's powers.

## Provenance

- Pilot: `attach` (was a hand-written `composerFileAttachSupported` kind check).
- Also folded: `plugins` (#516's `pluginsSwarmOwned` remains the fallback),
  `compact`, `routines`.
- Unknown-capability probe: `seat_capability(CliKindBase, "does_not_exist")`
  → not offered, with a reason.
- Vocabulary documented here feeds **#540** (browsable Blueprint SDK docs).

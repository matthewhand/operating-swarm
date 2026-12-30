# Provider and harness capability evidence

| Evidence label | Meaning |
| --- | --- |
| **Actual isolated workflow** | A real native process or configured local model and the candidate running instance exercised the stated operation. This is not a production deployment result. |
| **Fixture verified** | An automated test exercises the actual adapter with synthetic input and a stub transport. It proves adapter behavior, not a deployed provider. |
| **Source only** | The implementation declares or contains the capability; no linked behavioral result establishes it here. |
| **Not supported** | The named path deliberately does not implement the operation. |
| **Not verified live** | No recorded call to a configured provider establishes its behavior. This is not a failed health check. |

Record the transport and workflow as well as the provider name. A compatible
endpoint can implement only part of a protocol, and a model can lack a feature
its provider otherwise offers. Provider branding is never a capability probe.

## API transports

| Provider / transport | Upstream response streaming | Queued message at generation end | Queued message after completed function tools | Completed result survives handover | Evidence / live status |
| --- | --- | --- | --- | --- | --- |
| Responses through the SDK Responses adapter | Fixture verified: `stream=True` is sent to the client | Fixture verified | Fixture verified | Fixture verified | internal reference omitted from source export. **Not verified live** against a configured provider. |
| Chat Completions through the SDK compatibility adapter | Fixture verified: `stream=True`; the SDK converts completion chunks into semantic events | Fixture verified | Fixture verified | Fixture verified | internal reference omitted from source export. **Not verified live** against a configured provider. |
| Non-streaming API call | Not supported on this invocation | Ordinary full-run completion; no new mid-run seam | Not supported | Existing run behavior; no streaming interruption | Regression proves queued work does not switch this call onto the streaming path. |
| Provider-hosted tools inside one generation | Provider-dependent; not established by local function-tool fixtures | Generation completion is the available boundary | **Not verified** as a separate safe return boundary | **Not verified** for provider-specific continuation state | A hosted tool and an SDK-executed function are different execution paths. |

The protocol results apply to Operating Swarm's adapter, not automatically to
OpenAI, xAI, Anthropic, Google or a local server. For each configured provider,
record the selected transport, model's reported capabilities, test date,
implementation revision and actual receipt before changing its live status.
Native vendor protocols not routed through either tested adapter are unverified
by this proof. A successful health response alone establishes none of these
workflow capabilities.

## Harnesses and workflows

| Harness / workflow | Streaming API queue seam | Native session operations | Internal SDK handoff / persona-as-tool | Background continuity | Evidence boundary |
| --- | --- | --- | --- | --- | --- |
| API seat using the shared runner | Fixture verified when explicitly streaming | OS conversations; no CLI-native session implied | Source only; graph configuration determines the operation | Capability gated by the job owner | [Kind bases](../../src/swarm/core/kind_bases.py), [job owner](../../src/swarm/core/chat_jobs.py). |
| API recipes overriding execution | Verify the particular entry point | Recipe-dependent | Recipe-dependent | Recipe-dependent | Chatbot, inherited API execution, Support and the router's direct SDK path use the seam. Other router engines and hybrid workflows are **not certified** by this proof. |
| Codex CLI | Not supported | Adapter-specific; consult the native-session evidence | Not provided by the API seam | Not established by an open socket | [CLI catalog](../../src/swarm/core/cli_catalog.py), internal reference omitted from source export. |
| Agy CLI | Not supported | Adapter-specific; **not verified live here** | Not provided by the API seam | Not verified here | CLI catalog; executable presence is not task-completion evidence. |
| Grok CLI | Not supported | Adapter-specific; **not verified live here** | Not provided by the API seam | Not verified here | CLI catalog; stdout progress is not an API tool-return boundary. |
| OpenCode CLI | Not supported | Adapter-specific; **not verified live here** | Not provided by the API seam | Not verified here | CLI catalog; native behavior must be measured independently. |
| Remote harnesses, including TrueForge / Herdr | Not supported by the API seam | Remote adapter owns the binding | Remote-specific; not inferred from a name | Remote-specific; not verified here | [Remote owner](../../src/swarm/core/remote_harness.py), [OpenRig alignment](../architecture/openrig-alignment.md). |

## Native provider browsing and assigned chats

Provider inventory, session reading, model selection and prompt dispatch
are independent operations. Controls are capability-specific; selecting a
model does not change the conversation's bound recipient.

| Route | Current workflow | Evidence boundary |
| --- | --- | --- |
| Owned direct API | Conversation role-stage transforms and optional local idle completion wake with exact native tool result/exit code. | Actual isolated workflow: internal reference omitted from source export. The configured route and ownership conditions are part of the contract. |
| Multi-bot remote provider | Select an available native bot within its catalogue. Remember explicit valid choices per signed-in owner and remote; first available bot is used for an unbound chat if no current saved choice exists. A bound recipient stays bound. | Source and direct API/browser tests: [preference API](../../tests/views/test_remote_bot_preference_api.py), [browser cache and reconciliation](../../webui/frontend/src/lib/__tests__/nativeBotPreference.test.ts). This is not evidence that every remote provider supports multiple bots or send. |
| Herdr managed terminal | Operator selects machine, workspace, tab and exact terminal; inspect its native output. | Native WebUI read-only contract; the adapter revalidates identity before returning output. The managed-terminal surface does not dispatch prompts. [Adapter tests](../../tests/core/test_herdr_native_tree.py), [guide](../HERDR.md#native-terminal-workspace). |
| Orca inventory / assigned local chat | Browse native inventory; an explicitly assigned local chat has separate open/send operations with durable send identity and receipt. | Source/adapter boundary: [assigned chat tests](../../tests/core/test_orca_assigned_chat.py). Native assignment, access and actual provider responsiveness are separate prerequisites. |
| Native CLI handoff | Preview a guarded provider switch using direct context or an available summary strategy; preserve source attribution. | [Core tests](../../tests/core/test_cli_session_hop.py), [API tests](../../tests/views/test_cli_session_hop_api.py). Refer to provider-specific acceptance evidence before treating a native workflow as verified. |

## Model capabilities (the three declared axes)

A **provider** capability and a **model** capability are different claims, and this
table only ever makes the second one. A provider brand is never a capability probe:
the line above says so, and #1833 exists because the backend had started guessing.

| Axis | Where a declaration comes from | Absent declaration means | Evidence label |
| --- | --- | --- | --- |
| `vision` | `model_capabilities[<upstream model id>].vision` on the connection record (`llm.<id>`) | **Unknown.** Not `false`, not `true`, and never derived from the vendor or from a substring of the model id. | Source only until an operator declares it; a declaration is a statement, not a probe. |
| `tools` | `…​.tools`, same record | Unknown. Separately, a seat with plugin/MCP tool grants on it is a **requirement** for `tools`; the agent-config model field warns at assignment time when the chosen model declares `false`. | Source only. The grant list is `mcp_tool_grants`; the warning is not a send-time block. |
| `citations` | `…​.citations`, same record | Unknown. | Source only. |
| `intelligence` / `speed` / `cost` | The connection's own axes, the backend model catalogue, or the CLI-implementation table | The backend may still **infer** a vector for routing, but `traits_declared` is then `false` and the catalog draws no percentage. | `traits_source` names the branch: `profile`, `catalog`, `cli_table` are declarations; `name_hint` and `default` are inference. |
| context window | The connection's own `context_length` / `context_window` / `max_context` | Absent, so no badge. Read off the profile, never inferred from a name, so it survives an undeclared trait vector. | Source only. |

The three states a row can be in are kept apart on purpose, because collapsing any
two of them is the bug:

- `{ "vision": false }` — the operator said **no**. The row says "No vision".
- `{ "vision": true }` — the operator said **yes**. The row says "Vision".
- nothing declared — **unknown**. The row says "Capabilities unknown".

A model with no declared capability is badged **"Capabilities unknown"**, which is
also the REQ's literal wording. It is never badged as a model that cannot do the
thing, and never as one that can. See
[`AgentModelCatalog`](../../webui/frontend/src/components/AgentModelCatalog.tsx)
and [`modelCatalogue.ts`](../../webui/frontend/src/lib/modelCatalogue.ts) for the
rendering owners, and
[`llm_connection_policy.py`](../../src/swarm/core/llm_connection_policy.py) for the
record shape and its two refusals (an unknown axis and a non-boolean are dropped,
not coerced).

### Where a capability badge may appear

| Surface | Capability / trait badge | Provider brand mark | Why |
| --- | --- | --- | --- |
| Agent-config model catalog rows | **Yes** | Yes, on the vendor group heading (`data-catalog-vendor-mark`) | The catalog is where an operator chooses, so the declared facts belong there. #1827/#1833. |
| Agent avatar, rail rows, composer provider chip | **No** | No on avatars and rail rows; the composer's provider control is the one legitimate brand surface | #1813: provider brand is chrome and must not become an agent identity. #1812: the composer selects a provider, not a model, so a model capability badge there would be a claim about the wrong thing. |

## Maintaining this table

Update a row with the behavior, proof type, tested revision/date, actual receipt
and its limits. Keep provider configuration and deployment values outside the
repository. Separate a transport's support, a model's declared support, an
adapter regression and a live configured-provider result. A missing result
stays unverified rather than becoming a green check.

The streaming handover waits for an already-started parallel function-tool
batch to finish. It does not tear down a sibling tool at the first return.
Text-only generations finish normally, including SDK validation. The shared
runner currently returns the final text chunk; consuming upstream semantic
events does not itself prove incremental text rendering in the WebUI.

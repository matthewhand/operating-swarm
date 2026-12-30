# Provider Plugin Contract Audit & Unification (#2768)

Status: **Phase 1 implemented** (additive contract + adapters + frontend types + conformance tests).  
Baseline: `origin/main` (`dd230fc25`).

## 1. Inventory of Existing Provider Layers

| Family | Primary Files | Current Abstractions | Gaps vs. Unified Contract |
| --- | --- | --- | --- |
| **API / Vendors** (incl. LiteLLM) | `src/swarm/core/provider_vendors.py` (514 LOC), `src/swarm/core/llm_provider.py` (291 LOC), `src/swarm/core/company_model_policy.py` (315 LOC), `src/swarm/core/provider_rate_limit.py` (611 LOC) | `VendorSpec` dataclass + module-level helper functions (`normalize_chat_provider`, `openai_compat_client_kwargs`). `ProviderRateLimiter` + `gate_provider_send` handles RPM/TPM only. | No `ProviderPlugin` object or health/auth check method; no live quota/spend probe (`get_provider_usage()`); rate-limit hook does not carry quota/session hard stops (#2769). |
| **CLI Drivers** | `src/swarm/core/cli_driver.py` (639 LOC), `src/swarm/core/cli_registry.py` (167 LOC), `src/swarm/core/cli_adapter.py` (1,399 LOC), `src/swarm/core/cli_catalog.py` (1,442 LOC), `src/swarm/core/cli_models.py` (679 LOC) | `BaseCliAgent` ABC (11 built-in drivers) registered in `CliRegistry`; wrapped by `CliAdapter` / `CliAdapterRegistry`. `cli_models.py` exposes `ListModelsResult`. | `cli_catalog.py` mixes metadata, readiness, and seat capabilities (`seat_capabilities_payload`). Hardcoded model defaults can go stale (#2767). No usage probe or normalized usage event emission. |
| **ACP Adapters** | `src/swarm/core/acp_adapter.py` (856 LOC), `src/swarm/core/acp_capability.py` (284 LOC), `src/swarm/core/acp_protocol.py` (472 LOC) | `AcpAdapter` runs beside `CliAdapter`; `AcpCapabilities` caches the ACP `initialize` handshake. | Separate from `CliAdapter` instead of sharing the contract. No handler yet for ACP `usage_update` notifications (normalized schema now defined in `NormalizedUsageEvent.from_acp_usage_update`). |
| **Remote Harnesses** | `src/swarm/remotes/base.py` (154 LOC), `src/swarm/remotes/registry.py` (66 LOC), `src/swarm/core/remotes.py` (2,989 LOC), `src/swarm/core/remote_impls/_wiring.py` (753 LOC), `src/swarm/core/remote_models.py` (85 LOC) | `RemoteAdapter` base class + `RemoteCapabilities` (`sessions`, `tasks`, `routines`, `agents`, `operate`). | `RemoteCapabilities` is not projected onto unified workspace tab flags (so task-only remotes like Paperclip still show `Chat` in #2763). Model listing (`remote_models.py`) is disconnected from CLI/API model pickers (#2764). |
| **Usage / Telemetry** | `src/swarm/core/context_usage.py` (254 LOC), `src/swarm/core/chat_cache_usage.py` (58 LOC), `src/swarm/core/provider_rate_limit.py` (611 LOC) | Separate token estimators, `CacheObservation`, and rate-limit `_UsageEvent`. | No single normalized per-turn/per-session usage payload or local ledger fallback (#2769). |

## 2. Unified Provider Plugin Contract

Implemented in:
- Backend: `src/swarm/core/provider_contract.py`
- Frontend: `webui/frontend/src/types/providerContract.ts`
- Tests: `tests/test_provider_contract.py`

### Core Surface
- **Identity & metadata:** `provider_id`, `kind` (`"api" | "cli" | "acp" | "remote"`), `display_name`, `auth_status() -> ProviderAuthStatus`, `health_check() -> ProviderHealth`.
- **Capabilities:** `ProviderCapabilities` (`chat`, `inbox`, `team`, `background_work`, `detach_tool`, `streaming`, `model_selection`, `sessions`, `tasks`, `routines`, `usage_probe`). Task-only remotes (`tasks=True, sessions=False`) automatically declare `chat=False, inbox=False`.
- **Model catalog:** `list_models() -> list[ProviderModelInfo]` (with `is_default`, `context_window`, `source`).
- **Quota & usage:**
  - `get_provider_usage() -> ProviderUsageSnapshot` (`source: "live_api" | "cli_probe" | "local_ledger" | "unsupported"`, `percent_used`, `spend_usd`, `tokens_used`, `reset_at`, `freshness_seconds`).
  - `NormalizedUsageEvent` (including `NormalizedUsageEvent.from_acp_usage_update()` for ACP `usage_update` notifications).
- **Single pre-flight execution hook:** `run_preflight_execution(request, hooks)` returning `PreflightDecision` (`allowed`, `code`, `reason`, `warning`, `retry_after_seconds`, `provider_usage`).

## 3. Phased Migration Plan

1. **Phase 1 (this PR — #2768):** Additive contract module, legacy adapter wrappers (`VendorProviderAdapter`, `CliProviderAdapter`, `RemoteProviderAdapter`), `build_provider_inventory()`, frontend types, and conformance tests. Zero behavior change on live `:8001`.
2. **Phase 2 (#2763):** Gate `Chat` / `Inbox` / `Team` workspace tabs using real seat/remote capabilities (including task-only remotes like Paperclip) + Clear chat for leftover local transcripts.
3. **Phase 3 (#2764):** Unify model selection behind `list_models()` semantics, remove `"Use default"`, consolidate `RemoteModelPicker`, and fix `api` vs `model` persistence slot.
4. **Phase 4 (#2767):** Replace stale CLI defaults with verified models and update `docs/DURABLE_CHAT_JOBS.md`.
5. **Phase 5 (#2769):** Implement live `get_provider_usage()` probes (starting with LiteLLM), local usage ledger fallback, ACP `usage_update` ingestion, and wire hard-stop / soft-warning checks into `run_preflight_execution()`.

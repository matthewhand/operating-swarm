# Idle auto-compaction (issue 2419)

**Source-staged; not deployed.** The existing before-send auto-compress rule remains
80%. Idle compaction has a separate preference policy (default >50% context).
The Settings → General page provides a global switch, per-provider Off/timing,
and an explicit allow-without-verified-cache override.

## Idle compaction path

```mermaid
flowchart LR
  A[Idle and context >50%] --> B{Provider and cost gates}
  B -->|Not verified| S[Skip; explain why]
  B -->|Eligible or explicit opt-in| C[Claim revision]
  C --> D[Bounded summary call]
  D --> E{Conversation unchanged?}
  E -->|No| S
  E -->|Yes| F[Persist summary + measured token counters]
```

## Why conservative

An idle timer does not prove a provider cache entry exists. Conversation
caching and summary generation can use different prompts, models, accounts or
upstream providers, including behind LiteLLM. Provider caches **do not cross
provider boundaries**; same provider also does not imply a hit.

Presets:
- OpenAI eligible current models: 25 minutes before a documented 30-minute
  minimum. Older/unknown model cache lifetimes fail closed.
- Anthropic standard: Off, 3 minutes if deliberately enabled.
- Anthropic optional 1-hour retention: Off, 50 minutes if deliberately enabled.
- Google/unknown: Off until there is reliable cache lifetime evidence.

Even the OpenAI candidate is **skipped** unless a compatible upstream/model,
cache scope, identical prompt-prefix fingerprint and a real recent cache-use
timestamp were captured. The current send path stamps last activity and model
identity but **does not invent provider/cache telemetry**, so default runtime
cache-driven compaction will conservatively skip. Users can explicitly enable
the matching provider route and the allow-without-cache option where appropriate.
Only actual provider usage metadata can confirm a cache hit or cost savings.

## Operation and rollout

The bounded server sweep is called by the existing scheduler only when
`SWARM_IDLE_COMPACTION_ENABLED=1` is explicitly set on a deployment.
This is **not enabled** in the source change or any live service.

- Uses original `ChatMessage` rows and writes a nested `ConversationSummary`;
  the raw transcript is not deleted.
- Never starts a remote/CLI compaction or fabricates chat messages.
- One attempted summarisation per sweep; one in-process worker; compare-and-set
  claim tied to a conversation revision, with a second transactional check.
- Hard ceiling 65,536 estimated input tokens, 3 attempted summaries per owner
  per rolling 24 hours, zero SDK retries and a 40-second request timeout.
  The daily cap is best effort across concurrent workers; the revision claim
  is the strict cross-worker duplicate-prevention mechanism.
- Skips active durable jobs, pending approvals, unknown context windows,
  unsatisfied thresholds, expired/unverified caches and missing routing data.
- Records no conversation content in failure logs. Successful compaction
  persists only response-reported token counters (input, output, cached input,
  cache creation) with `original_conversation_cache_reused: unverified`.
  Missing counters remain unknown; no extrapolation from token estimates.
- Before general activation, add provider-verified prompt/cache telemetry,
  cancellation/budget instrumentation, worker-level integration tests, and a
  bounded cost comparison. Cross-provider compaction may save future context
  tokens even though it cannot reuse the original provider's cache.

## Validation boundaries

Synthetic pure policy tests and frontend checks run without API credentials,
hosted Actions or inference. End-to-end Django worker tests must be run in a
working isolated environment before deployment; do not infer safety from
policy-only tests. Retest multi-worker claims, reconnects, activity racing with
the summariser and partial-summary failures.

See `src/swarm/core/context_idle_compaction.py`,
`src/swarm/core/idle_compaction_runner.py` and issue #2419.


## Isolated verification evidence (2026-10-16)

No live inference, hosted CI, deployment or production DB access.

- **11 Django SQLite tests passed** including permissioned preference round-trip,
  per-user isolation, persistence without raw deletion, post-call activity
  changes, failure idempotency, input budget and rolling daily attempt cap.
  Plus **one concurrent two-worker TransactionTestCase passed**, proving one
  revision claim and one summary in the isolated SQLite harness. This is not
  proof of Postgres multi-process behaviour.
- **19 pure Python tests passed**, including simulated OpenAI-style,
  Anthropic and Gemini cache-token response fields and a mocked OpenAI SDK
  compaction call. No provider API requests were made; counters were synthetic.
- **Settings component tests** covered four viewport classes, saving provider
  overrides and keyboard-focusable 44px label semantics. **Real headless
  Chromium geometry** on the isolated React component at 320, 390, 768 and
  1280 pixels found no horizontal overflow, a 44px minimum target and no
  page errors. These were synthetic Settings controls, not a full authenticated
  app session.
- Existing Django test startup on this host is blocked by the installed
  Daphne/Twisted/pyOpenSSL and `agents.lifecycle.AgentHooksBase` dependency
  mismatch; a test-only settings module under `/tmp` omitted Daphne and used
  dummy URL configuration and an in-memory SQLite DB. No dependencies changed.
- Full frontend typecheck still finds 13 pre-existing missing
  `@testing-library/user-event` imports in unrelated test files. Targeted
  frontend lint and tests verify the changed feature code.

**Before activation:** Wire trustworthy upstream identities, effective prefix
signatures, and provider cache timestamps from actual routed chat requests.
A same-model cache is not necessarily reusable for a different summariser
prompt. Without that telemetry the policy fails closed; an operator may
explicitly opt in to uncached idle summarisation. Live pricing and real
cache-hit comparison require separate paid-provider authorisation.

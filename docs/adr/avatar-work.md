# Decision 5 · Avatar Inbox and Tasks

## Decision

The avatar stays selected while the operator inspects work. Only the navbar history button picks an ordinary session. The right dock never offers Sessions. A session-only provider has no Tasks tab. A task record needs execution evidence. Generic activity, status text, queue entries and session rows cannot create a task.

For API seats, Tasks requires the exact parent conversation and agent. An authorized native team uses its team thread. Project canonical jobs, assigned consultation legs, tool calls with paired outputs, scoped background tools, subagent lifecycle events, delegated actions, team batches and external receipts. Keep independent child executions separate. Reconcile repeated observations by source and execution ID, retaining recorded states and results beyond the loaded page. A detached tool receipt is an acknowledgement. If its process-local manager cannot report a current state, the result remains unknown. Do not infer ownership for legacy or unscoped records.

Inbox is attention only. Include outstanding responses from the mounted chat and owner-bound pending requests and blocked work across conversations. Reuse the original approval and answer controls. Opening work, history or Inbox cannot dispatch work. Session changes invalidate the work view. Native status refresh uses read requests only. Provider boards refresh on request.

Task-capable remotes use their declared task operations. With no session support the seat opens in Tasks and does not mount a composer or drain old chat queues. Paperclip’s company list belongs to the installation administrator. Other signed-in users can read issues bound to their verified submissions. Old receipts remain visible as history and never authorize a provider operation. An accepted submission is a receipt. Only a task read with an explicit result may display a result. The issue status and the run state may differ.

New tasks require review and explicit submission. An authenticated request ID identifies a single immutable intent. The existing conversation store records a pending receipt before the provider call, scoped to the owner and board. Ambiguous outcomes require reconciliation. Repeating the same request cannot dispatch a second time. Cancellation checks the reviewed issue and exact active run again before submission. A cancellation request does not prove a run stopped.

## Verification

Exercise the built chat entry point using the synthetic task-remote-workspace fixtures at desktop and touch widths. Verify the navbar is the only session picker, simultaneous runs remain distinct, a second parent is excluded, the selected avatar remains stable, a submitted task is separate from chat, failed sources show an error, and a session-only seat cannot open work views. Exercise the avatar_work, provider_contract, chat_jobs_api, chief_assignments, delegation_registry and paperclip_remote tests with isolated storage and mocked adapters.

Before release, compare owner-authorized read-only work counts, identifiers and states with their corresponding sources on the intended installation. Verify stale response handling on avatar changes and inspect receipt history separately from live results. Keep submission and cancellation checks on fixtures unless separately authorized.

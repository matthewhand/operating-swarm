# Reversible agent archive and a small review fleet

Status: authorized feature and acceptance contract; implementation is pending.

| Surface | Required behavior |
|---|---|
| Rail right-click menu | Put **Archive** immediately above **Delete** for supported seats. |
| Agent pane | Provide a clearly labeled, prominent Archive action with a short explanation that settings and history remain recoverable. |
| Settings | Provide a discoverable **Archived agents** listing with search, counts, kind/provider identification, and Restore. |
| Active lists | Archived seats disappear from normal navigation and new-seat selection. Their identifiers remain stable. |
| Restore | Restore the same seat, settings, conversations, native session bindings and organizational placement. |
| Retention | Keep archives indefinitely by default. Purge requires an explicitly selected policy or destructive action. |
| Automation | The same application operation powers WebUI, REST and CLI; document actual commands and measured output. |

## Meaning and ownership

Archive is a reversible lifecycle operation. Hide is a presentation preference;
Delete is a destructive operation. These must not become aliases. A conversation
row archives its conversation using `ChatRepository`; it must not unexpectedly
archive the entire agent that owns that conversation.

Inspect `src/swarm/core/agent_lifecycle.py` first. It already implements archive,
restore and archived listing for custom and remote rows. Its existing retention
default is thirty days and it is exposed through role-restricted tools. The UI
feature needs authorized operator operations and support for the four existing
seat kinds; copying the tool behind an unrestricted route is not sufficient.

Establish whether each target is user-owned or shared before mutating lifecycle
state. Use the canonical owner for that target. Do not create an independent
frontend archived-ID list, duplicate archive flags, or apply one operator's
presentation choice to another operator's shared seat. Store typed kind and
stable identity; do not slugify arbitrary session or remote identifiers.

The default thirty-day purge eligibility conflicts with the operator's explicit
retention request. Replace that default with indefinite retention and explain
which old tests asserted the superseded default. Preserve tests for an explicitly
configured retention policy, dry-run behavior, authorization and restoration.
Check the existing `purge_archived_agents` command and any scheduler callers.

## Running work and references

Archiving does not terminate a running job or native session. Preserve its history
and result ownership. Keep a visible link to running work when it belongs to an
archived seat. A new dispatch to an archived target must return an actionable
unavailable/restore result; never silently substitute another target.

Keep roster membership, role assignments, ordering and favorites recoverable.
An archived roster member must be shown as unavailable by the existing dispatch
policy rather than erased. Restoring must not create a duplicate seat or replay a
job. Protect essential built-in seats only where a concrete invariant requires it,
and explain that constraint in the UI instead of presenting an enabled no-op.

## Interaction and accessibility

Use the existing rail capability matrix and menu operations in
`webui/frontend/src/lib/railContextMenu.ts` and
`webui/frontend/src/features/sidebar/useRailRowOps.ts`. Reuse the settings kernel
and the agent pane's established actions. Forward keyboard and composition
handlers when wrapping controls. Provide Undo after a successful archive and a
clear error when persistence fails; do not hide the row on a failed write.

The archived listing must remain available without an enablement toggle. It must
fit phone, tablet and desktop widths, support keyboard operation, restore focus,
and avoid offscreen dialogs. An Archived badge must not look like an error or a
role-colored rail row. Use existing design tokens.

## Slim review fleet

The operator has authorized reducing both review deployments to one useful
representative of each configured API provider, CLI implementation and remote
implementation, plus one of each other implemented seat kind. Organize them in
clear API, CLI, Remote and Teams sections. This affects configured examples, not
the available provider catalog or capability definitions.

Prefer healthy, configured representatives with useful existing history. Defer
role-based demonstration seats until role work resumes. Archive surplus entries
and preserve all histories rather than deleting them. Do not stop unrelated
operator processes or remove the only verified dogfood entry point. Inspect
whether configured providers and database state differ between deployments;
matching software does not authorize copying secrets or replacing one database
with the other.

Before applying cleanup, capture a recoverable snapshot and an exact keep/archive
manifest in ignored operator artifacts. Capture the resulting sections and their
restoration path for review. Do not claim an unconfigured integration is working
merely because its representative row exists.

## Acceptance

Prove archive and restore after a page reload and process restart. Assert the
original identity, configuration and canonical history are unchanged; repeat
archive/restore to check idempotency. Cover unauthorized targets, invalid typed
IDs, running work, roster references, cancellation and component unmount. Show
the real UI route, not a component harness, on narrow and wide screens.

Record actual CLI stdout, stderr and exit status for the same operation. Existing
`agents` CLI naming has compatibility constraints; inspect command ownership
before choosing a new resource name. Proposed command syntax is not proof.

Run all repository verification gates on the exact integrated candidate before
commit and merge, including the measured UI gate after the production build.

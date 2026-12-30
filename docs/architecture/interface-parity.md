# WebUI, CLI, and REST interface parity

| Contract | Required behavior | Evidence for completion |
| --- | --- | --- |
| Product operations | Every supported operator workflow is available through the WebUI and a non-interactive OS CLI command. | A workflow inventory links each surface to the same application operation and its recorded outcome. |
| Vocabulary | CLI resource names, identifiers, fields, and actions follow the REST API. | A resource-to-command table and compatibility checks cover the actual registered routes and commands. |
| Shared behavior | Interfaces use the same validation, authorization, configuration resolution, execution, and canonical storage. | An operation performed through one interface is observable through the others under the same identity and permissions. |
| Automation | Commands support explicit input, structured output, bounded waits, and meaningful exit status without a terminal. | Recorded subprocess runs use closed stdin and no TTY; a script consumes the actual output successfully. |
| Honest evidence | Documentation contains verbatim command output, failure output, exit status, and precise limitations. | A pinned implementation revision and workflow receipts support every parity claim. |

This is the operator-approved acceptance contract. The commands below are
proposed interface names, not a claim that they are already registered. The
internal reference omitted from source export records measured
gaps. The durable chat-job seam for CLI seats, including the `os-cli chat-jobs`
binding and the credential limit that kept it unreachable from a terminal, is
recorded in internal reference omitted from source export. The internal reference omitted from source export cover scoped roster history and interrupted API jobs. Wider parity remains open. That credential limit has since been closed for the terminal: the same
client can act as a signed-in user from a private session file, so
`chat-jobs`/`preferences`/`routines`/thread readback are reachable with one
credential selected by `SWARM_SESSION_FILE` — measured in
internal reference omitted from source export, which also carries the one family
that had kept its own token-only request builder (the provider connections) and the
measured fix that put it back on the shared credential owner. Still **not** evidence of
full parity. The internal reference omitted from source export lists what
was missing per resource. Dated evidence published since, per resource:
internal reference omitted from source export and
the connection **write** verbs (`create` / `update` / `delete`) against a real
disposable server, with the remaining gaps named in that report. Full parity
remains pending until the workflow inventory is complete and its evidence is
published.


## 1. One application, several interfaces

The WebUI, REST handlers, non-interactive CLI, and interactive TUI expose shared
application operations. Domain rules belong to their existing application/core
owners. The CLI calls the configured OS server for server-owned operations,
using the same ownership and authorization checks as browser requests.

Reuse the existing HTTP client in `src/swarm/tui/client.py` where appropriate
and extend its transport boundary rather than implementing a second execution
engine in `swarm_cli.py`. Reuse the existing OpenAPI schema at `/api/schema/`
for request/response contracts. Audit schema coverage before treating generated
clients as complete. CLI help, browser forms, and API documentation should derive
enums and field definitions from those contracts where practical.

Local installation, executable discovery, and offline configuration commands
retain an explicit local scope. A local file edit must identify its target;
it cannot silently stand in for a server preference update. Conversation
operations use canonical database-backed application services. A read of a
derived chat cache alone does not prove the same history the WebUI displays.

A capability cell is read against the three states — declared, configured, live-measured — and each kind's declared axes with their reasons are tabulated in the
[harness capability matrix](harness-capability-matrix.md), which is a companion to
[the provider/harness evidence document](../reference/provider-capabilities.md) and not a second contract. A capability
listed at a lower state never supports a claim at a higher one.

The [seat and harness contract](seats-harnesses-personas.md) still applies:
supported operations depend on declared harness capabilities. Interfaces report
the same unavailable reason and preserve the distinction between seat,
conversation, run/job, and harness-native session identities.

## 2. Resource and argument naming

The following REST collections already appear in `src/swarm/urls.py`. This
table proposes their CLI spelling; individual actions must be checked against
the actual endpoint methods before implementation.

| REST resource | Proposed CLI examples | Meaning |
| --- | --- | --- |
| `/v1/team-rosters/` | `os-cli team-rosters list`, `os-cli team-rosters show ID` | Stored membership and roster configuration. |
| `/v1/cli-sessions` | `os-cli cli-sessions list`, `os-cli cli-sessions select` | Harness-native session discovery and binding. |
| `/v1/llm-profiles` | `os-cli llm-profiles list`, `os-cli llm-profiles update ID` | Configured provider/model profiles. |
| `/v1/roles` | `os-cli roles list`, `os-cli roles show ID` | Existing role definitions. Assignment operations follow their existing owner. |
| `/v1/remotes` | `os-cli remotes list`, `os-cli remotes test` | Remote harness configuration and checks. |
| `/v1/chat/jobs/` | `os-cli chat-jobs create`, `os-cli chat-jobs show ID`, `os-cli chat-jobs cancel ID` | Durable chat request receipts and outcomes. |
| `/v1/preferences` | `os-cli preferences show`, `os-cli preferences update` | Server-owned operator preferences. |

Use resource followed by action: `list`, `show`, `create`, `update`, or `delete`
for ordinary resource operations, and the endpoint's explicit action for
`select`, `hop`, `cancel`, and `test`. A nested resource may join its path
segments with a hyphen; `chat-jobs` preserves the existing `chat` TUI command.
Endpoint paths continue to be URLs; flags describe their inputs.

A body/query field such as `agent_id` becomes `--agent-id`; its JSON spelling
stays `agent_id`. Path identifiers are positional. Use the same IDs, enums,
defaults, precedence, and validation as the API. Complex requests accept a
JSON file or stdin through `--file`; avoid encoding arbitrary nested structures
as dozens of shell flags. Request replay uses the existing API's request or
idempotency identifier and conflict semantics.

Keep existing scripts working through documented aliases or a staged migration.
In particular, `session` currently inspects OS-side records, while
`cli-sessions` names harness-native session operations. `/v1/teams/` currently
means model-profile aliases; it must not be relabeled as a team roster. Existing
`config --json` consumes input JSON. Preserve that legacy behavior during
migration and give new resource commands consistent output flags; do not
silently change the meaning of an existing flag.

## 3. Automation is part of the product contract

New operation commands accept `--no-input` and run with closed stdin, without a
TTY. Required values must be supplied explicitly or resolved by documented
configuration. Missing credentials, ambiguous targets, and approval requirements
produce actionable structured errors. Authorization comes from the same server
policy as the WebUI; unattended execution never grants additional authority.

`--json` emits one documented JSON result on stdout. Streamed operations use
`--json-lines` with independently parseable, typed records and correlation IDs.
Diagnostics go to stderr. Output in machine mode contains no terminal escape
codes, progress spinners, prompts, or incidental log lines. Input/output files
and environment configuration keep credentials out of command history and
recorded transcripts.

Define and document stable exit classes for invocation errors, server rejection,
transport failures, and unsuccessful execution. Successful submission returns a
receipt and reports acceptance. `--wait` returns success only on successful
terminal completion; failed, cancelled, or interrupted outcomes are nonzero.
`--follow` emits actual progress and a terminal record. Bounded waits preserve
the job identifier so automation can reconnect rather than submit duplicate work.

Distinguish wait/stream detachment from requesting cancellation. A signal or
client disconnect cannot silently cancel a server-owned job. Explicit
`cancel` reports the cancellation request separately from confirmed termination.
Approval, cancellation, interruption, and reconnect follow the shared lifecycle
owner rather than a CLI-only running-state registry.

Human output and the TUI make those same states readable. Persona labels,
handoffs, delegated workers, result ownership, and failures remain available
as text and structured fields. Visual preferences have inspect/configure
operations where applicable; the WebUI and TUI render them for their medium.

## 4. Evidence documentation must contain actual transcripts

Maintain a dated Markdown report under `docs/proofs/`, linked from this document.
Begin with a coverage table: workflow, WebUI entry point, registered REST
operation, actual CLI command, evidence link, and verdict. Use **demonstrated**,
**partial**, **unavailable**, or **not verified** with a concrete reason.
Only a complete reviewed inventory can support a claim of full feature parity.

Current dated reports linked from here:

- internal reference omitted from source export —
  submit a delegation to a Paperclip worker, read its correlated terminal state,
  cancel external execution, and where a worker's recorded answer actually lives.

For each demonstrated workflow record:

1. Exact CLI and server revisions, fixture/setup identity, actor permissions,
   and whether either checkout had uncommitted changes.
2. Exact command and supplied safe input, followed by separate fenced blocks
   containing unedited stdout and stderr, and the actual exit status. Empty
   streams are stated explicitly outside the blocks.
3. The resource/run/conversation identifiers returned by the application and
   a WebUI route showing that same persisted result. Record what was inspected
   there; an HTTP health response is insufficient.
4. A real automation consumer that parses the output and makes a decision from
   its fields. Run it without a TTY and with closed stdin. Include its actual
   output and exit status, including an unsuccessful operation.
5. Relevant negative and lifecycle cases: invalid input, authorization failure,
   unsupported capability, ambiguous/native-session binding, cancellation,
   reconnect, and duplicate submission. Choose the cases belonging to that
   workflow; document outstanding cases.

Retain raw capture files and hashes with the evidence artifact. Do not present
invented sample output as a transcript, truncate a stream without marking it,
or treat a help screen, empty list, mock reply, or successful submission as proof
of completed execution. Synthetic fixtures prove the properties they exercise;
they do not prove a live harness completed work.

Tracked evidence uses topology-free fixtures and configuration variable names,
as required by `AGENTS.md`. Capture deployment-specific values in ignored
operator artifacts. If an output contains a secret or deployment value, rerun
with safe fixtures before publishing a verbatim block; an edited excerpt must
be labeled edited and cannot be called verbatim.

## 5. Delivery sequence and completion bar

Inventory current WebUI operations first: seat configuration, provider/model
selection, role assignments, owned history, native session selection, roster
membership and dispatch, run/job observation, cancellation, approval, attachments,
delegation, routines, and preferences. Verify each against existing code before
creating work. Preserve harness capability limitations in the matrix.

Implement missing canonical server operations before their thin CLI bindings.
Demonstrate three end-to-end workflows early: configure/select a seat and native
session; submit and reconnect to durable work; dispatch through a mixed roster
and inspect attributed results. Include failure behavior and actual automation
receipts. Then fill the remaining matrix in bounded changes.

Every new operator feature includes its REST contract, CLI operation, WebUI
workflow, and parity evidence before being called complete. A temporary exception
names the missing surface, the reason, and the responsible implementation
decision; it remains visibly incomplete. Follow the verification cadence in
`AGENTS.md`: focused checks for each bounded change, full suites at integration
checkpoints and sooner for changes with broad impact. No CLI parity claim
replaces the applicable checks, and focused success does not prove a full suite
passed.

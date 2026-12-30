# Configuration

This page has moved. The current reference is
[docs/reference/configuration.md](docs/reference/configuration.md).

The committed template is still
[`swarm_config.example.json`](swarm_config.example.json).
Do not add another copy of the reference here.

### Automatic durable memory for API chat

A regular signed-in API chat turn uses the account’s global memories and the
active seat’s workspace memories as model reference. The workspace key comes
from the authenticated account’s saved rail Section folder and uses the full
canonical path. Client request parameters, installation-wide seat folders and
old folder basenames cannot select the workspace. The
global scope is intentionally shared across eligible API seats for the same
account. Project memory is shared by seats in that account’s same workspace.

After the transcript saves a completed WebSocket API chat turn, the service records a
bounded text excerpt with its transcript receipt. It skips focused replies,
shared-preview turns, and turns flagged by the credential filter. The default
storage mode uses no extra model call. Generic transcript appends and REST
completion calls do not create automatic durable records. Permanently purging
a conversation removes its automatic memory in the same database transaction.

Set `SWARM_DURABLE_MEMORY_SUMMARY_PROFILE` to the name of an explicitly configured
OpenAI-compatible LLM profile to summarize new turns. The summarizer receives
only the bounded completed turn and gets one attempt. The row records
`disabled`, `pending`, `summarized`, or `failed` in `metadata.summary_status`.
A failure or interrupted summary preserves the excerpt. The service uses
neither an ambient model default nor provider fallback. The configured summary step runs inline after saving the response, with an
eight-second client timeout. It applies the pack scrubber before sending the
excerpt. Deployment owners must choose a profile approved for this data.

Agent editor conventions and their template-pack projections are stored by
authenticated account and agent. Existing host-level conventions remain in the
original file for local workflows. An operator must explicitly assign legacy
records before importing them into an account. Browser and session durable memory also uses immutable Django account IDs.
Legacy username-keyed durable rows remain in their existing storage and need
explicit verified ownership assignment before they can be used again. Old
project basenames also require a verified workspace mapping. The scope
resolver does not make either assignment automatically.

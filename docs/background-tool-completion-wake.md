# Direct API background tool completion

Background execution is explicit per tool. The generic shell remains foreground-only.
The initial native capability is `read_host_name` / `bg_read_host_name` for the
standard Chatbot/API seat under its **existing** terminal-command permission.
It accepts no arguments, uses the fixed OS hostname binary, is limited to an
authenticated staff/superuser's exact owned direct conversation, enforces the
active command policy, and retains the actual exit code and bounded redacted
stdout/stderr. It never runs a model or arbitrary shell by itself.

The per-call UI detach action sends an exact SDK tool-call ID. It detaches that
one eligible foreground call only; concurrent siblings remain foreground.
There is no implicit "all" operation. The optional auxiliary timer decision
remains independently opt-in on developer-marked tools. A detached worker
crash is not executable queue state: unfinished native work is unverified,
not replayed. The original durable receipt is still queryable.

## Automatic idle model wake (off by default)

An installation can explicitly opt in **only** its standard Chatbot/API seat
and the same direct local OpenAI-compatible profile that produced the detached
tool call. Example (merge into settings, without credentials):

    {
      "background_tool_wake": {
        "enabled": true,
        "direct_local_endpoint": true,
        "agents": ["api_agent"],
        "profile": "my-local-model"
      }
    }

The operator must verify that the profile is a numeric loopback endpoint for
actual local inference, not an opaque gateway with external fallback. No
automatic inference without this policy and an actual matching model/profile
credential/endpoint fingerprint. The wake model transport disables ambient
proxies, redirects, retry and SDK tracing. An active configured filter,
assigned conversation role plan, unverified route, changed profile, quota refusal, or unavailable owned
conversation fails closed. There is no other model/provider substitution.

The worker reads the canonical recent user/assistant context and the owned
completion outbox. The exact bounded result and native exit code are injected as quoted untrusted data, without any tool schema when every receipt fits inline. Read-only job_output or job_status is exposed only for its corresponding truncated data, so full-inline wakes need just one model generation. A prior assistant statement is historical context, not assistant prefill; an exact stale echo or empty answer fails without acknowledging the receipt. No new user message is invented, and
completion/status events are separate from conversation context. A reply has
an explicit background-completion status event and durable job trigger.

Direct API websocket turns and ChatJobs arbitrate the same conversation.
Already-running inference is never interrupted by completion wake. Waiting
user input wins over an unstarted wake; a running wake finishes before a new
user turn. Completion notices enter an existing run at the safe model-call
boundary, after completed tool persistence. Unacknowledged receipts remain
visible after restart. A committed but unstarted wake can be recovered by the
existing scheduler; a running/uncertain wake is not replayed automatically.
No native side-effecting tool execution is replayed.

This initial wake lane supports only the standard direct `api_agent` and
`chatbot` seats; other API recipes, remote, CLI, ACP, rooms and transient
whole-turn nested background execution do not imply support. Whole-turn
workers still cannot promise a detached coroutine survives their loop exit.

## Recorded behavior

See internal reference omitted from source export: the native process completed with exit code 0, one real local model call read the exact bounded result without tool schemas, and the canonical completion reply persisted with one acknowledged receipt. This proof is independent of the whole-turn job capability and does not constitute deployment acceptance.

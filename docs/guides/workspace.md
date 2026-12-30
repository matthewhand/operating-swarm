# Work in the WebUI

[Install and sign in](../../README.md#get-started) · [Configuration](../reference/configuration.md) · [Desktop Pool](../reference/desktop-pool.md) · [Capability evidence](../reference/provider-capabilities.md)

Open `/chat` to work with connected bots and their conversations. Controls follow the selected bot, conversation and provider.

## Choose a bot and conversation

- **Bot rail:** open an Operating Swarm bot. Search finds bots across the workspace.
- **Bot picker:** where a remote provider publishes multiple native bots, the quick-select control lists bots from that provider's current catalogue. An unbound conversation starts with a remembered, still-valid choice or the first available bot. Explicit choices are synchronized with the signed-in account's preferences and cached in the browser. Returning to the provider keeps that choice; an already-bound conversation retains its original recipient.
- **Session picker:** select a conversation from the current bot/provider. API conversations are owned by Operating Swarm; native CLI session records come from the corresponding harness. Empty unused browser drafts are distinct from the stored session history.
- **Native session:** set the working folder when the provider requires one, then select the session and check its loaded history. A native session ID, its title and the Operating Swarm conversation ID are different identifiers.

The [Session Explorer](../SESSION_EXPLORER.md) is a separate observability surface, not the chat toolbar's session picker.

## Configure the current bot

Open the top-right **Preferences** control. The right pane displays the settings and additional surfaces appropriate to this seat.

- **Description:** for an editable API bot, this is the bot-specific text appended to its built-in system instructions. Other provider and system instructions also apply.
- **Working folder:** select or enter the CLI workspace used for native sessions, where the seat supports it.
- **Provider:** choose a connection where supported. A provider connection is not an upstream model ID.
- **Computer:** assign a supported desktop using [Desktop Pool](../reference/desktop-pool.md).
- **Activity:** inspect active and finished work and its receipts. **Routines** is the scheduled-work surface on capable bots. **Ideas** and **Goals** appear for eligible owned API conversations. Task-oriented remote harnesses expose their own supported operations.

Configure provider connections in global settings. The composer displays model selection for routes that expose it. Choose a model for the current message independently of the selected bot.

## Assign input and output role bots

Open an owned direct API conversation. Select the plus control in the identity pill (**Assign conversation role bot**), choose **Input** or **Output**, and select an eligible API bot. You can also drop an eligible rail bot onto the input or output lane. Select a role pill to reopen the assignment picker; move or remove assignments there. Changes apply to future turns. There are up to four stages in each direction.

An input role transforms the admitted plain-text message before the main bot; output roles transform the main bot's approved reply in order. Each stage uses its own configured model. The stage receives the text it is transforming, not the conversation's full private history. Configured safety gates still apply to each changed intermediate. Structured inputs and action payloads are preserved rather than silently rewritten. Stage receipts describe queued, running and terminal work, and the final answer records its producing bot and the main bot it answered for. Closing and reopening the view recovers the durable state.

See [role semantics](../AGENT_ROLES.md#conversation-input-and-output-role-bots) and the internal reference omitted from source export. These are conversation roles, separate from global Boolean gate and skeptic roles, team rosters and background work.

## Continue a native CLI conversation with another provider

The guarded handoff dialog is separate from changing the bot or picking a different session. Where the configured route supports the handoff, open Preferences and select the destination **CLI provider**. The preview offers the available strategies:

- **Carry context directly:** transfer the conversation turns that fit.
- **Summarize with the previous provider:** use an available verified source-summary route.
- **Use the configured Compaction model:** use the explicitly configured compaction route.

Review the preview, context budget and recency information before confirming. Summaries can consume inference quota; a preview is not evidence of cache reuse. Source messages retain their original producer; switch events are separate from conversational content. Verify a subsequent reply and its attribution before continuing work on the destination route. The [provider capability evidence](../reference/provider-capabilities.md) distinguishes route-specific verification.

## Run work and return to it

Eligible API and CLI seats offer explicit [whole-turn background jobs](../DURABLE_CHAT_JOBS.md). These jobs are owned by the server; return to Activity or the canonical conversation to review the result.

For the standard direct API seat, [background tool completion](../background-tool-completion-wake.md) is a separate operation. Eligible individual tools can continue while the assistant progresses, preserving result, status and exit code. Explicitly configured local idle wake can summarize a completed tool result in the conversation, with a durable completion receipt. A receipt is the record of what actually finished; inspect it before submitting the same work again.

## Native managed terminals and assigned chats

The Herdr workspace lets an authorized operator choose a machine, workspace, tab and exact terminal, and inspect its output. See [Herdr connectivity](../HERDR.md#native-terminal-workspace). Orca's assigned local chats have a separate native chat binding; inventory and conversation operations are different capabilities. See [provider capability evidence](../reference/provider-capabilities.md#native-provider-browsing-and-assigned-chats).

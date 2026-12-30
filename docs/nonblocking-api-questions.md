# Nonblocking API questions

Interactive API agents can attach the `prepare_operator_question` function tool. It formats an inline question and returns immediately. Return the tool result verbatim as the assistant's final chat text. This tool leaves ongoing turns, other sessions and job scheduling alone. It is distinct from the runtime's blocking `ask_user` tool.

| Argument | Type | Behavior |
| --- | --- | --- |
| `ask` | string | Required question text, up to 1,024 characters |
| `choices` | string[] | One to eight nonblank options, up to 120 characters each |
| `custom_label` | string | Optional custom-response label, default `Other` |
| `replaces_message` | string | Optional exact saved assistant message ID in this conversation |
| `replaces_version` | string | The original question version returned by the decision attention endpoint. Required alongside `replaces_message`. |

Example function arguments

```json
{"ask":"Which review should I prepare?","choices":["Quick scan","Detailed review"],"custom_label":"Describe another review"}
```

Pending questions carry their exact replacement reference in model context when the original turn is present. The server stores status on the saved assistant message. A question template's `id` is a display identifier and can repeat. A card answer includes the saved message ID and version in the ordinary chat send's `params.decision_answer`, and uses a stable `client_send_id`. The server commits the answer and settles the exact question in one transaction. Dismissal settles the saved question without sending a chat turn. A replacement settles only an exact pending reference within the same owned conversation.

The sidebar reports whether any of an authenticated operator's active sessions on a seat have a pending question. The conversation endpoint projects historical answers, dismissals and replacements for the selected owned session. Plain prose and invalid question fences do not cause rail attention.

Support's team setup collects a goal and one collaboration mode. The acknowledged answer opens the existing roster composer, which uses the same sequential flag as the team store. The goal is retained in chat and shown while reviewing the roster. Saving or later running a team uses the existing controls.

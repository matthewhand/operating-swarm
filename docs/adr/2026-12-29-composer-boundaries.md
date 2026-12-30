# Separate model selection from conversation routing

Accepted 29 December 2026 AEDT by Matt, project owner.

The mixed composer picker is retired. The composer may change only a model offered by the current seat. A session ID, bot, provider, saved pane, team, workspace or last-used routing handle is never a model. Keep routing IDs internal. When a provider does not support model selection, omit the control. Do not use a default label in the simple composer.

Provider binding belongs only in selected-agent Settings. The header owns agent identity and actual available session or workspace selection. Only compatible configured chat models can appear in the composer. Keep the qualified route separate from its visible model name. Use only an authorized catalogue for the selected instance. A saved Herdr pane can identify historical data but cannot authorize a send. Preserve history and refuse unavailable or ambiguous targets. For session-backed seats, show the selected session title or description ahead of a message preview. A preview belongs to that session alone.

Non-API seats get a single input row with attachment, draft, optional supported model, voice and send. A separately labeled team recipient remains available when addressing a team. Only API seats offer new background jobs, memory and plugins on the composer toolbar. Keep existing jobs and their server contracts intact. Show context occupancy separately from billing, mark estimates, and omit percentages when capacity is unknown.

Global settings use one centered index or detail page. Client preferences belong to the docked right panel. More opens a labeled menu without resizing the rail.

Regression checks must verify selection preserves the current seat and session, stale responses cannot change another session, unknown workspaces cannot send, and unsupported controls are absent. Tests should exercise the actual controls and their keyboard and touch paths.

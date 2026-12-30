# Reviewable development and progressive documentation

| Layer | Purpose | Required content |
| --- | --- | --- |
| Concept | Explain what the feature does for the operator. | Plain-language intent, vocabulary, and one concrete example. |
| High-level design | Show how the workflow fits the application. | User actions, ownership boundaries, configuration scope, and failure behavior. |
| Detailed design | Let another developer implement or maintain it. | Existing code owners, contracts, state transitions, compatibility, and material assumptions. |
| Operations | Let an operator run and recover it. | Configuration variable names, real commands, prerequisites, interruption/recovery, and actual outcomes. |
| Evidence | Let the operator review what is actually delivered. | Running review routes, recorded GIFs, verbatim CLI output, exit status, and measured limits. |

The operator prefers agents to handle development and present reviewable running
features or documentation. Routine implementation choices proceed under the
[agent decision policy](agent-decision-policy.md). Material assumptions remain
discoverable in internal reference omitted from source export.
Ask for input only when an unresolved decision materially changes the product or
exceeds the assigned authority; continue independent useful work.

## 1. Build explanations in order

Begin with the operator's intent and a working example. Explain the visible
workflow before code structure. Then identify the authoritative owners, inputs,
outputs, permissions, persistence, failure modes, and compatibility constraints.
Keep each layer linked to the next so a product reviewer can stop before the
implementation details and a maintainer can keep reading.

Use a diagram when it explains ownership or lifecycle more clearly than prose.
Link the actual source owner rather than inventing a parallel abstraction for
the document. Distinguish proposed behavior, implemented behavior awaiting
verification, and demonstrated behavior throughout the explanation.

## 2. Provide a running review route

The delivery report gives the actual instance URL and route for each feature,
what actions to try, what changed, and which outcome was observed. Confirm that
the deployed server/frontend revisions correspond to the implementation being
reviewed. A reachable instance alone does not prove the feature.

Deployment-specific URLs stay in ignored operator reports; tracked docs use
relative application routes and configurable variable names. Review routes must
point to the real persisted object where applicable. A synthetic demonstration
is labeled synthetic and kept separate from existing operator history.

## 3. Record GIFs from the implementation

Capture actual browser interaction for meaningful dynamic UI changes. Show the
entry point, action, resulting state, and one important failure or recovery path
when relevant. Prefer short recordings with a static caption and a still-image
fallback. Include a representative narrow viewport for responsive changes and
state what was inspected at the other supported sizes.

Recordings must come from the implementation under review. Animated mockups can
illustrate a proposal only when labeled as such. A seeded persona conversation
can demonstrate rendering and persistence, but it cannot prove live handoff or
tool execution. Captions state the revision, setup, actual actions, and limits.

Use the existing screenshot/capture tools and artifact locations when possible.
Keep recordings compact; place large originals in review artifacts and link
them from the report. Preserve readable labels, accessibility, and reduced-motion
behavior in the implementation; a GIF does not substitute for those checks.

## 4. Technical and operational examples are measured

Technical docs show exact commands and safe input in code blocks. Output blocks
contain actual captured stdout/stderr with the real exit status and environment
conditions needed to reproduce the result. Follow the
[CLI parity evidence contract](interface-parity.md#4-evidence-documentation-must-contain-actual-transcripts)
for unattended operation and cross-interface proof.

Separate explanatory examples from execution transcripts. Sample commands are
marked proposed until run. An empty list proves that query's behavior; a job
receipt proves acceptance; a synthetic fixture proves the exercised storage or
rendering property. None independently proves full execution or feature parity.

Tracked transcripts use topology-free fixtures and variable names. Actual
deployment output containing local configuration remains in ignored artifacts.
Avoid editing output and calling it verbatim: rerun safely for publication or
label the excerpt as edited.

## 5. Delivery report

Each completed feature report contains the behavior, private PR/landing revision,
running review route, recording/documentation links, material assumptions, actual
verification, and remaining limits. Link evidence near the associated claim.
State failed or unexecuted gates explicitly. The report should let the operator
review the result without reading an agent's execution transcript.

For outstanding design decisions, present a proposed default, its rationale,
consequences, and reversal path. Implement the reversible portions within the
authorized scope. The operator can then accept the result or change the recorded
assumption using a concrete artifact.

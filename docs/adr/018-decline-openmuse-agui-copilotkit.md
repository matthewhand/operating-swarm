# ADR-018: Do not adopt OpenMuse, AG-UI, or CopilotKit

- **Status:** Accepted (2026-09-30) — re-verified against `main` on the day of writing; **quantitative claims corrected 2026-10-01, then re-checked the same day** (the decisions stand throughout; see Consequences)
- **Issues:** [#1484](https://github.com/matthewhand/open-swarm/issues/1484) (OpenMuse), [#1485](https://github.com/matthewhand/open-swarm/issues/1485) (AG-UI), [#1486](https://github.com/matthewhand/open-swarm/issues/1486) (CopilotKit)
- **Related:** [ADR-011 remote harness](./011-remote-harness.md), [ADR-001 primary UI](../ADR-001-primary-ui.md), [ADR-004 virtualized chat history](./004-virtualized-chat-history.md)
- **Supersedes:** none

**Context:** three evaluations reached three declines, and the record of those
declines lived only in the issue comments where they were argued. A decision
recorded only where it was made is a decision that gets re-litigated, because the
argument is invisible to anyone who was not in the thread. All three were
re-verified against current `main` before being treated as settled. Each held.

## Decision

1. **OpenMuse is an integration target, not a candidate.** It is a remote seat
   operating system this codebase already speaks to over REST plus polling. Keep
   the integration; do not adopt anything.

2. **Do not adopt AG-UI.** Our wire protocol is HTML — the consumer writes markup
   into the DOM. AG-UI is a structured event protocol with its own message types,
   so adopting it means replacing something that works rather than extending it.

3. **Do not adopt CopilotKit as a framework.** The protocol layer is not
   objectionable; the framework shell is, for a UI that already has its own
   router, query client and stores.

## Consequences

- **AG-UI's measured overage has grown — but the arithmetic in the first
  draft of this record was wrong, and the number has been corrected.** The
  original note computed `304,174 (our main chunk) + 489,389
  (@ag-ui/client@1.0.0, minified) = 793,563`, i.e. 193,563 bytes over the
  600,000-byte ceiling. Re-measured on `main` at `5a37ba424` via
  `npm run build` (`bundle-budget: PASS`):

  ```
  main chunk index-HH7tpWQA.js 339114 / 600000 minified
  initial JS  235877 / 560000 gzip
  initial CSS  56509 /  70000 gzip
  ```

  so the overage is now `339,114 + 489,389 = 828,503`, **228,503 bytes
  over**. Two corrections matter more than the figure:

  - **Our own bundle is not over budget.** The entry chunk sits 260,886
    bytes *under* the 600,000-byte ceiling, and the budget script passes.
    An earlier draft of this record stated the chunk was "226,749 over"
    and so was over the ceiling; that sentence dropped the
    `@ag-ui/client` term and is arithmetically false against the number it
    quotes. The gap is entirely the dependency's, which is the more useful
    statement anyway: the ceiling is not what forbids AG-UI.
  - **The conclusion is insensitive to all of it.** Adoption would add a
    489 kB client to a chunk with 261 kB of headroom, so it busts the
    ceiling by 228 kB on a package the product has no use for most of
    (protobuf transport and rxjs, both reachable from the default import
    graph). The decision stands; the number is now the one a reader can
    reproduce.
  - **That 228 kB is the pessimistic reading of the budget, and worth
    saying so.** The 600,000-byte ceiling is `mainChunkMinifiedBytes`, and
    `webui/frontend/scripts/bundle-budget.mjs` applies it to the **entry**
    chunk — the `index-*.js` asset `dist/index.html` references — not to
    "the largest chunk" (the phrase the first draft used, which the script
    never measures). A client library for a third-party page would not live
    there; it would be split into its own chunk, which the same script holds
    to a different axis entirely (`anyJsGzipBytes: 560000` **gzip**, per
    chunk). The 489,389 bytes above were never measured on that axis. So
    228 kB is what happens if AG-UI's client is bundled into the entry
    chunk; it is not a floor on the cost of adopting it. Which is the
    previous bullet's point made one level down: the ceiling is not what
    forbids AG-UI.
- **The strongest evidence for the AG-UI decline is post-hoc.** That evaluation
  cited our socket semantics as the thing AG-UI cannot represent. The websocket
  work of 2026-09-30 — slot reclamation, per-turn cancellation on disconnect, no
  truncation of a roster turn — spent over a thousand lines of test defending
  exactly those semantics. An evaluation that names your hardest behaviour has
  earned the benefit of the doubt on the rest of what it said.
- **CopilotKit headroom moved the wrong way.** The main chunk grew from
  304,174 (2026-09-28) to 339,114 (2026-10-01), and CSS headroom shrank
  from 16,194 to 13,491 bytes. The order of magnitude is unchanged; the
  margin is worse. Neither number threatens the gate: 261 kB of entry-chunk
  headroom and 13.5 kB of CSS headroom remain.
- **The UI is more framework-shaped than the evaluation described**, not
  less: 237 non-test `.tsx` components at `5a37ba424` (the same tree as the
  bundle figures above). The evaluation's own count of "153" was a miscount —
  the tree already held 219–223 non-test `.tsx` on 2026-09-28, the day the
  note was written — so the real movement is 219 → 237, not 153 → 234. The
  claim it was carrying survives the correction (237 components is a shell to
  dismantle), but the growth figure does not and should not be quoted. The
  count keeps climbing; it is 245 at `1e96e6b03`, and only the direction is
  worth repeating, not the total.
- **Bundle budget is now a live gate**, so any future adoption proposal has a
  number to beat rather than an estimate to argue about.

## Rejected alternative

| Alt | Why not |
|---|---|
| AG-UI for a third-party client | Nothing in the product needs a client that can only speak AG-UI today. Revisit if one appears. |
| CopilotKit protocol without the framework | The protocol half was never the objection; there is nothing to take without dismantling the shell. |
| Re-open all three on age | Two days of drift is not staleness. Re-verification found every premise intact. |
| Adopt on a bundle exemption | In the worst case the exemption is roughly 228 kB, for AG-UI's client alone and only if it is bundled into the entry chunk, against a bundle that is not itself near the ceiling. Raising a ceiling that is 43% unused to admit a dependency with no use for its heaviest parts is not a trade. |

## What would change these

- **OpenMuse** — a capability it ships that our remote kind cannot express. A
  capability argument, not feature parity.
- **AG-UI** — the bundle ceiling moving substantially, or a hard requirement for a
  third-party client.
- **CopilotKit** — a decision to rebuild the UI shell rather than uplift it, which
  makes the framework question live again.

## Not verified here

CopilotKit's own size was not re-measured: that needs a 948-package install, which
is not permitted. Its core moved two patch versions in two days, so the original
number may be stale — **do not quote the figure as current**, which is why the
Rejected-alternatives table no longer cites it. Its weight is not what decides
the question: the shell does.

The same install is why the `489,389` figure for `@ag-ui/client@1.0.0` was
carried forward rather than re-measured, and it is load-bearing for the 228,503
above: 228,503 is exactly `489,389 − 260,886`, so every byte of the claimed
overage is that one number. It is a measurement of one pinned version of one
package, quoted at second hand. The decisions in this record do not rest on it —
neither the protocol mismatch in decision 2 nor the post-hoc socket-semantics
argument above mentions a byte count.

The live OpenMuse instances and upstream drift since the evaluation date were
also out of reach: the integration claim is verified against our code, not
against their current behaviour.

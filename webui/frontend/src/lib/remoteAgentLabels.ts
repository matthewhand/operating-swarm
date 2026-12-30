/**
 * Human labels for remote agents (OpenMousBot bots, Hermes models, …).
 *
 * A remote row is allowed to carry an `id` and nothing else — that is what a
 * Hermes `models: {object, data}` entry looks like. The mapper then fell back
 * to the id, so the label became the id, and the closed composer pill read
 * `run_4711`.
 *
 * The `id` is the ROUTING KEY: it is what a resume href carries and what the
 * agent/remote binding persists, so it is never rewritten. Only the label is
 * made readable.
 *
 * This module is the ONE owner of that label, because the surfaces that print
 * it print it verbatim: the composer chip has its own paint-time backstop, but
 * the navbar agent selector's menu rows and the flat palette's model rows do
 * not. A leak repaired at each of those would be three fixes for one rule.
 *
 * This is its own module rather than a helper inside `remoteSessions.ts`
 * because `remoteSessions` already imports `ombBots` (for the list unwrap) and
 * `ombBots` needs this — so anything living in `remoteSessions` would make the
 * pair circular. `remoteSessions` re-exports both symbols, so consumers have
 * one import site and the composer, the header and the picker cannot drift.
 */

import { humanizeAgentSlug } from './humanizeSlug'

/**
 * An id that names nothing to a human: any `run_*` transport id, or a ULID.
 *
 * Deliberately narrow. `run-4711` (hyphen), `gpt-5` and any name a human chose
 * are not opaque and must survive verbatim — this recognises a machine handle,
 * it does not sanitise ids.
 *
 * #1812 widened the `run_` arm from digits-only to any opaque token, because
 * the composer chip's doctrine ("never show an opaque `run_*` as primary chip
 * text") is about the whole `run_*` family, not just the all-digits spelling:
 * a Hermes run keyed by a hex/ULID-ish token (`run_4f2a9c`) is just as
 * unreadable as `run_4711` and used to reach the chip verbatim. The HYPHEN arm
 * stays deliberately out — `run-4711` is a name somebody could have chosen.
 *
 * The ULID arm is the one harnesses actually produce. TrueForge's
 * `GET /api/v1/agents` keys every agent by a 26-character ULID
 * (`01m2gjt0byjkrkmwnetvv01z9x`) and carries the human name in a separate
 * `name` field; a row where that field is absent used to render the ULID as the
 * agent's name, which reads as data rather than as the fallback it is. It is
 * recognisable without decoding: a ULID is a 26-char Crockford base32 string
 * whose first character encodes the timestamp's high bits, so it is always an
 * upper-case digit or letter in `0`–`7`.
 */
export const OPAQUE_RUN_ID = /^run_[0-9a-z][0-9a-z._-]*$/i
/** A ULID: 26 Crockford-base32 chars, first in `0`–`7` (48-bit timestamp). */
export const OPAQUE_ULID = /^[0-7][0-9ABCDEFGHJKMNPQRSTVWXYZ]{25}$/i

export function isOpaqueRemoteAgentId(id: string | null | undefined): boolean {
  const value = (id ?? '').trim()
  return OPAQUE_RUN_ID.test(value) || OPAQUE_ULID.test(value)
}

/**
 * The fields a remote row may carry a human name in, best first.
 *
 * `label` leads because it is what a row that has ALREADY been through this
 * function carries: `remoteAgentsFromOperate` resolves to `{id, label}` and the
 * navbar agent selector's rows are exactly that shape, so a re-label of an
 * already-labelled row has to find the name there first. The rest are the raw
 * harness spellings — a TrueForge `name`, a Hermes `title`, a `model`, an
 * `agent`.
 */
const REMOTE_AGENT_NAME_FIELDS = ['label', 'name', 'title', 'model', 'agent'] as const

/**
 * A remote agent's LABEL, resolved from the row's own fields.
 *
 * Order is name → title → model → agent, then the id itself. A name that looks
 * like a slug goes through `humanizeAgentSlug`; everything else is passed
 * through verbatim, so `CoS`, `Hermes` and anything already spaced or
 * mixed-case are untouched.
 *
 * A field whose value is ITSELF an opaque handle is not a name. A gateway that
 * stamps `name` from its own run id (`{id: 'run_4711', name: 'run_4711'}`)
 * hands the mapper something to return, so the early return fired and the
 * machine handle became the label — the id-only defect reached through the
 * front door instead of the back. The composer pill's paint-time backstop
 * survived it, but every other consumer prints `label` verbatim: the navbar
 * agent selector's menu rows and the flat palette's model rows. So the check
 * happens HERE, where the definition of "opaque" already lives, and an opaque
 * field is skipped the same way a blank one is — the search continues down the
 * field order and the id spelling answers if nothing real turns up. Recognising
 * a handle is not sanitising a name: `runway` and `run-4711` are unchanged.
 *
 * The id fallback is deliberately NARROW, and it is a FALLBACK, so it says so.
 * Only a machine handle gets a spelled-out label: `run_4711` → `Agent 4711`,
 * and a ULID → `Unnamed agent`. Any other id is echoed as it was before:
 * `hermes-agent` is a slug somebody chose, and inventing `Agent Hermes Agent`
 * for it would be a worse label than the one it replaced, not a better one.
 */
export function humanizeRemoteAgentLabel(
  id: string,
  row?: Record<string, unknown> | null,
): string {
  for (const field of REMOTE_AGENT_NAME_FIELDS) {
    const value = row?.[field] != null ? String(row[field]).trim() : ''
    // A handle here names nothing to a human, whatever field carries it.
    if (value && !isOpaqueRemoteAgentId(value)) return humanizeAgentSlug(value)
  }
  const trimmed = (id ?? '').trim()
  if (!isOpaqueRemoteAgentId(trimmed)) return trimmed
  if (OPAQUE_RUN_ID.test(trimmed)) {
    const suffix = trimmed.replace(/^run_/i, '').trim()
    return suffix ? `Agent ${suffix}` : 'Agent'
  }
  // A ULID carries nothing a human can read, and decoding it would invent a
  // name the harness never gave. Say what it is instead.
  return 'Unnamed agent'
}

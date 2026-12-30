/**
 * A remote agent's LABEL is never an opaque run id.
 *
 * Hermes nests its model list one level deeper (`models: {object, data}`), and a
 * row in that list can arrive with an `id` and no `name`/`title`. The mapper
 * then fell back to the id, so the label became `run_4711` — and the id
 * propagates as a ROUTING KEY through `remoteAgentsFromOperate` →
 * `ombNavbarOptions` → the composer's model options → the routing pill, whose
 * displayed label prefers the model-label map. So the closed pill literally
 * read `run_4711`.
 *
 * The `id` is the routing key and must NOT change: it is what
 * `applyRemoteRoutingChange` and `saveAgentRemoteBinding` persist, and what a
 * resume href carries. Only the label is humanised.
 */
import { describe, expect, it } from 'vitest'
import { humanizeRemoteAgentLabel, isOpaqueRemoteAgentId } from '../remoteSessions'
import { ombBotsFromOperate, ombNavbarOptions } from '../ombBots'
import { remoteAgentsFromOperate } from '../remoteSessions'

const hermesPayload = {
  models: {
    object: 'list',
    data: [{ id: 'run_4711' }, { id: 'run_4712', model: 'gpt-5' }],
  },
}

describe('remote agent labels are human, not opaque run ids', () => {
  it('classifies only a bare run_<token> id as opaque', () => {
    expect(isOpaqueRemoteAgentId('run_4711')).toBe(true)
    expect(isOpaqueRemoteAgentId('RUN_9')).toBe(true)
    // Not opaque: these are real names a human chose and must survive verbatim.
    expect(isOpaqueRemoteAgentId('Hermes')).toBe(false)
    expect(isOpaqueRemoteAgentId('CoS')).toBe(false)
    expect(isOpaqueRemoteAgentId('run-4711')).toBe(false)
    expect(isOpaqueRemoteAgentId('gpt-5')).toBe(false)
    expect(isOpaqueRemoteAgentId('')).toBe(false)
  })

  it('#1812: the whole run_* family is opaque, not just the all-digits spelling', () => {
    // A Hermes run keyed by a hex/ULID-ish token is exactly as unreadable as
    // `run_4711`, and the composer chip's doctrine is about every `run_*`.
    expect(isOpaqueRemoteAgentId('run_4f2a9c')).toBe(true)
    expect(isOpaqueRemoteAgentId('run_01m2gjt0byjkrkmwnetvv01z9x')).toBe(true)
    expect(isOpaqueRemoteAgentId('run_')).toBe(false)
    // The prefix must be the whole head, or a real name would be swallowed.
    expect(isOpaqueRemoteAgentId('runway')).toBe(false)
    expect(isOpaqueRemoteAgentId('bundle-abc')).toBe(false)
    // The HYPHEN arm stays a chosen name, deliberately.
    expect(isOpaqueRemoteAgentId('run-4f2a9c')).toBe(false)
    expect(humanizeRemoteAgentLabel('run_4f2a9c', {})).toBe('Agent 4f2a9c')
    expect(humanizeRemoteAgentLabel('run_4f2a9c', { name: 'Nightly' })).toBe('Nightly')
  })

  it('prefers a real name, then a title, then a model, then an agent field', () => {
    expect(humanizeRemoteAgentLabel('run_1', { name: 'Hermes' })).toBe('Hermes')
    expect(humanizeRemoteAgentLabel('run_1', { title: 'Nightly' })).toBe('Nightly')
    expect(humanizeRemoteAgentLabel('run_1', { model: 'gpt-5' })).toBe('gpt-5')
    expect(humanizeRemoteAgentLabel('run_1', { agent: 'planner' })).toBe('Planner')
    // A blank name must not win over a title.
    expect(humanizeRemoteAgentLabel('run_1', { name: '   ', title: 'Nightly' })).toBe('Nightly')
  })

  it('recognises `label`, the field a row already carries once mapped', () => {
    // `remoteAgentsFromOperate` resolves to `{id, label}` and the navbar agent
    // selector's rows are that shape, so re-labeling one has to read its
    // `label` first. Without it the function ignored the row's own name and
    // answered from the id — the header's remap lost every named Hermes agent.
    expect(humanizeRemoteAgentLabel('run_4711', { label: 'Hermes Nightly' })).toBe('Hermes Nightly')
    // Idempotent: running a mapped row back through is a no-op.
    const once = remoteAgentsFromOperate({ models: { data: [{ id: 'run_4711', name: 'Nightly' }] } })
    expect(once[0].label).toBe('Nightly')
    expect(humanizeRemoteAgentLabel(once[0].id, once[0])).toBe('Nightly')
    // An opaque `label` is skipped on the same terms as an opaque `name`.
    expect(humanizeRemoteAgentLabel('run_4711', { label: 'run_4711' })).toBe('Agent 4711')
  })

  it('an id-only run id gets a readable fallback instead of echoing the id', () => {
    expect(humanizeRemoteAgentLabel('run_4711', {})).toBe('Agent 4711')
    // Never the id itself, whatever the shape of the fallback.
    expect(humanizeRemoteAgentLabel('run_4711', { name: '' })).not.toMatch(/^run_/)
  })

  it('a name field that is ITSELF a machine handle is not taken as the name', () => {
    // A harness that mirrors its own run id into `name` / `title` gives the
    // mapper something to return, so the early return fired and the opaque
    // handle became the LABEL — the exact defect the id-only fallback exists to
    // prevent, reached through the front door instead of the back. The pill's
    // paint-time backstop caught it on the chip, but nothing guards the agent
    // selector's menu rows, which print `row.label` verbatim.
    expect(humanizeRemoteAgentLabel('run_4711', { name: 'run_4711' })).toBe('Agent 4711')
    expect(humanizeRemoteAgentLabel('run_4f2a9c', { name: 'run_4f2a9c' })).toBe('Agent 4f2a9c')
    // The field order still holds: an opaque best field defers to a real one.
    expect(humanizeRemoteAgentLabel('run_4711', { name: 'run_4711', title: 'Nightly' })).toBe(
      'Nightly',
    )
    expect(humanizeRemoteAgentLabel('run_4711', { name: 'run_4711', model: 'gpt-5' })).toBe('gpt-5')
    // A ULID mirrored into `name` is the same hole, closed the same way.
    const ulid = '01m2gjt0byjkrkmwnetvv01z9x'
    expect(humanizeRemoteAgentLabel(ulid, { name: ulid })).toBe('Unnamed agent')
    // A chosen slug in `name` is still a name — nothing here sanitises names.
    expect(humanizeRemoteAgentLabel('hermes-agent', { name: 'runway' })).toBe('Runway')
  })

  it('an id-only NON-opaque id is echoed unchanged — the id is not the defect', () => {
    // `hermes-agent` is a slug somebody chose, not machine syntax. Spelling it
    // out as "Agent Hermes Agent" would be a worse label than the one it
    // replaced, so the fallback stays scoped to the reported case.
    expect(humanizeRemoteAgentLabel('hermes-agent', {})).toBe('hermes-agent')
    expect(humanizeRemoteAgentLabel('hermes-agent')).toBe('hermes-agent')
  })

  it('a slug-shaped name is humanised like any other seat', () => {
    // `software_dev` is the catalog's `name` field verbatim more often than
    // not, and the navbar must not echo that shape.
    expect(humanizeRemoteAgentLabel('anything', { name: 'software_dev' })).toBe('Software Dev')
    // A renamed seat with spaces or mixed case is left exactly as given.
    expect(humanizeRemoteAgentLabel('anything', { name: 'Hermes' })).toBe('Hermes')
    expect(humanizeRemoteAgentLabel('anything', { name: 'CoS' })).toBe('CoS')
  })

  it('the mapper never emits an opaque id as a label', () => {
    const rows = remoteAgentsFromOperate(hermesPayload)
    // Ids are the routing key and are untouched.
    expect(rows.map((r) => r.id)).toEqual(['run_4711', 'run_4712'])
    for (const row of rows) {
      expect(row.label).not.toMatch(/^run_\d+$/)
    }
    expect(rows[0].label).toBe('Agent 4711')
    // A row that DID name itself keeps its name.
    expect(rows[1].label).toBe('gpt-5')
  })

  it('the mapper holds when the harness mirrors the id into its name fields', () => {
    // Same envelope, one more field: a gateway that stamps `name` from the run
    // id. The label must still be readable, because every consumer that prints
    // it — the agent selector menu, the palette rows — prints it verbatim.
    const rows = remoteAgentsFromOperate({
      models: {
        object: 'list',
        data: [
          { id: 'run_4711', name: 'run_4711' },
          { id: 'run_4712', name: 'run_4712', display_name: 'Nightly' },
        ],
      },
    })
    expect(rows.map((r) => r.id)).toEqual(['run_4711', 'run_4712'])
    expect(rows[0].label).toBe('Agent 4711')
    // `display_name` is not one of the recognised fields, so the opaque `name`
    // is skipped and the id spelling answers rather than inventing a label.
    expect(rows[1].label).toBe('Agent 4712')
    for (const row of rows) {
      expect(isOpaqueRemoteAgentId(row.label)).toBe(false)
    }
  })

  it('the navbar option mapper inherits the fix, so consumers need no knowledge', () => {
    const bots = ombBotsFromOperate(hermesPayload)
    expect(bots.map((b) => b.id)).toEqual(['run_4711', 'run_4712'])
    // `ombNavbarOptions` is `label: bot.name || bot.id` — one mapper change has
    // to be enough, or a second leak opens wherever a caller passes a raw id.
    expect(ombNavbarOptions(bots).map((b) => b.label)).not.toContain('run_4711')
  })

  it('a plain string row still yields a usable label', () => {
    const rows = ombBotsFromOperate(['run_9'])
    expect(rows[0].id).toBe('run_9')
    expect(rows[0].name).toBe('Agent 9')
  })

  it('a named row is untouched end to end', () => {
    const rows = ombBotsFromOperate([{ id: 'omb:planner', name: 'Planner' }])
    expect(rows).toEqual([{ id: 'omb:planner', name: 'Planner' }])
  })
})

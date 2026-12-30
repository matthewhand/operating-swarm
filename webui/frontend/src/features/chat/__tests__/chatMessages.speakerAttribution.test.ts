/**
 * A transcript row carries two speaker fields, and neither may be filled in for it.
 *
 * The two are not two spellings of one fact:
 *
 *   `produced_by`      PRODUCER — which seat's *turn* wrote this row's text.
 *   `speaker_agent_id` PRESENTER — who the operator is *addressed by*.
 *
 * They coincide after a handoff and disagree everywhere else. A seat graph
 * answers as a node the operator never addressed; an aggregator writes an
 * aggregate it did not produce. That disagreement is the entire reason the
 * schema carries two columns, so a reader that cannot see it has been handed
 * half the record.
 *
 * Both fields' projections OMIT the key when they hold nothing rather than
 * writing `""`, and that omission is load-bearing all the way down. A reader
 * that finds an empty value does the natural next thing and substitutes the
 * seat it already has selected — which is precisely the defect being removed.
 * So `rowAttribution` gates on the PRODUCER being present, and on a row with no
 * producer it returns nothing at all: it does not fall back to the page's seat,
 * and it does not reach for the presenter to have something to show.
 *
 * FAIL-BEFORE: neither field existed on `ChatMessage`, `chatMessageFromThreadRow`
 * dropped both on the floor, and there was no `rowAttribution` at all. Every
 * assertion below therefore fails on the pre-change tree — including the ones
 * that assert ABSENCE, which is the half that matters: a reader that learned to
 * render "no producer" as the page's seat would satisfy the positive cases and
 * fail exactly there.
 */
import { describe, expect, it, vi } from 'vitest'
import { chatMessageFromThreadRow, rowAttribution } from '../chatMessages'

/** The wire row, as `thread_load` emits it: the two fields are top-level. */
function wireRow(extra: Record<string, unknown> = {}) {
  return {
    role: 'assistant',
    content: 'The aggregate is ready.',
    ts: '2026-10-01T00:00:00Z',
    ...extra,
  }
}

describe('thread rows hydrate both speaker fields', () => {
  it('lifts a named producer and a named presenter', () => {
    const message = chatMessageFromThreadRow(
      wireRow({ produced_by: 'engineer', speaker_agent_id: 'sdlc_handoff' }) as never,
      0,
    )
    expect(message.producedBy).toBe('engineer')
    expect(message.speakerAgentId).toBe('sdlc_handoff')
  })

  it('omits the key entirely when a field is absent or blank', () => {
    // Absent, not `''`. A `''` would satisfy `toBeUndefined()` and still hand a
    // caller something to resolve into the page's seat.
    for (const extra of [
      {},
      { produced_by: '', speaker_agent_id: '' },
      { produced_by: '   ', speaker_agent_id: '\t\n ' },
    ]) {
      const message = chatMessageFromThreadRow(wireRow(extra) as never, 0)
      expect('producedBy' in message).toBe(false)
      expect('speakerAgentId' in message).toBe(false)
    }
  })

  it('omits the two independently, because they are recorded independently', () => {
    const producerOnly = chatMessageFromThreadRow(wireRow({ produced_by: 'engineer' }) as never, 0)
    expect(producerOnly.producedBy).toBe('engineer')
    expect('speakerAgentId' in producerOnly).toBe(false)

    const presenterOnly = chatMessageFromThreadRow(
      wireRow({ speaker_agent_id: 'sdlc_handoff' }) as never,
      0,
    )
    expect(presenterOnly.speakerAgentId).toBe('sdlc_handoff')
    expect('producedBy' in presenterOnly).toBe(false)
  })

  it('trims a padded field name, because a padded id resolves to no seat', () => {
    const message = chatMessageFromThreadRow(
      wireRow({ produced_by: '  engineer  ', speaker_agent_id: ' sdlc_handoff ' }) as never,
      0,
    )
    expect(message.producedBy).toBe('engineer')
    expect(message.speakerAgentId).toBe('sdlc_handoff')
  })

  it('ignores a non-string value rather than coercing it', () => {
    const message = chatMessageFromThreadRow(
      wireRow({ produced_by: 42, speaker_agent_id: { id: 'engineer' } }) as never,
      0,
    )
    expect('producedBy' in message).toBe(false)
    expect('speakerAgentId' in message).toBe(false)
  })
})

describe('rowAttribution decides what a row has to say about its two speakers', () => {
  /** Names every id, so a substituted page seat would be visible in the result. */
  const nameFor = (id: string) => `name-of-${id}`

  it('names both fields when the producer and the presenter are different seats', () => {
    expect(
      rowAttribution({ producedBy: 'engineer', speakerAgentId: 'sdlc_handoff' }, nameFor),
    ).toEqual({
      producer: 'engineer',
      producerName: 'name-of-engineer',
      presenter: 'sdlc_handoff',
      presenterName: 'name-of-sdlc_handoff',
    })
  })

  it('says nothing when the two fields name the same seat', () => {
    // After a handoff they coincide, and the row is addressed by the seat that
    // wrote it. There is nothing to add, and a line saying so on every row
    // would be noise.
    expect(rowAttribution({ producedBy: 'engineer', speakerAgentId: 'engineer' }, nameFor)).toBeNull()
  })

  it('names only the producer when no presenter was recorded', () => {
    expect(rowAttribution({ producedBy: 'engineer' }, nameFor)).toEqual({
      producer: 'engineer',
      producerName: 'name-of-engineer',
      presenter: null,
      presenterName: null,
    })
  })

  it('never speaks for a row that named no producer', () => {
    // The rule the whole feature turns on. A row nobody could attribute reads
    // back as a row with no producer, and the only honest rendering of that is
    // no rendering at all — the page's seat is not a provenance claim.
    const resolve = vi.fn(() => 'The Seat You Are Looking At')
    expect(rowAttribution({ producedBy: undefined, speakerAgentId: 'engineer' }, resolve)).toBeNull()
    expect(rowAttribution({ producedBy: '  ', speakerAgentId: 'engineer' }, resolve)).toBeNull()
    expect(rowAttribution({}, resolve)).toBeNull()
    // Not merely unused: never asked. A resolver consulted for a blank field is
    // a resolver one refactor away from supplying the substitution.
    expect(resolve).not.toHaveBeenCalled()
  })

  it('never falls back to the presenter to fill a missing producer', () => {
    // The other half of the same rule. A presenter-only row is exactly the
    // ambiguous one, because a reader would take a lone name for provenance.
    expect(rowAttribution({ speakerAgentId: 'engineer' }, nameFor)).toBeNull()
  })
})

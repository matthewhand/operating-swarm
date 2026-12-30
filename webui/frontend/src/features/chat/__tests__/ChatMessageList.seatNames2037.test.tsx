/**
 * #2037 — whose face a row wears, and what it names.
 *
 * Two decisions, both of which the two-field record forces someone to make:
 *
 *   1. **The face is the conversation's.** Not the producer's. The reasoning is in
 *      `speaker_attribution.py` and it is worth restating where the decision is
 *      enforced: the producer is frequently a *relay* — a seat graph answering as
 *      a node nobody addressed, an aggregator writing an aggregate it did not run,
 *      a handoff's callee — so a producer's face would put on the row a seat the
 *      operator demonstrably did not address. And the disagreeing pair is already
 *      stated in words, labelled, on the row itself. So the face stays the frame,
 *      the line stays the per-turn fact, and the face slot now *says* which of the
 *      two it is wearing so the next reader does not have to infer it.
 *   2. **The producer's name resolves for every seat kind.** A team member or a
 *      remote seat used to reach the reader as a raw id because the lookup read
 *      `blueprints` and `cliAgents` only.
 *
 * Asserted on rendered structure: the face slot's `data-` attributes and the
 * attribution line's text and ids. Nothing here reads source, because a test that
 * grepped for `data-face-presenter` would pass on the attribute existing on a
 * `<div>` with no styles and no face in it.
 *
 * FAIL-BEFORE: there was no face slot at all — `ChatMessageList` handed
 * `AgentAvatar` straight to the bubble — so every `data-seat-face` assertion below
 * fails on the pre-change tree, and the team/remote producer cases render the raw
 * id.
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ChatMessageList } from '../ChatMessageList'
import { chatMessageFromThreadRow } from '../chatMessages'
import {
  CHAT_LIST_FACE_TESTID,
  chatMessageListPropsFor,
} from './chatMessageListHarness'

/** The seats on this machine. `codey` is the one the page has selected. */
const CLI_AGENTS = [
  { id: 'codey', name: 'Codey' },
  { id: 'engineer', name: 'Engineer' },
]
const TEAM = {
  id: 'squad',
  name: 'Squad',
  members: [
    { id: 'codey', name: 'Codey', kind: 'cli' },
    { id: 'mira', name: 'Mira', kind: 'api' },
    { id: 'dax', name: 'Dax', kind: 'remote' },
  ],
}
const REMOTES = { data: { configured: [{ id: 'forge', title: 'Forge', kind: 'trueforge' }] } }

function wire(fields: Record<string, unknown>) {
  return chatMessageFromThreadRow(
    {
      role: 'assistant',
      content: 'The aggregate is ready.',
      ts: '2026-10-01T00:00:00Z',
      ...fields,
    } as never,
    0,
  )
}

function renderTranscript(message: unknown, overrides: Record<string, any> = {}) {
  const messages = [message]
  return render(
    <ChatMessageList
      {...chatMessageListPropsFor(messages as any[], {
        cliAgents: CLI_AGENTS,
        selectedTeam: TEAM,
        teamFromUrl: TEAM.id,
        teamChatMemberId: 'codey',
        configuredRemotes: (rows: any) => rows?.configured ?? [],
        remotesListQuery: REMOTES,
        ...overrides,
      })}
    />,
  )
}

/** The row's face slot — the element the avatar is drawn into. */
function faceSlot(container: HTMLElement): HTMLElement {
  const slot = container.querySelector<HTMLElement>('[data-seat-face]')
  if (!slot) throw new Error('no seat-face slot rendered')
  return slot
}

function attribution(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-testid="row-attribution"]')
}

describe('#2037 the row face is the conversation, not the producer', () => {
  it('names the conversation seat as the face and never the producer', () => {
    const { container } = renderTranscript(wire({ produced_by: 'engineer', speaker_agent_id: 'codey' }))
    const slot = faceSlot(container)

    // Two seats disagree on this row, so the question "whose face is this?" has
    // to have an answer the DOM records. It says: the conversation's.
    expect(slot.getAttribute('data-seat-face-role')).toBe('presenter')
    expect(slot.getAttribute('data-face-presenter')).toBe('codey')
    // And the face itself is drawn with that seat's id, so the stamp is not a
    // label sitting next to a different picture.
    expect(
      container.querySelector(`[data-testid="${CHAT_LIST_FACE_TESTID}"]`)?.getAttribute('data-face-agent'),
    ).toBe('squad')
    // The producer is on the line and nowhere else. This is the assertion that
    // fails if someone "fixes" the contradiction by moving the producer into the
    // avatar.
    expect(slot.getAttribute('data-face-presenter')).not.toBe('engineer')
    expect(slot.innerHTML).not.toContain('engineer')
  })

  it('wears the same face on a row whose producer and presenter are the same seat', () => {
    // The post-handoff case. No line, and still the conversation's face — a
    // decision that only applied to disagreeing rows would be a decision about
    // the disagreement rather than about the face.
    const { container } = renderTranscript(wire({ produced_by: 'codey', speaker_agent_id: 'codey' }))
    expect(attribution(container)).toBeNull()
    expect(faceSlot(container).getAttribute('data-face-presenter')).toBe('codey')
  })

  it('wears the face of the team member the conversation is with', () => {
    // A team chat's presenter is the member being talked to, not the team id and
    // not the page's default seat.
    const { container } = renderTranscript(wire({ produced_by: 'mira', speaker_agent_id: 'mira' }), {
      teamFromUrl: 'squad',
      teamChatMemberId: 'mira',
      selectedBlueprint: '',
      activeChatAgentId: 'mira',
    })
    expect(faceSlot(container).getAttribute('data-face-presenter')).toBe('mira')
  })

  it('keeps the attribution line outside the face slot, whatever the two fields say', () => {
    // #1902 draws a discussion index in this slot. The line is per-turn
    // provenance; the slot is the conversation. Containment is asserted, not
    // described, because the two colliding is exactly what would make both
    // decisions by accident.
    const { container } = renderTranscript(wire({ produced_by: 'engineer', speaker_agent_id: 'codey' }))
    const slot = faceSlot(container)
    const line = attribution(container)

    expect(line).not.toBeNull()
    expect(slot.contains(line as Node)).toBe(false)
    expect((line as HTMLElement).contains(slot)).toBe(false)
  })
})

describe('#2037 a producer of any seat kind is named', () => {
  it('names an api-seat producer from the blueprint roster', () => {
    const { container } = renderTranscript(
      wire({ produced_by: 'architect', speaker_agent_id: 'codey' }),
      { blueprints: [{ id: 'architect', name: 'Architect' }] },
    )
    expect(container.querySelector('[data-attribution-producer]')?.getAttribute('data-attribution-producer')).toBe('architect')
    expect(screen.getByTestId('attribution-producer-name').textContent).toBe('Architect')
  })

  it('names a cli-seat producer from the CLI roster', () => {
    renderTranscript(wire({ produced_by: 'engineer', speaker_agent_id: 'codey' }))
    expect(screen.getByTestId('attribution-producer-name').textContent).toBe('Engineer')
  })

  it('names a team-member producer, which used to reach the reader as a raw id', () => {
    // The defect this widening exists for. `mira` is in no blueprint catalog and
    // no CLI roster, so the two-roster lookup answered with the id itself.
    const { container } = renderTranscript(wire({ produced_by: 'mira', speaker_agent_id: 'codey' }))
    const line = attribution(container)

    expect(screen.getByTestId('attribution-producer-name').textContent).toBe('Mira')
    expect(line?.getAttribute('data-attribution-producer')).toBe('mira')
    expect(document.body.textContent).not.toContain('Written by mira')
  })

  it('names a remote-seat producer under either id the seat is written down as', () => {
    for (const id of ['forge', 'remote:forge']) {
      const view = renderTranscript(wire({ produced_by: id, speaker_agent_id: 'codey' }))
      expect(screen.getByTestId('attribution-producer-name').textContent).toBe('Forge')
      view.unmount()
    }
  })

  it('leaves a producer it cannot identify as its id, and never borrows the presenter', () => {
    // The unresolvable case, asserted explicitly because that is how the
    // substitution returns. "Codey" is on screen in the very same line as the
    // presenter half, so a fallback would be invisible in a screenshot and only
    // visible here.
    const { container } = renderTranscript(wire({ produced_by: 'a3f1c9e2', speaker_agent_id: 'codey' }))
    const line = attribution(container)

    expect(screen.getByTestId('attribution-producer-name').textContent).toBe('a3f1c9e2')
    expect(screen.getByTestId('attribution-presenter-name').textContent).toBe('Codey')
    expect(line?.getAttribute('data-attribution-producer')).toBe('a3f1c9e2')
  })

  it('still renders when the remote-roster prop is not callable', () => {
    // Widening the lookup made the remote roster a render-time read, where before
    // it was only reached inside the teammate-task branch. This component takes
    // every card as a prop, so a missing `configuredRemotes` must cost a remote
    // seat's name and nothing else — not the whole transcript.
    const { container } = renderTranscript(wire({ produced_by: 'mira', speaker_agent_id: 'codey' }), {
      configuredRemotes: undefined,
    })
    expect(faceSlot(container)).toBeTruthy()
    // The team roster is unaffected by the remote one being unreadable.
    expect(screen.getByTestId('attribution-producer-name').textContent).toBe('Mira')
  })

  it('still renders nothing at all for a row with no producer', () => {
    // Widening the resolver must not touch the gate. A presenter-only row is the
    // shape that must stay silent, whatever the resolver can now name.
    const { container } = renderTranscript(wire({ speaker_agent_id: 'codey' }))
    expect(attribution(container)).toBeNull()
    expect(document.body.textContent).not.toContain('Written by')
  })
})

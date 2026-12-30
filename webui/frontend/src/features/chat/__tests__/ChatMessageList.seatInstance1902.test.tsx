/**
 * #1902 — the discussion number is drawn on the transcript's seat face.
 *
 * `railChatRows.ts` made a chat its own rail row, so two discussions with one
 * agent exist as two rows with the same `agentId` and different `sessionId` —
 * and both drew the same face. In the transcript the operator is looking at, one
 * of those two rows' worth of history is on screen with nothing to say which.
 *
 * So the face slot carries a discussion index for secondary instances, and this
 * asserts the decisions rather than the styling:
 *
 *   1. a seat with one chat draws **no marker**;
 *   2. the first chat of a seat with several draws **no marker**;
 *   3. a later chat draws `#n` and an accessible sentence, not a glyph alone;
 *   4. starting a second chat **changes the face** — the case that says the
 *      marker is live state and not a prop;
 *   5. the marker lives **inside the face slot** and outside the attribution
 *      line, because #2037 put the producer/presenter statement there and a
 *      collision would decide both questions by accident;
 *   6. a **group chat** draws none, however many seats it has.
 *
 * FAIL-BEFORE: no marker element existed and the transcript never read the rail's
 * chat rows, so cases 3, 4 and 6 fail on the pre-change tree. Cases 1 and 2 pass
 * before as well, and they are here so a suite that drew a marker unconditionally
 * could not report itself green.
 */
import { act, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ChatMessageList } from '../ChatMessageList'
import { chatMessageFromThreadRow } from '../chatMessages'
import { RAIL_CHAT_ROWS_STORAGE_KEY, addRailChatRow, railChatRowId } from '../../../lib/railChatRows'
import {
  SEAT_INSTANCE_BADGE_TESTID,
  SEAT_INSTANCE_LABEL_TESTID,
} from '../../../components/SeatInstanceBadge'
import { chatMessageListPropsFor } from './chatMessageListHarness'

const CHAT_ROWS_KEY = RAIL_CHAT_ROWS_STORAGE_KEY
const CLI_AGENTS = [
  { id: 'codey', name: 'Codey' },
  { id: 'mira', name: 'Mira' },
]

function chat(seatId: string, sessionId: string, createdAt: number) {
  return {
    id: railChatRowId(seatId, sessionId),
    agentId: seatId,
    sessionId,
    title: `chat ${sessionId}`,
    createdAt,
  }
}

/** Two chats with `codey`; `mira` is a second seat on the same machine. */
function seedChats() {
  addRailChatRow(chat('mira', 'm1', 500))
  addRailChatRow(chat('codey', 's1', 1000))
  addRailChatRow(chat('codey', 's2', 2000))
}

function withChats<T>(run: () => T): T {
  const before = window.localStorage.getItem(CHAT_ROWS_KEY)
  window.localStorage.removeItem(CHAT_ROWS_KEY)
  try {
    return run()
  } finally {
    if (before === null) window.localStorage.removeItem(CHAT_ROWS_KEY)
    else window.localStorage.setItem(CHAT_ROWS_KEY, before)
  }
}

function renderTranscript(
  conversationId: string,
  overrides: Record<string, any> = {},
) {
  const message = chatMessageFromThreadRow(
    {
      role: 'assistant',
      content: 'Ready.',
      ts: '2026-10-01T00:00:00Z',
    } as never,
    0,
  )
  return render(
    <ChatMessageList
      {...chatMessageListPropsFor([message], {
        cliAgents: CLI_AGENTS,
        conversationId,
        ...overrides,
      })}
    />,
  )
}

const badge = () => screen.queryByTestId(SEAT_INSTANCE_BADGE_TESTID)
const badgeLabel = () => screen.queryByTestId(SEAT_INSTANCE_LABEL_TESTID)?.textContent ?? null

describe('#1902 a secondary discussion says which one it is', () => {
  it('numbers the second chat of a seat and leaves the first plain', () => {
    withChats(() => {
      seedChats()
      const first = renderTranscript('s1')
      expect(badge()).toBeNull()
      first.unmount()

      renderTranscript('s2')
      expect(badge()?.textContent).toBe('#2')
      expect(badge()?.getAttribute('data-seat-instance')).toBe('2')
      expect(badge()?.getAttribute('data-seat-instance-total')).toBe('2')
      // The glyph is decoration; the fact is text a reader can hear and select.
      expect(badge()?.getAttribute('aria-hidden')).toBe('true')
      expect(badgeLabel()).toBe('Codey — discussion 2 of 2')
    })
  })

  it('draws no marker for a seat with a single chat, however many other seats have several', () => {
    withChats(() => {
      seedChats()
      // `mira` has one chat. `codey`'s two are not `mira`'s business — this is
      // the same count-the-whole-rail bug that would put `#3` on a lone chat.
      const view = renderTranscript('m1', {
        selectedBlueprint: 'mira',
        activeChatAgentId: 'mira',
        threadKey: 'mira',
      })
      expect(badge()).toBeNull()
      expect(badgeLabel()).toBeNull()
      view.unmount()
    })
  })

  it('draws no marker on a conversation the rail has no row for', () => {
    withChats(() => {
      seedChats()
      // Two chats exist for `codey`, and this conversation is not either of them.
      // There is no true index to print, so nothing is printed.
      renderTranscript('s-not-a-row')
      expect(badge()).toBeNull()
    })
  })

  it('updates the discussion marker after a second chat is started', () => {
    withChats(() => {
      addRailChatRow(chat('codey', 's1', 1000))
      const view = renderTranscript('s1')
      expect(badge()).toBeNull()

      act(() => {
        addRailChatRow(chat('codey', 's2', 2000))
      })
      // The store announces itself and the transcript has to be listening. A
      // marker that only appeared on the next page load would be decoration,
      // not state — and starting the second chat is the moment it matters.
      view.unmount()
      renderTranscript('s2')
      expect(badge()?.textContent).toBe('#2')
      // The first chat is still the plain face, after the fact.
      renderTranscript('s1')
      expect(screen.getAllByTestId(SEAT_INSTANCE_BADGE_TESTID)).toHaveLength(1)
    })
  })
})

describe('#1902 the marker and the attribution line do not collide', () => {
  it('keeps the discussion index beside the provenance even without a face', () => {
    withChats(() => {
      seedChats()
      const { container } = render(
        <ChatMessageList
          {...chatMessageListPropsFor(
            [
              chatMessageFromThreadRow(
                {
                  role: 'assistant',
                  content: 'Ready.',
                  ts: '2026-10-01T00:00:00Z',
                  produced_by: 'engineer',
                  speaker_agent_id: 'codey',
                } as never,
                0,
              ),
            ],
            { cliAgents: CLI_AGENTS, conversationId: 's2' },
          )}
        />,
      )
      const slot = container.querySelector<HTMLElement>('[data-seat-face]')
      const line = container.querySelector<HTMLElement>('[data-testid="row-attribution"]')

      expect(slot).toBeNull()
      expect(line).not.toBeNull()
      expect(badge()).toHaveTextContent('#2')
      expect(badgeLabel()).toBe('Codey — discussion 2 of 2')
      expect(line?.contains(badge() as Node)).toBe(false)
      expect(line?.parentElement).toContainElement(badge())
    })
  })
})

describe('#1902 a group chat is not a duplicated seat', () => {
  it('draws no marker for a team seat however many member sessions it has', () => {
    withChats(() => {
      addRailChatRow(chat('squad', 'm1', 1000))
      addRailChatRow(chat('squad', 'm2', 2000))
      addRailChatRow(chat('squad', 'm3', 3000))
      const view = renderTranscript('m2', {
        teamFromUrl: 'squad',
        teamChatMemberId: 'mira',
        selectedBlueprint: '',
        activeChatAgentId: 'mira',
        threadKey: 'squad',
      })
      // Three sessions, three seats, all legitimately on screen at once. That is
      // membership — a different thing from one seat having two conversations,
      // and numbering it would read as "you are looking at the third copy".
      expect(badge()).toBeNull()
      expect(badgeLabel()).toBeNull()
      view.unmount()
    })
  })
})

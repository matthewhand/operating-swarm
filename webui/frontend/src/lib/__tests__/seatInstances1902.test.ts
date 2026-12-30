/**
 * #1902 — which discussion is this, for one seat?
 *
 * A chat is its own rail row (`railChatRows.ts`), so several discussions with one
 * agent is a shape the product already has and nothing on screen told them
 * apart: every row drew the same face. The overlay fixes that, and this module
 * owns the rule so no surface invents its own.
 *
 * The cases below are the decisions, not examples of them:
 *
 *   - a seat with one chat gets the **plain** face (a marker on every row marks
 *     nothing);
 *   - the **first** chat is the plain face and later ones are numbered;
 *   - a **team** seat never gets one, because a group showing several seats at
 *     once is membership, not duplication;
 *   - a conversation that is **not one of the seat's chats** gets nothing — there
 *     is no index to state, and inventing one is the substitution this cluster
 *     refuses;
 *   - numbering is by **creation order**, with the session id as a tie-break so
 *     the number is a function of the data and not of a sort's stability.
 *
 * FAIL-BEFORE: `seatInstancePlan` did not exist and nothing on a face carried a
 * discussion number, so every numbered case below is a missing export.
 */
import { describe, expect, it } from 'vitest'
import { seatInstancePlan } from '../seatInstances'
import { addRailChatRow, loadRailChatRows, railChatRowId, type RailChatRow } from '../railChatRows'

const chat = (seatId: string, sessionId: string, createdAt: number): RailChatRow => ({
  id: railChatRowId(seatId, sessionId),
  agentId: seatId,
  sessionId,
  title: `chat ${sessionId}`,
  createdAt,
})

/** Two chats with `codey`, oldest first. */
const CODY_CHATS = [chat('codey', 's1', 1000), chat('codey', 's2', 2000)]
/** A different seat's chat, so a mixed rail cannot be mistaken for one seat's. */
const OTHER_CHATS = [chat('mira', 's9', 500)]

describe('#1902 numbering a seat\'s discussions', () => {
  it('leaves the first chat of a seat as the plain face', () => {
    const plan = seatInstancePlan({
      seatId: 'codey',
      conversationId: 's1',
      chatRows: CODY_CHATS,
    })
    expect(plan).toMatchObject({ index: 1, total: 2, secondary: false, overlay: null, label: null })
  })

  it('numbers each later chat of the same seat', () => {
    const third = seatInstancePlan({
      seatId: 'codey',
      conversationId: 's3',
      chatRows: [...CODY_CHATS, chat('codey', 's3', 3000)],
    })
    expect(third).toMatchObject({ index: 3, total: 3, secondary: true, overlay: '#3' })
    expect(third.label).toBe('discussion 3 of 3')

    const second = seatInstancePlan({
      seatId: 'codey',
      conversationId: 's2',
      chatRows: CODY_CHATS,
    })
    expect(second).toMatchObject({ index: 2, total: 2, secondary: true, overlay: '#2' })
  })

  it('carries the index rather than a bare hash, so two secondaries differ', () => {
    // #1902 asked for `#` and noted that four identical markers are as
    // indistinguishable as four plain faces. Two secondaries of one seat must
    // not render the same glyph, or the marker separates the first from the rest
    // and nothing else.
    const rows = [chat('codey', 's1', 1000), chat('codey', 's2', 2000), chat('codey', 's3', 3000)]
    const overlays = ['s2', 's3'].map(
      (id) => seatInstancePlan({ seatId: 'codey', conversationId: id, chatRows: rows }).overlay,
    )
    expect(overlays).toEqual(['#2', '#3'])
  })

  it('gives a seat with one chat nothing to draw, and still reports the total', () => {
    const plan = seatInstancePlan({
      seatId: 'codey',
      conversationId: 's1',
      chatRows: [CODY_CHATS[0]],
    })
    // `index` is 1 because it IS the first chat — placeable, just not numbered.
    // Keeping that consistent with the two-chat case is what makes `index: 0`
    // mean one thing only: this conversation is not one of the seat's chats.
    expect(plan).toMatchObject({ index: 1, total: 1, secondary: false, overlay: null })
  })

  it('ignores another seat\'s chats, in both directions', () => {
    // A mixed rail is the normal case. Counting every row on the machine would
    // number a seat's only chat `#3` because two other seats are talking.
    const rows = [...CODY_CHATS, ...OTHER_CHATS]
    expect(
      seatInstancePlan({ seatId: 'codey', conversationId: 's1', chatRows: rows }),
    ).toMatchObject({ index: 1, total: 2, overlay: null })
    expect(
      seatInstancePlan({ seatId: 'mira', conversationId: 's9', chatRows: rows }),
    ).toMatchObject({ index: 1, total: 1, overlay: null })
  })
})

describe('#1902 a team seat is membership, not duplication', () => {
  it('never carries a discussion number, however many rows the seat has', () => {
    const rows = [chat('squad', 'm1', 1000), chat('squad', 'm2', 2000), chat('squad', 'm3', 3000)]
    for (const sessionId of ['m1', 'm2', 'm3']) {
      const plan = seatInstancePlan({
        seatId: 'squad',
        conversationId: sessionId,
        chatRows: rows,
        kind: 'team',
      })
      expect(plan).toMatchObject({ secondary: false, overlay: null, label: null })
    }
  })

  it('is unaffected by the seat kind\'s spelling or case', () => {
    const rows = [chat('squad', 'm1', 1000), chat('squad', 'm2', 2000)]
    expect(
      seatInstancePlan({
        seatId: 'squad',
        conversationId: 'm2',
        chatRows: rows,
        kind: ' Team ',
      }).overlay,
    ).toBeNull()
    // And the same rows with no kind recorded are numbered, so the guard is the
    // kind and not a blanket refusal.
    expect(
      seatInstancePlan({ seatId: 'squad', conversationId: 'm2', chatRows: rows }).overlay,
    ).toBe('#2')
  })
})

describe('#1902 what it refuses to number', () => {
  it('draws nothing for a conversation with no chat row of its own', () => {
    // The unplaceable case. The seat has two chats, this conversation is not one
    // of them, and there is no index that would be true. `total` is still
    // reported because it is a fact about the seat.
    const plan = seatInstancePlan({
      seatId: 'codey',
      conversationId: 'not-a-chat-row',
      chatRows: CODY_CHATS,
    })
    expect(plan).toMatchObject({ index: 0, total: 2, secondary: false, overlay: null })
  })

  it('draws nothing without a seat, a conversation, or any chats at all', () => {
    const bare = [
      { seatId: '', conversationId: 's2', chatRows: CODY_CHATS },
      { seatId: 'codey', conversationId: '', chatRows: CODY_CHATS },
      { seatId: '   ', conversationId: '  ', chatRows: CODY_CHATS },
      { seatId: 'codey', conversationId: 's2', chatRows: [] },
      { seatId: 'codey', conversationId: 's2', chatRows: null },
      { seatId: 'codey', conversationId: 's2' },
    ]
    for (const input of bare) {
      expect(seatInstancePlan(input)).toMatchObject({ secondary: false, overlay: null, label: null })
    }
  })

  it('ignores malformed chat rows rather than numbering from them', () => {
    const rows = [
      null,
      { agentId: 'codey' },
      { agentId: 'codey', sessionId: '  ' },
      CODY_CHATS[1],
    ] as unknown as RailChatRow[]
    expect(
      seatInstancePlan({ seatId: 'codey', conversationId: 's2', chatRows: rows }),
    ).toMatchObject({ index: 1, total: 1, overlay: null })
  })

  it('numbers by creation order, so the same chats always produce the same number', () => {
    // Deliberately unsorted input: the number must be a property of the chats,
    // not of the array order the rail happened to hand over.
    const rows = [CODY_CHATS[1], CODY_CHATS[0]]
    expect(
      seatInstancePlan({ seatId: 'codey', conversationId: 's2', chatRows: rows }).overlay,
    ).toBe('#2')
    expect(
      seatInstancePlan({ seatId: 'codey', conversationId: 's1', chatRows: rows }).overlay,
    ).toBeNull()
  })

  it('breaks a same-instant tie by session id, so two chats are never one number', () => {
    const sameInstant = [chat('codey', 'b', 1000), chat('codey', 'a', 1000)]
    expect(
      seatInstancePlan({ seatId: 'codey', conversationId: 'a', chatRows: sameInstant }).overlay,
    ).toBeNull()
    expect(
      seatInstancePlan({ seatId: 'codey', conversationId: 'b', chatRows: sameInstant }).overlay,
    ).toBe('#2')
  })
})

describe('#1902 the numbering reads the rail\'s own chat rows', () => {
  it('numbers from what `addRailChatRow` actually stored', () => {
    // End to end through the store rather than a hand-built array, because the
    // store is what the rail writes and the whole point is that starting a second
    // chat changes what the face says.
    const key = 'swarm_rail_chat_rows'
    const before = window.localStorage.getItem(key)
    try {
      window.localStorage.removeItem(key)
      addRailChatRow(chat('codey', 's1', 1000))
      expect(seatInstancePlan({ seatId: 'codey', conversationId: 's1', chatRows: loadRailChatRows() }).overlay).toBeNull()

      addRailChatRow(chat('codey', 's2', 2000))
      expect(seatInstancePlan({ seatId: 'codey', conversationId: 's1', chatRows: loadRailChatRows() }).overlay).toBeNull()
      expect(seatInstancePlan({ seatId: 'codey', conversationId: 's2', chatRows: loadRailChatRows() }).overlay).toBe('#2')
    } finally {
      if (before === null) window.localStorage.removeItem(key)
      else window.localStorage.setItem(key, before)
    }
  })
})

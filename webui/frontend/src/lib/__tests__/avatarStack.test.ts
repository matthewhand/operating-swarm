import { describe, expect, it } from 'vitest'
import {
  STACK_FACE_LIMIT,
  TEAM_STACK_FACE_LIMIT,
  STACK_PULSE_MS,
  isAvatarStack,
  teamChatFaceStack,
  parseStartedAt,
  selectStackedFaces,
  stackAnimationDelayMs,
  teamSidepaneStack,
  markStackWorking,
  orderedFacesByRecency,
  type StackFace,
} from '../avatarStack'

function face(id: string, startedAt: number): StackFace {
  return { id, name: id, startedAt }
}

describe('avatarStack', () => {
  it('caps at 3 faces plus a remainder so #398 can reuse the same plan', () => {
    const five = [1, 2, 3, 4, 5].map((n) => face(`m${n}`, n * 100))
    const plan = selectStackedFaces(five)
    expect(STACK_FACE_LIMIT).toBe(3)
    expect(plan.faces).toHaveLength(3)
    expect(plan.remainder).toBe(2)
    expect(plan.faces.map((row) => row.id)).toEqual(['m5', 'm4', 'm3'])
  })

  it('caps team stacks at TEAM_STACK_FACE_LIMIT (2) with remainder for extras', () => {
    const four = [1, 2, 3, 4].map((n) => face(`m${n}`, n * 100))
    expect(TEAM_STACK_FACE_LIMIT).toBe(2)
    const plan = selectStackedFaces(four, TEAM_STACK_FACE_LIMIT)
    expect(plan.faces).toHaveLength(2)
    expect(plan.remainder).toBe(2)
    expect(plan.faces.map((row) => row.id)).toEqual(['m4', 'm3'])
  })

  it('#438: teamChatFaceStack keeps the chat target and counts the rest from the roster', () => {
    const five = [1, 2, 3, 4, 5].map((n) => face(`m${n}`, n * 100))
    // The remainder is the roster minus the one face — never the capped list
    // length, which would report +2 for a 5-member team.
    expect(teamChatFaceStack(five, 'm3').remainder).toBe(4)
    expect(teamChatFaceStack(five, 'm3').face?.id).toBe('m3')
    // #791: with no target, the MOST RECENTLY ACTIVE member leads.
    expect(teamChatFaceStack(five).face?.id).toBe('m5')
  })

  it('#438: teamChatFaceStack never invents a member', () => {
    const faces = [face('m1', 100), face('m2', 200)]
    // A stale chat-target id falls back to the most recent real face (#791)…
    expect(teamChatFaceStack(faces, 'ghost').face?.id).toBe('m2')
    expect(teamChatFaceStack(faces, '  ').face?.id).toBe('m2')
    // …and an empty roster yields no face at all rather than a placeholder.
    expect(teamChatFaceStack([], 'm1').face).toBeNull()
    expect(teamChatFaceStack([], 'm1').remainder).toBe(0)
  })

  it('#438: teamChatFaceStack matches on agentId too, and a one-member team has no remainder', () => {
    const faces = [{ ...face('m1', 100), agentId: 'blueprint-1' }, face('m2', 200)]
    expect(teamChatFaceStack(faces, 'blueprint-1').face?.id).toBe('m1')
    expect(teamChatFaceStack([face('only', 1)], 'only').remainder).toBe(0)
  })

  it('teamSidepaneStack (REQ-891): shows at most 3 faces with no remainder chip; preserves roster order when idle', () => {
    expect(STACK_FACE_LIMIT).toBe(3)

    const one = teamSidepaneStack([face('m1', 100)])
    expect(one.faces.map((f) => f.id)).toEqual(['m1'])
    expect(one.remainder).toBe(0)

    const two = teamSidepaneStack([1, 2].map((n) => face(`m${n}`, n * 100)))
    expect(two.faces.map((f) => f.id)).toEqual(['m1', 'm2'])
    expect(two.remainder).toBe(0)

    const three = teamSidepaneStack([1, 2, 3].map((n) => face(`m${n}`, n * 100)))
    expect(three.faces.map((f) => f.id)).toEqual(['m1', 'm2', 'm3'])
    expect(three.remainder).toBe(0)

    const four = teamSidepaneStack([1, 2, 3, 4].map((n) => face(`m${n}`, n * 100)))
    expect(four.faces.map((f) => f.id)).toEqual(['m1', 'm2', 'm3'])
    expect(four.remainder).toBe(0)

    const five = teamSidepaneStack([1, 2, 3, 4, 5].map((n) => face(`m${n}`, n * 100)))
    // Roster order preserved when idle — first 3 members, no remainder (+N) chip
    expect(five.faces.map((f) => f.id)).toEqual(['m1', 'm2', 'm3'])
    expect(five.remainder).toBe(0)
  })

  it('teamSidepaneStack (REQ-891, #2369): orders faces most-recently-active first when anyWorking is true, prioritizing active workers', () => {
    const five = [
      face('m1', 100),
      face('m2', 200),
      face('m3', 500),
      face('m4', 300),
      face('m5', 400),
    ]
    const working = teamSidepaneStack(five, true)
    // When all faces are idle, most recent startedAt desc: m3 (500), m5 (400), m4 (300)
    expect(working.faces.map((f) => f.id)).toEqual(['m3', 'm5', 'm4'])
    expect(working.remainder).toBe(0)

    // #2369: Active worker m2 sorts first ahead of idle members (even m3 with higher startedAt)
    const withWorkingFace = [
      face('m1', 100),
      { ...face('m2', 200), working: true },
      face('m3', 500),
    ]
    const autoWorking = teamSidepaneStack(withWorkingFace)
    expect(autoWorking.faces.map((f) => f.id)).toEqual(['m2', 'm3', 'm1'])
    expect(autoWorking.remainder).toBe(0)
  })

  it('staggers animation delay by startedAt so four faces do not lockstep', () => {
    const startedAt = [1_000, 1_200, 1_400, 1_600]
    const delays = startedAt.map((value) => stackAnimationDelayMs(value, startedAt[0]))
    expect(delays).toEqual([0, 200, 400, 600])
    expect(new Set(delays).size).toBe(4)
    expect(delays.every((ms) => ms < STACK_PULSE_MS)).toBe(true)
  })

  it('treats a single face with no remainder as not a stack', () => {
    expect(isAvatarStack(1, 0)).toBe(false)
    expect(isAvatarStack(2, 0)).toBe(true)
    expect(isAvatarStack(1, 1)).toBe(true)
  })

  it('#432 markStackWorking flags faces whose id is running', () => {
    const faces = [face('ada', 1), face('bea', 2)]
    const marked = markStackWorking(faces, (id) => id === 'bea')
    expect(marked.anyWorking).toBe(true)
    expect(marked.faces.map((row) => row.working)).toEqual([false, true])
    expect(markStackWorking(faces, () => false).anyWorking).toBe(false)
  })

  it('parses startedAt from a number, ISO string, or fallback index', () => {
    expect(parseStartedAt(1500, 9)).toBe(1500)
    expect(parseStartedAt('2020-01-01T00:00:00.000Z', 9)).toBe(Date.parse('2020-01-01T00:00:00.000Z'))
    expect(parseStartedAt(undefined, 4)).toBe(4)
  })

  describe('#2369: active-agent identity and sidepane animation ordering', () => {
    it('negative control: identifies actual worker when first roster item (e.g. grok_cli) is idle', () => {
      // Roster: [grok_cli, claude_cli, gemini_cli]
      // grok_cli is default talk-to / chat target, but claude_cli is the worker producing output.
      const roster: StackFace[] = [
        { id: 'grok_cli', name: 'Grok', startedAt: 100, working: false },
        { id: 'claude_cli', name: 'Claude', startedAt: 200, working: true },
        { id: 'gemini_cli', name: 'Gemini', startedAt: 50, working: false },
      ]

      // teamChatFaceStack must resolve to the active worker, NOT grok_cli
      const chatFace = teamChatFaceStack(roster, 'grok_cli')
      expect(chatFace.face?.id).toBe('claude_cli')
      expect(chatFace.face?.working).toBe(true)

      // orderedFacesByRecency must place claude_cli at index 0
      const recency = orderedFacesByRecency(roster)
      expect(recency[0]?.id).toBe('claude_cli')

      // teamSidepaneStack must place claude_cli at index 0
      const sidepane = teamSidepaneStack(roster)
      expect(sidepane.faces[0]?.id).toBe('claude_cli')
    })

    it('follows each roster member as turns hand off across workers', () => {
      const faces: StackFace[] = [
        { id: 'grok_cli', name: 'Grok', startedAt: 100, working: false },
        { id: 'claude_cli', name: 'Claude', startedAt: 200, working: false },
        { id: 'gemini_cli', name: 'Gemini', startedAt: 300, working: false },
      ]

      // Turn 1: grok_cli active
      const turn1 = faces.map((f) => ({ ...f, working: f.id === 'grok_cli' }))
      expect(teamChatFaceStack(turn1, 'grok_cli').face?.id).toBe('grok_cli')

      // Turn 2: handoff to claude_cli (grok_cli finished)
      const turn2 = faces.map((f) => ({ ...f, working: f.id === 'claude_cli' }))
      expect(teamChatFaceStack(turn2, 'grok_cli').face?.id).toBe('claude_cli')

      // Turn 3: handoff to gemini_cli (claude_cli finished)
      const turn3 = faces.map((f) => ({ ...f, working: f.id === 'gemini_cli' }))
      expect(teamChatFaceStack(turn3, 'grok_cli').face?.id).toBe('gemini_cli')

      // Turn 4: all completed / idle -> returns chat target grok_cli
      const turn4 = faces.map((f) => ({ ...f, working: false }))
      expect(teamChatFaceStack(turn4, 'grok_cli').face?.id).toBe('grok_cli')
    })

    it('resolves concurrent workers deterministically by recency and stable tie-breaker', () => {
      const concurrent: StackFace[] = [
        { id: 'worker_b', name: 'Worker B', startedAt: 300, working: true },
        { id: 'worker_a', name: 'Worker A', startedAt: 300, working: true },
        { id: 'worker_c', name: 'Worker C', startedAt: 400, working: true },
        { id: 'grok_cli', name: 'Grok', startedAt: 500, working: false },
      ]

      // worker_c is most recent (400). Between worker_a and worker_b (both 300), worker_a wins by localeCompare.
      const ordered = orderedFacesByRecency(concurrent)
      expect(ordered.map((f) => f.id)).toEqual(['worker_c', 'worker_a', 'worker_b', 'grok_cli'])

      const chat = teamChatFaceStack(concurrent)
      expect(chat.face?.id).toBe('worker_c')
    })

    it('selectStackedFaces prioritizes active workers into visible stack slots', () => {
      // 5 members, only 3 visible. Worker is at index 4 (m5), idle members at 0..3
      const faces: StackFace[] = [
        face('m1', 100),
        face('m2', 200),
        face('m3', 300),
        face('m4', 400),
        { ...face('m5', 50), working: true },
      ]
      const stack = selectStackedFaces(faces, 3)
      expect(stack.faces[0]?.id).toBe('m5')
      expect(stack.faces[0]?.working).toBe(true)
      expect(stack.remainder).toBe(2)
    })
  })
})

/**
 * `parseChatWsMessage` — the `handoff` frame contract.
 *
 * Cross-language: `swarm.core.turn_phase.emit_handoff` builds this payload and
 * `parseToolJsonFrame` reads it. The literal field names are pinned here rather
 * than shared, the same way `tests/core/test_turn_phase.py` pins
 * `CLIENT_TOOL_STATUSES` — if the producer or this parser changes, both files
 * must change together.
 */
import { describe, expect, it } from 'vitest'
import { parseChatWsMessage } from '../chatWs'

/** The exact payload `swarm.core.turn_phase.emit_handoff` puts on the wire. */
function frame(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: 'handoff',
    id: 'software_dev:handoff:cos->engineer:0',
    text: 'handoff: cos → engineer',
    from_agent: 'cos',
    to_agent: 'engineer',
    agent_id: 'software_dev',
    ...overrides,
  })
}

describe('handoff frames', () => {
  it('parses the producer payload', () => {
    expect(parseChatWsMessage(frame())).toEqual({
      kind: 'handoff',
      id: 'software_dev:handoff:cos->engineer:0',
      text: 'handoff: cos → engineer',
      fromAgent: 'cos',
      toAgent: 'engineer',
      agentId: 'software_dev',
    })
  })

  it('keeps the seat pair even when the label is lossy', () => {
    // "handoff → Engineer" cannot be parsed back into its two seats, so the
    // pair rides on the frame rather than being recovered from the text.
    const event = parseChatWsMessage(
      frame({ text: 'handoff → Engineer', from_agent: '', to_agent: 'Engineer' }),
    )
    expect(event).toMatchObject({ fromAgent: '', toAgent: 'Engineer' })
  })

  it('leaves agentId undefined when the seat is unknown', () => {
    const { agent_id: _dropped, ...withoutSeat } = JSON.parse(frame())
    expect(parseChatWsMessage(JSON.stringify(withoutSeat))).toMatchObject({
      agentId: undefined,
    })
  })

  it('is not mistaken for an HTML out-of-band partial', () => {
    // `parseToolJsonFrame` routes any `text` starting with `<` to the DOM
    // parser. A chrome line never starts with one, but the notice is a plain
    // string and the guard is worth pinning.
    expect(parseChatWsMessage(frame({ text: 'handoff: cos → engineer' })).kind).toBe('handoff')
  })

  it('downgrades a frame with no id to unknown', () => {
    // The client keys the notice row on `id`; without one there is nothing to
    // key on, so the frame is surfaced rather than half-rendered.
    expect(parseChatWsMessage(frame({ id: '' }))).toEqual({
      kind: 'unknown',
      raw: frame({ id: '' }),
    })
  })

  it('downgrades a frame with no text to unknown', () => {
    // No text means nothing was announced, so there is no notice to show.
    expect(parseChatWsMessage(frame({ text: '' })).kind).toBe('unknown')
  })

  it('is a distinct frame from tool_status, so a silent subtask cannot announce', () => {
    const tool = parseChatWsMessage(
      JSON.stringify({
        type: 'tool_status',
        id: 'c1',
        name: 'consult_engineer',
        status: 'running',
        agent_id: 'software_dev',
      }),
    )
    expect(tool.kind).toBe('tool_status')
    expect(tool).not.toHaveProperty('text')
  })

  it('leaves non-JSON payloads to the HTML parser', () => {
    expect(parseChatWsMessage('<div>hello</div>').kind).not.toBe('handoff')
  })
})
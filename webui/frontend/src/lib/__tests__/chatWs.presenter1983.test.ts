/**
 * The presenter reaches the client on the frame, and an unrecorded one does not.
 *
 * #1983 asks that a handoff's callee be recorded as the seat the operator is
 * addressed by. It rides the same final partial as the producer, in a separate
 * attribute, because producer and presenter are different facts that are allowed
 * to disagree — a seat graph answers as a node the operator never addressed.
 *
 * The unrecorded case is asserted as *absent* rather than empty, in the same test
 * as the recorded one: a blank value is what a client resolves by substituting the
 * seat it already has open, which is the defect the field removes.
 */

import { describe, expect, it } from 'vitest'

import { parseChatWsMessage } from '../chatWs'

const ID = 'message-response-abc123'
const CALLEE = 'engineer'

function finalFrame(attributes: string, body = ' the callee answer '): string {
  return `<div id="${ID}"${attributes} hx-swap-oob="true" class="assistant-message">${body}</div>`
}

describe('assistant_final presenter attribution', () => {
  it('lifts a named presenter and omits the key when none is recorded', () => {
    expect(parseChatWsMessage(finalFrame(` data-speaker-agent-id="${CALLEE}"`))).toEqual({
      kind: 'assistant_final',
      id: ID,
      text: 'the callee answer',
      speakerAgentId: CALLEE,
    })

    const unrecorded = parseChatWsMessage(finalFrame(''))
    expect(unrecorded.kind).toBe('assistant_final')
    expect('speakerAgentId' in unrecorded).toBe(false)
  })

  it('reads the producer and the presenter as two independent facts', () => {
    // The shape that matters: a seat graph's node produced the text while the
    // operator is still talking to the seat. One reader for both would make this
    // impossible to express, which is the conflation the two fields remove.
    expect(
      parseChatWsMessage(
        finalFrame(` data-produced-by="${CALLEE}" data-speaker-agent-id="sdlc_handoff"`),
      ),
    ).toMatchObject({ producedBy: CALLEE, speakerAgentId: 'sdlc_handoff' })

    // And the reverse: an aggregate row has no producer but a known presenter.
    const aggregate = parseChatWsMessage(
      finalFrame(` data-speaker-agent-id="demo-sdlc-pipeline"`, ' BA: brief '),
    ) as Record<string, unknown>
    expect(aggregate.speakerAgentId).toBe('demo-sdlc-pipeline')
    expect('producedBy' in aggregate).toBe(false)
  })

  it('treats a blank presenter as absent and a padded one as trimmed', () => {
    expect(parseChatWsMessage(finalFrame(` data-speaker-agent-id="${CALLEE}"`))).toMatchObject({
      speakerAgentId: CALLEE,
    })
    for (const value of ['', '   ']) {
      expect(
        'speakerAgentId' in parseChatWsMessage(finalFrame(` data-speaker-agent-id="${value}"`)),
      ).toBe(false)
    }
    expect(
      parseChatWsMessage(finalFrame(` data-speaker-agent-id="  ${CALLEE}  "`)),
    ).toMatchObject({ speakerAgentId: CALLEE })
  })

  it('carries the presenter through the JSON-wrapped transport too', () => {
    expect(
      parseChatWsMessage(
        JSON.stringify({ text: finalFrame(` data-speaker-agent-id="${CALLEE}"`) }),
      ),
    ).toMatchObject({ kind: 'assistant_final', speakerAgentId: CALLEE })
  })

  it('adds nothing to a final frame that carries neither', () => {
    expect(parseChatWsMessage(finalFrame(''))).toEqual({
      kind: 'assistant_final',
      id: ID,
      text: 'the callee answer',
    })
  })
})
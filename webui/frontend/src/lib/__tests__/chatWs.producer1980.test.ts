/**
 * The producer reaches the client on the frame, and an unnameable one does not.
 *
 * #1980 asks that a row's producer be carried on the wire so a live row and a
 * rehydrated one agree. The server encodes it as `data-produced-by` on the final
 * assistant partial, and `parseChatWsMessage` has to lift it onto the event.
 *
 * The second half matters more than the first. A parser that always set
 * `producedBy` — to `''` when the attribute was missing — would hand a client
 * "present, and empty", and the natural next step is to resolve that empty value
 * into whatever seat the page currently has selected. That is the exact defect
 * this work exists to remove.
 *
 * Every test here asserts **both** directions, named and absent. A negative
 * assertion alone is true on the pre-fix tree for the wrong reason — the
 * attribute did not exist to be dropped — so it proves nothing and would let a
 * parser that never reads the attribute ship green. Pairing is why these tests
 * fail before the change and not merely pass after it.
 */

import { describe, expect, it } from 'vitest'

import { parseChatWsMessage } from '../chatWs'

const ID = 'message-response-abc123'

function finalFrame(attributes: string, body = ' the answer '): string {
  return `<div id="${ID}"${attributes} hx-swap-oob="true" class="assistant-message">${body}</div>`
}

function startFrame(attributes: string): string {
  return `<div id="message-list" hx-swap-oob="beforeend"><div id="${ID}" class="assistant-message"${attributes}></div></div>`
}

describe('assistant_final producer attribution', () => {
  it('lifts a named producer and omits the key when the frame names nobody', () => {
    expect(parseChatWsMessage(finalFrame(' data-produced-by="engineer"'))).toEqual({
      kind: 'assistant_final',
      id: ID,
      text: 'the answer',
      producedBy: 'engineer',
    })

    const unnamed = parseChatWsMessage(finalFrame(''))
    expect(unnamed.kind).toBe('assistant_final')
    // Absent, not ''. An always-set '' would satisfy a check written against
    // `{producedBy: ''}` while still giving the client something to resolve.
    expect('producedBy' in unnamed).toBe(false)
  })

  it('treats a blank producer as absent and a padded one as trimmed', () => {
    expect(parseChatWsMessage(finalFrame(' data-produced-by="engineer"'))).toMatchObject({
      producedBy: 'engineer',
    })
    for (const value of ['', '   ']) {
      expect('producedBy' in parseChatWsMessage(finalFrame(` data-produced-by="${value}"`))).toBe(false)
    }
    expect(parseChatWsMessage(finalFrame(' data-produced-by="  engineer  "'))).toMatchObject({
      producedBy: 'engineer',
    })
  })

  it('carries the producer through the JSON-wrapped transport too', () => {
    expect(
      parseChatWsMessage(JSON.stringify({ text: finalFrame(' data-produced-by="tester"') })),
    ).toMatchObject({ kind: 'assistant_final', producedBy: 'tester' })
    expect(
      'producedBy' in parseChatWsMessage(JSON.stringify({ text: finalFrame('') })),
    ).toBe(false)
  })

  it('adds exactly one property to a final frame and nothing to a producerless one', () => {
    // The over-reach guard, paired so it is not vacuous: the fix must not add a
    // key to frames carrying no producer, or every existing consumer of this
    // event sees a new property on the hot path.
    expect(parseChatWsMessage(finalFrame(''))).toEqual({
      kind: 'assistant_final',
      id: ID,
      text: 'the answer',
    })
    const named = parseChatWsMessage(finalFrame(' data-produced-by="engineer"')) as Record<
      string,
      unknown
    >
    const bare = parseChatWsMessage(finalFrame('')) as Record<string, unknown>
    expect(Object.keys(named).filter((key) => !(key in bare))).toEqual(['producedBy'])
  })

  it('attributes the final frame of a row but never its start frame', () => {
    // The start partial is rendered before the run, so on a seat graph the
    // answering seat is not known yet: attributing it there would be either
    // wrong or blank. The contrast is the assertion.
    expect(parseChatWsMessage(startFrame(' data-produced-by="engineer"'))).toEqual({
      kind: 'assistant_start',
      id: ID,
    })
    expect(parseChatWsMessage(finalFrame(' data-produced-by="engineer"'))).toMatchObject({
      kind: 'assistant_final',
      producedBy: 'engineer',
    })
  })

  it('attributes the final frame of a row but never a streaming chunk', () => {
    // A chunk is a text fragment appended into a row the final will attribute.
    // It has nothing to add, and stamping it mid-stream risks disagreeing with
    // the final value.
    expect(
      parseChatWsMessage(
        `<div hx-swap-oob="beforeend:#${ID}" data-produced-by="engineer">partial</div>`,
      ),
    ).toEqual({ kind: 'assistant_chunk', id: ID, text: 'partial' })
    expect(parseChatWsMessage(finalFrame(' data-produced-by="engineer"'))).toMatchObject({
      kind: 'assistant_final',
      producedBy: 'engineer',
    })
  })
})
/**
 * The parse memo's observable contract.
 *
 * `parseMessageArtifacts` is a memo over one primitive, so there is no
 * invalidation to get wrong — the key IS the value. What can still go wrong is
 * a consumer editing the shared record, or a cache that grows without bound and
 * evicts the settled turns a streaming reply is sitting next to. Both are
 * asserted here on behaviour, not on the implementation.
 *
 * FAIL-BEFORE: the parser is called once per distinct text. With the memo
 * removed and `parseMessageArtifacts` delegating straight to
 * `extractThinkingBlock`, "is called once across two reads of the same text"
 * fails at 2.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../messageArtifacts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../messageArtifacts')>()
  return { ...actual, extractThinkingBlock: vi.fn(actual.extractThinkingBlock) }
})

import { extractThinkingBlock } from '../messageArtifacts'
import {
  __messageArtifactsMemoBound,
  __resetMessageArtifactsMemoForTests,
  parseMessageArtifacts,
} from '../messageArtifactsMemo'

const parse = extractThinkingBlock as unknown as ReturnType<typeof vi.fn>
const parseCalls = () => parse.mock.calls.length

beforeEach(() => {
  __resetMessageArtifactsMemoForTests()
  parse.mockClear()
})

describe('one parse per distinct text', () => {
  it('parses a text once no matter how many readers ask for it', () => {
    const text = '┃ Build ╹▀▀▀▀ 35.3K (4%) ctrl+p commands\nThe answer is 42.'
    const first = parseMessageArtifacts(text)
    const second = parseMessageArtifacts(text)
    const third = parseMessageArtifacts(text)

    expect(parseCalls()).toBe(1)
    // Identity, not just equality: the two readers share one record.
    expect(second).toBe(first)
    expect(third).toBe(first)
  })

  it('reuses the record for a different string object with the same characters', () => {
    // A new reference holding the same characters is the shape of every
    // re-render in this app: the value did not change, so the answer cannot.
    const built = ['The answer ', 'is 42.'].join('')
    const first = parseMessageArtifacts(built)
    expect(parseMessageArtifacts(built.slice())).toBe(first)
    expect(parseCalls()).toBe(1)
  })

  it('re-parses when the text itself changes', () => {
    const first = parseMessageArtifacts('<think>weighing it</think>Answer A.')
    const second = parseMessageArtifacts('<think>weighing it</think>Answer B.')

    expect(parseCalls()).toBe(2)
    // A changed value is a different key, so this is a fresh record, not the
    // first one edited in place.
    expect(second).not.toBe(first)
    expect(second.body).toBe('Answer B.')
    expect(first.body).toBe('Answer A.')
  })

  it('re-parses when a text is edited back to something it already held', () => {
    const a = 'Answer A.'
    const b = 'Answer B.'
    parseMessageArtifacts(a)
    parseMessageArtifacts(b)
    expect(parseCalls()).toBe(2)
    parseMessageArtifacts(a)
    // A is still cached — the cache is keyed on value, not on recency of edits.
    expect(parseCalls()).toBe(2)
  })
})

describe('the cached record cannot be edited by a reader', () => {
  it('is frozen, so a reader that tries to write to it fails instead of poisoning the next reader', () => {
    const text = '<think>reasoning</think>Body.'
    const first = parseMessageArtifacts(text)
    expect(Object.isFrozen(first)).toBe(true)

    // The declared type is still mutable, so only the runtime freeze stops
    // this. In a module (strict mode) the write throws rather than landing.
    expect(() => {
      first.body = 'tampered'
    }).toThrow(TypeError)
    expect(() => {
      first.thinking = 'invented'
    }).toThrow(TypeError)

    // The next reader sees the real parse, not the attempt.
    const second = parseMessageArtifacts(text)
    expect(second).toBe(first)
    expect(second.body).toBe('Body.')
    expect(second.thinking).toBe('reasoning')
  })
})

describe('the cache is bounded, and evicts the right things', () => {
  it('does not grow past its bound', () => {
    for (let i = 0; i < __messageArtifactsMemoBound + 40; i += 1) {
      parseMessageArtifacts(`turn ${i}`)
    }
    // Re-reading the most recent turn is free; re-reading the oldest is not,
    // which is exactly what "bounded" means.
    const callsAfterFill = parseCalls()
    parseMessageArtifacts(`turn ${__messageArtifactsMemoBound + 39}`)
    expect(parseCalls()).toBe(callsAfterFill)
    parseMessageArtifacts('turn 0')
    expect(parseCalls()).toBe(callsAfterFill + 1)
  })

  it('keeps a settled turn cached through a burst of new texts', () => {
    // A streaming turn produces one brand-new text per chunk forever. If the
    // burst were allowed to evict the settled turns, every chunk would re-parse
    // the whole transcript and the memo would buy nothing during exactly the
    // workload it exists for.
    const settled = '┃ Build ╹▀▀▀▀ 35.3K (4%) ctrl+p commands\nA settled assistant turn.'
    parseMessageArtifacts(settled)
    const settledParses = () =>
      parse.mock.calls.filter((call) => call[0] === settled).length
    expect(settledParses()).toBe(1)

    const chunks = __messageArtifactsMemoBound * 3
    for (let chunk = 0; chunk < chunks; chunk += 1) {
      // The settled turn is re-read on every render, exactly as the row loop
      // does — that read is what keeps it freshest.
      parseMessageArtifacts(settled)
      parseMessageArtifacts(`streaming partial answer, chunk ${chunk} ▀▀▀▀`)
    }

    // The settled turn was re-read on every one of those renders and parsed
    // exactly once, the whole time. The burst itself is one parse per chunk,
    // which is unavoidable: those texts have never been seen.
    expect(settledParses()).toBe(1)
    expect(parseCalls()).toBe(1 + chunks)
    expect(parseMessageArtifacts(settled).body).toBe('A settled assistant turn.')
  })
})

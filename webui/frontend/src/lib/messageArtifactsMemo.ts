/**
 * One parse per distinct message text, shared by every reader of that text.
 *
 * `extractThinkingBlock` is a pure function of a string, but it is not cheap:
 * it walks every line of the message looking for terminal chrome, so a
 * 60-line CLI reply costs a fraction of a millisecond. Two readers want the
 * answer on the same render — the transcript row asks whether the turn has a
 * thinking block (to decide the reaction button) and the bubble asks for the
 * cleaned body — and the list re-renders on every streamed token, so the same
 * settled turns were being re-parsed once per token for nothing.
 *
 * The key IS the input, so there is nothing to invalidate: a text that has not
 * changed cannot have a different answer, and a text that has changed is a
 * different key. That is the whole staleness argument — there is no separate
 * identity that could drift from the value.
 *
 * Two details make this safe rather than merely fast:
 *
 * - The returned record is frozen, and both of its payloads are strings, so a
 *   cached value handed to a consumer cannot be edited in place and poison the
 *   next reader. A shared object that a consumer may mutate is a latent bug,
 *   not a cache.
 * - The map is bounded and ordered by recency, so a streaming turn — which
 *   produces one brand-new text per chunk, forever — evicts its own superseded
 *   deltas rather than the settled turns, which are re-read on every render and
 *   therefore stay freshest.
 */
import { extractThinkingBlock, type ParsedMessageArtifacts } from './messageArtifacts'

/**
 * Roughly two screens of transcript. Big enough that every settled turn on
 * screen stays cached across a whole turn of streaming, small enough that the
 * superseded deltas of a long stream cannot accumulate.
 */
const MAX_CACHED_TEXTS = 256

/** Keyed by the exact message text; insertion order is least-recently-used first. */
const cache = new Map<string, ParsedMessageArtifacts>()

/**
 * The memoized parse. Returns the same frozen record for the same text, and a
 * fresh one for text it has not seen.
 */
export function parseMessageArtifacts(rawText: string): ParsedMessageArtifacts {
  const cached = cache.get(rawText)
  if (cached) {
    // Re-insert to make insertion order track recency. A settled turn is read on
    // every render, so it is re-inserted on every render and is never the
    // eviction victim; a delta that has been superseded is not read again.
    cache.delete(rawText)
    cache.set(rawText, cached)
    return cached
  }

  const parsed: ParsedMessageArtifacts = Object.freeze(extractThinkingBlock(rawText))
  cache.set(rawText, parsed)
  if (cache.size > MAX_CACHED_TEXTS) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  return parsed
}

/**
 * Test hook: drop the cache so a case cannot inherit a previous one's parses.
 *
 * Deliberately NOT called from the global setup file: that file is evaluated
 * before a test's `vi.mock` registry is installed, so importing this module
 * there would bind the real parser and silently defeat any test that counts
 * parses. Suites that assert on parse counts reset in their own `beforeEach`.
 * Suites that do not care are unaffected — the cache is keyed on the value, so
 * a shared entry can only save work, never change an answer.
 */
export function __resetMessageArtifactsMemoForTests(): void {
  cache.clear()
}

/** Test hook: the bound, so the eviction path can be asserted rather than assumed. */
export const __messageArtifactsMemoBound = MAX_CACHED_TEXTS

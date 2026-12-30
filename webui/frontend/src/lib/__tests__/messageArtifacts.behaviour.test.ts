/**
 * Behaviour lock for the artifact stripper — a NON-REGRESSION GUARD.
 *
 * `stripProviderArtifacts` / `extractThinkingBlock` produce the exact strings
 * the transcript renders, and the per-line fast paths (a hoisted gauge regexp,
 * a Set for the box-drawing alphabet, a counting pipe scan instead of an
 * allocation) rewrite the *predicates*, not the contract. This pins the
 * contract for every shape the stripper was written for, so a constant-factor
 * rewrite cannot quietly change what the user sees.
 *
 * It passes before and after that rewrite by construction — it is the
 * comparison baseline, not a fail-before proof. The fail-before proofs for the
 * parse memo are in `messageArtifacts.memo.test.ts`.
 */
import { describe, expect, it } from 'vitest'
import { extractThinkingBlock, stripProviderArtifacts } from '../messageArtifacts'

interface ParsedCase {
  name: string
  input: string
  body: string
  thinking: string | null
  hasArtifacts: boolean
}

const PARSED_CASES: ParsedCase[] = [
  {
    name: 'herdr "| | summary of conversation |" header, no separator',
    input: `| | summary of conversation |
Here is the actual conversation summary:
- Point 1`,
    body: `Here is the actual conversation summary:
- Point 1`,
    thinking: null,
    hasArtifacts: true,
  },
  {
    name: 'herdr summary header followed by a table separator',
    input: `| | Summary of Conversation |
|---|---|
The conversation focused on the backend refactor.`,
    body: 'The conversation focused on the backend refactor.',
    thinking: null,
    hasArtifacts: true,
  },
  {
    name: 'a real markdown table is left alone',
    input: `| Column 1 | Column 2 |
|---|---|
| Value 1 | Value 2 |`,
    body: `| Column 1 | Column 2 |
|---|---|
| Value 1 | Value 2 |`,
    thinking: null,
    hasArtifacts: false,
  },
  {
    name: 'a pure box-drawing line is chrome',
    input: `Before the run.
┃┃┃┃┃┃┃┃
After the run.`,
    // A chrome line is removed from the list, not blanked, so the body closes
    // the gap rather than leaving an empty line behind.
    body: `Before the run.
After the run.`,
    thinking: null,
    hasArtifacts: true,
  },
  {
    name: 'a gauge line with a status marker is chrome',
    input: `Deploying now.
┃ ┃ ┃ ┃ Build GLM-5.3-Flash ╹▀▀▀▀ 35.3K (4%) ctrl+p commands
Done.`,
    body: `Deploying now.
Done.`,
    thinking: null,
    hasArtifacts: true,
  },
  {
    name: 'a bare gauge run with no status marker is still chrome',
    input: `Progress follows.
╹▀▀▀▀▀▀▀▀▀▀
All green.`,
    body: `Progress follows.
All green.`,
    thinking: null,
    hasArtifacts: true,
  },
  {
    name: 'a fenced code block keeps every artifact it contains',
    input: `Here is the frame:

\`\`\`text
| | summary of conversation |
┃ ┃ ┃ ┃ Build GLM ╹▀▀▀▀ 35.3K (4%) ctrl+p commands
ctrl+c to exit
\`\`\`

That is the frame.`,
    body: `Here is the frame:

\`\`\`text
| | summary of conversation |
┃ ┃ ┃ ┃ Build GLM ╹▀▀▀▀ 35.3K (4%) ctrl+p commands
ctrl+c to exit
\`\`\`

That is the frame.`,
    thinking: null,
    // Nothing outside the fence changed, so the rendered body is byte-identical
    // to the input: the code block protected every artifact it contained, and
    // there is nothing left to report as stripped.
    hasArtifacts: false,
  },
  {
    name: '<think> reasoning block is lifted out of the body',
    input: `<think>
Evaluating options A and B.
Option A is cleaner.
</think>
We recommend option A.`,
    body: 'We recommend option A.',
    thinking: `Evaluating options A and B.
Option A is cleaner.`,
    hasArtifacts: true,
  },
  {
    name: 'herdr pipe-style thinking block is lifted out of the body',
    input: `| | summary of conversation |
| Thinking: The user is asking for a summary.
| I should review previous messages.

Here is the summary:
1. Checked models`,
    body: `Here is the summary:
1. Checked models`,
    thinking: `The user is asking for a summary.
I should review previous messages.`,
    hasArtifacts: true,
  },
  {
    name: 'plain prose is returned untouched',
    input: 'Just a standard assistant message.',
    body: 'Just a standard assistant message.',
    thinking: null,
    hasArtifacts: false,
  },
  {
    // A line that OPENS with a rail glyph is classified as chrome, so a
    // paragraph that happens to start with a box character is dropped. Pinned
    // because the fast paths touch exactly this predicate.
    name: 'a paragraph opening with a rail glyph is chrome',
    input: `Ready.
│ Deploy notes: the rollout is paused pending review.
Fin.`,
    body: `Ready.
Fin.`,
    thinking: null,
    hasArtifacts: true,
  },
  {
    // The same glyph NOT at the start of the line: no status marker, no
    // leading-rail shape, so the line survives. This is the negative half of
    // the pair above — together they pin "contains a box glyph" from
    // "starts with a rail glyph".
    name: 'a paragraph with an inline rail glyph and no status marker survives',
    input: 'Deployed │ ok',
    body: 'Deployed │ ok',
    thinking: null,
    hasArtifacts: false,
  },
]

describe('extractThinkingBlock — the exact rendered value for each input shape', () => {
  it.each(PARSED_CASES)('pins $name', ({ input, body, thinking, hasArtifacts }) => {
    const parsed = extractThinkingBlock(input)
    expect({ body: parsed.body, thinking: parsed.thinking, hasArtifacts: parsed.hasArtifacts }).toEqual({
      body,
      thinking,
      hasArtifacts,
    })
  })

  it('drops a 5000-character run of box-drawing chrome entirely', () => {
    const chrome = '─'.repeat(5000)
    const parsed = extractThinkingBlock(`Prose survives.\n${chrome}\nAnd this too.`)
    expect(parsed.body).toBe('Prose survives.\nAnd this too.')
    expect(parsed.thinking).toBeNull()
  })
})

/**
 * The gauge regexp is shared between lines, so a `lastIndex` left mid-string by
 * one call would silently skip the next. `String.prototype.replace` with a
 * global regexp rewinds `lastIndex` around the call, so sharing is correct —
 * but only for `.replace`. These two cases are the canary for that: a message
 * with TWO gauge lines (a shared non-global `.test()` would only match the
 * first) and a long interleaved sequence of calls (a drifting `lastIndex`
 * would alternate).
 */
describe('shared gauge regexp has no lastIndex drift', () => {
  const TWO_GAUGE_LINES = `Head line.
┃ Build ╹▀▀▀▀ 35.3K (4%) ctrl+p commands
Middle line.
╹▀▀▀▀▀▀▀▀▀▀ 88% 
Tail line.`

  it('strips both gauge lines from one message', () => {
    expect(stripProviderArtifacts(TWO_GAUGE_LINES)).toBe('Head line.\nMiddle line.\nTail line.')
  })

  it('stays stable across many interleaved calls', () => {
    const expected = stripProviderArtifacts(TWO_GAUGE_LINES)
    for (let i = 0; i < 200; i += 1) {
      // Interleave an unrelated strip so any leaked lastIndex is exercised by
      // a call that is not the one being asserted on.
      stripProviderArtifacts('╹▀▀▀▀ 5%\nnoise')
      stripProviderArtifacts('┃ Build ╹▀▀▀▀ 1% ctrl+p commands')
      expect(stripProviderArtifacts(TWO_GAUGE_LINES)).toBe(expected)
    }
  })
})

/**
 * The box-drawing alphabet is matched as a set membership test rather than a
 * 40-way `includes` sweep. This walks the whole alphabet and asserts each
 * character is recognised — and that lookalikes that are NOT in the alphabet
 * are not — which is the equivalence the rewrite has to preserve.
 */
describe('box-drawing alphabet membership', () => {
  const BOX_DRAWING_CHARS =
    '─━│┃┄┅┆┇┈┉├┝┞┟┠┯┰┱┲┴┵┶┷┸┼╀╁╂╃╄╅╆╇╈╉╊╋'

  it('recognises every character in the alphabet', () => {
    for (const glyph of BOX_DRAWING_CHARS) {
      const parsed = extractThinkingBlock(`Head.\n${glyph} Build 12%\nTail.`)
      expect({ glyph, body: parsed.body }).toEqual({ glyph, body: 'Head.\nTail.' })
    }
  })

  it('does not recognise a glyph outside the alphabet', () => {
    for (const glyph of ['-', '=', '~', '#', '>']) {
      const parsed = extractThinkingBlock(`Head.\n${glyph} Build 12%\nTail.`)
      expect({ glyph, body: parsed.body }).toEqual({
        glyph,
        body: `Head.\n${glyph} Build 12%\nTail.`,
      })
    }
  })

  it('keeps a pipe-delimited line that is a real table row, and a one-pipe line', () => {
    // The row test needs two pipes, and a trimmed line that both starts and ends
    // with a pipe has two of them unless it is the single character `|`. The
    // threshold is therefore unobservable from the outside on its own; what is
    // observable, and what this pins, is the outcome on both sides — a two-pipe
    // row is content and survives, and a one-pipe line is not a table row and
    // survives too (it then has to clear the chrome checks on its own).
    const onePipe = extractThinkingBlock('Head.\n| single\nTail.')
    expect(onePipe.body).toBe('Head.\n| single\nTail.')

    const twoPipes = extractThinkingBlock('Head.\n| a | b |\nTail.')
    expect(twoPipes.body).toBe('Head.\n| a | b |\nTail.')

    // A two-pipe line that also carries a rail glyph is chrome, not content —
    // the table-row test excludes it from the content path, and the chrome
    // checks then drop it.
    const railTable = extractThinkingBlock('Head.\n┃ a | b ┃ 12%\nTail.')
    expect(railTable.body).toBe('Head.\nTail.')
  })
})

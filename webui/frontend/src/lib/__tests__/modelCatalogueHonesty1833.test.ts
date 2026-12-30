/**
 * #1833 — the model catalog's honesty about what it knows.
 *
 * Three failures are pinned here, each of which was live before this change and
 * each of which is invisible to a DOM assertion:
 *
 * 1. **An inferred 0..1 vector is not a declaration.** `resolve_traits` infers
 *    `intelligence: 0.3` from the substring `instruct` in a model id, and a flat
 *    `0.5` for a model nothing matches. Both arrived in the same wire fields a
 *    declared value uses, so the catalog printed `intelligence 30%` for a model
 *    nobody measured. `traits_declared: false` now says so, and the axes are
 *    dropped here — **at the projection**, so there is no code path that can draw
 *    the number even if a caller forgets to check.
 * 2. **A capability is declared, not-declared, or unknown — three answers.**
 *    Collapsing any two of them is the bug the REQ names (`?? true`). So
 *    `declaredCapabilities` returns three distinguishable states and there is
 *    deliberately **no brand- or name-derived fallback anywhere in this file** —
 *    the negative assertions below are the reason.
 * 3. **The warning is at assignment time and names the axis.** Not a toast after a
 *    failed send, and not a block: the operator is told which capability is
 *    unmet before the write happens.
 *
 * A context window survives an undeclared trait vector, because it is read off the
 * profile rather than inferred from a name — that distinction is asserted too, so
 * a future "simplification" that drops everything together is caught.
 */
import { describe, expect, it } from 'vitest'
import {
  CAPABILITY_AXES,
  CAPABILITY_LABELS,
  catalogueRows,
  declaredCapabilities,
  declaredTraits,
  unmetCapabilityWarning,
  type CatalogueProfileInput,
} from '../modelCatalogue'

const VLLM: CatalogueProfileInput = {
  id: 'local-llama',
  model: 'llama-3.1-70b-instruct-q4_k_m',
  owned_by: 'vllm',
}

describe('declared traits, and the difference between a measurement and a guess', () => {
  it('drops the numeric axes when the backend says it inferred them', () => {
    // What the wire actually carries for a vLLM connection that declared nothing:
    // three confident numbers synthesised from the substring `instruct`.
    const row = { ...VLLM, intelligence: 0.3, speed: 0.85, cost: 0.88, traits_declared: false }
    expect(declaredTraits(row)).toBeNull()
  })

  it('keeps them when the backend says it declared them', () => {
    const row = { ...VLLM, intelligence: 0.93, traits_declared: true }
    expect(declaredTraits(row)).toMatchObject({ intelligence: 0.93 })
  })

  it('reads an older server — which omitted the flag — as declaring', () => {
    // Absent is not "unknown": before #1833 every published vector was a
    // declaration, and treating absence as unknown would blank out a good row on
    // every deployment that has not upgraded.
    expect(declaredTraits({ ...VLLM, intelligence: 0.93 })).toMatchObject({ intelligence: 0.93 })
  })

  it('still shows a declared context window beside an undeclared trait vector', () => {
    const row = { ...VLLM, context_length: 128000, intelligence: 0.3, traits_declared: false }
    expect(declaredTraits(row)).toEqual({ contextLength: 128000 })
  })

  it('carries the provenance onto the row so the palette cannot second-guess it', () => {
    const [row] = catalogueRows({ profiles: [{ ...VLLM, intelligence: 0.3, traits_declared: false, traits_source: 'name_hint' }] })
    expect(row?.traitsDeclared).toBe(false)
    expect(row?.traitsSource).toBe('name_hint')
    expect(row?.traits).toBeUndefined()
  })
})

describe('capabilities: three answers, and no fourth', () => {
  it('reads a stated yes and a stated no', () => {
    expect(declaredCapabilities({ capabilities: { vision: true, tools: false } })).toEqual({
      declared: true,
      axes: { vision: true, tools: false },
    })
  })

  it('leaves an unstated axis out rather than calling it false', () => {
    const result = declaredCapabilities({ capabilities: { vision: false } })
    expect(result.declared).toBe(true)
    expect(result.axes).toEqual({ vision: false })
    expect('tools' in result.axes).toBe(false)
    expect('citations' in result.axes).toBe(false)
  })

  it('says unknown when nothing at all was declared', () => {
    const nothing: CatalogueProfileInput[] = [
      {},
      { capabilities: undefined },
      { capabilities: {} },
      { capabilities: [] as unknown as Record<string, never> },
    ]
    for (const profile of nothing) {
      expect(declaredCapabilities(profile)).toEqual({ declared: false, axes: {} })
    }
    expect(declaredCapabilities(null)).toEqual({ declared: false, axes: {} })
  })

  it('never infers a capability from a vendor brand or a model name', () => {
    // The anti-goal as an assertion. Every one of these rows is a real model whose
    // vendor is well known; none of them was annotated, so none of them may claim
    // vision. A brand- or substring-derived default here is exactly the OWUI
    // `?? true` the REQ says to beat.
    const known: CatalogueProfileInput[] = [
      { owned_by: 'openai', model: 'gpt-4o' },
      { owned_by: 'anthropic', model: 'claude-sonnet-5' },
      { owned_by: 'google', model: 'gemini-3-pro' },
      { owned_by: 'vllm', model: 'llama-3.1-70b-instruct-q4_k_m' },
      { owned_by: 'ollama', model: 'llava-1.6' },
    ]
    for (const profile of known) {
      const result = declaredCapabilities(profile)
      expect(result.declared, JSON.stringify(profile)).toBe(false)
      expect(result.axes).toEqual({})
    }
  })

  it('ignores an axis outside the three the REQ names', () => {
    const result = declaredCapabilities({
      capabilities: { vision: true, reasoning: true, audio: false },
    } as unknown as CatalogueProfileInput)
    expect(result.axes).toEqual({ vision: true })
    expect(CAPABILITY_AXES).toEqual(['vision', 'tools', 'citations'])
  })

  it('only turns a real declaration into a row capability', () => {
    const [declared] = catalogueRows({
      profiles: [{ id: 'a', name: 'A', capabilities: { tools: true } }],
    })
    expect(declared?.capabilities).toEqual({ tools: true })
    const [unannotated] = catalogueRows({ profiles: [{ id: 'b', name: 'B' }] })
    expect(unannotated?.capabilities).toBeUndefined()
  })

  it('gives every axis a name for the badge and for the warning sentence', () => {
    expect(CAPABILITY_LABELS.vision.short).toBe('Vision')
    expect(CAPABILITY_LABELS.vision.off).toBe('No vision')
    expect(CAPABILITY_LABELS.tools.long).toBe('tool use')
    for (const axis of CAPABILITY_AXES) expect(CAPABILITY_LABELS[axis].long).toBeTruthy()
  })
})

describe('the warning fires before the write and names the capability', () => {
  it('names the unmet axis', () => {
    expect(unmetCapabilityWarning({ capabilities: { tools: false } }, ['tools'])).toBe(
      'This model declares no tool use.',
    )
  })

  it('names several at once rather than hiding the second', () => {
    const message = unmetCapabilityWarning(
      { capabilities: { vision: false, tools: false } },
      ['vision', 'tools'],
    )
    expect(message).toContain('vision')
    expect(message).toContain('tool use')
  })

  it('stays quiet when the model declares what it needs', () => {
    expect(unmetCapabilityWarning({ capabilities: { tools: true } }, ['tools'])).toBeNull()
  })

  it('stays quiet when nobody has said anything about the axis', () => {
    // Unknown is not a failure. Warning on every unannotated model would train an
    // operator to ignore the warning, which is worse than not warning at all.
    expect(unmetCapabilityWarning({}, ['tools'])).toBeNull()
    expect(unmetCapabilityWarning({ capabilities: { vision: true } }, ['tools'])).toBeNull()
  })

  it('stays quiet when nothing is required', () => {
    expect(unmetCapabilityWarning({ capabilities: { tools: false } }, [])).toBeNull()
    expect(unmetCapabilityWarning(null, ['tools'])).toBeNull()
  })
})

/**
 * #2558 — one-shot subagents take a short LLM task name, or a 2–3 word
 * Title-case fallback derived from the prompt. Persona names are not used.
 */
import { describe, expect, it } from 'vitest'
import { deriveSubagentNameFromPrompt, resolveSubagentName } from '../subagentName'

describe('resolveSubagentName', () => {
  it('keeps a short LLM-given task name', () => {
    expect(resolveSubagentName({ name: 'Tv native', prompt: 'Clarify ControlsGuide logic' })).toBe(
      'Tv native',
    )
    expect(resolveSubagentName({ name: 'Web controls', id: 'sub-1' })).toBe('Web controls')
    expect(resolveSubagentName({ name: 'Web input' })).toBe('Web input')
  })

  it('falls back to a 2–3 word Title-case name derived from the prompt', () => {
    expect(
      resolveSubagentName({
        prompt: 'Implement a fixed button placement for the composer row.',
      }),
    ).toBe('Fixed Button')
    expect(
      resolveSubagentName({
        name: '',
        task: 'Review the login form accessibility and contrast.',
      }),
    ).toBe('Login Form')
    expect(deriveSubagentNameFromPrompt('Capture buffer frames from the preview pipeline')).toBe(
      'Capture Buffer',
    )
  })

  it('does not treat the raw id or a persona/role label as a usable name', () => {
    expect(
      resolveSubagentName({
        name: 'sub-uuid-1',
        id: 'sub-uuid-1',
        prompt: 'Inspect remote input event history for dropped keys.',
      }),
    ).toBe('Remote Input')
    expect(
      resolveSubagentName({
        name: 'Codey',
        prompt: 'Write the source controls adapter notes.',
      }),
    ).toBe('Source Controls')
    expect(
      resolveSubagentName({
        name: 'engineer',
        role: 'engineer',
        prompt: 'Draft concept docs for the pipeline review.',
      }),
    ).toBe('Concept Docs')
  })

  it('stays within two or three words', () => {
    const derived = deriveSubagentNameFromPrompt(
      'Please carefully implement the complete end-to-end web input handling path',
    )
    const words = derived.split(/\s+/)
    expect(words.length).toBeGreaterThanOrEqual(2)
    expect(words.length).toBeLessThanOrEqual(3)
  })
})

/**
 * Bang and orbit marks sit above or beside the sphere. DaisyUI's
 * `.avatar > div` clip and the working-chip / rail face boxes must not
 * eat them — overflow on those wrappers is a geometry property, not a
 * comment.
 */
import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'

const css = fs.readFileSync(path.resolve(__dirname, '../../index.css'), 'utf-8')

function ruleContainsOverflowVisible(selector: string): boolean {
  return css.split('}').some((block) => {
    const [head, body] = block.split('{')
    if (!head || !body) return false
    const selectors = head
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(',')
      .map((part) => part.trim())
    return selectors.includes(selector) && /overflow:\s*visible/.test(body)
  })
}

describe('state-effect overflow', () => {
  it('lets bang overflow the daisyUI avatar clip, the working chip, and the rail face', () => {
    expect(ruleContainsOverflowVisible('.avatar:has(.os-animated-avatar)')).toBe(true)
    expect(ruleContainsOverflowVisible('.avatar:has(.os-animated-avatar) > div')).toBe(true)
    expect(ruleContainsOverflowVisible('.os-composer-working__avatar:has(.os-animated-avatar)')).toBe(
      true,
    )
    expect(ruleContainsOverflowVisible('.os-agent-row__avatar-slot:has(.os-animated-avatar)')).toBe(
      true,
    )
  })
})

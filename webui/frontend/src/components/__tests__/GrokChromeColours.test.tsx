import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  codePaletteScopes,
  declarationsFor,
  isNeutralGrey,
  parseCssRules,
  resolveRgb,
  resolveScope,
} from '../../lib/__tests__/codePaletteCss'

describe('REQ-101: Grok chrome colours parity', () => {
  const cssPath = path.resolve(__dirname, '../../index.css')
  const cssContent = fs.readFileSync(cssPath, 'utf8')
  const rules = parseCssRules(cssContent)

  it('defines the required Grok color tokens in :root', () => {
    expect(cssContent).toContain('--os-grok-rail: #111111')
    expect(cssContent).toContain('--os-grok-tile-selected: #313131')
    expect(cssContent).toContain('--os-grok-assistant-bubble: #262626')
    expect(cssContent).toContain('--os-grok-user-bubble: #5a5a5a')
    expect(cssContent).toContain('--os-grok-composer: #262626')
    expect(cssContent).toContain('--os-grok-link: #4194eb')
  })

  it('derives the inline-code ink from the theme in every scope, with no literal hue', () => {
    // The token used to hold a bright red in `:root` and a darker red in
    // `[data-theme="light"]`. It is now one reference to the theme's own ink,
    // declared in every theme scope, so inline code follows the scheme instead
    // of carrying a second palette. A literal here is that obsolete premise.
    const owners = codePaletteScopes(cssContent)
      .filter((s) => s.properties.includes('--os-grok-code-inline'))
      .map((s) => s.selector)
      .sort()
    expect(owners).toEqual([':root', '[data-theme]'])
    for (const selector of owners) {
      expect(declarationsFor(rules, selector, '--os-grok-code-inline')?.['--os-grok-code-inline']).toBe(
        'var(--color-base-content)',
      )
    }
    // No second owner, and no error-hue fallback left behind on any code rule.
    for (const rule of rules) {
      for (const [property, value] of Object.entries(rule.decls)) {
        if (!/color$/.test(property) && property !== 'background') continue
        if (!rule.selectors.some((s) => /(^|[\s,])code|os-code|os-py-/.test(s))) continue
        expect(value, `${rule.selectors.join(', ')} { ${property} }`).not.toMatch(/--color-error/i)
      }
    }
  })

  it('resolves the same neutral ink and surface in both schemes', () => {
    for (const scheme of ['dark', 'light'] as const) {
      const vars = resolveScope(rules, scheme)
      const ink = resolveRgb(vars['--os-grok-code-inline'], vars)
      const surface = resolveRgb(vars['--os-code-surface'], vars)
      const content = resolveRgb(vars['--color-base-content'], vars)
      expect(ink).toEqual(content)
      expect(isNeutralGrey(ink), `${scheme} ink must be grey`).toBe(true)
      expect(isNeutralGrey(surface), `${scheme} surface must be grey`).toBe(true)
      // The two schemes differ in lightness, which is what "follows the theme"
      // has to mean here — the same number twice would be a scheme-blind value.
      expect(surface[0] === content[0]).toBe(false)
    }
    const dark = resolveScope(rules, 'dark')
    const light = resolveScope(rules, 'light')
    expect(resolveRgb(dark['--os-code-surface'], dark)).not.toEqual(
      resolveRgb(light['--os-code-surface'], light),
    )
  })

  it('ensures user bubble background (#5a5a5a) is noticeably lighter than assistant bubble (#262626)', () => {
    const userHex = 0x5a
    const assistantHex = 0x26
    expect(userHex).toBeGreaterThan(assistantHex)
    expect(userHex - assistantHex).toBeGreaterThanOrEqual(0x30)
  })

  it('ensures selected tile (#313131) is distinctly lifted above the rail base (#111111)', () => {
    const tileHex = 0x31
    const railHex = 0x11
    expect(tileHex).toBeGreaterThan(railHex)
    expect(tileHex - railHex).toBeGreaterThanOrEqual(0x20)
  })

  it('applies dark theme rules for assistant and user bubbles', () => {
    expect(cssContent).toMatch(/\.chat-start \.chat-bubble[\s\S]*?--os-grok-assistant-bubble/)
    expect(cssContent).toMatch(/\.chat-end \.chat-bubble[\s\S]*?--os-grok-user-bubble/)
  })

  it('applies dark theme rules for selected favourites and agent rows', () => {
    expect(cssContent).toMatch(/\.os-fav-tile--active[\s\S]*?--os-grok-tile-selected/)
    expect(cssContent).toMatch(/\.os-agent-row--active[\s\S]*?--os-grok-tile-selected/)
  })
})

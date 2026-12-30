import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { declarationsFor, parseCssRules } from './codePaletteCss'

describe('chat readability', () => {
  const indexCss = fs.readFileSync(path.resolve(__dirname, '../../index.css'), 'utf8')
  const indexRules = parseCssRules(indexCss)
  const historyCss = fs.readFileSync(
    path.resolve(__dirname, '../../components/subagentHistory.css'),
    'utf8',
  )
  const historyRules = parseCssRules(historyCss)

  it('gives transcript headings a size step above body text', () => {
    expect(declarationsFor(indexRules, '.os-chat-md h1', 'font-size')?.['font-size']).toBe('1.25rem')
    expect(declarationsFor(indexRules, '.chat-md h1', 'font-size')?.['font-size']).toBe('1.25rem')
    expect(declarationsFor(indexRules, '.os-chat-md h2', 'font-size')?.['font-size']).toBe('1.2rem')
    expect(declarationsFor(indexRules, '.os-chat-md h3', 'font-size')).toBeNull()
  })

  it('paints the team glyph from the content token', () => {
    const color = declarationsFor(indexRules, '.os-agent-team-icon', 'color')?.color
    expect(color).toBe('color-mix(in srgb, var(--color-base-content) 80%, transparent)')
    expect(color).not.toMatch(/#[0-9a-fA-F]{3,8}/)
  })

  it('centres the section folder dialog and caps the lightbox to the viewport', () => {
    expect(declarationsFor(indexRules, '.os-modal', 'position')?.position).toBe('fixed')
    expect(declarationsFor(indexRules, '.os-modal-box', 'max-height')?.['max-height']).toBe(
      'min(85dvh, var(--os-viewport-h))',
    )
    expect(declarationsFor(indexRules, '.os-msg-lightbox__img', 'max-height')?.['max-height']).toBe(
      'min(92dvh, calc(var(--os-viewport-h) - 5.5rem))',
    )
    const close = declarationsFor(indexRules, '.os-msg-lightbox__close')
    expect(close?.width).toBe('2.75rem')
    expect(close?.height).toBe('2.75rem')
    expect(close?.top).toBe('0.75rem')
    expect(close?.right).toBe('0.9rem')
  })

  it('paints tool chips and rail status from tokens', () => {
    const hex = /#[0-9a-fA-F]{3,8}/
    for (const selector of [
      '.os-tool-status--memory',
      '.os-tool-status--search',
      '.os-tool-status--terminal',
      '.os-tool-status--file',
      '.os-rail-hostname-icon.text-error',
      '.os-rail-update-chrome--local',
      '.os-rail-update-chrome--upstream',
    ]) {
      const color = declarationsFor(indexRules, selector, 'color')?.color
      expect(color, selector).toMatch(/^color-mix\(/)
      expect(color, selector).not.toMatch(hex)
    }
  })

  it('keeps a visible ring on a focused subagent history row', () => {
    const outline = declarationsFor(
      historyRules,
      '.os-subagent-history__row:focus-visible',
      'outline',
    )?.outline
    expect(outline).toBe('2px solid var(--color-primary)')
  })
})

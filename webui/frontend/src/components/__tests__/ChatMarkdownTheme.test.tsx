import { afterEach, describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import fs from 'node:fs'
import path from 'node:path'
import { ChatBubbleBody } from '../ChatMessageBubble'
import {
  codePaletteScopes,
  contrastRatio,
  declarationsFor,
  isNeutralGrey,
  parseCssRules,
  resolveRgb,
  resolveScope,
  type Rgb,
  type Scheme,
} from '../../lib/__tests__/codePaletteCss'

const cssPath = path.resolve(__dirname, '../../index.css')
const css = fs.readFileSync(cssPath, 'utf8')
const rules = parseCssRules(css)

const SAMPLE_MD = [
  'Prose with `inline` and a [link](https://example.com/docs).',
  '',
  '> quoted note',
  '',
  '| Col | Val |',
  '| --- | --- |',
  '| a | 1 |',
  '',
  '```',
  'plain fence line',
  '```',
  '',
  '```python',
  '# a generated comment',
  'def hello():',
  '    return "ok"',
  '```',
  '',
  '---',
].join('\n')

function markdownCssContract(source: string): string {
  const start = source.indexOf('/* REQ-804: in-bubble markdown')
  expect(start).toBeGreaterThanOrEqual(0)
  const end = source.indexOf('/* Large dashboard action cards', start)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end)
}

function chromeCssContract(source: string): string {
  const start = source.indexOf('/* REQ-804: in-bubble chrome')
  expect(start).toBeGreaterThanOrEqual(0)
  return source.slice(start)
}

/**
 * Resolve the code palette for an element, optionally one that carries its own
 * `data-theme` while the root keeps `rootScheme` — the app shell's shape, and
 * the shape a `:root`-only palette gets wrong.
 */
function palette(scheme: Scheme, rootScheme: Scheme = scheme) {
  return resolveScope(rules, rootScheme, rootScheme === scheme ? undefined : scheme)
}

function rgb(vars: Record<string, string>, property: string): Rgb {
  return resolveRgb(vars[property], vars)
}

/** The colour a code rule paints, resolved through the same palette. */
function ruleColour(vars: Record<string, string>, selector: string, property: string): Rgb {
  const decls = declarationsFor(rules, selector, property)
  expect(decls, `${selector} must declare ${property}`).not.toBeNull()
  return resolveRgb(decls![property], vars)
}

function describeRgb(value: Rgb): string {
  return `rgb(${value.map((c) => Math.round(c)).join(', ')})`
}

function report(label: string, ink: Rgb, surface: Rgb): string {
  return `${label}: ink ${describeRgb(ink)} on ${describeRgb(surface)} = ${contrastRatio(
    ink,
    surface,
  ).toFixed(2)}:1`
}

/** WCAG AA for normal-size text. */
const AA_NORMAL_TEXT = 4.5

afterEach(() => {
  document.documentElement.removeAttribute('data-theme')
  document.documentElement.removeAttribute('style')
})

describe('REQ-804: chat markdown follows data-theme tokens', () => {
  it('keeps the #464 chrome tokens, and derives the code ink from the theme instead of a literal hue', () => {
    expect(css).toContain('--os-grok-link: #4194eb')
    const link = declarationsFor(rules, ':root', '--os-grok-link')
    expect(link?.['--os-grok-link']).toBe('#4194eb')
    const lightLink = declarationsFor(rules, '[data-theme="light"]', '--os-grok-link')
    expect(lightLink?.['--os-grok-link']).toBe('var(--color-primary)')

    // The ink is a token reference, not a colour. A literal here is the
    // obsolete bright-red premise, so the assertion is that no literal exists.
    for (const selector of [':root', '[data-theme]', '[data-theme="light"]']) {
      const ink = declarationsFor(rules, selector, '--os-grok-code-inline')
      if (ink) expect(ink['--os-grok-code-inline']).toBe('var(--color-base-content)')
    }
    const ink = declarationsFor(rules, '[data-theme]', '--os-grok-code-inline')
    expect(ink?.['--os-grok-code-inline']).toBe('var(--color-base-content)')
  })

  it('styles markdown chrome with DaisyUI / Grok variables, not bare #fff/#000', () => {
    const mdCss = markdownCssContract(css)
    expect(mdCss).toContain('.chat-md a')
    expect(mdCss).toContain('.os-chat-md a')
    expect(mdCss).toContain('var(--os-grok-link')
    expect(mdCss).toContain('.chat-md code:not(pre code)')
    expect(mdCss).toContain('.chat-md pre')
    expect(mdCss).toContain('.chat-md blockquote')
    expect(mdCss).toContain('.chat-md table')
    expect(mdCss).toContain('.chat-md th')
    expect(mdCss).toContain('.chat-md hr')
    expect(mdCss).not.toMatch(/#fff(?:fff)?\b/i)
    expect(mdCss).not.toMatch(/#000(?:000)?\b/i)
    expect(css).not.toMatch(/\.os-code-python\s*\{[^}]*#101218/)
    expect(css).not.toMatch(/\.os-code-python\s*\{[^}]*#d6deeb/)
  })

  it('no code rule reaches for the error hue, in either scheme', () => {
    const codeSelectors = [
      '.chat-md code:not(pre code)',
      '.os-chat-md code:not(pre code)',
      '.chat-md pre',
      '.os-chat-md pre',
      '.os-code',
      '.os-code-python',
      '.chat-md pre code',
      '.os-chat-md pre code',
      '.os-py-kw',
      '.os-py-str',
      '.os-py-cmt',
      '.os-py-com',
      '.os-py-num',
      '.os-py-fn',
      '.os-py-dec',
      '.os-py-bi',
    ]
    for (const selector of codeSelectors) {
      const decls = declarationsFor(rules, selector)
      expect(decls, `${selector} must exist`).not.toBeNull()
      for (const [property, value] of Object.entries(decls!)) {
        expect(value, `${selector} { ${property} }`).not.toMatch(/--color-error|#f[0-9a-f]{2,5}\b/i)
      }
    }
    // The obsolete per-scheme light copy of the Python highlight is gone: a
    // hue there would survive every token rewrite above and only show in light.
    expect(codePaletteScopes(css).some((s) => s.selector.startsWith('[data-theme="light"] .os-py')))
      .toBe(false)
  })

  it('themes status, prior-history, suggestion, and support chrome with DaisyUI tokens', () => {
    expect(css).toContain('.os-chat-status')
    expect(css).toMatch(/\.os-chat-status[\s\S]*?var\(--color-base-content\)/)
    expect(css).toContain('.os-suggestion-chip')
    expect(css).toMatch(/\.os-suggestion-chip[\s\S]*?var\(--color-base-content\)/)
    const chrome = chromeCssContract(css)
    expect(chrome).toContain('.os-handoff-chip')
    expect(chrome).toContain('.os-briefing-popover')
    expect(chrome).toContain('.os-question-card')
    expect(chrome).toContain('.os-question-choice')
    expect(chrome).toContain('.os-attach-chip')
    expect(chrome).toContain('.os-chat-gap')
    expect(chrome).toContain('.os-chat-new')
    expect(chrome).toContain('var(--color-base-content)')
    expect(chrome).not.toMatch(/#fff(?:fff)?\b/i)
    expect(chrome).not.toMatch(/#000(?:000)?\b/i)
  })

  it('renders markdown nodes that the themed chat-md selectors target', () => {
    render(<ChatBubbleBody text={SAMPLE_MD} streaming={false} />)
    const root = screen.getByTestId('chat-md')
    expect(root).toHaveClass('chat-md')
    expect(root.querySelector('code:not(pre code)')).toBeTruthy()
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.com/docs')
    expect(root.querySelector('blockquote')).toBeTruthy()
    expect(root.querySelector('table')).toBeTruthy()
    expect(root.querySelector('hr')).toBeTruthy()
    // An unlabelled fence and a Python fence are separate pre elements, and the
    // Python one carries the generated highlight the palette has to reach.
    expect(root.querySelectorAll('pre')).toHaveLength(2)
    expect(root.querySelector('pre.os-code')).toBeTruthy()
    expect(root.querySelector('pre.os-code-python')).toBeTruthy()
    expect(root.querySelector('.os-py-kw')).toBeTruthy()
    expect(root.querySelector('.os-py-cmt')?.textContent).toBe('# a generated comment')
  })

  it.each(['light', 'dark'] as Scheme[])(
    'resolves grey code ink and a grey surface in %s, at AA for normal text',
    (scheme) => {
      const vars = palette(scheme)
      const measured: string[] = []

      const inlineSurface = rgb(vars, '--os-code-surface')
      const inlineInk = rgb(vars, '--os-grok-code-inline')
      const fenceSurface = ruleColour(vars, '.os-code', 'background')
      const fenceInk = ruleColour(vars, '.chat-md pre code', 'color')
      const fenceTextInk = ruleColour(vars, '.chat-md pre', 'color')
      const commentInk = ruleColour(vars, '.os-py-com', 'color')

      for (const [label, ink, surface] of [
        ['inline code', inlineInk, inlineSurface],
        ['fence surface rule', fenceInk, fenceSurface],
        ['fence pre ink', fenceTextInk, fenceSurface],
        ['python comment', commentInk, fenceSurface],
      ] as const) {
        const line = report(`${scheme} ${label}`, ink, surface)
        measured.push(line)
        expect(isNeutralGrey(ink), `${line} — ink must be grey`).toBe(true)
        expect(isNeutralGrey(surface), `${line} — surface must be grey`).toBe(true)
        expect(contrastRatio(ink, surface), `${line} — needs ${AA_NORMAL_TEXT}:1`).toBeGreaterThanOrEqual(
          AA_NORMAL_TEXT,
        )
      }
      // Inline code and a fence share one palette, so their surfaces are the
      // same colour rather than two greys that happen to both be readable.
      expect(inlineSurface).toEqual(fenceSurface)
      expect(inlineInk).toEqual(fenceInk)
      expect(commentInk).not.toEqual(fenceInk)
      // Four measured pairs, and each one printed above in its own failure
      // message — the numbers exist whether or not this expectation holds.
      expect(measured).toHaveLength(4)
    },
  )
  it('a nested light scope resolves light greys under a dark root', () => {
    // The shell mounts its own `data-theme`, so this chain is reachable: a dark
    // document with a light subtree. A palette declared only in `:root` is
    // substituted there and arrives here already resolved dark.
    const darkRoot = palette('dark')
    const nestedLight = palette('light', 'dark')
    const rootLight = palette('light')

    expect(rgb(darkRoot, '--os-code-surface')).not.toEqual(rgb(rootLight, '--os-code-surface'))
    expect(rgb(nestedLight, '--os-code-surface')).toEqual(rgb(rootLight, '--os-code-surface'))
    expect(rgb(nestedLight, '--os-grok-code-inline')).toEqual(rgb(rootLight, '--os-grok-code-inline'))
    expect(rgb(nestedLight, '--os-code-muted-ink')).toEqual(rgb(rootLight, '--os-code-muted-ink'))

    const surface = rgb(nestedLight, '--os-code-surface')
    const ink = rgb(nestedLight, '--os-grok-code-inline')
    const comment = rgb(nestedLight, '--os-code-muted-ink')
    expect(isNeutralGrey(surface)).toBe(true)
    expect(isNeutralGrey(ink)).toBe(true)
    expect(contrastRatio(ink, surface)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT)
    expect(contrastRatio(comment, surface)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT)
    // Grey on grey means dark ink on a light surface here. A stale dark-scope
    // value would be pale ink on a dark surface — ink lighter than the surface
    // it sits on — and the inversion is what makes the defect visible.
    expect(ink).toEqual(rgb(rootLight, '--color-base-content'))
    expect(ink[0]).toBeLessThan(surface[0])
    expect(surface[0]).toBeGreaterThan(rgb(darkRoot, '--os-code-surface')[0])
  })

  it('pins the fence ink on the fence’s own code child, so no descendant rule can recolour it', () => {
    for (const scheme of ['light', 'dark'] as Scheme[]) {
      const vars = palette(scheme)
      const child = ruleColour(vars, '.chat-md pre code', 'color')
      const pre = ruleColour(vars, '.chat-md pre', 'color')
      expect(report(`${scheme} fence child vs pre ink`, child, pre)).toBeDefined()
      expect(child).toEqual(pre)
      expect(ruleColour(vars, '.os-chat-md pre code', 'color')).toEqual(pre)
    }
    // The child rule has to exist as a rule, not merely as a mention.
    expect(declarationsFor(rules, '.chat-md pre code', 'color')).not.toBeNull()
    expect(declarationsFor(rules, '.chat-md pre code', 'background')).not.toBeNull()
  })

  it('keeps one palette scope, unconditioned, so a new owner cannot appear unnoticed', () => {
    const scopes = codePaletteScopes(css)
    const codeScopes = scopes.filter((s) =>
      s.properties.some((p) => p === '--os-code-surface' || p === '--os-code-muted-ink'),
    )
    // Exactly two: the dark daisyUI theme block's base colours are reported
    // separately, so the palette itself lives in `:root` and `[data-theme]`
    // only — one declaration, reachable from every theme scope.
    expect(codeScopes.map((s) => s.selector).sort()).toEqual([':root', '[data-theme]'])
    for (const scope of scopes) {
      expect(scope.context, `${scope.selector} must not sit inside an at-rule`).toEqual([])
    }
  })

  it('keeps the generated highlight’s font emphasis, which is what now distinguishes it', () => {
    expect(declarationsFor(rules, '.os-py-kw', 'font-weight')?.['font-weight']).toBe('600')
    expect(declarationsFor(rules, '.os-py-cmt', 'font-style')?.['font-style']).toBe('italic')
    expect(declarationsFor(rules, '.os-py-com', 'font-style')?.['font-style']).toBe('italic')
  })
})

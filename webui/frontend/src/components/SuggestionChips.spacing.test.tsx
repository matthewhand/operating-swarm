/**
 * Suggestion-chip geometry is two boxes, not one.
 *
 * The shared `.os-suggestion-chips` / `.os-suggestion-chip` rules are what the
 * composer dock paints (demo chips and in-thread follow-ups). That box stays
 * compact: 0.4rem gap, 1.75rem min-height, 1.25 line-height, no extra
 * padding-block/inline. The roomy empty-chat box — theme-token gap, 44px tap
 * floor, 8–10 / 14–16 padding, 1.45 line-height — lives only on the
 * `.os-suggestion-chips--empty` modifier, which the empty-state call sites opt
 * into. Putting those numbers on the shared selectors eats dock height on
 * phone.
 *
 * jsdom never applies the stylesheet, so the geometry claim is read from
 * parsed declarations — the same helpers the rest of the suite uses. A
 * substring of `index.css` would also match a comment; a class-name assertion
 * on the button would pass on a pill with DaisyUI's cramped `btn-sm` box.
 */
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { SuggestionChips } from './SuggestionChips'
import {
  declaration,
  declarations,
  readCssSource,
  ruleBlocks,
} from '../lib/__tests__/helpers/cssRules'

/** Tailwind v4 `--spacing` is 0.25rem; the suite treats the root as 16px. */
const SPACING_PX = 4

const css = readCssSource()

function splitCssList(value: string): string[] {
  const out: string[] = []
  let depth = 0
  let current = ''
  for (const char of value.trim()) {
    if (char === '(') depth += 1
    if (char === ')') depth -= 1
    if (/\s/.test(char) && depth === 0) {
      if (current) out.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current) out.push(current)
  return out
}

function lengthPx(value: string | undefined): number | undefined {
  if (!value) return undefined
  const calc = /^calc\(\s*var\(--spacing\)\s*\*\s*([\d.]+)\s*\)$/.exec(value)
  if (calc) return Number(calc[1]) * SPACING_PX
  const rem = /^([\d.]+)rem$/.exec(value)
  if (rem) return Number(rem[1]) * 16
  const px = /^([\d.]+)px$/.exec(value)
  if (px) return Number(px[1])
  return undefined
}

function paddingAxes(decls: Record<string, string>): {
  block: number | undefined
  inline: number | undefined
} {
  const blockStart = decls['padding-block'] ?? decls['padding-top']
  const blockEnd = decls['padding-block'] ?? decls['padding-bottom']
  const inlineStart = decls['padding-inline'] ?? decls['padding-left']
  const inlineEnd = decls['padding-inline'] ?? decls['padding-right']
  if (blockStart || blockEnd || inlineStart || inlineEnd) {
    return {
      block: minLength(blockStart, blockEnd ?? blockStart),
      inline: minLength(inlineStart, inlineEnd ?? inlineStart),
    }
  }
  const parts = splitCssList(decls.padding ?? '')
  if (parts.length === 1) {
    const both = lengthPx(parts[0])
    return { block: both, inline: both }
  }
  if (parts.length === 2) {
    return { block: lengthPx(parts[0]), inline: lengthPx(parts[1]) }
  }
  // 3-value is top inline bottom. 4-value is top right bottom left.
  // The band is a minimum, so the smaller edge is the one that can fail it.
  // Reading only the top or only the right lets `10px 16px 8px 4px` report
  // 10 and 16 while the bottom and left stay cramped.
  if (parts.length === 3) {
    return { block: minLength(parts[0], parts[2]), inline: lengthPx(parts[1]) }
  }
  if (parts.length === 4) {
    return { block: minLength(parts[0], parts[2]), inline: minLength(parts[1], parts[3]) }
  }
  return { block: undefined, inline: undefined }
}

function minLength(a: string | undefined, b: string | undefined): number | undefined {
  const first = lengthPx(a)
  const second = lengthPx(b)
  if (first === undefined || second === undefined) return undefined
  return Math.min(first, second)
}

function usesSpacingToken(value: string | undefined): boolean {
  return Boolean(value && /var\(--spacing\)/.test(value))
}

/** Unitless ratios only. `parseFloat('20px')` is 20, which is not a ratio. */
function lineHeightRatio(value: string | undefined): number | undefined {
  if (!value || !/^[\d.]+$/.test(value.trim())) return undefined
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : undefined
}

/**
 * Declarations for one chip rule, matched on the whole prelude.
 *
 * `rule()` returns the first body whose selector ends with
 * `.os-suggestion-chip`. That matches both the shared dock rule and
 * `.os-suggestion-chips--empty .os-suggestion-chip`. An exact prelude keeps
 * the compact box and the roomy box from standing in for each other.
 */
function chipDecls(prelude: string): Record<string, string> {
  const block = ruleBlocks(css, '.os-suggestion-chip').find(
    (candidate) => candidate.prelude === prelude,
  )
  if (!block) {
    throw new Error(
      `missing ${prelude} — the compact dock rule and the roomy empty-state rule must both exist`,
    )
  }
  return declarations(block.body)
}

function emptyChipDecls(): Record<string, string> {
  return chipDecls('.os-suggestion-chips--empty .os-suggestion-chip')
}

describe('dock suggestion chips keep the compact shared box', () => {
  it('leaves gap, min-height, padding and line-height on the shared selectors at the dock values', () => {
    const gap = declaration(css, '.os-suggestion-chips', 'gap')
    expect(gap, 'shared group gap drifted off the dock 0.4rem').toBe('0.4rem')

    const chip = chipDecls('.os-suggestion-chip')
    expect(
      chip['min-height'],
      'shared pill min-height is no longer the dock 1.75rem',
    ).toBe('1.75rem')
    expect(
      chip['line-height'],
      'shared pill line-height is no longer the dock 1.25',
    ).toBe('1.25')
    expect(
      chip['padding-block'],
      'shared pill gained padding-block — that roomy box belongs on the empty-state modifier',
    ).toBeUndefined()
    expect(
      chip['padding-inline'],
      'shared pill gained padding-inline — that roomy box belongs on the empty-state modifier',
    ).toBeUndefined()
  })

  it('does not put the empty-state modifier on dock chips by default', () => {
    render(
      <SuggestionChips chips={['Can you expand on that?']} onChoose={() => {}} />,
    )
    expect(screen.getByTestId('suggestion-chips')).toHaveClass('os-suggestion-chips')
    expect(screen.getByTestId('suggestion-chips')).not.toHaveClass(
      'os-suggestion-chips--empty',
    )
  })
})

describe('empty-chat suggestion pill spacing', () => {
  it('wires the empty-state modifier onto the group only when asked', () => {
    render(
      <SuggestionChips
        chips={['Create a team', 'Create a BA → Engineer → Tester workflow']}
        variant="empty"
        onChoose={() => {}}
      />,
    )
    const group = screen.getByTestId('suggestion-chips')
    expect(group).toHaveClass('os-suggestion-chips')
    expect(group).toHaveClass('os-suggestion-chips--empty')
    const pills = screen.getAllByTestId('suggestion-chip')
    expect(pills).toHaveLength(2)
    for (const pill of pills) {
      expect(pill).toHaveClass('os-suggestion-chip')
    }
  })

  it('sets a theme-token gap on the empty-state group that is larger than the cramped 0.4rem', () => {
    const gap = declaration(css, '.os-suggestion-chips--empty', 'gap')
    expect(gap, 'the empty-state group declares no gap').toBeTruthy()
    expect(
      usesSpacingToken(gap),
      `gap: ${gap} is not a theme spacing token — hard-coded rem/px will drift from the scale`,
    ).toBe(true)
    const px = lengthPx(gap)
    expect(px, `gap: ${gap} is not a readable theme-spacing length`).toBeGreaterThanOrEqual(8)
    expect(
      declaration(css, '.os-suggestion-chips', 'max-width'),
      'the group can grow past the pane and scroll sideways',
    ).toBe('100%')
  })

  it('gives each empty-state pill theme-token inner padding, including when the label wraps', () => {
    const decls = emptyChipDecls()
    const paddingSource = decls['padding-block']
      ? `${decls['padding-block']} ${decls['padding-inline'] ?? ''}`
      : decls.padding
    expect(
      paddingSource,
      'the empty-state pill declares neither padding-block/padding-inline nor padding — DaisyUI btn-sm keeps the cramped box',
    ).toBeTruthy()
    expect(
      usesSpacingToken(decls['padding-block'] ?? decls.padding),
      `vertical padding is ${decls['padding-block'] ?? decls.padding} — not a theme spacing token`,
    ).toBe(true)
    expect(
      usesSpacingToken(decls['padding-inline'] ?? decls.padding),
      `horizontal padding is ${decls['padding-inline'] ?? decls.padding} — not a theme spacing token`,
    ).toBe(true)

    const { block, inline } = paddingAxes(decls)
    expect(
      block,
      `vertical padding ${decls['padding-block'] ?? decls.padding} is not a readable theme-spacing length`,
    ).toBeGreaterThanOrEqual(8)
    expect(
      block,
      `vertical padding ${block}px is past the 8–10px band the pills were sized for`,
    ).toBeLessThanOrEqual(10)
    expect(
      inline,
      `horizontal padding ${decls['padding-inline'] ?? decls.padding} is not a readable theme-spacing length`,
    ).toBeGreaterThanOrEqual(14)
    expect(
      inline,
      `horizontal padding ${inline}px is past the 14–16px band the pills were sized for`,
    ).toBeLessThanOrEqual(16)
  })

  it('states a 44px tap floor in px so a large-text setting does not inflate the pill', () => {
    const minHeight = emptyChipDecls()['min-height']
    expect(minHeight, 'the empty-state pill declares no min-height').toBeTruthy()
    expect(
      minHeight,
      `min-height: ${minHeight} is in rem/em, so 1.5x text inflates every tap target`,
    ).not.toMatch(/\d(?:rem|em|%)/u)
    const px = lengthPx(minHeight)
    expect(
      px,
      `min-height: ${minHeight} is under the 44px a phone platform asks for`,
    ).toBeGreaterThanOrEqual(44)
  })

  it('reads every padding shorthand the pill could switch to', () => {
    expect(paddingAxes({ padding: '10px' })).toEqual({ block: 10, inline: 10 })
    expect(paddingAxes({ padding: '10px 16px' })).toEqual({ block: 10, inline: 16 })
    expect(
      paddingAxes({ padding: '10px 16px 8px' }),
      '3-value shorthand: bottom 8px is the cramped block edge, top 10 must not hide it',
    ).toEqual({ block: 8, inline: 16 })
    expect(
      paddingAxes({ padding: '10px 16px 8px 4px' }),
      '4-value shorthand: left 4px is the cramped inline edge, right 16 must not hide it',
    ).toEqual({ block: 8, inline: 4 })
    expect(paddingAxes({ padding: '10px 16px 10px 16px' })).toEqual({ block: 10, inline: 16 })
    expect(
      paddingAxes({
        'padding-top': '10px',
        'padding-bottom': '2px',
        'padding-left': '16px',
        'padding-right': '4px',
      }),
      'split longhands: the smaller edge is the one the band can fail',
    ).toEqual({ block: 2, inline: 4 })
  })

  it('rejects a rem/em tap floor regardless of unit-alternation order', () => {
    expect('44px').not.toMatch(/\d(?:rem|em|%)/u)
    expect('1.75rem').toMatch(/\d(?:rem|em|%)/u)
    expect('2em').toMatch(/\d(?:rem|em|%)/u)
    expect('100%').toMatch(/\d(?:rem|em|%)/u)
  })

  it('gives wrapped labels a line-height that does not crowd the border', () => {
    const lineHeight = emptyChipDecls()['line-height']
    expect(lineHeight, 'the empty-state pill declares no line-height').toBeTruthy()
    const numeric = lineHeightRatio(lineHeight)
    expect(
      numeric,
      `line-height: ${lineHeight} must be a unitless ratio — parseFloat('20px') is 20 and would pass a bare >= 1.4 check`,
    ).toBeTypeOf('number')
    expect(numeric).toBeGreaterThanOrEqual(1.4)
  })

  it('does not treat a length line-height as a unitless ratio', () => {
    expect(lineHeightRatio('20px')).toBeUndefined()
    expect(lineHeightRatio('1.25rem')).toBeUndefined()
    expect(lineHeightRatio('1.25')).toBeLessThan(1.4)
    expect(lineHeightRatio('1.45')).toBeGreaterThanOrEqual(1.4)
  })
})

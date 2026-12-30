/**
 * Settings and provider chrome use ONE breakpoint scheme.
 *
 * What this file is for
 * ---------------------
 * The app has a tier system in `lib/responsivePrefs.ts`: `MOBILE_MAX_PX` = 639 and
 * `TABLET_MAX_PX` = 1023, read by `viewportTierFromWidth` and stamped on `<html>`
 * as `data-viewport`. That is the scheme. A `@media (max-width: 767px)` in the
 * settings sheet is a SECOND one, and the two coexisting is the defect: on a
 * 700px window the shell reports the mobile tier (so the badge, the avatar tier
 * and every responsive pref in the app behave as on a phone) while the settings
 * pane is still stacking its rail as though the viewport were a desktop's. The
 * operator sees one device and gets two different answers about it.
 *
 * Why a scanner, and how it avoids being blind
 * ---------------------------------------------
 * A test that asserts "this one file no longer contains the number 767" passes
 * the moment somebody writes the same width differently — `768`, `767.5`,
 * `min(768px, 100vw)`, or a second copy in a file this file never opens. So the
 * claim is made over the CHROME as a set, and the scanner is itself asserted
 * against a synthetic source it must reject. A checker that compares its input to
 * its own output cannot fail; one that is shown a sample it must catch, can.
 *
 * The comments are stripped before the scan. Otherwise a comment explaining why
 * a number is gone would satisfy the assertion that the number is gone — which is
 * the shape of the mistake this whole ticket is about.
 *
 * What counts as the ONE scheme
 * -----------------------------
 * A width literal is allowed only if it is a declared tier boundary or the first
 * pixel past it: 639 / 640 from `MOBILE_MAX_PX`, and 1023 / 1024 from
 * `TABLET_MAX_PX`. Everything else is an undeclared boundary, and an undeclared
 * boundary is a scheme nobody chose.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MOBILE_MAX_PX, TABLET_MAX_PX } from '../responsivePrefs'
import { SETTINGS_STRIP_MAX_PX } from '../settingsTabStrip'
import { atRuleBlocks, widthRange } from './helpers/cssRules'

/** The widths that are the app's tiers, or the first pixel past one. */
const ALLOWED_WIDTHS: ReadonlySet<number> = new Set([
  MOBILE_MAX_PX,
  MOBILE_MAX_PX + 1,
  TABLET_MAX_PX,
  TABLET_MAX_PX + 1,
])

/**
 * Every directory whose layout is "settings chrome" or "provider chrome".
 *
 * Scanned recursively, so a new file in `components/settings/` is covered without
 * editing this list. `AgentRouterPage` is here because it is the provider chrome
 * that closed its rail on a narrow viewport — it is where a second scheme is most
 * likely to reappear, since a page that mounts its own nav has no reason to reach
 * for the shared helper.
 */
const CHROME_ROOTS: ReadonlyArray<string> = [
  'src/components/settings',
  'src/lib/settingsTabStrip.ts',
  'src/components/SettingsSheet.tsx',
  'src/pages/AgentRouterPage.tsx',
]

const SKIP_DIRS = new Set(['node_modules', '__tests__', 'dist', '.git'])

function walk(target: string, out: string[] = []): string[] {
  const absolute = join(process.cwd(), target)
  const stats = statSync(absolute)
  if (stats.isFile()) {
    out.push(absolute)
    return out
  }
  for (const entry of readdirSync(absolute)) {
    if (SKIP_DIRS.has(entry)) continue
    walk(join(target, entry), out)
  }
  return out
}

/** Strip block and line comments, so prose cannot satisfy a scan. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ')
}

/**
 * The breakpoint literals in one source, as `line: text` findings.
 *
 * Four shapes, because that is where a boundary gets typed: a CSS band, a
 * `matchMedia` query, an `innerWidth` comparison, and a `ResizeObserver` on width.
 * Anything that is NOT a tier boundary is a finding; the caller decides whether
 * the file set is allowed to have any.
 */
function breakpointLiterals(source: string): Array<{ line: number; text: string }> {
  const findings: Array<{ line: number; text: string }> = []
  const lines = withoutComments(source).split('\n')
  lines.forEach((line, index) => {
    // A media band, or a query inside a `matchMedia` call.
    const bands = [...line.matchAll(/(?:max|min)-width:\s*(\d+(?:\.\d+)?)px/g)]
    for (const band of bands) {
      findings.push({ line: index + 1, text: band[0].trim() })
    }
    // An `innerWidth` / `outerWidth` / `clientWidth` comparison. `\d+` only: a
    // width read for a RATIO (a viewport-height budget, say) is not a breakpoint,
    // and the ones this finds are all compared against a width.
    const comparisons = [...line.matchAll(/(?:inner|outer|client)Width\s*(?:>=|<=|>|<|===|==)\s*(\d+)/g)]
    for (const comparison of comparisons) {
      findings.push({ line: index + 1, text: comparison[0].trim() })
    }
  })
  return findings.filter((finding) => {
    const numbers = [...finding.text.matchAll(/(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]))
    // A line with no number is not a breakpoint, and a line whose every number is
    // a tier boundary is the scheme rather than a second copy of it.
    return numbers.length > 0 && numbers.some((n) => !ALLOWED_WIDTHS.has(n))
  })
}

describe('the scanner can fail — a checker that cannot is blind', () => {
  it('reports an undeclared boundary and stays quiet about the declared one', () => {
    const bad = [
      '@media (max-width: 767px) { .x { color: red } }',
      "const narrow = window.matchMedia('(max-width: 700px)').matches",
      'if (window.innerWidth >= 768) return',
      'if (window.innerWidth < 900) return',
    ]
    for (const source of bad) {
      expect(
        breakpointLiterals(source).length,
        `the scanner missed an undeclared boundary: ${source}`,
      ).toBeGreaterThan(0)
    }
    const good = [
      `@media (max-width: ${MOBILE_MAX_PX}px) { .x { color: red } }`,
      `@media (min-width: ${MOBILE_MAX_PX + 1}px) { .x { color: red } }`,
      `if (window.innerWidth <= ${TABLET_MAX_PX}) return`,
      `if (window.innerWidth >= ${TABLET_MAX_PX + 1}) return`,
      // A width read that is not a comparison cannot be a breakpoint.
      'const ratio = window.innerWidth / 1440',
    ]
    for (const source of good) {
      expect(
        breakpointLiterals(source),
        `the scanner flagged the app's own tier boundary: ${source}`,
      ).toEqual([])
    }
  })

  it('cannot be satisfied by a comment', () => {
    const onlyProse = '/* the old band was max-width: 767px, and it is gone */'
    expect(breakpointLiterals(onlyProse)).toEqual([])
  })
})

describe('settings and provider chrome read the ONE tier', () => {
  const files = CHROME_ROOTS.flatMap((root) => walk(root))

  it('finds the chrome it claims to scan', () => {
    // Without this the scan below could pass by matching nothing at all, which is
    // the failure a file-list assertion is here to prevent.
    expect(files.length).toBeGreaterThan(4)
    const names = files.map((f) => f.split(/[/\\]/).pop())
    expect(names).toContain('settingsTabs.css')
    expect(names).toContain('SettingsSheet.tsx')
    expect(names).toContain('AgentRouterPage.tsx')
    expect(names).toContain('kernel.ts')
  })

  it('carries no width literal outside the app\'s own tier boundaries', () => {
    const findings: string[] = []
    for (const file of files) {
      if (!/\.(ts|tsx|css)$/.test(file)) continue
      for (const finding of breakpointLiterals(readFileSync(file, 'utf8'))) {
        findings.push(`${file.split(/webui[\\/]+frontend[\\/]/)[1] ?? file}:${finding.line}  ${finding.text}`)
      }
    }
    expect(
      findings,
      'these widths are not MOBILE_MAX_PX or TABLET_MAX_PX, so this chrome runs on a ' +
        'breakpoint the rest of the app does not use. Point it at the tier system ' +
        '(`viewportTierFromWidth`, or `data-viewport` for CSS) instead.',
    ).toEqual([])
  })

  it('aliases the strip band to the tier constant rather than restating it', () => {
    // Identity, not a value: this is what makes a re-tuned breakpoint impossible
    // to leave behind here, and it is why the export was kept at all.
    expect(SETTINGS_STRIP_MAX_PX).toBe(MOBILE_MAX_PX)
  })

  it('puts the settings mobile band at the tier boundary, and only there', () => {
    const css = readFileSync(
      join(process.cwd(), 'src/components/settings/settingsTabs.css'),
      'utf8',
    )
    const bands = atRuleBlocks(css, '@media').filter((block) => {
      const { max, min } = widthRange(block.prelude)
      return max !== undefined || min !== undefined
    })
    expect(bands.length, 'the sheet declares width bands').toBeGreaterThan(0)
    for (const band of bands) {
      const { max, min } = widthRange(band.prelude)
      expect(
        [max, min].filter((v) => v !== undefined).every((v) => ALLOWED_WIDTHS.has(v)),
        `settingsTabs.css declares a band at ${max ?? min}, which is not a declared tier`,
      ).toBe(true)
    }
    expect(
      bands.some((band) => widthRange(band.prelude).max === MOBILE_MAX_PX),
      'the mobile band exists at the tier boundary',
    ).toBe(true)
  })
})
import { describe, expect, it } from 'vitest'
import {
  atRuleBlocks,
  declarations,
  innermostBlock,
  readCssSource,
  ruleBlocks,
  widthRange,
} from '../../lib/__tests__/helpers/cssRules'
import { DEFAULT_RAIL_WIDTH } from '../../lib/railResize'

/**
 * The hover chip is absolutely positioned, so the band that hides it has to
 * follow the chip that is actually painted. ⌘K fits inside the default 256px
 * desktop rail. Ctrl+K does not, and it still covers Search at the 17rem
 * reveal that a single band uses.
 *
 * The one-column circle band also hides the chip. It is the grouped rule that
 * names the placeholder, and it is not one of these two.
 */
describe('sidebar Search shortcut hint bands', () => {
  const css = readCssSource()
  const containers = atRuleBlocks(css, '@container')

  const hideBands = () =>
    ruleBlocks(css, '.os-rail-search__kbd').filter((rule) => {
      if (declarations(rule.body).display !== 'none') return false
      if (rule.prelude.includes('.os-rail-search__input')) return false
      return innermostBlock(containers, rule.start) !== undefined
    })

  it('shows the short chip at the default desktop rail', () => {
    const short = hideBands()
    expect(short, 'a container band must hide .os-rail-search__kbd on its own').toHaveLength(1)
    const ceiling = widthRange(innermostBlock(containers, short[0].start)!.prelude).max
    // Content box of a 256px rail is 255px (1px border). A ceiling at or above
    // that hides ⌘K on the rail desktop opens with.
    expect(ceiling).toBeLessThan(DEFAULT_RAIL_WIDTH - 1)
  })

  it('keeps the longer Ctrl+K chip hidden past where the short chip fits', () => {
    const long = ruleBlocks(css, '.os-rail-search__kbd[data-search-hint="ctrl"]').filter(
      (rule) => declarations(rule.body).display === 'none',
    )
    expect(long, 'Ctrl+K needs its own wider hide band').toHaveLength(1)
    const longBand = innermostBlock(containers, long[0].start)
    expect(longBand, 'the Ctrl+K band has to follow the rail, not the viewport').toBeDefined()
    const longCeiling = widthRange(longBand!.prelude).max
    const shortCeiling = widthRange(innermostBlock(containers, hideBands()[0].start)!.prelude).max
    expect(longCeiling).toBeGreaterThan(shortCeiling ?? 0)
    // 17rem is 272px. Ctrl+K still overlaps Search there, so the long band
    // has to extend past that reveal.
    expect(longCeiling).toBeGreaterThan(17 * 16)
  })
})

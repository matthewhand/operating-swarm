import { describe, expect, it } from 'vitest'
import { showsProviderOverview } from '../initialLanding'

describe('root landing route', () => {
  it('opens the overview only for a bare root', () => {
    expect(showsProviderOverview('', '')).toBe(true)
  })

  it.each([
    ['?blueprint=support', ''], ['?remote=sample-runtime', ''],
    ['?team=one', ''], ['?settings-section=remotes', ''],
    ['?future-deep-link=retained', ''], ['?', ''],
    ['', '#draft'], ['', '#'], ['?x=1', '#draft'],
  ])('retains chat for query %s and hash %s without interpreting them', (search, hash) => {
    expect(showsProviderOverview(search, hash)).toBe(false)
  })
})

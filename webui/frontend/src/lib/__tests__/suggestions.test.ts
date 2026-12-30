import { describe, expect, it } from 'vitest'
import {
  MAX_SUGGESTIONS,
  MIN_SUGGESTIONS,
  clampSuggestionsCount,
  parseSuggestions,
  shouldShowSuggestionChips,
  suggestionsUrl,
} from '../suggestions'

const THREE = ['Ask about setup', 'Try a demo', 'List the risks']
const FOUR = [...THREE, 'Show the timeline']
const FIVE = [...FOUR, 'Compare the options']

describe('parseSuggestions contract', () => {
  it('accepts three or four chips from the documented shape', () => {
    expect(MIN_SUGGESTIONS).toBe(3)
    expect(MAX_SUGGESTIONS).toBe(4)
    expect(parseSuggestions({ suggestions: THREE })).toEqual(THREE)
    expect(parseSuggestions({ suggestions: FOUR })).toEqual(FOUR)
    expect(parseSuggestions('{"suggestions":["Alpha","Beta","Gamma"]}')).toEqual([
      'Alpha',
      'Beta',
      'Gamma',
    ])
  })

  it('accepts the bare string array in-module owners already hold', () => {
    expect(parseSuggestions(THREE)).toEqual(THREE)
    expect(parseSuggestions('["Alpha","Beta","Gamma"]')).toEqual(['Alpha', 'Beta', 'Gamma'])
  })

  it('never splits free-form text into chips', () => {
    expect(parseSuggestions('not json and no lines')).toEqual([])
    expect(parseSuggestions('- first\n- second\n- third')).toEqual([])
    expect(parseSuggestions('Alpha\nBeta\nGamma')).toEqual([])
    expect(parseSuggestions('{suggestions: [Alpha, Beta, Gamma]}')).toEqual([])
  })

  it('rejects a short list instead of padding it', () => {
    expect(parseSuggestions(['One', 'Two'])).toEqual([])
    expect(parseSuggestions({ suggestions: ['Only one'] })).toEqual([])
  })

  it('bounds a long list to the first four unique chips', () => {
    expect(parseSuggestions([...FIVE, 'And one more'])).toEqual(FOUR)
    expect(parseSuggestions(['Same', 'same', 'Other', 'Third', 'Fourth'])).toEqual([
      'Same',
      'Other',
      'Third',
      'Fourth',
    ])
  })

  it('ignores alias keys and non-string members', () => {
    for (const alias of ['prompts', 'chips', 'options', 'follow_ups']) {
      expect(parseSuggestions({ [alias]: THREE })).toEqual([])
    }
    expect(parseSuggestions({ suggestions: ['One', 'Two', { text: 'Three' }] })).toEqual([])
    expect(parseSuggestions({ suggestions: ['One', 'Two', 3] })).toEqual([])
    expect(parseSuggestions({ suggestions: ['One', 'Two', null] })).toEqual([])
    expect(parseSuggestions({ suggestions: [...FOUR, { text: 'Five' }] })).toEqual([])
    expect(parseSuggestions({ suggestions: [...FOUR, null] })).toEqual([])
  })

  it('treats empty and untrusted input as an honest omission', () => {
    for (const raw of [
      null,
      undefined,
      '',
      '   ',
      [],
      {},
      { nope: 1 },
      { suggestions: [] },
      { suggestions: ['', '  ', '\t'] },
      { suggestions: 'Alpha\nBeta\nGamma' },
      42,
      true,
    ]) {
      expect(parseSuggestions(raw)).toEqual([])
    }
  })

  it('collapses whitespace and caps one chip length', () => {
    const chips = parseSuggestions(['  Ask   about   setup ', 'B'.repeat(200), 'Third'])
    expect(chips[0]).toBe('Ask about setup')
    expect(chips[1]).toBe(`${'B'.repeat(79)}…`)
    expect(chips[1]).toHaveLength(80)
  })
})

describe('clampSuggestionsCount', () => {
  it('keeps every request inside the contract', () => {
    expect(clampSuggestionsCount(undefined)).toBe(3)
    expect(clampSuggestionsCount(3)).toBe(3)
    expect(clampSuggestionsCount('4')).toBe(4)
    expect(clampSuggestionsCount(1)).toBe(MIN_SUGGESTIONS)
    expect(clampSuggestionsCount(9)).toBe(MAX_SUGGESTIONS)
    expect(clampSuggestionsCount(-2)).toBe(MIN_SUGGESTIONS)
    expect(clampSuggestionsCount('not a number')).toBe(3)
    // The Python validator uses int(), which rejects partially numeric strings
    // rather than interpreting '4garbage' or '4.9' as a request for four chips.
    expect(clampSuggestionsCount('4garbage')).toBe(3)
    expect(clampSuggestionsCount('4.9')).toBe(3)
    expect(clampSuggestionsCount('  +4  ')).toBe(4)
    expect(clampSuggestionsCount(3.7)).toBe(3)
    expect(clampSuggestionsCount(Number.POSITIVE_INFINITY)).toBe(3)
  })
})

describe('shouldShowSuggestionChips', () => {
  it('requires the toggle and a list that meets the contract', () => {
    expect(shouldShowSuggestionChips({ enabled: false, chips: THREE })).toBe(false)
    expect(shouldShowSuggestionChips({ enabled: true, chips: [] })).toBe(false)
    expect(shouldShowSuggestionChips({ enabled: true, chips: ['Hi'] })).toBe(false)
    expect(shouldShowSuggestionChips({ enabled: true, chips: THREE })).toBe(true)
  })
})

describe('suggestionsUrl', () => {
  it('builds the kickstart and continue endpoints', () => {
    expect(suggestionsUrl('codey')).toBe('/v1/agents/codey/suggestions/?mode=kickstart')
    expect(suggestionsUrl('codey', 'continue')).toBe('/v1/agents/codey/suggestions/?mode=continue')
    expect(suggestionsUrl('codey', 'continue', 'conv-1')).toBe(
      '/v1/agents/codey/suggestions/?mode=continue&conversation_id=conv-1',
    )
  })
})

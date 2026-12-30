/**
 * #1923 — where the transcript separator threshold lives, and how it degrades.
 *
 * The threshold is a per-tier `ResponsivePref`, matching the notice-mode
 * control that is the newest instance of the pattern: one localStorage key, a
 * load/save pair, and a CustomEvent so an open transcript re-reads without a
 * reload. These tests pin that contract and, more importantly, what a corrupt
 * stored value is allowed to reach — the failure mode of every pref in this
 * file is a bad value becoming a render-time crash.
 *
 * #2053 removed the pref's `format` half. Every assertion that read a format is
 * replaced rather than dropped: the format tests became the statement that the
 * choice is gone (a re-added `format` turns them red), and the tests that stored
 * a format beside a threshold now store the threshold alone, which is the shape
 * a browser upgraded from the old code actually has to load.
 */
import { renderHook, act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_TRANSCRIPT_SEPARATOR_PREFS,
  MAX_SEPARATOR_THRESHOLD_MINUTES,
  TRANSCRIPT_SEPARATOR_CHANGED_EVENT,
  TRANSCRIPT_SEPARATOR_STORAGE_KEY,
  coerceSeparatorThreshold,
  currentTranscriptSeparatorPref,
  loadTranscriptSeparatorPrefs,
  saveTranscriptSeparatorPrefs,
  useTranscriptSeparatorPref,
} from '../responsivePrefs'

function setInnerWidth(px: number) {
  // innerWidth is a getter-only accessor in this jsdom/Node pair.
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: px })
}

const ORIGINAL_WIDTH = window.innerWidth

describe('the shipped threshold, and the format that is not there', () => {
  beforeEach(() => localStorage.removeItem(TRANSCRIPT_SEPARATOR_STORAGE_KEY))

  it('marks a break of more than an hour on every tier', () => {
    expect(DEFAULT_TRANSCRIPT_SEPARATOR_PREFS.mobile.thresholdMinutes).toBe(60)
    expect(DEFAULT_TRANSCRIPT_SEPARATOR_PREFS.tablet.thresholdMinutes).toBe(60)
    expect(DEFAULT_TRANSCRIPT_SEPARATOR_PREFS.desktop.thresholdMinutes).toBe(60)
  })

  it('has no format to choose, so the shipped pref is threshold-only', () => {
    // #2053. This replaced an assertion that read
    //   mobile.format === 'elapsed-hours' / tablet 'elapsed-hours' /
    //   desktop 'elapsed-days'
    // — a real assertion, and now a false one, because both of those formats
    // existed only to render the `{n} hours since last message` line the issue
    // deleted. What replaced it is not a deleted check: it is the statement
    // that the choice itself is gone, which is the property the acceptance
    // criterion asks for. A re-added `format` makes THIS red, so the old knob
    // cannot come back quietly.
    for (const tier of ['mobile', 'tablet', 'desktop'] as const) {
      expect(Object.keys(DEFAULT_TRANSCRIPT_SEPARATOR_PREFS[tier])).toEqual(['thresholdMinutes'])
    }
  })

  it('carries no format out of storage, even a well-formed legacy one', () => {
    // The upgrade path that matters: a browser that already stored
    // `format: 'elapsed-days'` must not keep a field the code no longer reads,
    // and must not lose the threshold it stored beside it.
    localStorage.setItem(
      TRANSCRIPT_SEPARATOR_STORAGE_KEY,
      JSON.stringify({ desktop: { thresholdMinutes: 180, format: 'elapsed-days' } }),
    )
    expect(loadTranscriptSeparatorPrefs().desktop).toEqual({ thresholdMinutes: 180 })
  })

  it('is the loaded value when nothing is stored', () => {
    expect(loadTranscriptSeparatorPrefs()).toEqual(DEFAULT_TRANSCRIPT_SEPARATOR_PREFS)
  })
})

describe('a stored value outside the contract is rejected', () => {
  beforeEach(() => localStorage.removeItem(TRANSCRIPT_SEPARATOR_STORAGE_KEY))

  it('falls back per tier, so a stored object naming only one tier is usable', () => {
    localStorage.setItem(
      TRANSCRIPT_SEPARATOR_STORAGE_KEY,
      JSON.stringify({ desktop: { thresholdMinutes: 180 } }),
    )
    const prefs = loadTranscriptSeparatorPrefs()
    expect(prefs.desktop).toEqual({ thresholdMinutes: 180 })
    // Unnamed tiers keep their OWN defaults, not the desktop override.
    expect(prefs.mobile).toEqual(DEFAULT_TRANSCRIPT_SEPARATOR_PREFS.mobile)
    expect(prefs.tablet).toEqual(DEFAULT_TRANSCRIPT_SEPARATOR_PREFS.tablet)
  })

  it('survives corrupt JSON rather than throwing at the call site', () => {
    localStorage.setItem(TRANSCRIPT_SEPARATOR_STORAGE_KEY, '{not json')
    expect(loadTranscriptSeparatorPrefs()).toEqual(DEFAULT_TRANSCRIPT_SEPARATOR_PREFS)
  })

  it('rejects a threshold that is not a number', () => {
    // `??` would not save this: a stored string is a defined value, and
    // comparing it would silently mark nothing or everything.
    expect(coerceSeparatorThreshold('sixty')).toBe(60)
    expect(coerceSeparatorThreshold(Number.NaN)).toBe(60)
    expect(coerceSeparatorThreshold(undefined)).toBe(60)
  })

  it('clamps a threshold outside the usable range', () => {
    // Zero would mark every adjacent pair; a week would never mark anything.
    expect(coerceSeparatorThreshold(0)).toBe(1)
    expect(coerceSeparatorThreshold(-5)).toBe(1)
    expect(coerceSeparatorThreshold(1e9)).toBe(MAX_SEPARATOR_THRESHOLD_MINUTES)
  })

  it('truncates a fractional threshold to whole minutes', () => {
    expect(coerceSeparatorThreshold(90.7)).toBe(90)
  })

  it('collapses a tier whose stored object is junk to that tier default', () => {
    localStorage.setItem(
      TRANSCRIPT_SEPARATOR_STORAGE_KEY,
      JSON.stringify({ mobile: 'popups', tablet: { thresholdMinutes: 45 } }),
    )
    const prefs = loadTranscriptSeparatorPrefs()
    expect(prefs.mobile).toEqual(DEFAULT_TRANSCRIPT_SEPARATOR_PREFS.mobile)
    // The one usable field of the tablet object still applies.
    expect(prefs.tablet.thresholdMinutes).toBe(45)
  })
})

describe('save persists the sanitised value and notifies', () => {
  beforeEach(() => localStorage.removeItem(TRANSCRIPT_SEPARATOR_STORAGE_KEY))

  it('round-trips a valid pref', () => {
    const next = saveTranscriptSeparatorPrefs({
      mobile: { thresholdMinutes: 30 },
      tablet: { thresholdMinutes: 30 },
      desktop: { thresholdMinutes: 120 },
    })
    expect(next.desktop.thresholdMinutes).toBe(120)
    expect(loadTranscriptSeparatorPrefs()).toEqual(next)
  })

  it('stores the sanitised value, not the junk it was handed', () => {
    saveTranscriptSeparatorPrefs({
      mobile: { thresholdMinutes: 30 },
      tablet: { thresholdMinutes: 30 },
      desktop: { thresholdMinutes: -1 },
    })
    expect(loadTranscriptSeparatorPrefs().desktop).toEqual({ thresholdMinutes: 1 })
  })

  it('notifies listeners so an open transcript re-reads', () => {
    const listener = vi.fn()
    window.addEventListener(TRANSCRIPT_SEPARATOR_CHANGED_EVENT, listener)
    saveTranscriptSeparatorPrefs(DEFAULT_TRANSCRIPT_SEPARATOR_PREFS)
    expect(listener).toHaveBeenCalled()
    window.removeEventListener(TRANSCRIPT_SEPARATOR_CHANGED_EVENT, listener)
  })
})

describe('the live pref follows the tier the window is in', () => {
  beforeEach(() => localStorage.removeItem(TRANSCRIPT_SEPARATOR_STORAGE_KEY))
  afterEach(() => setInnerWidth(ORIGINAL_WIDTH))

  it('resolves the stored value for the current tier', () => {
    saveTranscriptSeparatorPrefs({
      mobile: { thresholdMinutes: 15 },
      tablet: { thresholdMinutes: 45 },
      desktop: { thresholdMinutes: 240 },
    })
    setInnerWidth(1440)
    expect(currentTranscriptSeparatorPref()).toEqual({ thresholdMinutes: 240 })
    setInnerWidth(800)
    expect(currentTranscriptSeparatorPref()).toEqual({ thresholdMinutes: 45 })
    setInnerWidth(400)
    expect(currentTranscriptSeparatorPref()).toEqual({ thresholdMinutes: 15 })
  })

  it('re-resolves when a resize moves the window to another tier', () => {
    saveTranscriptSeparatorPrefs({
      mobile: { thresholdMinutes: 15 },
      tablet: { thresholdMinutes: 45 },
      desktop: { thresholdMinutes: 240 },
    })
    setInnerWidth(1440)
    const { result } = renderHook(() => useTranscriptSeparatorPref())
    expect(result.current.thresholdMinutes).toBe(240)
    act(() => {
      setInnerWidth(500)
      window.dispatchEvent(new Event('resize'))
    })
    expect(result.current.thresholdMinutes).toBe(15)
  })

  it('re-reads when another surface saves the pref', () => {
    setInnerWidth(1440)
    const { result } = renderHook(() => useTranscriptSeparatorPref())
    expect(result.current.thresholdMinutes).toBe(60)
    act(() => {
      saveTranscriptSeparatorPrefs({
        mobile: { thresholdMinutes: 15 },
        tablet: { thresholdMinutes: 45 },
        desktop: { thresholdMinutes: 240 },
      })
    })
    expect(result.current.thresholdMinutes).toBe(240)
  })
})

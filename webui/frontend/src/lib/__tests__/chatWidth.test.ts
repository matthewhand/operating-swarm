import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyChatWidth, cacheChatWidth, CHAT_WIDTH_STORAGE_KEY, DEFAULT_CHAT_WIDTH,
  loadChatWidth, parseChatWidth,
} from '../chatWidth'
import { applyPrefsToLocal, saveChatWidthPrefs, __resetUserPrefsCacheForTests } from '../userPrefs'

const server = (value: unknown) => ({
  object: 'user_preferences', empty: false, favourites: [], hidden_agents: [],
  values: { chat_width: value },
})
const response = (value: unknown) => ({ ok: true, status: 200, json: async () => server(value) }) as Response

describe('chat width preferences', () => {
  beforeEach(() => { localStorage.clear(); __resetUserPrefsCacheForTests(); cacheChatWidth(DEFAULT_CHAT_WIDTH) })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear() })

  it.each([undefined, null, [], '80%', { percent: NaN }, { percent: Infinity }, { uncapped: 'true', percent: '60' }])(
    'defaults malformed input %j without accepting CSS text', raw => {
      expect(parseChatWidth(raw)).toEqual(DEFAULT_CHAT_WIDTH)
    },
  )
  it.each([[5, 50], [101, 100], [72.6, 73]])('bounds and rounds %s to %s', (percent, expected) => {
    expect(parseChatWidth({ uncapped: true, percent })).toEqual({ uncapped: true, percent: expected })
  })
  it('hydrates a server value and immediately updates the root presentation', () => {
    cacheChatWidth({ uncapped: false, percent: 100 })
    applyPrefsToLocal({ favourites: [], hidden_agents: [], values: { chat_width: { uncapped: true, percent: 75 } } })
    expect(loadChatWidth()).toEqual({ uncapped: true, percent: 75 })
    expect(document.documentElement.style.getPropertyValue('--os-chat-reading-cap')).toBe('100%')
    expect(document.documentElement.style.getPropertyValue('--os-chat-width-percent')).toBe('75%')
  })
  it('preserves cache when an older server bag has no width value', () => {
    cacheChatWidth({ uncapped: true, percent: 90 })
    applyPrefsToLocal({ favourites: [], hidden_agents: [], values: {} })
    expect(loadChatWidth()).toEqual({ uncapped: true, percent: 90 })
  })
  it('reloads the cached value and defaults damaged JSON', () => {
    localStorage.setItem(CHAT_WIDTH_STORAGE_KEY, JSON.stringify({ uncapped: true, percent: 81 }))
    applyChatWidth()
    expect(document.documentElement.style.getPropertyValue('--os-chat-width-percent')).toBe('81%')
    localStorage.setItem(CHAT_WIDTH_STORAGE_KEY, '{bad')
    expect(loadChatWidth()).toEqual(DEFAULT_CHAT_WIDTH)
  })
  it('retains the live choice when storage access is denied', () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new Error('denied') } })
    try {
      cacheChatWidth({ uncapped: true, percent: 88 })
      expect(loadChatWidth()).toEqual({ uncapped: true, percent: 88 })
      expect(document.documentElement.style.getPropertyValue('--os-chat-width-percent')).toBe('88%')
    } finally {
      if (descriptor) Object.defineProperty(window, 'localStorage', descriptor)
    }
  })
  it('serializes a newer edit behind an in-flight write without adopting its stale response', async () => {
    let release: (value: Response) => void = () => {}
    let began: () => void = () => {}
    const started = new Promise<void>(resolve => { began = resolve })
    const first = new Promise<Response>(resolve => { release = resolve })
    const writes: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'PATCH') return response(DEFAULT_CHAT_WIDTH)
      const value = JSON.parse(String(init.body)).values.chat_width
      writes.push(value)
      if (writes.length === 1) { began(); return first }
      return response(value)
    }))
    const saving = saveChatWidthPrefs({ uncapped: true, percent: 70 })
    await started
    saveChatWidthPrefs({ uncapped: true, percent: 90 })
    applyPrefsToLocal({ favourites: [], hidden_agents: [], values: { chat_width: { uncapped: false, percent: 50 } } })
    expect(loadChatWidth().percent).toBe(90)
    release(response({ uncapped: true, percent: 70 }))
    await saving
    expect(writes).toEqual([{ uncapped: true, percent: 70 }, { uncapped: true, percent: 90 }])
    expect(loadChatWidth()).toEqual({ uncapped: true, percent: 90 })
  })
  it('keeps the local choice and reports failed persistence when offline', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    expect(await saveChatWidthPrefs({ uncapped: true, percent: 85 })).toBeNull()
    expect(loadChatWidth()).toEqual({ uncapped: true, percent: 85 })
  })
})

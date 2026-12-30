/**
 * Per-CHAT bubble theme — the storage and the resolution chain.
 *
 * The rail's Bubble theme submenu used to write one key per SEAT, so two chat
 * sessions of the same seat could not differ — which defeats having separate
 * sessions at all. The session map is keyed by the rail chat row's own id
 * (`railChatRowId`, the same composite the rail already treats as a chat's
 * identity) and the seat map stays the FALLBACK.
 *
 * These lock the chain itself: session → seat → global default, the fact that
 * a session with no entry is byte-identical to before, and that "Apply to all"
 * clears both layers so it cannot leave a chat behind.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_BUBBLE_THEME_STORAGE_KEY,
  BUBBLE_THEME_STORAGE_KEY,
  SESSION_BUBBLE_THEME_STORAGE_KEY,
  agentBubbleThemeOverrides,
  applyBubbleThemeToAll,
  bubbleThemeLayers,
  effectiveBubbleTheme,
  loadBubbleTheme,
  overriddenBubbleThemeCount,
  saveBubbleTheme,
  sessionBubbleThemeOverrides,
  setAgentBubbleTheme,
  setSessionBubbleTheme,
} from '../bubbleTheme'
import { railChatRowId } from '../railChatRows'

const CHAT_A = railChatRowId('support', 'sess-a')
const CHAT_B = railChatRowId('support', 'sess-b')

beforeEach(() => localStorage.clear())

describe('per-session bubble theme storage', () => {
  it('keeps the session map under its own key, separate from the seat map', () => {
    setSessionBubbleTheme(CHAT_A, 'irc')
    expect(sessionBubbleThemeOverrides()).toEqual({ [CHAT_A]: 'irc' })
    // A session choice must NOT leak onto the seat — that is the whole point.
    expect(agentBubbleThemeOverrides()).toEqual({})
    expect(JSON.parse(localStorage.getItem(SESSION_BUBBLE_THEME_STORAGE_KEY) ?? '{}')).toEqual({
      [CHAT_A]: 'irc',
    })
    expect(localStorage.getItem(AGENT_BUBBLE_THEME_STORAGE_KEY)).toBeNull()
  })

  it('clears one session without touching its sibling or its seat', () => {
    setSessionBubbleTheme(CHAT_A, 'irc')
    setSessionBubbleTheme(CHAT_B, 'simple')
    setSessionBubbleTheme(CHAT_A, null)
    expect(sessionBubbleThemeOverrides()).toEqual({ [CHAT_B]: 'simple' })
  })

  it('announces the write so a mounted transcript re-resolves', () => {
    const spy = vi.fn()
    window.addEventListener('swarm:bubble-theme-changed', spy)
    setSessionBubbleTheme(CHAT_A, 'irc')
    expect(spy).toHaveBeenCalledTimes(1)
    window.removeEventListener('swarm:bubble-theme-changed', spy)
  })

  it('reads a corrupt session map as empty rather than throwing', () => {
    localStorage.setItem(SESSION_BUBBLE_THEME_STORAGE_KEY, 'not json')
    expect(sessionBubbleThemeOverrides()).toEqual({})
    localStorage.setItem(SESSION_BUBBLE_THEME_STORAGE_KEY, '[1,2,3]')
    expect(sessionBubbleThemeOverrides()).toEqual({})
  })
})

describe('resolution: session → seat → global default', () => {
  it('a session override wins over its seat', () => {
    saveBubbleTheme('speech')
    setAgentBubbleTheme('support', 'simple')
    setSessionBubbleTheme(CHAT_A, 'irc')
    expect(effectiveBubbleTheme({ sessionId: CHAT_A, agentId: 'support' })).toBe('irc')
  })

  it('two sessions of ONE seat can differ, and the third inherits', () => {
    saveBubbleTheme('speech')
    setAgentBubbleTheme('support', 'simple')
    setSessionBubbleTheme(CHAT_A, 'irc')
    expect(effectiveBubbleTheme({ sessionId: CHAT_A, agentId: 'support' })).toBe('irc')
    expect(effectiveBubbleTheme({ sessionId: CHAT_B, agentId: 'support' })).toBe('simple')
  })

  it('a session that never chose anything resolves exactly as before the layer existed', () => {
    saveBubbleTheme('simple')
    setAgentBubbleTheme('support', 'irc')
    // The pre-session answer for this seat was its override; with an absent
    // session entry the chain must still land there.
    expect(effectiveBubbleTheme({ sessionId: CHAT_B, agentId: 'support' })).toBe('irc')
    expect(effectiveBubbleTheme({ agentId: 'support' })).toBe('irc')
  })

  it('falls all the way to the global default when neither layer has a choice', () => {
    saveBubbleTheme('simple')
    expect(effectiveBubbleTheme({ sessionId: CHAT_A, agentId: 'support' })).toBe('simple')
    expect(effectiveBubbleTheme({})).toBe('simple')
    // No global choice at all ⇒ the registry's declared default.
    localStorage.removeItem(BUBBLE_THEME_STORAGE_KEY)
    expect(loadBubbleTheme()).toBe('speech')
    expect(effectiveBubbleTheme({})).toBe('speech')
  })

  it('ignores a blank session/agent rather than reading a key named ""', () => {
    saveBubbleTheme('speech')
    setSessionBubbleTheme(CHAT_A, 'irc')
    setAgentBubbleTheme('support', 'simple')
    expect(effectiveBubbleTheme({ sessionId: '', agentId: 'support' })).toBe('simple')
    expect(effectiveBubbleTheme({ sessionId: '   ', agentId: 'support' })).toBe('simple')
  })
})

describe('the layers are one declaration, not two that can drift', () => {
  it('the effective theme IS own ?? inherited, for every combination', () => {
    saveBubbleTheme('speech')
    setAgentBubbleTheme('support', 'simple')
    setSessionBubbleTheme(CHAT_A, 'irc')
    const targets = [
      { sessionId: CHAT_A, agentId: 'support' },
      { sessionId: CHAT_B, agentId: 'support' },
      { sessionId: CHAT_A, agentId: '' },
      { sessionId: CHAT_A },
      { agentId: 'support' },
      {},
    ]
    for (const target of targets) {
      const { own, inherited } = bubbleThemeLayers(target)
      expect(effectiveBubbleTheme(target)).toBe(own ?? inherited)
    }
  })

  it('a checker that compared the resolver against itself would pass anyway', () => {
    // `own ?? inherited` is the whole contract, so prove the pieces move
    // independently of it: at least one target must resolve from its OWN layer
    // and at least one from its INHERITED layer.
    saveBubbleTheme('speech')
    setAgentBubbleTheme('support', 'irc')
    setSessionBubbleTheme(CHAT_A, 'simple')
    const ownDriven = bubbleThemeLayers({ sessionId: CHAT_A, agentId: 'support' })
    expect(ownDriven.own).toBe('simple')
    expect(ownDriven.inherited).toBe('irc')
    const inheritedDriven = bubbleThemeLayers({ sessionId: CHAT_B, agentId: 'support' })
    expect(inheritedDriven.own).toBeUndefined()
    expect(inheritedDriven.inherited).toBe('irc')
    expect(effectiveBubbleTheme({ sessionId: CHAT_A, agentId: 'support' })).toBe('simple')
    expect(effectiveBubbleTheme({ sessionId: CHAT_B, agentId: 'support' })).toBe('irc')
  })

  it('names the level a session inherits: its seat, else the global default', () => {
    saveBubbleTheme('speech')
    expect(bubbleThemeLayers({ sessionId: CHAT_A, agentId: 'support' }).inherited).toBe('speech')
    setAgentBubbleTheme('support', 'irc')
    // The seat's own choice IS the inheritance for a session — not the global
    // one, and not the session's own value.
    expect(bubbleThemeLayers({ sessionId: CHAT_A, agentId: 'support' }).inherited).toBe('irc')
    // And a chat merely FOLLOWING its seat has no own choice of its own, which
    // is what makes its submenu tick `Default` instead of the seat's theme.
    expect(bubbleThemeLayers({ sessionId: CHAT_A, agentId: 'support' }).own).toBeUndefined()
    setSessionBubbleTheme(CHAT_A, 'simple')
    expect(bubbleThemeLayers({ sessionId: CHAT_A, agentId: 'support' }).own).toBe('simple')
    expect(bubbleThemeLayers({ sessionId: CHAT_A, agentId: 'support' }).inherited).toBe('irc')
  })

  it('a session override reads as the chat own choice even with no seat present', () => {
    saveBubbleTheme('speech')
    setSessionBubbleTheme(CHAT_A, 'irc')
    expect(bubbleThemeLayers({ sessionId: CHAT_A }).own).toBe('irc')
    expect(bubbleThemeLayers({ sessionId: CHAT_A }).inherited).toBe('speech')
    expect(effectiveBubbleTheme({ sessionId: CHAT_A })).toBe('irc')
  })

  it('a seat row reports the global default as its inheritance', () => {
    saveBubbleTheme('simple')
    expect(bubbleThemeLayers({ agentId: 'support' }).inherited).toBe('simple')
    setAgentBubbleTheme('support', 'irc')
    expect(bubbleThemeLayers({ agentId: 'support' }).inherited).toBe('simple')
    expect(bubbleThemeLayers({ agentId: 'support' }).own).toBe('irc')
  })
})

describe('Apply to all clears BOTH layers', () => {
  it('counts seats and sessions, and leaves nothing overridden', () => {
    saveBubbleTheme('speech')
    setAgentBubbleTheme('codey', 'irc')
    setSessionBubbleTheme(CHAT_A, 'simple')
    setSessionBubbleTheme(CHAT_B, 'speech') // equal to the default ⇒ not counted
    expect(overriddenBubbleThemeCount('speech')).toBe(2)
    expect(applyBubbleThemeToAll('speech')).toBe(3) // every entry cleared
    expect(agentBubbleThemeOverrides()).toEqual({})
    expect(sessionBubbleThemeOverrides()).toEqual({})
    expect(effectiveBubbleTheme({ sessionId: CHAT_A, agentId: 'codey' })).toBe('speech')
  })
})
import { beforeEach, describe, expect, it } from 'vitest'
import { nativeBotPickerVisible, preferredNativeBot, rememberNativeBot } from '../nativeBotPreference'
const bots = [{id:'a',label:'A'}, {id:'b',label:'B'}]
describe('native bot choice is scoped and verified', () => {
  beforeEach(() => localStorage.clear())
  it('selects first only in a new unbound route and restores valid saved choices', () => {
    expect(preferredNativeBot('owner1','west',bots)).toBe('a')
    rememberNativeBot('owner1','west','b',bots)
    expect(preferredNativeBot('owner1','west',bots)).toBe('b')
    expect(preferredNativeBot('owner1','east',bots)).toBe('a')
    expect(preferredNativeBot('owner2','west',bots)).toBe('a')
    expect(preferredNativeBot('owner1','west',bots.slice(0,1))).toBe('a')
    expect(preferredNativeBot('owner1','west',[])).toBe('')
  })
  it('does not persist absent, unknown or unverified targets', () => {
    rememberNativeBot(null,'west','b',bots)
    rememberNativeBot('owner1','west','unknown',bots)
    expect(localStorage.length).toBe(0)
  })
  it('exposes quick selection only for multiple distinct eligible bots', () => {
    expect(nativeBotPickerVisible('ready', bots)).toBe(true)
    for(const state of ['loading','error','empty']) expect(nativeBotPickerVisible(state,bots)).toBe(false)
    expect(nativeBotPickerVisible('ready',[])).toBe(false)
    expect(nativeBotPickerVisible('ready',bots.slice(0,1))).toBe(false)
    expect(nativeBotPickerVisible('ready',[bots[0],bots[0]])).toBe(false)
  })
})

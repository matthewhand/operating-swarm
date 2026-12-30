import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { SPRITE_AVATAR_THEME_IDS } from './spriteAvatar'

describe('Django theme settings twin', () => {
  it.each(SPRITE_AVATAR_THEME_IDS)('reads %s and enables it without erasing installed or explicit choices', (family) => {
    const values = new Map([
      ['swarm_avatar_theme', family],
      ['swarm_avatar_themes_enabled', JSON.stringify(['blobs', 'bee'])],
      ['agent_avatar_theme_by_agent', JSON.stringify({ existing: 'bee' })],
    ])
    const select = { value: '', addEventListener: (_: string, callback: () => void) => { change = callback } }
    let change = () => {}
    const script = readFileSync(resolve(process.cwd(), '../../src/swarm/static/js/chrome_avatar_theme.js'), 'utf8')
    runInNewContext(script, {
      localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) },
      document: { addEventListener: (_: string, callback: () => void) => callback(), getElementById: () => select },
      window: { dispatchEvent: () => {} },
      CustomEvent: class {},
    })
    expect(select.value).toBe(family)
    change()
    expect(JSON.parse(values.get('swarm_avatar_themes_enabled')!)).toEqual(['blobs', 'bee', family])
    expect(JSON.parse(values.get('agent_avatar_theme_by_agent')!)).toEqual({ existing: 'bee' })
    values.set('swarm_avatar_themes_enabled', JSON.stringify([family]))
    select.value = 'bee'
    change()
    expect(values.get('swarm_avatar_theme')).toBe('bee')
    expect(JSON.parse(values.get('swarm_avatar_themes_enabled')!)).toEqual([family, 'bee'])
    select.value = 'blobs'
    change()
    expect(values.has('swarm_avatar_theme')).toBe(false)
    expect(JSON.parse(values.get('swarm_avatar_themes_enabled')!)).toEqual([family, 'bee', 'blobs'])
  })
})

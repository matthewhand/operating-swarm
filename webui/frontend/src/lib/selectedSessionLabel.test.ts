import { describe, it, expect } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { cliKey, remoteKey, hydrateSessionLabel, rememberSession, sessionLabel, useSessionLabel } from './selectedSessionLabel'

describe('session-backed rail', () => {
  it('prefers titles and descriptions over activity and ignores opaque ids', () => {
    expect(sessionLabel({ title: 'hey hey', snippet: 'hey' })).toBe('hey hey')
    expect(sessionLabel({ title: 'e52f6413-c2c0-4435-bd0e-45157656f962', description: 'Task' })).toBe('Task')
    expect(sessionLabel({ title: 'A', memberId: 'A', snippet: 'recent' })).toBe('recent')
  })

  it.each(['hermes','openmuse','herdr','acpx'])('isolates %s selection during late hydrate and reconnect', provider => {
    const a = remoteKey(provider, 'a:1')
    const b = remoteKey(provider, 'b')
    const { result, rerender } = renderHook(key => useSessionLabel(key), { initialProps: a })
    act(() => rememberSession(a, { title: 'Selected', snippet: 'old error' }))
    expect(result.current).toBe('Selected')
    rerender(b)
    expect(result.current).toBe('')
    act(() => hydrateSessionLabel(a, 'a:1', { messages: [{ content: 'late' }] }))
    expect(result.current).toBe('')
    act(() => hydrateSessionLabel(b, 'b', { messages: [{ content: 'old' }, { role:'user', content: 'recent' }, {role:'tool', content:'ignore'}] }))
    expect(result.current).toBe('recent')
    act(() => hydrateSessionLabel(b, 'b', {session_title:'User title',messages:[]}))
    expect(result.current).toBe('User title')
    rerender(a)
    expect(result.current).toBe('Selected')
    rerender(cliKey('cli_agent', provider, 'a:1'))
    expect(result.current).toBe('')
    rerender(a)
    act(() => hydrateSessionLabel(a, 'a:1', { session_missing: true, messages: [] }))
    expect(result.current).toBe('')
  })
})

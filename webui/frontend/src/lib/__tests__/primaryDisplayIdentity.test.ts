import { beforeEach, describe, expect, it } from 'vitest'
import { roleBadgeLabel } from '../agentRoles'
import { publicProfile, rememberProfile } from '../agentProfile'
import { editedAgentLabel, saveAgentEdit } from '../agentEdits'
import { SYNTHETIC_SUPPORT, ensureSupportAgent } from '../supportAgent'
import { mergeStarters, starterAgents } from '../starter-agents'

describe('Primary role and default seat identity', () => {
  beforeEach(() => localStorage.clear())

  it('uses the role name on badges and the product name on both default catalogs', () => {
    expect(roleBadgeLabel('primary')).toBe('Primary')
    expect(roleBadgeLabel('OS Bot')).toBe('Primary')
    expect(SYNTHETIC_SUPPORT.name).toBe('OS Bot')
    expect(starterAgents().find(row => row.agent_id === 'starter-support')?.name).toBe('OS Bot')
  })

  it('upgrades the legacy profile name, preserving fields and custom names', () => {
    expect(publicProfile({ display_name: 'Support', role: 'primary', title: 'Keep' }))
      .toMatchObject({ display_name: 'OS Bot', role: 'primary', title: 'Keep' })
    expect(publicProfile({ display_name: 'Primary', role: 'primary' }).display_name).toBe('Primary')
    expect(publicProfile({ display_name: 'Support', role: 'support' }).display_name).toBe('Support')
    expect(publicProfile({ display_name: 'My hub', role: 'primary' }).display_name).toBe('My hub')
  })

  it('upgrades an old local editor name using its effective role, without inserting a seat', () => {
    saveAgentEdit('legacy-hub', { name: 'Support', role: 'primary' })
    expect(editedAgentLabel({ id: 'legacy-hub', name: 'Old catalog' })).toBe('OS Bot')
    saveAgentEdit('unrelated-support', { name: 'Support', role: 'engineer' })
    expect(editedAgentLabel({ id: 'unrelated-support' })).toBe('Support')
    saveAgentEdit('custom-hub', { name: 'My hub', role: 'primary' })
    expect(editedAgentLabel({ id: 'custom-hub' })).toBe('My hub')
  })

  it('honors a cached storefront role over the local edit role', () => {
    saveAgentEdit('cache-hub', { name: 'Support', role: 'engineer' })
    rememberProfile('cache-hub', { role: 'primary' })
    expect(editedAgentLabel({ id: 'cache-hub', name: 'Catalog' })).toBe('OS Bot')
  })

  it('upgrades a legacy profile that inherits the current role from its catalog row', () => {
    rememberProfile('inherited-hub', { display_name: 'Support' })
    expect(editedAgentLabel({ id: 'inherited-hub', role: 'primary' })).toBe('OS Bot')
    rememberProfile('inherited-other', { display_name: 'Support' })
    expect(editedAgentLabel({ id: 'inherited-other', role: 'engineer' })).toBe('Support')
  })

  it('keeps the existing catalog identity and all other defaults', () => {
    const current = starterAgents()
    const hub = current.find(row => row.agent_id === 'starter-support')!
    hub.name = 'Primary'
    const next = mergeStarters(current)
    expect(next.map(row => row.agent_id)).toEqual(current.map(row => row.agent_id))
    expect(next.find(row => row.agent_id === hub.agent_id)?.name).toBe('OS Bot')
    expect(next.filter(row => row.role === 'primary')).toHaveLength(1)
    const catalog = [{ ...SYNTHETIC_SUPPORT, id: 'existing-hub', name: 'Support' }]
    const hydrated = ensureSupportAgent(catalog)
    expect(hydrated.filter(row => row.role === 'primary')).toHaveLength(1)
    expect(hydrated.find(row => row.id === 'existing-hub')?.name).toBe('OS Bot')
    const existingHolder = mergeStarters([{ ...hub, agent_id: 'existing-hub', name: 'Support' }])
    expect(existingHolder.filter(row => row.role === 'primary')).toHaveLength(1)
    expect(existingHolder.find(row => row.agent_id === 'existing-hub')?.name).toBe('OS Bot')
    expect(existingHolder.some(row => row.agent_id === 'starter-support')).toBe(false)
  })
})

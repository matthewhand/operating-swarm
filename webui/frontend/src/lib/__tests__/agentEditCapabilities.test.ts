import { describe, expect, it } from 'vitest'
import {
  ComputerCapableEditDescriptor,
  MembersCapableEditDescriptor,
  NoComputerEditDescriptor,
  resolveEditDescriptor,
} from '../agentEditCapabilities'

describe('agentEditCapabilities abstraction', () => {
  describe('ComputerCapableEditDescriptor', () => {
    const desc = new ComputerCapableEditDescriptor()

    it('has computer capability and no members capability', () => {
      expect(desc.hasComputer).toBe(true)
      expect(desc.hasMembers).toBe(false)
      expect(desc.kind).toBe('computer_capable')
    })

    it('exposes Details, Library, and Computer tabs, but not Members', () => {
      const tabs = desc.tabs
      expect(tabs.map((t) => t.id)).toEqual(['details', 'library', 'computer'])
      expect(desc.supportsTab('computer')).toBe(true)
      expect(desc.supportsTab('members')).toBe(false)
      expect(desc.supportsTab('details')).toBe(true)
      expect(desc.supportsTab('library')).toBe(true)
    })
  })

  describe('NoComputerEditDescriptor', () => {
    const desc = new NoComputerEditDescriptor()

    it('has neither computer nor members capability', () => {
      expect(desc.hasComputer).toBe(false)
      expect(desc.hasMembers).toBe(false)
      expect(desc.kind).toBe('no_computer')
    })

    it('exposes only shared tabs: Details and Library', () => {
      const tabs = desc.tabs
      expect(tabs.map((t) => t.id)).toEqual(['details', 'library'])
      expect(desc.supportsTab('computer')).toBe(false)
      expect(desc.supportsTab('members')).toBe(false)
    })
  })

  describe('MembersCapableEditDescriptor', () => {
    const desc = new MembersCapableEditDescriptor()

    it('has members capability and no computer capability', () => {
      expect(desc.hasComputer).toBe(false)
      expect(desc.hasMembers).toBe(true)
      expect(desc.kind).toBe('members_capable')
    })

    it('exposes Details, Library, and Members tabs, but not Computer', () => {
      const tabs = desc.tabs
      expect(tabs.map((t) => t.id)).toEqual(['details', 'library', 'members'])
      expect(desc.supportsTab('members')).toBe(true)
      expect(desc.supportsTab('computer')).toBe(false)
      expect(desc.supportsTab('details')).toBe(true)
      expect(desc.supportsTab('library')).toBe(true)
    })
  })

  describe('resolveEditDescriptor', () => {
    it('resolves string kind names', () => {
      expect(resolveEditDescriptor('computer_capable')).toBeInstanceOf(ComputerCapableEditDescriptor)
      expect(resolveEditDescriptor('members_capable')).toBeInstanceOf(MembersCapableEditDescriptor)
      expect(resolveEditDescriptor('no_computer')).toBeInstanceOf(NoComputerEditDescriptor)
    })

    it('resolves chat / team agents to MembersCapableEditDescriptor', () => {
      expect(resolveEditDescriptor({ isChat: true })).toBeInstanceOf(MembersCapableEditDescriptor)
      expect(resolveEditDescriptor({ isTeam: true })).toBeInstanceOf(MembersCapableEditDescriptor)
      expect(resolveEditDescriptor({ kind: 'team' })).toBeInstanceOf(MembersCapableEditDescriptor)
      expect(resolveEditDescriptor({ kind: 'chat' })).toBeInstanceOf(MembersCapableEditDescriptor)
      expect(resolveEditDescriptor({ agent_type: 'team' })).toBeInstanceOf(MembersCapableEditDescriptor)
    })

    it('resolves API agents with computer control to ComputerCapableEditDescriptor', () => {
      expect(resolveEditDescriptor({ kind: 'api', hasComputerControl: true })).toBeInstanceOf(
        ComputerCapableEditDescriptor,
      )
      expect(resolveEditDescriptor({ agent_type: 'api' })).toBeInstanceOf(
        ComputerCapableEditDescriptor,
      )
    })

    it('resolves CLI / remote without computer to NoComputerEditDescriptor', () => {
      expect(resolveEditDescriptor({ kind: 'cli' })).toBeInstanceOf(NoComputerEditDescriptor)
      expect(resolveEditDescriptor({ kind: 'remote' })).toBeInstanceOf(NoComputerEditDescriptor)
      expect(resolveEditDescriptor(undefined)).toBeInstanceOf(NoComputerEditDescriptor)
    })
  })
})

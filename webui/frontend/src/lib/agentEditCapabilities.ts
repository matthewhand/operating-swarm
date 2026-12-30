/**
 * Agent-type edit tab & capability abstraction.
 *
 * Provides a polymorphic baseclass/subclass hierarchy for agent edit surfaces
 * (replacing hard-coded tab strips with capability descriptors):
 *   - ComputerCapableEditDescriptor (e.g. API agents with computer control):
 *       tabs include Computer, not Members
 *   - NoComputerEditDescriptor (CLI / remote / non-computer seats):
 *       neither Computer nor Members, only shared tabs (Details, Library)
 *   - MembersCapableEditDescriptor (chat / discussion / team agents):
 *       tabs include Members, not Computer
 */

export type AgentEditKind = 'computer_capable' | 'no_computer' | 'members_capable'

export type AgentEditTabId = 'details' | 'library' | 'computer' | 'members'

export interface AgentEditTab {
  id: AgentEditTabId
  label: string
}

export abstract class AgentEditDescriptor {
  abstract readonly kind: AgentEditKind
  abstract readonly hasComputer: boolean
  abstract readonly hasMembers: boolean

  get tabs(): readonly AgentEditTab[] {
    const list: AgentEditTab[] = [
      { id: 'details', label: 'Details' },
      { id: 'library', label: 'Library' },
    ]
    if (this.hasComputer) {
      list.push({ id: 'computer', label: 'Computer' })
    }
    if (this.hasMembers) {
      list.push({ id: 'members', label: 'Members' })
    }
    return list
  }

  supportsTab(tabId: AgentEditTabId): boolean {
    return this.tabs.some((t) => t.id === tabId)
  }
}

export class ComputerCapableEditDescriptor extends AgentEditDescriptor {
  readonly kind = 'computer_capable' as const
  readonly hasComputer = true
  readonly hasMembers = false
}

export class NoComputerEditDescriptor extends AgentEditDescriptor {
  readonly kind = 'no_computer' as const
  readonly hasComputer = false
  readonly hasMembers = false
}

export class MembersCapableEditDescriptor extends AgentEditDescriptor {
  readonly kind = 'members_capable' as const
  readonly hasComputer = false
  readonly hasMembers = true
}

export interface ResolveEditDescriptorInput {
  kind?: string | null
  agent_type?: string | null
  isChat?: boolean
  isTeam?: boolean
  hasComputerControl?: boolean
}

/**
 * Resolves the appropriate AgentEditDescriptor for a given agent or edit mode.
 */
export function resolveEditDescriptor(
  input: AgentEditKind | ResolveEditDescriptorInput | undefined | null,
): AgentEditDescriptor {
  if (!input) return new NoComputerEditDescriptor()

  if (typeof input === 'string') {
    if (input === 'computer_capable') return new ComputerCapableEditDescriptor()
    if (input === 'members_capable') return new MembersCapableEditDescriptor()
    return new NoComputerEditDescriptor()
  }

  // Chat / discussion / team agents are members-capable
  if (
    input.isChat ||
    input.isTeam ||
    input.kind === 'team' ||
    input.kind === 'chat' ||
    input.agent_type === 'team' ||
    input.agent_type === 'chat'
  ) {
    return new MembersCapableEditDescriptor()
  }

  // Computer-capable: API agents with computer control
  if (
    input.hasComputerControl ||
    (input.kind === 'api' && input.hasComputerControl !== false) ||
    (input.agent_type === 'api' && input.hasComputerControl !== false)
  ) {
    return new ComputerCapableEditDescriptor()
  }

  // Fallback: no computer control (CLI, remote, etc.)
  return new NoComputerEditDescriptor()
}

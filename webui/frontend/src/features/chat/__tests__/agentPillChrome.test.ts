/**
 * The floating agent pill's chrome, as a decision table.
 *
 * Two questions, deliberately kept apart because they have different answers
 * for different reasons:
 *
 *   EDIT    — an agent is not permanently tied to a provider, so the pencil
 *             belongs to every seat that HAS an agent-config surface, whatever
 *             its kind. Gating it on a provider-derived id made the control
 *             appear on API-managed seats and vanish everywhere else, which read
 *             as "editable" being a property of the provider.
 *   FOLDER  — a working folder is a local-filesystem fact. A remote bridge owns
 *             a different filesystem, so it never offers the picker; a team
 *             seat has no single working folder at all.
 *
 * The table is pure on purpose: the pill used to re-derive these answers inline
 * from three separate props, which is how a fourth seat shape could arrive
 * holding the wrong one.
 */
import { describe, expect, it } from 'vitest'
import { resolveAgentPillChrome } from '../agentPillChrome'

const LOCAL_AGENT = {
  teamSeat: false,
  remoteSeat: false,
  agentId: 'codey',
  agentName: 'Codey',
  folderControlSeat: false,
  seatHasRole: false,
  folderBound: false,
}

describe('the pencil is a property of the seat, not of the provider', () => {
  it('offers the pencil on a local API-managed seat', () => {
    const chrome = resolveAgentPillChrome(LOCAL_AGENT)
    expect(chrome.edit).not.toBeNull()
    expect(chrome.edit?.target).toBe('agent')
    expect(chrome.edit?.agentId).toBe('codey')
    expect(chrome.edit?.label).toBe('Edit agent')
    expect(chrome.edit?.tip).toBe('Edit agent')
  })

  it('offers the pencil on a CLI seat, which has no provider-derived blueprint', () => {
    // The seat that motivated the change: a remote seat carries no
    // `?blueprint=`, so every id-shaped gate it was passing on came up empty and
    // the pill rendered no pencil at all.
    const chrome = resolveAgentPillChrome({
      ...LOCAL_AGENT,
      agentId: 'hermes-bot',
      agentName: 'Hermes',
    })
    expect(chrome.edit?.target).toBe('agent')
    expect(chrome.edit?.agentId).toBe('hermes-bot')
  })

  it('offers the pencil on a remote seat, and names the seat it edits', () => {
    const chrome = resolveAgentPillChrome({
      ...LOCAL_AGENT,
      remoteSeat: true,
      agentId: 'anythingllm:gpt-4o',
      agentName: 'AnythingLLM',
    })
    expect(chrome.edit?.target).toBe('agent')
    expect(chrome.edit?.agentId).toBe('anythingllm:gpt-4o')
  })

  it('offers a team its own editor, never the agent one', () => {
    const chrome = resolveAgentPillChrome({
      ...LOCAL_AGENT,
      teamSeat: true,
      agentId: 'team:demo',
      agentName: 'Demo Team',
    })
    expect(chrome.edit?.target).toBe('team')
    expect(chrome.edit?.label).toBe('Edit team')
    expect(chrome.edit?.tip).toBe('Edit team')
  })

  it('offers nothing on a seat with no agent to edit', () => {
    // The empty pill is inert and says so; a pencil there would be a dead
    // control next to a documented placeholder.
    const chrome = resolveAgentPillChrome({ ...LOCAL_AGENT, agentId: '', agentName: '' })
    expect(chrome.edit).toBeNull()
  })

  it('trims an id it is handed rather than offering a blank target', () => {
    const chrome = resolveAgentPillChrome({ ...LOCAL_AGENT, agentId: '   ' })
    expect(chrome.edit).toBeNull()
  })

  it('prefers the team editor even when a team seat also resolves a member id', () => {
    const chrome = resolveAgentPillChrome({
      ...LOCAL_AGENT,
      teamSeat: true,
      agentId: 'antigravity',
      agentName: 'Antigravity',
    })
    expect(chrome.edit?.target).toBe('team')
  })
})

describe('the folder is a local-filesystem fact', () => {
  it('offers the picker to a CLI seat whose editor has the control', () => {
    expect(resolveAgentPillChrome({ ...LOCAL_AGENT, folderControlSeat: true }).folder).toBe(true)
  })

  it('never offers it on a remote seat, whatever the destination claims', () => {
    // A remote bridge owns a different filesystem, so the control is absent by
    // doctrine rather than by capability. Asserting the negative against a seat
    // that is even told it CAN bind a folder is the point: if a caller ever
    // derives the flag from a remote's declared capabilities, the pill still
    // says no.
    const chrome = resolveAgentPillChrome({
      ...LOCAL_AGENT,
      remoteSeat: true,
      folderControlSeat: true,
      agentId: 'anythingllm',
      agentName: 'AnythingLLM',
    })
    expect(chrome.folder).toBe(false)
  })

  it('never offers it on a team seat, which has no single working folder', () => {
    const chrome = resolveAgentPillChrome({
      ...LOCAL_AGENT,
      teamSeat: true,
      folderControlSeat: true,
    })
    expect(chrome.folder).toBe(false)
  })

  it('withholds it when the destination editor has no folder control', () => {
    expect(resolveAgentPillChrome(LOCAL_AGENT).folder).toBe(false)
  })

  it('withholds it on a role seat, whose folder belongs to the role definition', () => {
    const chrome = resolveAgentPillChrome({
      ...LOCAL_AGENT,
      folderControlSeat: true,
      seatHasRole: true,
    })
    expect(chrome.folder).toBe(false)
  })

  it('drops it once a folder is bound, because the label column then states it', () => {
    const chrome = resolveAgentPillChrome({
      ...LOCAL_AGENT,
      folderControlSeat: true,
      folderBound: true,
    })
    expect(chrome.folder).toBe(false)
  })

  it('leaves the pencil when the folder is withheld', () => {
    // The two controls are not a bundle. Suppressing the folder must never cost
    // the operator the route to the editor that owns the folder setting.
    for (const input of [
      { ...LOCAL_AGENT, folderControlSeat: true, seatHasRole: true },
      { ...LOCAL_AGENT, folderControlSeat: true, folderBound: true },
      { ...LOCAL_AGENT, folderControlSeat: false },
    ]) {
      const chrome = resolveAgentPillChrome(input)
      expect(chrome.folder).toBe(false)
      expect(chrome.edit).not.toBeNull()
    }
  })
})

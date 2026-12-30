import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_EDITS_KEY, saveAgentEdit } from '../agentEdits'
import {
  chatFolderParams,
  folderRequestValue,
  isValidFolderPath,
  loadAgentFolder,
  loadInheritedSectionFolder,
} from '../agentFolder'
import { RAIL_SECTIONS_STORAGE_KEY, saveRailSections } from '../railSections'

describe('agentFolder (REQ-167 / #2364)', () => {
  afterEach(() => {
    localStorage.removeItem(AGENT_EDITS_KEY)
    localStorage.removeItem(RAIL_SECTIONS_STORAGE_KEY)
  })

  it('persists folder on the agent edit record', () => {
    saveAgentEdit('cli_agent', { folder: '  /home/dev/tool  ' })
    expect(loadAgentFolder('cli_agent')).toBe('/home/dev/tool')
    expect(folderRequestValue('cli_agent')).toBe('/home/dev/tool')
    expect(chatFolderParams('cli_agent')).toEqual({ folder: '/home/dev/tool' })
  })

  it('omits folder from session/chat params when unset', () => {
    expect(loadAgentFolder('cli_agent')).toBe('')
    expect(folderRequestValue('cli_agent')).toBeUndefined()
    expect(chatFolderParams('cli_agent')).toBeUndefined()
  })

  it('rejects invalid path format', () => {
    expect(isValidFolderPath('')).toBe(true)
    expect(isValidFolderPath('/home/dev/tool')).toBe(true)
    expect(isValidFolderPath('./project')).toBe(true)
    expect(isValidFolderPath('/invalid/*/path')).toBe(false)
  })

  it('#2364: a section folder is never sent as a request param (server resolves inheritance)', () => {
    saveRailSections({
      sections: [{ id: 'sec_1', name: 'Work', folder: '/path/to/section_workspace' }],
      membership: { dev_bot: 'sec_1' },
      unassignedCollapsed: false,
    })
    expect(loadInheritedSectionFolder('dev_bot')).toBe('/path/to/section_workspace')
    expect(loadInheritedSectionFolder('stranger')).toBe('')
    expect(loadAgentFolder('dev_bot')).toBe('')
    expect(folderRequestValue('dev_bot')).toBeUndefined()
    expect(chatFolderParams('dev_bot')).toBeUndefined()

    saveAgentEdit('dev_bot', { folder: '/custom/bot/override' })
    expect(folderRequestValue('dev_bot')).toBe('/custom/bot/override')
    expect(chatFolderParams('dev_bot')).toEqual({ folder: '/custom/bot/override' })
  })
})

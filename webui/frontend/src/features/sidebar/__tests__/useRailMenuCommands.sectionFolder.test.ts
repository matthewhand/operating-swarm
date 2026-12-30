import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRailMenuCommands } from '../useRailMenuCommands'
import type { RailSectionsState } from '../../../lib/railSections'

const BASE: RailSectionsState = {
  sections: [{ id: 'sec_1', name: 'Work', folder: '/old' }],
  membership: {},
  unassignedCollapsed: false,
}

function setup(state: RailSectionsState = BASE) {
  let current = state
  const setSectionState = vi.fn((next: unknown) => {
    current = typeof next === 'function' ? (next as (s: RailSectionsState) => RailSectionsState)(current) : (next as RailSectionsState)
  })
  const noop = vi.fn()
  const hook = renderHook(() =>
    useRailMenuCommands({
      menu: null,
      sectionMenu: { sectionId: 'sec_1', sectionName: 'Work', x: 0, y: 0 },
      paneMenu: null,
      sectionState: state,
      editingSectionId: null,
      editingSectionName: '',
      notifyIds: [],
      notifyHint: null,
      isPinnedId: () => false,
      setMenu: noop,
      setSectionMenu: noop,
      setPaneMenu: noop,
      setSectionState,
      setEditingSectionId: noop,
      setEditingSectionName: noop,
      setPins: noop,
      setNotifyIds: noop,
      setNotifyHint: noop,
      sectionFolderSectionId: null,
      setSectionFolderSectionId: noop,
    }),
  )
  return { hook, get: () => current }
}

describe('section folder assignment goes through the directory picker', () => {
  afterEach(() => vi.restoreAllMocks())

  it('opens the picker seeded with the current folder and never calls window.prompt', () => {
    const prompt = vi.spyOn(window, 'prompt')
    const { hook } = setup()
    act(() => hook.result.current.handleSectionMenuSelect('section-set-folder'))
    expect(prompt).not.toHaveBeenCalled()
    expect(hook.result.current.folderPicker).toEqual({ sectionId: 'sec_1', initialPath: '/old' })
  })

  it('commits the chosen directory to the section, then closes', () => {
    const { hook, get } = setup()
    act(() => hook.result.current.handleSectionMenuSelect('section-set-folder'))
    act(() => hook.result.current.commitFolderPicker('/new/dir'))
    expect(get().sections[0].folder).toBe('/new/dir')
    expect(hook.result.current.folderPicker).toBeNull()
  })

  it('cancelling the picker leaves the folder unchanged', () => {
    const { hook, get } = setup()
    act(() => hook.result.current.handleSectionMenuSelect('section-set-folder'))
    act(() => hook.result.current.closeFolderPicker())
    expect(get().sections[0].folder).toBe('/old')
    expect(hook.result.current.folderPicker).toBeNull()
  })
})

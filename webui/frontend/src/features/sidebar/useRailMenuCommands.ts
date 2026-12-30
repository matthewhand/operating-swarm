// #856 slice 11: rail context-menu / section / notification command surface
// moved verbatim from AgentSidebar (menu close, section rename/create/move/
// delete/talk-lock, move-to-section, per-agent bubble-theme override, pane
// menu, notification toggle + permission retry). Menu states stay
// page-owned; this hook owns the commands that act on them.
import { useCallback, useState, type Dispatch, type SetStateAction } from 'react'
import {
  setAgentBubbleTheme,
  setSessionBubbleTheme,
  type BubbleTheme,
} from '../../lib/bubbleTheme'
import { parseRailChatRowId } from '../../lib/railChatRows'
import {
  isAgentNotifyEnabled,
  disableAgentNotify,
  enableAgentNotifications,
} from '../../lib/agentNotifications'
import {
  NEW_SECTION_TARGET,
  PROVEN_SECTION_NAME,
  PROVEN_SECTION_TARGET,
  clearSectionFolder,
  createSection,
  createSectionWithAgent,
  deleteSection,
  isUnassignedSection,
  moveAgentToSection,
  moveSection,
  renameSection,
  setSectionFolder,
  type RailSectionsState,
  sectionFolder,
  toggleSectionInternalOnly,
} from '../../lib/railSections'
import { unpinAgent, type PinnedAgent } from '../../lib/pinnedAgents'
import type { RailMenuItemId } from '../../lib/railContextMenu'
import type {
  ContextMenuState,
  NotifyOutcomeHint,
  SectionMenuState,
} from './rows'

export interface RailMenuCommandsOptions {
  menu: ContextMenuState | null
  sectionMenu: SectionMenuState | null
  paneMenu: { x: number; y: number } | null
  sectionState: RailSectionsState
  editingSectionId: string | null
  editingSectionName: string
  notifyIds: string[]
  notifyHint: NotifyOutcomeHint | null
  isPinnedId: (id: string | null | undefined) => boolean
  setMenu: Dispatch<SetStateAction<ContextMenuState | null>>
  setSectionMenu: Dispatch<SetStateAction<SectionMenuState | null>>
  setPaneMenu: Dispatch<SetStateAction<{ x: number; y: number } | null>>
  setSectionState: Dispatch<SetStateAction<RailSectionsState>>
  setEditingSectionId: Dispatch<SetStateAction<string | null>>
  setEditingSectionName: Dispatch<SetStateAction<string>>
  setPins: Dispatch<SetStateAction<PinnedAgent[]>>
  setNotifyIds: Dispatch<SetStateAction<string[]>>
  setNotifyHint: Dispatch<SetStateAction<NotifyOutcomeHint | null>>
  /**
   * #2364: which section the Folder dialog is editing, or null when it is
   * closed. Kept here, with the other menu-owned command state, because the
   * dialog is opened BY a menu selection — it is not a separate surface.
   */
  sectionFolderSectionId?: string | null
  setSectionFolderSectionId?: Dispatch<SetStateAction<string | null>>
}

export function useRailMenuCommands(opts: RailMenuCommandsOptions) {
  const [folderPicker, setFolderPicker] = useState<{
    sectionId: string
    initialPath: string
  } | null>(null)
  const {
    menu: _menu,
    sectionMenu,
    sectionState,
    editingSectionId,
    editingSectionName,
    notifyIds,
    notifyHint,
    isPinnedId,
    setMenu,
    setSectionMenu,
    setPaneMenu,
    setSectionState,
    setEditingSectionId,
    setEditingSectionName,
    setPins,
    setNotifyIds,
    setNotifyHint,
    setSectionFolderSectionId,
  } = opts
  void _menu

  const closeMenu = useCallback(() => {
    setMenu(null)
    setSectionMenu(null)
    setPaneMenu(null)
  }, [setMenu, setSectionMenu, setPaneMenu])

  /**
   * #2364 — apply a Folder from the dialog, or clear it from the menu.
   *
   * Both write the same field through `setSectionFolder`, which sanitizes and
   * then calls `saveRailSections` — so the change lands in the section state
   * that `AgentSidebar.flushPrefsSave` already PATCHes to /v1/preferences/.
   * There is no second request, no new endpoint and no per-section store to
   * keep in step with the durable one.
   */
  const applySectionFolder = useCallback(
    (sectionId: string, folder: string) => {
      setSectionState((current) => setSectionFolder(current, sectionId, folder))
      setSectionFolderSectionId?.(null)
    },
    [setSectionFolderSectionId, setSectionState],
  )

  const clearSectionFolderFor = useCallback(
    (sectionId: string) => {
      setSectionState((current) => clearSectionFolder(current, sectionId))
      closeMenu()
    },
    [closeMenu, setSectionState],
  )

  const commitSectionRename = useCallback(() => {
    if (!editingSectionId) return
    setSectionState((current) => renameSection(current, editingSectionId, editingSectionName))
    setEditingSectionId(null)
    setEditingSectionName('')
  }, [editingSectionId, editingSectionName])

  const cancelSectionRename = useCallback(() => {
    setEditingSectionId(null)
    setEditingSectionName('')
  }, [setEditingSectionId, setEditingSectionName])

  const startSectionRename = useCallback((sectionId: string, name: string) => {
    setEditingSectionId(sectionId)
    setEditingSectionName(name)
    setSectionMenu(null)
  }, [setEditingSectionId, setEditingSectionName, setSectionMenu])

  const handleMoveTo = useCallback(
    (agentId: string, target: string) => {
      if (!agentId) return
      // #801: a pinned agent moved to a section must LEAVE the pin grid —
      // excludePinnedFromList strips pinned ids from the section lists, so
      // keeping the pin would park the agent in limbo (membership set, row
      // rendered nowhere). Unpinning matches drag-to-section behavior.
      const wasPinned = isPinnedId(agentId)
      if (wasPinned) {
        setPins((current) =>
          current.some((pin) => pin.id === agentId) ? unpinAgent(agentId, current) : current,
        )
      }
      if (target === PROVEN_SECTION_TARGET) {
        setSectionState((current) => {
          const existing = current.sections.find((section) =>
            section.id === target || section.name.trim().toLowerCase() === PROVEN_SECTION_NAME.toLowerCase(),
          )
          return existing
            ? moveAgentToSection(current, agentId, existing.id)
            : createSectionWithAgent(current, agentId, PROVEN_SECTION_NAME).state
        })
        closeMenu()
        return
      }
      if (target === NEW_SECTION_TARGET) {
        const created = createSectionWithAgent(sectionState, agentId)
        setSectionState(created.state)
        startSectionRename(created.section.id, created.section.name)
        closeMenu()
        return
      }
      setSectionState((current) => moveAgentToSection(current, agentId, target))
      closeMenu()
    },
    [closeMenu, isPinnedId, sectionState, setPins, setSectionState, startSectionRename],
  )

  /**
   * #724: dispatch the bubble-theme override from the rail menu.
   *
   * The submenu acts on the ROW it was opened on, and that row is what decides
   * the level: a chat row names a session, so the choice is that conversation's
   * and the seat stays the fallback; a seat row keeps writing the seat's own
   * key exactly as before. Deriving it from the row id means the write lands
   * on the same level the check mark in that same submenu was describing.
   */
  const handleBubbleTheme = useCallback(
    (rowId: string, theme: string) => {
      if (!rowId) return
      const next = theme === '__default__' ? null : (theme as BubbleTheme)
      // A rail chat row's id IS the composite key (`railChatRowId`) — the rail
      // already treats that id as the conversation's identity, so the theme map
      // keys on it rather than on a bare session id that two seats could share.
      if (parseRailChatRowId(rowId)) setSessionBubbleTheme(rowId, next)
      else setAgentBubbleTheme(rowId, next)
      closeMenu()
    },
    [closeMenu],
  )

  const openSectionMenuAt = useCallback(
    (sectionId: string, sectionName: string, clientX: number, clientY: number) => {
      if (isUnassignedSection(sectionId)) return
      const pad = 8
      const width = 200
      const height = 220
      const x = Math.min(clientX, window.innerWidth - width - pad)
      const y = Math.min(clientY, window.innerHeight - height - pad)
      setMenu(null)
      setSectionMenu({
        sectionId,
        sectionName,
        x: Math.max(pad, x),
        y: Math.max(pad, y),
      })
    },
    [setMenu, setSectionMenu],
  )

  const handleSectionMenuSelect = useCallback(
    (id: RailMenuItemId) => {
      if (!sectionMenu) return
      const { sectionId, sectionName } = sectionMenu
      if (id === 'section-create') {
        const created = createSection(sectionState)
        setSectionState(created.state)
        closeMenu()
        startSectionRename(created.section.id, created.section.name)
        return
      }
      if (id === 'section-rename') {
        startSectionRename(sectionId, sectionName)
        return
      }
      if (id === 'section-talk-lock') {
        setSectionState((current) => toggleSectionInternalOnly(current, sectionId))
        closeMenu()
        return
      }
      if (id === 'section-set-folder' || id === 'section-folder') {
        // The picker browses real server directories, so an assigned folder is
        // always a path that exists and is permitted - nothing is typed blind.
        const initialPath = sectionFolder(sectionState, sectionId) || ''
        setFolderPicker({ sectionId, initialPath })
        closeMenu()
        return
      }
      if (id === 'section-clear-folder' || id === 'section-folder-clear') {
        setSectionState((current) => setSectionFolder(current, sectionId, undefined))
        closeMenu()
        return
      }
      if (id === 'section-move-up') {
        setSectionState((current) => moveSection(current, sectionId, 'up'))
        closeMenu()
        return
      }
      if (id === 'section-move-down') {
        setSectionState((current) => moveSection(current, sectionId, 'down'))
        closeMenu()
        return
      }
      if (id === 'section-delete') {
        setSectionState((current) => deleteSection(current, sectionId))
        if (editingSectionId === sectionId) cancelSectionRename()
        closeMenu()
      }
    },
    [
      cancelSectionRename,
      clearSectionFolderFor,
      closeMenu,
      editingSectionId,
      sectionMenu,
      sectionState,
      setSectionFolderSectionId,
      setSectionState,
      startSectionRename,
    ],
  )

  // #172: right-click the rail background to create a fresh empty section.
  // Drag any agent/pin onto its header to move it in (dropOnSection accepts
  // both rows and pinned ids), so sections can group a "locked comms" roster.
  const openPaneMenuAt = useCallback((clientX: number, clientY: number) => {
    const pad = 8
    const width = 200
    const height = 160
    const x = Math.min(clientX, window.innerWidth - width - pad)
    const y = Math.min(clientY, window.innerHeight - height - pad)
    setMenu(null)
    setSectionMenu(null)
    setPaneMenu({ x: Math.max(pad, x), y: Math.max(pad, y) })
  }, [setMenu, setSectionMenu, setPaneMenu])

  const handlePaneMenuSelect = useCallback(
    (id: RailMenuItemId) => {
      if (id !== 'section-create') return
      const created = createSection(sectionState)
      setSectionState(created.state)
      closeMenu()
      startSectionRename(created.section.id, created.section.name)
    },
    [closeMenu, sectionState, setSectionState, startSectionRename],
  )

  const toggleNotify = useCallback(
    async (agentId: string) => {
      if (!agentId) {
        closeMenu()
        return
      }
      if (isAgentNotifyEnabled(agentId, notifyIds)) {
        setNotifyIds(disableAgentNotify(agentId, notifyIds))
        closeMenu()
        return
      }
      const result = await enableAgentNotifications(agentId)
      setNotifyIds(result.ids)
      closeMenu()
      if (result.outcome !== 'granted') {
        setNotifyHint({
          agentId,
          outcome: result.outcome,
          requestFailed: result.requestFailed,
        })
      }
    },
    [closeMenu, notifyIds, setNotifyHint, setNotifyIds],
  )

  /** #546: re-ask. `never-asked` means the prompt did not appear, so it is worth
   *  another attempt rather than a dead-end sentence. */
  const retryNotifyPermission = useCallback(async () => {
    if (!notifyHint) return
    const result = await enableAgentNotifications(notifyHint.agentId)
    setNotifyIds(result.ids)
    if (result.outcome === 'granted') {
      setNotifyHint(null)
      return
    }
    setNotifyHint({
      agentId: notifyHint.agentId,
      outcome: result.outcome,
      requestFailed: result.requestFailed,
    })
  }, [notifyHint, setNotifyHint, setNotifyIds])

  const closeFolderPicker = useCallback(() => setFolderPicker(null), [])
  const commitFolderPicker = useCallback(
    (path: string) => {
      if (folderPicker) {
        const { sectionId } = folderPicker
        setSectionState((current) => setSectionFolder(current, sectionId, path))
      }
      setFolderPicker(null)
    },
    [folderPicker, setSectionState],
  )

  return {
    folderPicker,
    closeFolderPicker,
    commitFolderPicker,
    closeMenu,
    commitSectionRename,
    cancelSectionRename,
    startSectionRename,
    handleMoveTo,
    handleBubbleTheme,
    openSectionMenuAt,
    handleSectionMenuSelect,
    applySectionFolder,
    openPaneMenuAt,
    handlePaneMenuSelect,
    toggleNotify,
    retryNotifyPermission,
  }
}

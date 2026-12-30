/**
 * #1674 — the `+` / "Add bot" dropdown.
 *
 * One control next to Search, three jobs, anchored to the button that opens it
 * (the rail's "search or create" strip) instead of a settings detour:
 *
 *  - **Create new agent** → `onCreateBot`, the caller's existing AddAgentWizard
 *    state. No second creation flow is invented here.
 *  - **Create group** → `onCreateGroupChat`, the caller's existing group
 *    composer entry point (the same one the rail's footer button uses).
 *  - **Create room** → `onCreateRoom`, only when the caller supplies it. The
 *    rail uses this to open the room form after an empty room segment has
 *    collapsed. Callers that omit it keep the two-action menu.
 *  - **Your agents** → a filterable, keyboard-navigable list of the *existing*
 *    agents the caller already has (avatar + display name). Picking one runs
 *    `onStartChat(agentId)` — a NEW chat session with that agent, not a focus
 *    of whatever thread happens to be open.
 *
 * The component owns no agent registry of its own: it takes plain rows and
 * callbacks, so the rail (and any future navbar mount) share one menu
 * and one set of handlers.
 *
 * Copy is the product's own vocabulary (the create wizard is "Add Agent", the
 * composer is "group") — no third-party chrome strings.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Hash, Plus, Users } from 'lucide-react'
import AgentAvatar from './AgentAvatar'
// #1692/#1869: one avatar-URL precedence for every seat surface. The menu does
// not decide which field a row's face lives under — see the note on
// `seatAvatarSrc`. Declaring the four spellings here is what lets a caller hand
// the menu the seat row as it stands, instead of pre-flattening it to one field
// and losing the other three.
import { seatAvatarSrc, type SeatAvatarRow } from '../lib/seatAvatar'

export interface AddBotMenuAgent extends SeatAvatarRow {
  id: string
  /** Display name as the rail shows it (pin renames included). */
  label: string
}

export interface AddBotMenuProps {
  /** The existing agents to offer. Same list the rail already renders. */
  agents?: AddBotMenuAgent[]
  /** Marks the currently open seat (visual only — picking still starts fresh). */
  activeAgentId?: string
  onCreateBot: () => void
  onCreateGroupChat: () => void
  /**
   * Open the caller's room form. Omitted callers do not show the row, so the
   * two-action keyboard order stays put.
   */
  onCreateRoom?: () => void
  /** Start a NEW chat session with this agent id. */
  onStartChat: (agentId: string) => void
  /** Trigger copy. The rail keeps its historical "Add agent" wording. */
  triggerLabel?: string
  className?: string
  /**
   * Edge of the trigger the panel shares. Callers pass
   * `sideAwarePopupAlign(railSide)`: `start` on a left dock, `end` on a
   * right dock, so the panel grows into the page. The component does not
   * read or store the dock preference itself.
   */
  align?: 'start' | 'end'
}

export const ADD_BOT_MENU_TRIGGER_TESTID = 'add-bot-menu-trigger'
export const ADD_BOT_MENU_PANEL_TESTID = 'os-add-bot-menu'
export const ADD_BOT_MENU_SEARCH_TESTID = 'os-add-bot-menu-search'
export const ADD_BOT_MENU_LIST_TESTID = 'os-add-bot-menu-agents'
export const ADD_BOT_MENU_CREATE_BOT_TESTID = 'os-add-bot-menu-create-bot'
export const ADD_BOT_MENU_CREATE_GROUP_TESTID = 'os-add-bot-menu-create-group'
export const ADD_BOT_MENU_CREATE_ROOM_TESTID = 'os-add-bot-menu-create-room'
export const ADD_BOT_MENU_EMPTY_TESTID = 'os-add-bot-menu-empty'
export const ADD_BOT_MENU_OPTION_TESTID = (agentId: string) =>
  `os-add-bot-menu-agent-${agentId}`

/** One navigable row: the create actions, then the filtered agent rows. */
type AddBotMenuEntry =
  | { kind: 'create-bot' }
  | { kind: 'create-group' }
  | { kind: 'create-room' }
  | { kind: 'agent'; agent: AddBotMenuAgent }

const CREATE_BOT_ENTRY: AddBotMenuEntry = { kind: 'create-bot' }
const CREATE_GROUP_ENTRY: AddBotMenuEntry = { kind: 'create-group' }
const CREATE_ROOM_ENTRY: AddBotMenuEntry = { kind: 'create-room' }

function matchesQuery(agent: AddBotMenuAgent, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return (
    agent.label.toLowerCase().includes(q) || agent.id.toLowerCase().includes(q)
  )
}

const VIEWPORT_MARGIN_PX = 8

/**
 * Prefer the dock edge, then slide and shrink inside the viewport. The panel
 * is fixed in a body portal: keeping it under the transformed, overflow-hidden
 * rail would both clip it and let search focus scroll that rail after placement.
 * Coordinates must therefore stay in viewport space, not be trigger-relative.
 *
 * A zero box means there is no layout engine (jsdom). Leave the stylesheet
 * in charge rather than writing `NaN`.
 */
export function placeAddBotMenuPanel(
  menu: HTMLElement,
  panel: HTMLElement,
  align: 'start' | 'end',
): void {
  const menuRect = menu.getBoundingClientRect()
  if (menuRect.width === 0 && menuRect.height === 0) return
  const vw = document.documentElement.clientWidth || window.innerWidth
  panel.style.width = ''
  panel.style.left = ''
  panel.style.right = ''
  const natural = panel.getBoundingClientRect().width
  const width = Math.min(natural, Math.max(0, vw - VIEWPORT_MARGIN_PX * 2))
  const preferredLeft = align === 'end' ? menuRect.right - width : menuRect.left
  const maxLeft = vw - VIEWPORT_MARGIN_PX - width
  const clamped = Math.min(
    Math.max(preferredLeft, VIEWPORT_MARGIN_PX),
    Math.max(VIEWPORT_MARGIN_PX, maxLeft),
  )
  panel.style.width = `${width}px`
  panel.style.right = 'auto'
  panel.style.left = `${clamped}px`
  const vh = window.innerHeight
  panel.style.maxHeight = `${Math.max(0, vh - VIEWPORT_MARGIN_PX * 2)}px`
  const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
  const preferredTop = menuRect.bottom + rootFontSize * 0.35
  const maxTop = vh - VIEWPORT_MARGIN_PX - panel.getBoundingClientRect().height
  panel.style.top = `${Math.min(Math.max(preferredTop, VIEWPORT_MARGIN_PX), Math.max(VIEWPORT_MARGIN_PX, maxTop))}px`
}

/**
 * The slash popup reveals its selected row with `scrollIntoView({ block:
 * 'nearest' })`. That scrolls every ancestor, including the document. This
 * menu's rows live in `.os-add-bot-menu__scroll`, and a page jump is the
 * defect, so the same nearest-edge adjustment is applied only to that scroller.
 */
export function revealAddBotMenuRow(scroller: HTMLElement, row: HTMLElement): void {
  const box = scroller.getBoundingClientRect()
  const rowBox = row.getBoundingClientRect()
  if (box.height === 0) return
  if (rowBox.top < box.top) scroller.scrollTop -= box.top - rowBox.top
  else if (rowBox.bottom > box.bottom) scroller.scrollTop += rowBox.bottom - box.bottom
}

export function AddBotMenu({
  agents = [],
  activeAgentId = '',
  onCreateBot,
  onCreateGroupChat,
  onCreateRoom,
  onStartChat,
  triggerLabel = 'Add agent',
  className = '',
  align = 'start',
}: AddBotMenuProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listId = useId()
  const optionBaseId = `${listId}-option`

  const visibleAgents = useMemo(
    () => agents.filter((agent) => agent.id && matchesQuery(agent, query)),
    [agents, query],
  )
  const entries = useMemo<AddBotMenuEntry[]>(() => {
    const actions: AddBotMenuEntry[] = [CREATE_BOT_ENTRY, CREATE_GROUP_ENTRY]
    if (onCreateRoom) actions.push(CREATE_ROOM_ENTRY)
    return [
      ...actions,
      ...visibleAgents.map((agent): AddBotMenuEntry => ({ kind: 'agent', agent })),
    ]
  }, [onCreateRoom, visibleAgents])
  const actionCount = entries.findIndex((entry) => entry.kind === 'agent')
  const createCount = actionCount === -1 ? entries.length : actionCount

  // No separate `close`: every path out of the menu goes through `runEntry`
  // (pick an entry, or dismiss), and `runEntry` already owns `setOpen(false)`.
  // A second closure over the same setter was dead code (TS6133).
  const runEntry = useCallback(
    (entry: AddBotMenuEntry | undefined) => {
      if (!entry) return
      setOpen(false)
      setQuery('')
      if (entry.kind === 'create-bot') onCreateBot()
      else if (entry.kind === 'create-group') onCreateGroupChat()
      else if (entry.kind === 'create-room') onCreateRoom?.()
      else onStartChat(entry.agent.id)
    },
    [onCreateBot, onCreateGroupChat, onCreateRoom, onStartChat],
  )

  // #1674: the filter owns the caret on open, so typing narrows the list
  // without a pointer. A closed menu always reopens clean.
  useEffect(() => {
    if (!open) {
      setQuery('')
      setActiveIndex(0)
      return
    }
    const frame = requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [open])

  // Keep the active row inside the list as the filter shrinks it.
  useEffect(() => {
    setActiveIndex((current) => (current < entries.length ? current : 0))
  }, [entries.length])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (!rootRef.current?.contains(target) && !panelRef.current?.contains(target)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      if (event.altKey || event.ctrlKey || event.metaKey) return
      setOpen(false)
      triggerRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  // Keep the panel inside the viewport on either dock, including a phone
  // drawer whose trigger sits near the outer edge. Observe the rail as well as
  // the trigger: its width can animate while the trigger's own size is constant.
  // A portal no longer inherits ancestor movement, so external scroll must also
  // recompute. Closing/unmounting removes every observer and listener.
  useLayoutEffect(() => {
    if (!open) return
    const menu = rootRef.current
    const panel = panelRef.current
    if (!menu || !panel) return
    const place = () => placeAddBotMenuPanel(menu, panel, align)
    place()
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node && panel.contains(event.target))) place()
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    observer?.observe(menu)
    const rail = menu.closest('.os-agent-sidebar')
    if (rail) observer?.observe(rail)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open, align])

  // Reveal the active row inside the menu scroller only.
  useLayoutEffect(() => {
    if (!open) return
    const scroller = scrollRef.current
    const row = scroller?.querySelector<HTMLElement>('[data-active="true"]')
    if (!scroller || !row) return
    revealAddBotMenuRow(scroller, row)
  }, [open, activeIndex, query, entries.length])

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const composing = event.nativeEvent.isComposing || event.key === 'Process'
    if (event.key === 'Escape') {
      if (composing || event.altKey || event.ctrlKey || event.metaKey) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus({ preventScroll: true })
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      // Modified arrows stay with the field (word jump, selection). Only a
      // bare arrow moves the list, and it does so while focus stays in search.
      if (composing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setActiveIndex((current) => {
        const next = current + delta
        if (entries.length === 0) return 0
        if (next < 0) return entries.length - 1
        if (next >= entries.length) return 0
        return next
      })
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      if (composing) return
      const inSearch = event.target === searchRef.current
      // Alt+Home / Alt+End jump the list. Every other Home/End in the search
      // field is a caret or selection command and must not be cancelled.
      const listEdge = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      if (inSearch && !listEdge) return
      if (!listEdge && (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)) return
      event.preventDefault()
      setActiveIndex(event.key === 'Home' ? 0 : Math.max(0, entries.length - 1))
      return
    }
    if (event.key === 'Enter') {
      // Enter runs the active row. The filter is a combobox over the same
      // rows, so typing never disarms Enter. Composition and modifiers do.
      if (composing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      event.preventDefault()
      runEntry(entries[activeIndex])
    }
  }

  const activeId = entries[activeIndex]
    ? `${optionBaseId}-${entries[activeIndex].kind === 'agent' ? entries[activeIndex].agent.id : entries[activeIndex].kind}`
    : ''

  const optionId = (entry: AddBotMenuEntry) =>
    `${optionBaseId}-${
      entry.kind === 'agent' ? entry.agent.id : entry.kind
    }`

  const renderOption = (entry: AddBotMenuEntry, index: number) => {
    const isActive = index === activeIndex
    const shared = {
      id: optionId(entry),
      type: 'button' as const,
      role: 'menuitem' as const,
      tabIndex: -1,
      'data-active': isActive ? 'true' : 'false',
      className: `os-add-bot-menu__row${isActive ? ' os-add-bot-menu__row--active' : ''}`,
    }
    if (entry.kind === 'create-bot') {
      return (
        <button
          {...shared}
          key="create-bot"
          data-testid={ADD_BOT_MENU_CREATE_BOT_TESTID}
          onClick={() => runEntry(entry)}
        >
          <Plus className="os-add-bot-menu__icon h-4 w-4" aria-hidden="true" />
          <span className="os-add-bot-menu__label">Create new agent</span>
        </button>
      )
    }
    if (entry.kind === 'create-group') {
      return (
        <button
          {...shared}
          key="create-group"
          data-testid={ADD_BOT_MENU_CREATE_GROUP_TESTID}
          onClick={() => runEntry(entry)}
        >
          <Users className="os-add-bot-menu__icon h-4 w-4" aria-hidden="true" />
          <span className="os-add-bot-menu__label">Create group</span>
        </button>
      )
    }
    if (entry.kind === 'create-room') {
      return (
        <button
          {...shared}
          key="create-room"
          data-testid={ADD_BOT_MENU_CREATE_ROOM_TESTID}
          onClick={() => runEntry(entry)}
        >
          <Hash className="os-add-bot-menu__icon h-4 w-4" aria-hidden="true" />
          <span className="os-add-bot-menu__label">Create room</span>
        </button>
      )
    }
    const { agent } = entry
    return (
      <button
        {...shared}
        key={`agent-${agent.id}`}
        data-testid={ADD_BOT_MENU_OPTION_TESTID(agent.id)}
        data-agent-id={agent.id}
        data-active-agent={agent.id === activeAgentId ? 'true' : 'false'}
        title={agent.label}
        onClick={() => runEntry(entry)}
      >
        <AgentAvatar
          src={seatAvatarSrc(agent)}
          agentId={agent.id}
          alt=""
          size="xs"
        />
        <span className="os-add-bot-menu__label truncate">{agent.label}</span>
      </button>
    )
  }

  return (
    <div className={`os-add-bot-menu ${className}`.trim()} ref={rootRef}>
      <button
        type="button"
        className="os-search-add-btn"
        aria-label={triggerLabel}
        title={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid={ADD_BOT_MENU_TRIGGER_TESTID}
        data-open={open ? 'true' : 'false'}
        ref={triggerRef}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
      </button>
      {open ? createPortal(
        <div
          ref={panelRef}
          className="os-add-bot-menu__panel"
          data-align={align}
          data-testid={ADD_BOT_MENU_PANEL_TESTID}
          onKeyDown={onMenuKeyDown}
        >
          <div className="os-add-bot-menu__search-slot">
            <input
              ref={searchRef}
              type="search"
              className="os-add-bot-menu__search"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setActiveIndex(0)
              }}
              placeholder="Search agents"
              aria-label="Search agents"
              aria-controls={listId}
              aria-activedescendant={activeId || undefined}
              autoComplete="off"
              data-testid={ADD_BOT_MENU_SEARCH_TESTID}
            />
          </div>
          <div className="os-add-bot-menu__scroll" ref={scrollRef}>
            <div role="menu" aria-label="Add agent" className="os-add-bot-menu__group">
              {entries.slice(0, createCount).map((entry, index) => renderOption(entry, index))}
            </div>
            <p className="os-add-bot-menu__heading" id={`${listId}-heading`}>
              Your agents
            </p>
            <div
              id={listId}
              role="group"
              aria-labelledby={`${listId}-heading`}
              data-testid={ADD_BOT_MENU_LIST_TESTID}
              className="os-add-bot-menu__list"
            >
              {visibleAgents.length === 0 ? (
                <p className="os-add-bot-menu__empty" data-testid={ADD_BOT_MENU_EMPTY_TESTID}>
                  {agents.length === 0 ? 'No agents yet' : 'No matching agents'}
                </p>
              ) : (
                entries.slice(createCount).map((entry, offset) => renderOption(entry, offset + createCount))
              )}
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  )
}

export default AddBotMenu

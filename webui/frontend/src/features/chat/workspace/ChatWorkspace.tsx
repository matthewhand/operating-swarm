import type { ActivityTarget, OpenActivityContext } from './ActivityPanel'
import { useImperativeHandle, type Ref, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  Inbox,
  ListChecks,
  Copy,
  Info,
  Folder,
  MessagesSquare,
  SlidersHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Trash2,
  UsersRound,
  X,
} from 'lucide-react'
import { createPortal } from 'react-dom'
import { ActivityContext, useDelegations } from './Delegations'
import { TeamWorkbench, type WorkbenchProps } from './TeamWorkbench'
import { IdeasPanel } from './IdeasPanel'
import { AgentDockActivity, AgentDockHeader, AgentDockRoutines, AgentDockSettings, AgentDockWorkspace, type AgentDockIdentity } from './AgentDockProfile'
import { useOptionalToast } from '../../../components/DaisyUI'
import { copyTextToClipboard } from '../../../lib/clipboard'
import './workspace.css'
import './ChatWorkspace.css'

const views = [
  { id: 'chat', label: 'Chat', icon: MessagesSquare },
  { id: 'inbox', label: 'Inbox', icon: Inbox },
  { id: 'tasks', label: 'Tasks', icon: ListChecks },
  { id: 'team', label: 'Team', icon: UsersRound },
] as const

type View = typeof views[number]['id']

const DEFAULT_STORAGE_PREFIX = 'oswarm.chatWorkspace.panes'

function readPaneCollapsed(key: string, fallback: boolean): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback
    const raw = window.localStorage.getItem(key)
    if (raw === 'true') return true
    if (raw === 'false') return false
    return fallback
  } catch {
    return fallback
  }
}

function writePaneCollapsed(key: string, collapsed: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(key, collapsed ? 'true' : 'false')
  } catch {
    // Ignore storage unavailability or quota errors.
  }
}

interface WorkspaceProps {
  inspector?: boolean
  onOpenActivityContext?: (target:ActivityTarget, section?:'Routines', messageKey?:string)=>void
  activityNavigation?: {key:string; section?:'Routines'; messageKey?:string}
  profile?: AgentDockIdentity
  navigationHost?: HTMLElement | null
  providerControls?: ReactNode
  settingsRef?: Ref<() => void>
  inspectMemberRef?: Ref<(id: string) => void>
  taskOnly?: boolean
  preferenceRef?: (element: HTMLDivElement | null) => void
  onSettings?: () => void
  visible: boolean
  narrow: boolean
  seat: string
  provider: string
  folder: string
  workingFolder?: { path?: string; unavailable?: boolean; open: (anchor: HTMLButtonElement) => void }
  conversation: string
  scope: string
  /** Capability gates (#2763). Defaults keep existing callers unchanged. */
  showChat?: boolean
  showInbox?: boolean
  work?: (view: 'inbox' | 'tasks' | 'activity', open: (key: string) => void) => ReactNode
  showTeam?: boolean
  /** Optional local-transcript clear action for task-only remotes (#2763). */
  onClearChat?: () => void
  /** Optional collapsible outer panes for 3-pane layout (#2763). */
  leftPane?: ReactNode
  rightPane?: ReactNode
  leftPaneLabel?: string
  rightPaneLabel?: string
  storageKeyPrefix?: string
  defaultLeftCollapsed?: boolean
  defaultRightCollapsed?: boolean
  workbench: WorkbenchProps
  children: ReactNode
}

/** Only the panel changes. The transcript and composer keep their original
 * React identity, drafts, attachments, routing picker and scroll ownership. */
function CopyConversationId({ conversation }: { conversation: string }) {
  const [feedback, setFeedback] = useState('')
  return (
    <div className="os-copy-conversation">
      <button type="button" disabled={!conversation} onClick={async (event) => {
        const trigger = event.currentTarget
        const copied = await copyTextToClipboard(conversation)
        if (trigger.isConnected && document.activeElement === document.body) trigger.focus()
        setFeedback(copied === 'copied' ? 'Copied' : 'Could not copy')
      }}>
        <Copy size={14} aria-hidden /> Copy conversation ID
      </button>
      {feedback && <small role="status">{feedback}</small>}
    </div>
  )
}

export function ChatWorkspace({
  inspector = false, profile, onOpenActivityContext, activityNavigation, navigationHost, preferenceRef, onSettings, providerControls, settingsRef, inspectMemberRef, taskOnly,
  visible,
  narrow: narrowProp,
  seat,
  provider,
  folder,
  workingFolder,
  conversation,
  scope,
  showChat = true,
  showInbox = true,
  work,
  showTeam = true,
  onClearChat,
  leftPane,
  rightPane,
  leftPaneLabel = 'Navigation pane',
  rightPaneLabel = 'Inspector pane',
  storageKeyPrefix = DEFAULT_STORAGE_PREFIX,
  defaultLeftCollapsed = false,
  defaultRightCollapsed = false,
  workbench,
  children,
}: WorkspaceProps) {
  const workspace = useRef<HTMLDivElement>(null)
  const narrow = narrowProp
  const visibleViews = views.filter(({ id }) => {
    if (id === 'chat') return showChat || inspector
    if (id === 'inbox') return Boolean(work && showInbox && !profile)
    if (id === 'tasks') return Boolean(work && !profile)
    return showTeam || inspector
  })
  const fallbackView: View = visibleViews[0]?.id ?? 'chat'

  const leftKey = `${storageKeyPrefix}.leftCollapsed`
  const rightKey = `${storageKeyPrefix}.rightCollapsed`

  const [choices, setChoices] = useState<Record<string, View>>({})
  const view = choices[scope] ?? fallbackView
  const setView = (next: View) => setChoices(prev => ({ ...prev, [scope]: next }))
  const [sections, setSections] = useState<Record<string, string>>({})
  const [goalSelection,setGoalSelection] = useState<Record<string,string>>({})
  const [jobSelection,setJobSelection] = useState<Record<string,string>>({})
  const [worker, setWorker] = useState({ scope: '', id: '', request: 0 })
  const menu = useRef<HTMLDetailsElement>(null)
  const activity = useDelegations(conversation, workbench)
  const [reading, setReading] = useState(false)
  const [details, setDetails] = useState(false)
  const [leftCollapsed, setLeftCollapsed] = useState<boolean>(() =>
    readPaneCollapsed(leftKey, defaultLeftCollapsed),
  )
  const [rightCollapsed, setRightCollapsed] = useState<boolean>(() =>
    readPaneCollapsed(rightKey, defaultRightCollapsed),
  )
  const detailsToggle = useRef<HTMLButtonElement>(null)
  const active = useRef<HTMLButtonElement>(null)
  const dockToggle = useRef<HTMLButtonElement>(null)

  const effectiveView: View = visibleViews.some((v) => v.id === view) ? view : fallbackView
  useEffect(() => {
    setReading(false)
    setDetails(false)
  }, [scope])

  const list = effectiveView !== 'team' && effectiveView !== 'chat'
  const panelOpen = visible && effectiveView !== 'chat' && !(narrow && reading)
  const showTabButtons = visibleViews.length > 1
  const hasLeftPane = leftPane !== undefined
  const hasRightPane = rightPane !== undefined
  const leftVisible = visible && hasLeftPane && !leftCollapsed
  const rightVisible = visible && hasRightPane && !rightCollapsed
  // The application rail already consumes one column. When a workbench
  // is open, share its column rather than shrinking the transcript again.
  const mobileDetails = visible && !taskOnly && details && narrow
  const sharedDetails = visible && !taskOnly && details && !narrow && panelOpen
  const inspectorDetails = visible && !taskOnly && details && !narrow && !panelOpen
  const dockDetails = inspectorDetails && !rightVisible
  const panesActive = visible && (hasLeftPane || hasRightPane || panelOpen || dockDetails)
  const detailsContent = (
    <div>
      <dl className="os-view-details">
      {!profile && <>
        <dt>Seat</dt>
        <dd>{seat}</dd>
        <dt>Provider</dt>
        <dd>{provider || 'Unspecified'}</dd>
      </>}
      {folder && !workingFolder && !profile?.workspaceEditable && (
        <>
          <dt>Workspace</dt>
          <dd>{folder}</dd>
        </>
      )}
      </dl>
      {!taskOnly && <CopyConversationId key={conversation} conversation={conversation} />}
    </div>
  )

  function closeDetails() {
    setDetails(false)
    ;(menu.current ? menu.current.querySelector('summary') : detailsToggle.current)?.focus()
  }

  const returnView = panelOpen ? (list ? views.find(v => v.id === effectiveView)?.label : 'Team') : 'chat'
  const contextDetails = (
    <section className="os-context-details" aria-label="Conversation details"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          closeDetails()
        } else if (event.key.length === 1) {
          event.stopPropagation()
        }
      }}>
      <div className="os-view-line">
        <h3>Conversation details</h3>
        <button type="button" className="os-view-action" autoFocus onClick={closeDetails}
          aria-label={mobileDetails ? undefined : 'Close conversation details'}>
          {mobileDetails ? <><ArrowLeft size={16} aria-hidden /> Back to {returnView}</> : <X size={16} aria-hidden />}
        </button>
      </div>
      {detailsContent}
    </section>
  )

  function toggleLeftPane() {
    setLeftCollapsed((prev) => {
      const next = !prev
      writePaneCollapsed(leftKey, next)
      return next
    })
  }

  function toggleRightPane() {
    setRightCollapsed((prev) => {
      const next = !prev
      writePaneCollapsed(rightKey, next)
      return next
    })
  }

  function choose(id: View) {
    if (menu.current) { menu.current.open = false; menu.current.querySelector("summary")?.focus() }
    setView(id)
    setReading(false)
    setDetails(false)
  }

  function read() {
    if (!narrow) return
    setReading(true)
    ;(menu.current ? menu.current.querySelector('summary') : active.current)?.focus()
  }

  const leftToggleLabel = leftCollapsed ? 'Expand left pane' : 'Collapse left pane'
  const rightToggleLabel = rightCollapsed ? 'Expand right pane' : 'Collapse right pane'
  const hasToolbarControls = showTabButtons || Boolean(onClearChat) || details || hasLeftPane || hasRightPane

  const selectedMode = navigationHost && effectiveView === 'team' &&
    (!workbench.team || sections[scope] !== 'member') ? 'chat' : effectiveView
  const mode = visibleViews.find(item => item.id === selectedMode) ?? views[0]
  const ModeIcon = mode.icon
  useEffect(() => {
    const dismiss = (event: Event) => {
      if (menu.current?.open && !menu.current.contains(event.target as Node)) menu.current.open = false
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [])

  const navigation = (
        <div
          className="os-view-nav"
          role="group"
          aria-label="Chat views"
          onKeyDown={
            hasToolbarControls
              ? (event) => {
                  if (event.key === 'Escape' && details) {
                    event.stopPropagation()
                    closeDetails()
                  } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
                    event.stopPropagation()
                  }
                }
              : undefined
          }
        >
          {hasLeftPane && (
            <button
              type="button"
              className="os-pane-toggle"
              aria-expanded={!leftCollapsed}
              aria-label={leftToggleLabel}
              title={leftToggleLabel}
              onClick={toggleLeftPane}
            >
              {leftCollapsed ? <PanelLeftOpen size={17} aria-hidden /> : <PanelLeftClose size={17} aria-hidden />}
            </button>
          )}
          {showTabButtons &&
            visibleViews.filter(v => !navigationHost || v.id !== 'team' || Boolean(workbench.team)).map(({ id, label, icon: Icon }) => (
              <button
                type="button"
                key={id}
                aria-pressed={id === selectedMode}
                ref={id === selectedMode ? active : undefined}
                onClick={() => navigationHost && id === 'team' ? visit('member') : choose(id)}
              >
                {narrow && reading && id === selectedMode ? (
                  <ArrowLeft size={16} aria-hidden />
                ) : (
                  <Icon size={16} aria-hidden />
                )}
                <span>{label}</span>
              </button>
            ))}
          {!taskOnly && onClearChat && (
            <button type="button" aria-label="Clear local chat" onClick={onClearChat}>
              <Trash2 size={15} aria-hidden /> Clear chat
            </button>
          )}
          <span className="os-pane-nav-end">
            {!taskOnly && <button
              type="button"
              ref={detailsToggle}
              aria-label="Conversation details"
              aria-expanded={details}
              onClick={() => { if (menu.current) { menu.current.open = false; menu.current.querySelector("summary")?.focus() }; setDetails(!details) }}
            >
              <Info size={17} aria-hidden />
            </button>}
            {hasRightPane && (
              <button
                type="button"
                className="os-pane-toggle"
                aria-expanded={!rightCollapsed}
                aria-label={rightToggleLabel}
                title={rightToggleLabel}
                onClick={toggleRightPane}
              >
                {rightCollapsed ? <PanelRightOpen size={17} aria-hidden /> : <PanelRightClose size={17} aria-hidden />}
              </button>
            )}
          </span>
        </div>
  )
  const team = workbench.team
  const activitySupported=Boolean(profile?.activitySupported===true && !taskOnly)
  const lifecycle = Boolean(activitySupported && profile?.ideas === true && profile.editableId && profile.activity && !taskOnly)
  const routines = Boolean(profile?.editableId && profile.routines !== false && !taskOnly)
  const lifecycleScope = JSON.stringify([scope,profile?.activity?.conversationId])
  const tabs = lifecycle ? ['Ideas','Goals',...(routines ? ['Routines'] : []),'Activity','Settings'] : [
    ...(work && showInbox && !profile ? ['Inbox'] : []),
    ...(work && !profile ? ['Tasks'] : []),
    'Settings',
    ...(activitySupported ? ['Activity'] : []),
    ...(routines ? ['Routines'] : []),
  ]
  const section = list ? mode.label : (team && sections[scope] === 'member') || (!inspector && panelOpen && showTeam)
    ? 'member' : tabs.includes(sections[scope]) ? sections[scope] : 'Settings'
  function visit(name: string) {
    if (name === 'Inbox') return choose('inbox')
    if (name === 'Tasks') return choose('tasks')
    setSections(prev => ({ ...prev, [scope]: name }))
    choose('team')
  }
  const activityToast=useOptionalToast()
  function openWorkMessage(key: string, exact=false) {
    choose('chat')
    requestAnimationFrame(() => {
      const source = key ? document.querySelector<HTMLElement>('[data-message-key="' + CSS.escape(key) + '"]') : null
      if(exact&&key&&!source){activityToast?.error('Message unavailable','The correct conversation is open. The linked message is not loaded.');return}
      const row = source ?? workspace.current?.querySelector<HTMLElement>('.os-view-thread')
      if (row) {
        row.tabIndex = -1
        row.focus()
        row.scrollIntoView({ block: 'center' })
      }
    })
  }
  const navigationSeen=useRef('')
  useEffect(()=>{
    if(!activityNavigation||navigationSeen.current===activityNavigation.key)return
    if(activityNavigation.section==='Routines'&&!routines)return
    if(activityNavigation.messageKey&&!profile?.activity)return
    navigationSeen.current=activityNavigation.key
    if(activityNavigation.section==='Routines')visit('Routines')
    else if(activityNavigation.messageKey)openWorkMessage(activityNavigation.messageKey,true)
    else choose('chat')
  },[activityNavigation?.key,profile?.activity?.conversationId,routines])
  const openActivity:OpenActivityContext=(target,key)=>{
    if(target.agent===profile?.editableId&&target.conversation===profile?.activity?.conversationId){
      if(key)openWorkMessage(key,true)
      else choose('chat')
    }else onOpenActivityContext?.(target,undefined,key)
  }
  function openRoutine(target:ActivityTarget){
    if(target.agent===profile?.editableId&&target.conversation===profile?.activity?.conversationId)visit('Routines')
    else onOpenActivityContext?.(target,'Routines')
  }
  useImperativeHandle(settingsRef, () => () => visit('Settings'))
  const context = { ...activity, inspect: (id: string) => {
    if (!team?.members.some(member => member.id === id)) return
    setWorker(prev => ({ scope, id, request: prev.request + 1 }))
    visit('member')
    requestAnimationFrame(() => (menu.current ? menu.current.querySelector('summary') : active.current)?.focus())
  } }
  useImperativeHandle(inspectMemberRef, () => context.inspect)
  return (
    <>
      {visible && (navigationHost ? createPortal(
        <button type="button" ref={dockToggle} aria-label={panelOpen ? 'Collapse agent panel' : 'Expand agent panel'}
          title={panelOpen ? 'Collapse agent panel' : 'Expand agent panel'}
          aria-expanded={panelOpen} className="btn btn-ghost btn-sm btn-square os-dock-toggle"
          onClick={() => {
            if (!panelOpen && profile) visit('Settings')
            else choose(panelOpen ? 'chat' : 'team')
          }}>
          <SlidersHorizontal size={17} aria-hidden />
        </button>, navigationHost) : navigation)}
      {mobileDetails && contextDetails}
      <div
        ref={workspace}
        className="os-view-body os-pane-shell"
        hidden={mobileDetails}
        data-open={panelOpen}
        data-narrow={narrow}
        data-panes-active={panesActive}
        data-inspector={inspector}
        data-agent-profile={Boolean(profile)}
        data-team-band={!inspector && panelOpen && !narrow && !list}
        data-stack-inspector={panelOpen && !narrow && rightVisible}
        data-left-collapsed={hasLeftPane ? leftCollapsed : undefined}
        data-right-collapsed={hasRightPane ? rightCollapsed : undefined}
      >
        {visible && hasLeftPane && (
          <aside
            className="os-pane-left"
            data-pane="left"
            aria-label={leftPaneLabel}
            hidden={!leftVisible}
          >
            {leftPane}
          </aside>
        )}
        {visible && (inspector || effectiveView !== 'chat') && (
          <aside
            className="os-view-panel"
            aria-label={list ? mode.label + ' inspector' : inspector && !team ? 'Agent panel' : 'Team workbench'}
            hidden={!panelOpen}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation()
                if (sharedDetails) closeDetails()
                else if (profile) {
                  choose('chat')
                  requestAnimationFrame(() => dockToggle.current?.focus())
                } else if (narrow) read()
                else {
                  ;(menu.current ? menu.current.querySelector('summary') : active.current)?.focus()
                  choose(fallbackView)
                }
              }
              if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
                event.stopPropagation()
              }
            }}
          >
            {profile && panelOpen && (
              <div className="os-profile-toolbar">
                <AgentDockHeader key={scope} identity={profile} />
              </div>
            )}
            {inspector && <div className="os-inspector-tabs" role="group" aria-label="Agent tools">
              {tabs.map(name =>
                <button type="button" key={name} aria-pressed={section === name}
                  onClick={() => visit(name)}>{name}</button>)}
            </div>}
            {navigationHost && !profile && <details className="os-client-preferences">
              <summary>Preferences</summary>
              {!taskOnly && workbench.team && <div className="os-nav-slot flex items-center justify-between"><span>Mode</span><details ref={menu} className="os-nav-menu" onKeyDown={e => {
          if (e.key === 'Escape') { e.currentTarget.open = false; e.currentTarget.querySelector('summary')?.focus() }
        }}>
          <summary aria-label={`Chat views: ${mode.label}`} onKeyDown={event => {
            if (event.key !== 'ArrowDown' || !menu.current) return
            event.preventDefault()
            menu.current.open = true
            active.current?.focus()
          }}><ModeIcon size={16} aria-hidden />{mode.label}<span aria-hidden>▾</span></summary>
          {navigation}
        </details></div>}
              <div ref={preferenceRef} />
            </details>}
            {sharedDetails && contextDetails}
            {narrow && (
              <button type="button" className="os-view-action" onClick={() => {
                if (profile) {
                  choose('chat')
                  requestAnimationFrame(() => dockToggle.current?.focus())
                } else read()
              }}>
                <ArrowLeft size={16} aria-hidden /> {taskOnly ? "Back to tasks" : "Back to chat"}
              </button>
            )}
            {effectiveView === 'chat' ? null : taskOnly ? providerControls : profile && panelOpen && !list && section !== 'member' ? (
              section === 'Activity'
                ? <AgentDockActivity key={scope} identity={profile} openMessage={key=>openWorkMessage(key,true)} selectedJob={jobSelection[lifecycleScope]} openContext={openActivity} openRoutine={openRoutine} />
                : section === 'Routines' ? <AgentDockRoutines key={scope} identity={profile} />
                : (section === 'Ideas' || section === 'Goals') && profile.editableId && profile.activity ? <IdeasPanel
                  agent={profile.editableId} conversation={profile.activity.conversationId} mode={section==='Ideas'?'ideas':'goals'}
                  selectedGoal={goalSelection[lifecycleScope]}
                  onGoal={id=>{setGoalSelection(prev=>({...prev,[lifecycleScope]:id}));visit('Goals')}}
                  onActivity={id=>{setJobSelection(prev=>({...prev,[lifecycleScope]:id}));visit('Activity')}} />
                  : <>
                    {workingFolder && <button type="button" className="os-working-folder-row"
                      aria-haspopup="dialog" onClick={event => workingFolder.open(event.currentTarget)}>
                      <Folder size={16} aria-hidden />
                      <span><strong>Working folder</strong>
                        <span>{workingFolder.path
                          ? workingFolder.path.replace(/\/+$/, '') + '/'
                          : workingFolder.unavailable ? 'Retry folder discovery' : 'Choose a folder'}</span>
                      </span>
                    </button>}
                    <AgentDockSettings key={scope} identity={profile} />
                    {providerControls}
                    {profile.workspaceEditable && profile.editableId && <AgentDockWorkspace key={scope + ":folder"} agentId={profile.editableId} />}
                  </>
            ) : section === 'Settings' ? <>
              {detailsContent}
              {providerControls}
              {onSettings ? <button type="button" onClick={onSettings}>Edit {seat}</button> :
                !providerControls && <p>Agent settings unavailable for this seat.</p>}
            </> : work && (effectiveView === 'inbox' || effectiveView === 'tasks') ? (
              <div key={scope}>{work(effectiveView, openWorkMessage)}</div>
            ) : (
              <TeamWorkbench
                key={JSON.stringify([scope, conversation, worker.scope === scope && worker.request])}
                initialWorker={worker.scope === scope ? worker.id : ''}
                {...workbench}
                onDraft={(prompt) => {
                  read()
                  workbench.onDraft(prompt)
                }}
              />
            )}
            {profile && !taskOnly && <details className="os-agent-dock-advanced" hidden={!panelOpen || section !== 'Settings'}>
              <summary>Advanced</summary>
              {panelOpen && section === 'Settings' && <>
                {detailsContent}
                {onSettings && <button type="button" onClick={onSettings}>Open agent configuration</button>}
              </>}
              <div ref={preferenceRef} />
            </details>}
          </aside>
        )}
        <div
          className="os-view-thread os-pane-main"
          data-pane="main"
          data-centered="true"
          hidden={panelOpen && narrow}
        >
          <ActivityContext.Provider value={context}>{children}</ActivityContext.Provider>
        </div>
        {dockDetails && (
          <aside className="os-pane-right" data-pane="right" aria-label="Conversation details">
            {detailsContent}
          </aside>
        )}
        {visible && hasRightPane && (
          <aside
            className="os-pane-right"
            data-pane="right"
            aria-label={rightPaneLabel}
            hidden={!rightVisible}
          >
            {inspectorDetails && rightVisible && contextDetails}
            {rightPane}
          </aside>
        )}
      </div>
    </>
  )
}

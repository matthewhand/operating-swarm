import { useId, useState, type KeyboardEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Mic, Monitor, Settings2 } from 'lucide-react'
import { fetchRoutines, formatScheduledNextRun } from '../lib/routines'
import type { SuggestionDecision } from '../lib/suggestions'
import AgentMediaPanel from './AgentMediaPanel'
import { fetchSandboxDisplay } from './ComputerControlStub'
import { Modal } from './DaisyUI'

interface AgentActivitySidepaneProps {
  agentId: string
  agentName: string
  computerAgentId?: string
  suggestions?: readonly string[]
  suggestionDecision?: SuggestionDecision
  suggestionsDisabled?: boolean
  onClose: () => void
  onOpenSettings: () => void
  onOpenComputer?: () => void
  onOpenRoutines?: () => void
  onVoiceChat?: () => void
  onSuggestion?: (text: string) => void
}

const TABS = ['Activity', 'Library'] as const
type Tab = (typeof TABS)[number]

function ComputerButton({ agentId, onOpen }: { agentId: string; onOpen: () => void }) {
  const statusId = useId()
  const screen = useQuery({
    queryKey: ['sandbox-display', agentId, 0],
    queryFn: ({ signal }) => fetchSandboxDisplay(agentId, signal),
    enabled: Boolean(agentId),
    staleTime: 15_000,
    retry: false,
  })
  const sandbox = screen.data
  let status = 'Status unavailable'
  if (screen.isPending) {
    status = 'Checking status…'
  } else if (sandbox?.display || sandbox?.sandbox?.id) {
    const state = sandbox.sandbox?.status?.trim().toLowerCase()
    status = state && ['stopped', 'stopping', 'paused', 'sleeping', 'inactive'].includes(state)
      ? 'Asleep'
      : 'Active'
  } else if (sandbox?.reason === 'no_active_sandbox' && (sandbox.available || sandbox.probe?.ok)) {
    status = 'Asleep'
  }

  return (
    <button
      type="button"
      className="flex min-h-16 w-full items-center gap-3 rounded-box border border-base-300 bg-base-200/40 px-3 py-2 text-start hover:bg-base-200 focus-visible:outline focus-visible:outline-primary"
      aria-haspopup="dialog"
      aria-label="Computer"
      aria-describedby={statusId}
      onClick={onOpen}
    >
      <Monitor className="h-5 w-5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold">Computer</span>
        <span id={statusId} className="block text-xs text-base-content/70" role="status">{status}</span>
      </span>
      <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />
    </button>
  )
}

function UpcomingRoutines({ agentId, onOpen }: { agentId: string; onOpen: () => void }) {
  const routines = useQuery({
    queryKey: ['routines', agentId],
    queryFn: () => fetchRoutines(agentId),
    staleTime: 15_000,
    retry: false,
  })
  const now = Date.now()
  const upcoming = (routines.data ?? [])
    .filter((routine) =>
      routine.active && routine.enabled !== false && Date.parse(routine.next_run ?? '') > now,
    )
    .sort((first, second) => Date.parse(first.next_run!) - Date.parse(second.next_run!))
    .slice(0, 3)

  return (
    <section aria-label="Upcoming routines" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">Upcoming routines</h4>
        <button type="button" className="btn btn-ghost min-h-11" onClick={onOpen}>Routines</button>
      </div>
      {routines.isError ? (
        <p role="alert" className="text-sm text-base-content/70">Could not load routines.</p>
      ) : routines.isPending ? (
        <p role="status" className="text-sm text-base-content/70">Loading routines…</p>
      ) : upcoming.length ? (
        <ul className="divide-y divide-base-300 rounded-box border border-base-300">
          {upcoming.map((routine) => (
            <li key={routine.id} className="flex flex-wrap items-baseline justify-between gap-2 px-3 py-2">
              <span className="text-sm">{routine.name}</span>
              <time dateTime={routine.next_run ?? undefined} className="text-xs text-base-content/70">
                {formatScheduledNextRun(routine.next_run)}
              </time>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-base-content/70">No upcoming routines.</p>
      )}
    </section>
  )
}

export default function AgentActivitySidepane({
  agentId,
  agentName,
  computerAgentId,
  suggestions = [],
  suggestionDecision,
  suggestionsDisabled,
  onClose,
  onOpenSettings,
  onOpenComputer,
  onOpenRoutines,
  onVoiceChat,
  onSuggestion,
}: AgentActivitySidepaneProps) {
  const options = suggestionDecision?.options ?? suggestions.map((text) => ({ label: text, prompt: text }))
  const [tab, setTab] = useState<Tab>('Activity')
  const id = useId()
  const handleTabsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let next: Tab
    if (event.key === 'Home') next = 'Activity'
    else if (event.key === 'End') next = 'Library'
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      next = tab === 'Activity' ? 'Library' : 'Activity'
    } else return
    event.preventDefault()
    setTab(next)
    event.currentTarget.querySelector<HTMLElement>(`[data-agent-activity-tab="${next}"]`)?.focus()
  }

  return (
    <Modal
      isOpen
      title={agentName}
      onClose={onClose}
      size="sheet"
      placement="end"
      className="flex min-h-0 max-w-sm flex-col"
    >
      <div className="flex h-full min-h-0 flex-col gap-3" data-testid="agent-activity-sidepane">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="tabs tabs-boxed" role="tablist" aria-label="Agent activity tabs" onKeyDown={handleTabsKeyDown}>
            {TABS.map((name) => (
              <button
                key={name}
                type="button"
                id={`${id}-tab-${name}`}
                role="tab"
                data-agent-activity-tab={name}
                aria-selected={tab === name}
                aria-controls={`${id}-panel-${name}`}
                tabIndex={tab === name ? 0 : -1}
                className={`tab min-h-11 ${tab === name ? 'tab-active' : ''}`}
                onClick={() => setTab(name)}
              >
                {name}
              </button>
            ))}
          </div>
          <button type="button" className="btn btn-ghost min-h-11 gap-2" onClick={onOpenSettings}>
            <Settings2 className="h-4 w-4" aria-hidden="true" />
            Settings
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <section
            id={`${id}-panel-Activity`}
            aria-labelledby={`${id}-tab-Activity`}
            role="tabpanel"
            hidden={tab !== 'Activity'}
            className="space-y-4 pr-1"
          >
            {tab === 'Activity' ? (
              <>
                {!agentId ? (
                  <p role="status" className="text-sm text-base-content/70">
                    Choose a CLI to see its activity.
                  </p>
                ) : null}
                {computerAgentId && onOpenComputer ? (
                  <ComputerButton agentId={computerAgentId} onOpen={onOpenComputer} />
                ) : null}
                {onVoiceChat ? (
                  <button type="button" className="btn btn-outline min-h-11 w-full justify-start gap-2" onClick={onVoiceChat}>
                    <Mic className="h-4 w-4" aria-hidden="true" /> Voice chat
                  </button>
                ) : null}
                {onOpenRoutines ? <UpcomingRoutines agentId={agentId} onOpen={onOpenRoutines} /> : null}
                {onSuggestion && options.length ? (
                  <section aria-label="Suggested" className="space-y-2">
                    <h4 className="text-sm font-semibold">Suggested</h4>
                    <ul className="space-y-1">
                      {options.slice(0, 3).map(({ label, prompt }) => (
                        <li key={prompt}>
                          <button
                            className="btn btn-ghost min-h-11 h-auto w-full justify-start whitespace-normal text-start"
                            type="button"
                            disabled={suggestionsDisabled}
                            onClick={() => onSuggestion(prompt)}
                          >
                            {label}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}
              </>
            ) : null}
          </section>
          <section
            id={`${id}-panel-Library`}
            aria-labelledby={`${id}-tab-Library`}
            role="tabpanel"
            hidden={tab !== 'Library'}
          >
            {agentId ? (
              <AgentMediaPanel agentId={agentId} active={tab === 'Library'} />
            ) : (
              <p role="status" className="text-sm text-base-content/70">Choose a CLI to view its library.</p>
            )}
          </section>
        </div>
      </div>
    </Modal>
  )
}

/**
 * Seeded parent-agent surface for #2558 screenshots.
 *
 * Route: `/__proof__/subagent-history-2558?theme=dark|light&view=list|run`
 *
 * Edit Agent → Subagents (Active/Done list, or a read-only run drill-in).
 * Not a product navigation item. No top-navbar Subagents control.
 */
import { useEffect, useMemo, useState } from 'react'
import SubagentHistoryList from '../components/SubagentHistoryList'
import SubagentRunView from '../components/SubagentRunView'
import { useViewportTier } from '../lib/responsivePrefs'
import {
  clearDynamicSubagents,
  registerDynamicSubagent,
} from '../lib/dynamicSubagents'
import { SUBAGENT_HISTORY_PROOF_2558_PATH } from './proofPaths'

export { SUBAGENT_HISTORY_PROOF_2558_PATH } from './proofPaths'

type ProofTheme = 'dark' | 'light'
type ProofView = 'list' | 'run'

const PARENT_ID = 'codey'
const EDITOR_TABS = [
  { id: 'basics', label: 'Basics' },
  { id: 'subagents', label: 'Subagents' },
  { id: 'routines', label: 'Routines' },
  { id: 'connectors', label: 'Connectors' },
  { id: 'model', label: 'Model / Provider' },
  { id: 'role', label: 'Role & wiring' },
  { id: 'media', label: 'Media' },
  { id: 'memory', label: 'Memory' },
  { id: 'advanced', label: 'Advanced' },
] as const

function seedRows(now = Date.now()) {
  return [
    {
      id: 'sub-web-input',
      name: 'Web input',
      status: 'running',
      summary: 'Working the input bindings for the composer row.',
      prompt: 'Bind web input events for the composer.',
      timestamp: now - 129_000,
    },
    {
      id: 'sub-web-controls',
      name: 'Web controls',
      status: 'running',
      summary: 'Considering button placement and functionality.',
      prompt: 'Place a fixed button on the composer.',
      timestamp: now - 145_000,
    },
    {
      id: 'sub-tv-native',
      name: 'Tv native',
      status: 'running',
      summary: 'Clarifying ControlsGuide logic for the native source.',
      prompt: 'Clarify ControlsGuide logic.',
      timestamp: now - 149_000,
    },
    {
      id: 'sub-grid',
      name: 'Ha client',
      status: 'completed',
      summary: 'Client handshake documented.',
      prompt: 'Document the HA client handshake.',
      result: 'Wrote the client notes and closed the run.',
      events: [
        { kind: 'tool' as const, name: 'read_file', output: 'ha_client.py: session start' },
        { kind: 'output' as const, text: 'Mapped the handshake states.' },
      ],
      timestamp: now - 26 * 60 * 1000,
      finishedAt: now - 26 * 60 * 1000,
    },
    {
      id: 'sub-clover',
      name: 'Ha bridge',
      status: 'completed',
      summary: 'Bridge mapping finished.',
      prompt: 'Map the HA bridge endpoints.',
      result: 'Bridge table complete.',
      timestamp: now - 40 * 60 * 1000,
      finishedAt: now - 40 * 60 * 1000,
    },
  ]
}

function readTheme(): ProofTheme {
  return new URLSearchParams(window.location.search).get('theme') === 'light' ? 'light' : 'dark'
}

function readView(): ProofView {
  return new URLSearchParams(window.location.search).get('view') === 'run' ? 'run' : 'list'
}

function seedParent() {
  clearDynamicSubagents()
  for (const row of seedRows()) {
    registerDynamicSubagent({
      ...row,
      parentAgentId: PARENT_ID,
    })
  }
}

function EditAgentSubagents({
  runId,
  onOpenRun,
  onBack,
}: {
  runId: string
  onOpenRun: (id: string) => void
  onBack: () => void
}) {
  const mobile = useViewportTier() === 'mobile'
  const focused = String(runId || '').trim()
  return (
    <section
      className="os-agent-editor-modal flex min-h-0 min-w-0 max-w-full flex-col overflow-x-hidden bg-base-100 text-base-content border border-base-300 rounded-xl mx-2 my-3 p-3"
      data-testid="os-agent-editor"
      role="dialog"
      aria-label="Edit Codey"
    >
      <h2 className="text-lg font-semibold mb-3">Edit Codey</h2>
      <div className={`flex min-h-0 min-w-0 flex-1 gap-4 ${mobile ? 'flex-col' : ''}`}>
        {mobile ? (
          <label className="form-control w-full">
            <span className="label-text">Agent settings section</span>
            <select
              className="select select-bordered select-sm"
              aria-label="Agent settings section"
              value="subagents"
              onChange={() => undefined}
            >
              {EDITOR_TABS.map((tab) => (
                <option key={tab.id} value={tab.id}>
                  {tab.label}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <div
            className="flex w-40 shrink-0 flex-col gap-1 border-r border-base-300 pr-2"
            role="tablist"
            aria-orientation="vertical"
            data-testid="agent-editor-tabs"
          >
            {EDITOR_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={tab.id === 'subagents'}
                className={`rounded-md px-3 py-2 text-left text-sm ${
                  tab.id === 'subagents' ? 'bg-base-200 font-semibold' : 'text-base-content/70'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        )}
        <div
          className="os-agent-editor-panels min-h-0 min-w-0 flex-1 overflow-y-auto pr-1"
          role="tabpanel"
          id="agent-editor-panel-subagents"
          data-testid="agent-editor-panel-subagents"
        >
          {focused ? (
            <SubagentRunView runId={focused} onBack={onBack} />
          ) : (
            <SubagentHistoryList parentAgentId={PARENT_ID} onOpenRun={onOpenRun} />
          )}
        </div>
      </div>
    </section>
  )
}

export default function SubagentHistoryProof2558() {
  const theme = useMemo(() => readTheme(), [])
  const initialView = useMemo(() => readView(), [])
  const [runId, setRunId] = useState(() => {
    seedParent()
    return initialView === 'run' ? 'sub-grid' : ''
  })

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.style.backgroundColor = theme === 'dark' ? '#0c0c0c' : '#f4f4f5'
    document.body.style.backgroundColor = theme === 'dark' ? '#0c0c0c' : '#f4f4f5'
  }, [theme])

  return (
    <div
      className="os-chat relative min-h-[100dvh] min-w-0 overflow-x-hidden bg-base-100 text-base-content"
      data-testid="subagent-history-proof"
      data-theme={theme}
    >
      <header className="os-chat-header flex items-center justify-between gap-2 px-3 py-2.5 border-b border-base-content/10">
        <div className="min-w-0 max-w-full">
          <div className="text-[11px] opacity-45 font-mono truncate">{SUBAGENT_HISTORY_PROOF_2558_PATH}</div>
          <div className="text-sm font-semibold mt-0.5">Codey</div>
          <div className="text-xs opacity-50">Primary</div>
        </div>
      </header>
      <div
        className="os-chat-transcript px-3 py-4 space-y-3"
        role="log"
        aria-label="Conversation"
        data-testid="subagent-history-proof-stream"
      >
        <p className="text-sm opacity-70">Bind the composer input events and keep the stream readable.</p>
        <p className="text-sm">Helpers open from Edit Agent → Subagents.</p>
      </div>
      <EditAgentSubagents
        runId={runId}
        onOpenRun={(id) => {
          setRunId(id)
          const next = new URLSearchParams(window.location.search)
          next.set('view', 'run')
          window.history.replaceState({}, '', `${SUBAGENT_HISTORY_PROOF_2558_PATH}?${next}`)
        }}
        onBack={() => {
          setRunId('')
          const next = new URLSearchParams(window.location.search)
          next.delete('view')
          window.history.replaceState({}, '', `${SUBAGENT_HISTORY_PROOF_2558_PATH}?${next}`)
        }}
      />
    </div>
  )
}

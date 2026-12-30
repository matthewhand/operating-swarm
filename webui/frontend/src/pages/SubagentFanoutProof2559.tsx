/**
 * Chat-shaped proof for #2559. Route:
 * `/__proof__/subagent-fanout-2559?theme=dark|light&phase=composer|mid|one|done|list|run`
 *
 * Typing "fan out …" (or "in parallel") plays a deterministic stub sequence
 * using the same lifecycle components as ChatPage. Not a product nav item.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import SubagentHistoryList from '../components/SubagentHistoryList'
import SubagentLifecycleLine from '../components/SubagentLifecycleLine'
import SubagentRunView from '../components/SubagentRunView'
import { useViewportTier } from '../lib/responsivePrefs'
import {
  clearDynamicSubagents,
  registerDynamicSubagent,
} from '../lib/dynamicSubagents'
import {
  finishedLine,
  startedWorkingLine,
  type SubagentLifecycleEvent,
} from '../lib/subagentLifecycle'
import { SUBAGENT_FANOUT_PROOF_2559_PATH } from './proofPaths'

export { SUBAGENT_FANOUT_PROOF_2559_PATH } from './proofPaths'

type ProofTheme = 'dark' | 'light'
type ProofPhase = 'composer' | 'mid' | 'one' | 'done' | 'list' | 'run'

const PARENT_ID = 'support'
const USER_TEXT = 'fan out research, critique and summarize this plan'
const PARENT_FOLLOW_UP =
  'Research, Critique and Summary finished. The API survey, the holes in the plan, and the operator brief are below.'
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

const CHILDREN = [
  {
    id: 'sub-web-input',
    name: 'Research',
    prompt: 'Survey the API surface.',
    result: 'Research completed.',
  },
  {
    id: 'sub-web-controls',
    name: 'Critique',
    prompt: 'Find the holes in the plan.',
    result: 'Critique completed.',
  },
  {
    id: 'sub-grid',
    name: 'Summary',
    prompt: 'Write the operator brief.',
    result: 'Summary completed.',
  },
] as const

const TOOL_SUMMARY = {
  text: 'Edited a file, ran commands',
  details: [
    { name: 'write_file', output: 'notes.md' },
    { name: 'run_command', output: 'ok' },
  ],
}

function readTheme(): ProofTheme {
  return new URLSearchParams(window.location.search).get('theme') === 'light' ? 'light' : 'dark'
}

function readPhase(): ProofPhase {
  const raw = new URLSearchParams(window.location.search).get('phase')
  if (raw === 'mid' || raw === 'one' || raw === 'done' || raw === 'list' || raw === 'run' || raw === 'pane') {
    return raw === 'pane' ? 'list' : raw
  }
  return 'composer'
}

function seedChild(id: string, status: 'running' | 'completed') {
  const child = CHILDREN.find((row) => row.id === id)
  if (!child) return
  registerDynamicSubagent({
    id: child.id,
    name: child.name,
    parentAgentId: PARENT_ID,
    status,
    prompt: child.prompt,
    result: status === 'completed' ? child.result : undefined,
    events: [
      { kind: 'tool', name: 'write_file', output: `${child.name}: notes` },
      { kind: 'tool', name: 'run_command', output: 'ok' },
    ],
    timestamp: Date.now() - 8_000,
    startedAt: Date.now() - 8_000,
    finishedAt: status === 'completed' ? Date.now() - 1_000 : undefined,
  })
}

function startedEvent(ids = CHILDREN.map((row) => row.id)): SubagentLifecycleEvent {
  const names = ids.map((id) => CHILDREN.find((row) => row.id === id)?.name || id)
  return {
    type: 'subagent_lifecycle',
    phase: 'started',
    names,
    ids,
    text: startedWorkingLine(names),
    parentId: PARENT_ID,
    toolSummary: TOOL_SUMMARY,
  }
}

function finishedEvent(ids: string[]): SubagentLifecycleEvent {
  const names = ids.map((id) => CHILDREN.find((row) => row.id === id)?.name || id)
  return {
    type: 'subagent_lifecycle',
    phase: 'finished',
    names,
    ids,
    text: finishedLine(names),
    parentId: PARENT_ID,
  }
}

function applyPhase(phase: ProofPhase) {
  clearDynamicSubagents()
  if (phase === 'composer') return
  for (const child of CHILDREN) {
    const done =
      phase === 'done' ||
      phase === 'run' ||
      phase === 'list' ||
      (phase === 'one' && child.id === 'sub-web-input')
    seedChild(child.id, done ? 'completed' : 'running')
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
      aria-label="Edit Primary"
    >
      <h2 className="text-lg font-semibold mb-3">Edit Primary</h2>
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

export default function SubagentFanoutProof2559() {
  const theme = useMemo(() => readTheme(), [])
  const initialPhase = useMemo(() => readPhase(), [])
  const [draft, setDraft] = useState('')
  const [userText, setUserText] = useState(
    initialPhase === 'composer' ? '' : USER_TEXT,
  )
  const [lines, setLines] = useState<SubagentLifecycleEvent[]>(() => {
    if (initialPhase === 'composer') return []
    if (initialPhase === 'mid') return [startedEvent()]
    if (initialPhase === 'one') return [startedEvent(), finishedEvent(['sub-web-input'])]
    return [
      startedEvent(),
      finishedEvent(['sub-web-input', 'sub-web-controls', 'sub-grid']),
    ]
  })
  const [followUp, setFollowUp] = useState(
    initialPhase === 'done' || initialPhase === 'run' || initialPhase === 'list'
      ? PARENT_FOLLOW_UP
      : '',
  )
  const [editorOpen, setEditorOpen] = useState(
    () => initialPhase === 'list' || initialPhase === 'run',
  )
  const [runId, setRunId] = useState(() => {
    applyPhase(initialPhase)
    return initialPhase === 'run' ? 'sub-web-input' : ''
  })
  const timers = useRef<number[]>([])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.style.backgroundColor = theme === 'dark' ? '#0c0c0c' : '#f4f4f5'
    document.body.style.backgroundColor = theme === 'dark' ? '#0c0c0c' : '#f4f4f5'
    return () => {
      timers.current.forEach((id) => window.clearTimeout(id))
    }
  }, [initialPhase, theme])

  const openRun = (id: string) => {
    setEditorOpen(true)
    setRunId(id)
    const next = new URLSearchParams(window.location.search)
    next.set('phase', 'run')
    window.history.replaceState({}, '', `${SUBAGENT_FANOUT_PROOF_2559_PATH}?${next}`)
  }

  const playSequence = (text: string) => {
    timers.current.forEach((id) => window.clearTimeout(id))
    clearDynamicSubagents()
    setUserText(text)
    setFollowUp('')
    setRunId('')
    setEditorOpen(false)
    for (const child of CHILDREN) seedChild(child.id, 'running')
    setLines([startedEvent()])
    timers.current = [
      window.setTimeout(() => {
        seedChild('sub-web-input', 'completed')
        setLines((prev) => [...prev, finishedEvent(['sub-web-input'])])
      }, 700),
      window.setTimeout(() => {
        seedChild('sub-web-controls', 'completed')
        seedChild('sub-grid', 'completed')
        setLines((prev) => [
          prev[0],
          finishedEvent(['sub-web-input', 'sub-web-controls', 'sub-grid']),
        ].filter(Boolean) as SubagentLifecycleEvent[])
        setFollowUp(PARENT_FOLLOW_UP)
      }, 1400),
    ]
  }

  const onSubmit = () => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    if (/fan out|in parallel/i.test(text)) {
      playSequence(text)
      return
    }
    setUserText(text)
    setLines([])
    setFollowUp('Say fan out or in parallel to spawn the stub children.')
  }

  return (
    <div
      className="os-chat relative min-h-[100dvh] min-w-0 overflow-x-hidden bg-base-100 text-base-content flex flex-col"
      data-testid="subagent-fanout-proof"
      data-theme={theme}
    >
      <header className="os-chat-header flex items-center justify-between gap-2 px-3 py-2.5 border-b border-base-content/10">
        <div className="min-w-0">
          <div className="text-[11px] opacity-45 font-mono truncate">{SUBAGENT_FANOUT_PROOF_2559_PATH}</div>
          <div className="text-sm font-semibold mt-0.5">Primary</div>
          <div className="text-xs opacity-50">Support</div>
        </div>
      </header>
      <div
        className="os-chat-transcript min-h-0 flex-1 overflow-y-auto px-3 py-3 space-y-2"
        data-testid="fanout-proof-transcript"
        role="log"
        aria-label="Conversation"
      >
        {userText ? (
          <div className="ml-auto max-w-[85%] rounded-2xl bg-primary/15 px-3 py-2 text-sm" data-testid="fanout-proof-user">
            {userText}
          </div>
        ) : (
          <p className="text-sm opacity-50" data-testid="fanout-proof-empty">
            Type fan out to spawn Research, Critique and Summary.
          </p>
        )}
        {lines.map((event, index) => (
          <SubagentLifecycleLine
            key={`${event.phase}-${event.ids.join('-')}-${index}`}
            event={event}
            onOpenRun={openRun}
          />
        ))}
        {followUp ? (
          <div
            className="max-w-[90%] rounded-2xl bg-base-200 px-3 py-2 text-sm"
            data-testid="fanout-proof-follow-up"
          >
            {followUp}
          </div>
        ) : null}
      </div>
      <form
        className="border-t border-base-content/10 px-3 py-2 flex gap-2"
        data-testid="fanout-proof-composer"
        onSubmit={(event) => {
          event.preventDefault()
          onSubmit()
        }}
      >
        <textarea
          className="textarea textarea-bordered textarea-sm flex-1 min-h-[2.6rem]"
          data-testid="fanout-proof-input"
          aria-label="Message"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              onSubmit()
            }
          }}
          placeholder="fan out research, critique and summarize"
        />
        <button type="submit" className="btn btn-primary btn-sm" data-testid="fanout-proof-send">
          Send
        </button>
      </form>
      {editorOpen ? (
        <EditAgentSubagents
          runId={runId}
          onOpenRun={openRun}
          onBack={() => setRunId('')}
        />
      ) : null}
    </div>
  )
}

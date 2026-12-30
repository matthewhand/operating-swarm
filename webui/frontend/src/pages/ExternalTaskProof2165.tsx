/**
 * Vite/Playwright harness for the #2165 external task receipt card.
 *
 * Route: `/__proof__/external-task-2165?theme=dark|light&state=submitted|terminal|cancelled|replay`
 *
 * The fixtures are the receipts this lane measured against the live Paperclip
 * instance, transcribed field for field, so what is measured here is the layout
 * of the shape real payloads take — including the two that are easy to get
 * wrong: a 48-character correlation key, and a 128-character upstream
 * reference (`paperclip:issue:<uuid>`).
 *
 * The in-frame URL chrome repeats `window.location.href` so each screenshot
 * carries a distinct path without secrets.
 */
import { useEffect, useState } from 'react'
import { ExternalTaskReceiptCard } from '../components/chat/ExternalTaskReceiptCard'
import { parseExternalTaskReceipt } from '../lib/externalTaskReceipt'

export const EXTERNAL_TASK_PROOF_2165_PATH = '/__proof__/external-task-2165'

type ProofTheme = 'dark' | 'light'
type ProofState = 'submitted' | 'terminal' | 'cancelled' | 'replay'

/** The live acceptance receipt, verbatim from the recorded proof. */
const LIVE_ACCEPTANCE = {
  source: 'paperclip',
  task_ref: 'paperclip:issue:0da60f35-85e5-422c-86de-276b8e5bac25',
  task_id: '0da60f35-85e5-422c-86de-276b8e5bac25',
  task_identifier: 'OSI-12',
  task_status: 'todo',
  state: 'submitted',
  idempotency_key: 'swarm:4615230b9bcb1cd1adb87d6f7e565bec8cf4d86d80947778',
  assignee_agent_id: 'cbd4713f-a150-48e7-85f7-4125b117040c',
  task_created: true,
  replayed: false,
  deduplication_reason: '',
  cancellation_state: '',
  error: '',
}

/** The live terminal read-back: upstream's `done`, and no result at all. */
const LIVE_TERMINAL = {
  ...LIVE_ACCEPTANCE,
  task_ref: 'paperclip:issue:e94401f6-19ba-4dab-bb6c-73e99b66a820',
  task_id: 'e94401f6-19ba-4dab-bb6c-73e99b66a820',
  task_identifier: 'OSI-14',
  task_status: 'done',
  state: 'terminal',
  assignee_agent_id: '',
}

function readTheme(): ProofTheme {
  return new URLSearchParams(window.location.search).get('theme') === 'light' ? 'light' : 'dark'
}

function readState(): ProofState {
  const raw = new URLSearchParams(window.location.search).get('state')
  if (raw === 'terminal' || raw === 'cancelled' || raw === 'replay') return raw
  return 'submitted'
}

/**
 * The live cancellation read-back, 2026-10-04: `--op cancel-task --target` was
 * accepted upstream, the run row became `cancelled`, and the ISSUE row stayed
 * `in_progress`. OS reports the execution lifecycle it can prove and shows
 * upstream's own word beside it, so the card shows two badges rather than
 * pretending Paperclip closed the task.
 */
const LIVE_CANCELLED_RUN: Record<string, unknown> = {
  ...LIVE_ACCEPTANCE,
  task_ref: 'paperclip:issue:de45b4d1-9848-40b7-996c-0556e099f6c1',
  task_identifier: 'OSI-20',
  task_status: 'in_progress',
  state: 'cancelled',
  runs: [{ run_id: 'cc091261-474f-4c2c-95cf-93e971a590f8', status: 'cancelled' }],
}

function payloadFor(state: ProofState): Record<string, unknown> {
  if (state === 'terminal') return { ...LIVE_TERMINAL }
  if (state === 'cancelled') return { ...LIVE_CANCELLED_RUN }
  if (state === 'replay') {
    return { ...LIVE_ACCEPTANCE, task_created: false, replayed: true, deduplication_reason: 'idempotency_key' }
  }
  return { ...LIVE_ACCEPTANCE }
}

function ProofAddressBar({ href, theme }: { href: string; theme: ProofTheme }) {
  return (
    <header className="border-b border-base-300 bg-base-200 px-3 py-2" data-testid="proof-chrome-2165">
      <div className="mb-1 text-xs font-medium text-base-content/70">
        Operating Swarm · #2165 · external task receipt · state
      </div>
      <div
        className="flex items-center gap-2 rounded-box border border-base-300 bg-base-100 px-3 py-1.5"
        data-testid="proof-url-bar-2165"
        aria-label="Proof URL bar"
      >
        <span className="text-xs text-base-content/60">https://swarm.local</span>
        <span className="truncate font-mono text-xs" data-testid="proof-url-2165">
          {href}
        </span>
      </div>
      <div className="mt-1 text-xs text-base-content/50">theme: {theme}</div>
    </header>
  )
}

export function ExternalTaskProof2165() {
  const [theme] = useState<ProofTheme>(readTheme)
  const [state] = useState<ProofState>(readState)
  const [href, setHref] = useState('')

  useEffect(() => {
    setHref(window.location.href)
    document.documentElement.setAttribute('data-theme', theme)
  }, [theme])

  const receipt = parseExternalTaskReceipt(payloadFor(state))
  if (!receipt) {
    return <div data-testid="proof-no-receipt">no receipt</div>
  }

  return (
    <div className="bg-base-100 py-6 text-base-content" data-testid="proof-root-2165">
      <ProofAddressBar href={href} theme={theme} />
      <main className="mx-auto max-w-2xl px-3 py-4">
        {/* The transcript line the seat wrote about the task, so the card is
            measured in the position it actually occupies: above the bubble. */}
        <div className="my-2 flex justify-start">
          <div className="max-w-[85%] rounded-2xl bg-base-200 px-3 py-2 text-sm">
            Paperclip accepted task 0da60f35 (status=todo, assignee=cbd4713f). This is an acceptance
            receipt, not a completed task.
          </div>
        </div>
        <div className="my-2" data-testid="proof-card-slot-2165">
          <ExternalTaskReceiptCard receipt={receipt as never} />
        </div>
      </main>
    </div>
  )
}

export default ExternalTaskProof2165

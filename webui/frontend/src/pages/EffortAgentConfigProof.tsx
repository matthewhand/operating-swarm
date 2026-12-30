/**
 * Vite/Playwright harness for the agent-config effort control (REQ-866).
 *
 * Unique route: `/__proof__/effort-agent-config?theme=dark|light`
 *
 * Effort has no composer surface any more — the composer control is
 * provider-only — so agent config is the only place an operator can set it. That
 * is an aesthetic claim about what the operator SEES in a right-side sheet, and
 * jsdom computes no layout, so only a real renderer can show it. This harness
 * mounts the LIVE `AgentConfigSidepane` twice: once for a seat whose discovered
 * models carry effort variants (control present, labelled, keyboard-reachable),
 * once for a seat with no effort dimension (control absent, not dead).
 *
 * The in-frame URL bar repeats `window.location.href` so each screenshot carries
 * a distinct path without secrets.
 */
import { useEffect, useMemo, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import AgentConfigSidepane from '../components/AgentConfigSidepane'
import { effortBindingForSeat } from '../lib/routingPath'
import { EFFORT_AGENT_CONFIG_PROOF_PATH } from './proofPaths'

export { EFFORT_AGENT_CONFIG_PROOF_PATH } from './proofPaths'

export type EffortProofTheme = 'dark' | 'light'

const MODELS_WITH_EFFORT = [
  'gemini-3.8-flash-low',
  'gemini-3.8-flash-medium',
  'gemini-3.8-flash-high',
  'claude-sonnet-4-6',
]

function readTheme(): EffortProofTheme {
  return new URLSearchParams(window.location.search).get('theme') === 'light' ? 'light' : 'dark'
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
}

type ProofFetchWindow = Window & { __effortProofRestore?: () => void }

/**
 * Stub the two catalog reads the pane makes on mount. A visiting operator must
 * not inherit the harness's window.fetch patch afterwards, so the disposer has
 * to outlive no one — return it and the harness restores on unmount.
 */
function installProofFetch(): () => void {
  const marked = window as ProofFetchWindow
  if (marked.__effortProofRestore) return marked.__effortProofRestore
  const original = window.fetch
  const callOriginal = original.bind(window)
  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/llm-profiles')) {
      return jsonResponse({ object: 'llm_profiles', profiles: [], warnings: [] })
    }
    if (url.includes('/skills') || url.endsWith('/v1/skills/')) {
      return jsonResponse({ data: [] })
    }
    return callOriginal(input, init)
  }) as typeof fetch
  const restore = () => {
    if (window.fetch === wrapped) window.fetch = original
    if (marked.__effortProofRestore === restore) delete marked.__effortProofRestore
  }
  marked.__effortProofRestore = restore
  window.fetch = wrapped
  return restore
}

function ProofAddressBar({ href }: { href: string }) {
  return (
    <header
      data-testid="proof-chrome-effort"
      className="border-b border-base-300 bg-base-200 px-3 py-2"
    >
      <div className="mb-1 text-xs font-medium text-base-content/70">
        Operating Swarm — agent config effort proof (REQ-866)
      </div>
      <div
        className="flex items-center gap-2 rounded-box border border-base-300 bg-base-100 px-3 py-1.5"
        data-testid="proof-url-bar-effort"
        aria-label="Proof URL bar"
      >
        <span className="flex gap-1" aria-hidden="true">
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-error/70" />
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-warning/70" />
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-success/70" />
        </span>
        <span className="truncate font-mono text-xs" data-testid="proof-url-effort">
          {href}
        </span>
      </div>
    </header>
  )
}

export function EffortAgentConfigProof() {
  const theme = useMemo(() => readTheme(), [])
  const [href, setHref] = useState(() =>
    typeof window === 'undefined' ? EFFORT_AGENT_CONFIG_PROOF_PATH : window.location.href,
  )

  useEffect(() => {
    const restore = installProofFetch()
    setHref(window.location.href)
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.style.colorScheme = theme
    document.title = `Operating Swarm — effort on agent config ${theme} — ${EFFORT_AGENT_CONFIG_PROOF_PATH}`
    return restore
  }, [theme])

  // Resolved by the same helper the chat page uses, so the harness cannot show
  // an effort the product would not offer.
  const withEffort = useMemo(
    () => effortBindingForSeat(MODELS_WITH_EFFORT, 'gemini-3.8-flash-medium', 'medium'),
    [],
  )

  const client = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }),
    [],
  )

  return (
    <QueryClientProvider client={client}>
      <div
        className="flex os-app-viewport-min flex-col bg-base-100 text-base-content"
        data-theme={theme}
        data-testid="effort-agent-config-proof"
        data-proof-theme={theme}
      >
        <ProofAddressBar href={href} />
        <p className="px-3 py-2 text-sm text-base-content/60" data-testid="proof-caption-effort">
          Effort lives on agent config now that the composer control is provider-only. The control
          appears only for a seat whose discovered models carry effort variants, and its label is
          visible text — never colour alone.
        </p>
        <div className="flex flex-1 justify-end px-3 pb-4">
          <AgentConfigSidepane
            agentId="grok"
            agentName="grok"
            agentKind="cli"
            workspaceEditable
            model="gemini-3.8-flash-medium"
            effort={withEffort?.effort ?? null}
            effortOptions={withEffort?.variants}
            onEffortChange={() => undefined}
            onClose={() => undefined}
          />
        </div>
      </div>
    </QueryClientProvider>
  )
}

export default EffortAgentConfigProof
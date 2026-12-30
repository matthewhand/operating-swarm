/**
 * Vite/Playwright harness for the composer provider picker's visual proof.
 *
 * Route: `/__proof__/composer-picker-1809?theme=dark|light&view=…`
 *
 * The picker's success criteria are partly AESTHETIC — a nested list that stops
 * reading as one flat mash of models, brands, sessions and profiles, and a CLI
 * row that says "Claude CLI" rather than "claude". jsdom has no layout engine
 * and no paint, so only a real renderer can show what the operator actually
 * reads. This harness mounts the LIVE `ComposerPickerDialog` over the same
 * `composerSources` payload the chat page builds, once per view the criteria
 * name, so every screenshot is the real component on the real data path —
 * including the namespace filtering, which is half of criterion 4.
 *
 * Views, one per criterion:
 *   `open`      — the opening state: providers, the opt-in disclosure collapsed
 *   `disclosure`— the disclosure open, every provider's rows revealed inline
 *   `filtered`  — a model query at stage 1, proving the cross-stage filter
 *   `nested`    — stage 2 of a CLI, sessions split from models under headings
 *   `api`       — stage 2 of the gateway: Profiles, with the CLI/remote rows the
 *                 profile payload mixes in already dropped
 *
 * The in-frame URL bar repeats `window.location.href` so each screenshot
 * carries a distinct path and no secrets.
 */
import { useEffect, useMemo, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import ComposerPickerDialog from '../components/ComposerPickerDialog'
import {
  buildComposerProviders,
  composerOptionsForProvider,
  type ComposerSources,
} from '../lib/composerSources'
import type { ComposerProviderOption } from '../lib/composerPicker'
import { COMPOSER_PICKER_PROOF_PATH } from './proofPaths'

export { COMPOSER_PICKER_PROOF_PATH } from './proofPaths'

type Theme = 'dark' | 'light'
type View = 'open' | 'disclosure' | 'filtered' | 'nested' | 'api'

const VIEWS: View[] = ['open', 'disclosure', 'filtered', 'nested', 'api']

const VIEW_CAPTION: Record<View, string> = {
  open:
    'Opening state — the provider stage, not a flat model mash. "Show full list" is opt-in and collapsed.',
  disclosure:
    'Disclosure open — every provider\'s rows revealed inline, pickable without descending.',
  filtered: 'A model query at stage 1 — the owning provider stays; the unrelated CLI does not.',
  nested:
    'Stage 2 of a CLI — resumable sessions and probed models under their own headings.',
  api:
    'Stage 2 of the API gateway — the profiles the payload declares, with the mixed-in CLI and remote rows dropped.',
}

/**
 * A payload shaped like the real one: the profile endpoint returns the connected
 * CLIs and remotes alongside the API profiles, so the gateway's own stage 2 has
 * to refuse them. That is criterion 4's routing half, and it is why the `api`
 * view is worth a screenshot rather than a claim.
 */
const SOURCES: ComposerSources = {
  api: {
    profiles: [
      { id: 'orchestration', label: 'User chat', namespace: 'api', source: 'config' },
      { id: 'litellm/software_dev', label: 'software_dev', namespace: 'api', source: 'config' },
      // Mixed in by /v1/llm-profiles/ — must never appear under the gateway.
      { id: 'codex', label: 'codex', namespace: 'cli', source: 'cli' },
      { id: 'hermes', label: 'hermes', namespace: 'remote', source: 'remote' },
    ],
    defaultProfileId: 'orchestration',
  },
  clis: [
    {
      name: 'claude',
      sessions: [
        { id: 'claude:main', label: 'Refactor the composer picker' },
        { id: 'claude:chip', label: 'Chip density pass' },
      ],
      models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
    },
    { name: 'codex', models: ['gpt-5-codex', 'o3-mini'] },
  ],
  remotes: [
    {
      id: 'hermes',
      label: 'Hermes',
      agents: [
        { id: 'omb:planner', label: 'planner' },
        { id: 'omb:critic', label: 'critic' },
      ],
      defaultAgentId: 'omb:planner',
    },
    { id: 'herdr', label: 'Herdr', agents: [{ id: 'desk', label: 'desk' }] },
  ],
}

const PROVIDERS = buildComposerProviders(SOURCES)

function getOptions(provider: ComposerProviderOption) {
  return composerOptionsForProvider(SOURCES, provider)
}

function readParam<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const raw = new URLSearchParams(window.location.search).get(name)
  return (allowed as readonly string[]).includes(raw ?? '') ? (raw as T) : fallback
}

/**
 * Drive the live dialog to the frame the view is named for.
 *
 * Every step is a real DOM click or a real `input` event, so the screenshot is
 * the component's own state machine rather than a prop forced into it — the
 * point of the harness is to show what an operator reaches, not what a caller
 * can ask for. React tracks the input's value on its own descriptor, so the
 * value is set through that setter before the event is dispatched.
 */
function driveDialog(view: View) {
  const row = (label: string) =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-testid="composer-picker-row"]')).find(
      (node) => node.textContent?.includes(label),
    )
  const type = (query: string) => {
    const input = document.querySelector<HTMLInputElement>('[data-testid="composer-picker-input"]')
    if (!input) return
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )?.set
    setter?.call(input, query)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  if (view === 'disclosure') {
    document.querySelector<HTMLElement>('[data-testid="composer-picker-disclosure"]')?.click()
    return
  }
  if (view === 'filtered') {
    // A gateway model the operator would actually type.
    type('o3')
    return
  }
  if (view === 'nested') {
    row('Claude CLI')?.click()
    return
  }
  if (view === 'api') {
    row('API gateway')?.click()
  }
}

function ProofChrome({ href }: { href: string }) {
  return (
    <header className="shrink-0 border-b border-base-300 bg-base-200 px-3 py-2">
      <div className="mb-1 text-xs font-medium text-base-content/70">
        Operating Swarm — composer provider picker proof
      </div>
      <div
        className="flex items-center gap-2 rounded-box border border-base-300 bg-base-100 px-3 py-1.5"
        data-testid="proof-url-bar-1809"
        aria-label="Proof URL bar"
      >
        <span className="flex gap-1" aria-hidden="true">
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-error/70" />
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-warning/70" />
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-success/70" />
        </span>
        <span className="truncate font-mono text-xs" data-testid="proof-url-1809">
          {href}
        </span>
      </div>
    </header>
  )
}

export function ComposerPickerProof1809() {
  const theme = useMemo<Theme>(
    () => (readParam('theme', ['dark', 'light'] as const, 'dark') as Theme),
    [],
  )
  const view = useMemo<View>(() => readParam('view', VIEWS, 'open'), [])
  const [href, setHref] = useState(() =>
    typeof window === 'undefined' ? COMPOSER_PICKER_PROOF_PATH : window.location.href,
  )

  useEffect(() => {
    setHref(window.location.href)
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.style.colorScheme = theme
    document.title = `Operating Swarm — composer picker ${theme} — ${COMPOSER_PICKER_PROOF_PATH}`
    // The dialog paints on its first commit; drive it on the next frame.
    const timer = window.setTimeout(() => driveDialog(view), 120)
    return () => window.clearTimeout(timer)
  }, [theme, view])

  const client = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }),
    [],
  )

  return (
    <QueryClientProvider client={client}>
      <div
        className="flex os-app-viewport min-h-0 flex-col bg-base-100 text-base-content"
        data-theme={theme}
        data-testid="composer-picker-1809-proof"
        data-proof-theme={theme}
        data-proof-view={view}
      >
        <ProofChrome href={href} />
        <main
          id="os-main"
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
          tabIndex={-1}
        >
          <div className="px-6 py-4">
            <p className="text-sm text-base-content/60" data-testid="proof-caption-1809">
              {VIEW_CAPTION[view]}
            </p>
          </div>
          <div className="flex-1" />
          <div className="os-chat-bottom-dock border-t border-base-content/5 bg-base-100">
            <form className="os-composer-wrap" onSubmit={(event) => event.preventDefault()}>
              <div className="os-composer-row">
                <div className="os-composer">
                  <input
                    type="text"
                    className="os-composer__input"
                    placeholder="Message"
                    aria-label="Chat message"
                    readOnly
                  />
                  {/* The picker anchors to the composer row, exactly as the chat
                      page mounts it. */}
                  <div className="relative">
                    <ComposerPickerDialog
                      open
                      providers={PROVIDERS}
                      getProviderOptions={getOptions}
                      onPick={() => undefined}
                      onClose={() => undefined}
                      warning={null}
                    />
                  </div>
                </div>
              </div>
            </form>
          </div>
        </main>
      </div>
    </QueryClientProvider>
  )
}

export default ComposerPickerProof1809
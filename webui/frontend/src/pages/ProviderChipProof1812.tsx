/**
 * Vite/Playwright harness for #1812 visual proof.
 *
 * Unique route: `/__proof__/provider-chip-1812?theme=dark|light&open=1`
 *
 * The ticket is an AESTHETIC one: the composer chip is a *provider* chip whose
 * text density follows the #833 viewport tiers. jsdom has no layout engine, so
 * only a real renderer can show what the operator actually sees. This harness
 * mounts the live `NavbarRoutingPicker` in the real composer chrome once per
 * seat shape the doctrine names, and the capture script re-shoots it at 390px
 * (mobile), 820px (laptop/tablet) and 1440px (desktop) so one image set shows
 * all three densities side by side.
 *
 * Rows, per the doctrine:
 *   - `cli`     — provider label + the bound model (the "else selected model" case)
 *   - `remote`  — a multi-agent remote: provider label + the bound nested AGENT
 *   - `team`    — a multi-agent roster: provider label + the bound member AGENT
 *   - `hermes`  — an opaque `run_*` binding, to show it is spelled out rather
 *                 than painted raw
 *
 * The in-frame URL bar repeats `window.location.href` so each screenshot
 * carries a distinct path without secrets.
 */
import { useEffect, useMemo, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import NavbarRoutingPicker, {
  type RoutingAgentOption,
} from '../components/NavbarRoutingPicker'
import type { ComposerProviderOption } from '../lib/composerPicker'
import { viewportTierFromWidth } from '../lib/responsivePrefs'
import { PROVIDER_CHIP_PROOF_1812_PATH } from './proofPaths'

export { PROVIDER_CHIP_PROOF_1812_PATH } from './proofPaths'

export type Proof1812Theme = 'dark' | 'light'

const TIER_LABEL: Record<string, string> = {
  mobile: 'mobile · <640px · provider icon only',
  tablet: 'laptop / tablet · 640–1023px · icon + agent or model',
  desktop: 'desktop · ≥1024px · icon + provider label + agent or model',
}

function readTheme(): Proof1812Theme {
  return new URLSearchParams(window.location.search).get('theme') === 'light' ? 'light' : 'dark'
}

function ProofAddressBar({ href, tier }: { href: string; tier: string }) {
  return (
    <header
      data-testid="proof-chrome-1812"
      className="shrink-0 border-b border-base-300 bg-base-200 px-3 py-2"
    >
      <div className="mb-1 text-xs font-medium text-base-content/70">
        Operating Swarm — Issue #1812 proof · composer provider chip by breakpoint
      </div>
      <div
        className="flex items-center gap-2 rounded-box border border-base-300 bg-base-100 px-3 py-1.5"
        data-testid="proof-url-bar-1812"
        aria-label="Proof URL bar"
      >
        <span className="flex gap-1" aria-hidden="true">
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-error/70" />
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-warning/70" />
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-success/70" />
        </span>
        <span className="truncate font-mono text-xs" data-testid="proof-url-1812">
          {href}
        </span>
      </div>
      <div
        className="mt-1.5 font-mono text-[0.7rem] text-base-content/60"
        data-testid="proof-tier-1812"
      >
        {TIER_LABEL[tier] ?? tier}
      </div>
    </header>
  )
}

const CLI_PROVIDERS: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'orchestration' },
  { id: 'cli:grok', label: 'grok', kind: 'cli', defaultOptionId: 'grok' },
  { id: 'cli:codex', label: 'codex', kind: 'cli', defaultOptionId: 'codex' },
]

const REMOTE_PROVIDERS: ComposerProviderOption[] = [
  { id: 'remote:omb', label: 'OpenMousBot', kind: 'remote', defaultOptionId: 'desk-1' },
  { id: 'remote:herdr', label: 'Herdr', kind: 'remote' },
]

const TEAM_MEMBERS: RoutingAgentOption[] = [
  { id: 'all', label: 'All members', kind: 'team' },
  { id: 'codey', label: 'Codey', kind: 'team' },
  { id: 'stewie', label: 'Stewie', kind: 'team' },
]

interface ChipRow {
  id: string
  caption: string
  picker: React.ReactNode
}

function useChipRows(): ChipRow[] {
  return useMemo(
    () => [
      {
        id: 'cli',
        caption: 'CLI seat — provider “grok”, bound model “grok-4.6”',
        picker: (
          <NavbarRoutingPicker
            seatKind="cli"
            aria-label="CLI"
            agents={[
              { id: 'grok', label: 'grok', kind: 'cli' },
              { id: 'codex', label: 'codex', kind: 'cli' },
            ]}
            selectedAgent="grok"
            models={['grok-4.6', 'grok-4.5']}
            selectedModel="grok-4.6"
            twoStage={{
              providers: CLI_PROVIDERS,
              getProviderOptions: () => [],
              providerOnly: true,
            }}
            footerAction={{ id: 'manage', label: 'Manage providers', onSelect: () => undefined }}
            onChange={() => undefined}
          />
        ),
      },
      {
        id: 'remote',
        caption: 'Multi-agent remote — provider “OpenMousBot”, bound agent “Desk”',
        picker: (
          <NavbarRoutingPicker
            seatKind="remote"
            aria-label="Remote"
            agents={[{ id: 'omb', label: 'OpenMousBot', kind: 'remote' }]}
            selectedAgent="omb"
            models={['desk-1', 'specialist-1']}
            modelOptions={[
              { id: 'desk-1', label: 'Desk' },
              { id: 'specialist-1', label: 'Specialist' },
            ]}
            selectedModel="desk-1"
            twoStage={{
              providers: REMOTE_PROVIDERS,
              getProviderOptions: () => [],
              providerOnly: true,
            }}
            footerAction={{ id: 'manage', label: 'Manage providers', onSelect: () => undefined }}
            onChange={() => undefined}
          />
        ),
      },
      {
        id: 'team',
        caption: 'Multi-agent team — provider “Demo Team”, bound member “Codey”',
        picker: (
          <NavbarRoutingPicker
            seatKind="team"
            aria-label="Team members"
            agents={TEAM_MEMBERS}
            selectedAgent="codey"
            models={[]}
            selectedModel=""
            providerLabel="Demo Team"
            placeholder="Team"
            footerAction={{ id: 'manage', label: 'Manage teams', onSelect: () => undefined }}
            onChange={() => undefined}
          />
        ),
      },
      {
        id: 'hermes',
        caption: 'Opaque binding — “run_4f2a9c” is spelled out, never painted raw',
        picker: (
          <NavbarRoutingPicker
            seatKind="remote"
            aria-label="Remote"
            // The mapper's spelling is what a human sees for an id-only row
            // (#1812 widens the `run_*` arm so a hex token is opaque too).
            agents={[{ id: 'run_4f2a9c', label: 'Agent 4f2a9c', kind: 'remote' }]}
            selectedAgent="run_4f2a9c"
            models={['run_4f2a9c']}
            modelOptions={[{ id: 'run_4f2a9c', label: 'run_4f2a9c' }]}
            selectedModel="run_4f2a9c"
            twoStage={{
              providers: [
                {
                  id: 'remote:run_4f2a9c',
                  label: 'Hermes',
                  kind: 'remote',
                  defaultOptionId: 'run_4f2a9c',
                },
              ],
              getProviderOptions: () => [],
              providerOnly: true,
            }}
            footerAction={{ id: 'manage', label: 'Manage providers', onSelect: () => undefined }}
            onChange={() => undefined}
          />
        ),
      },
    ],
    [],
  )
}

/** The live composer chrome: row → `.os-composer` → the routing picker. */
function ProofComposerRow({ children, label }: { children: React.ReactNode; label: string }) {
  return (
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
            {children}
          </div>
          <button
            type="button"
            className="os-composer__icon btn btn-ghost btn-sm btn-circle"
            aria-label="Send"
          >
            ↑
          </button>
        </div>
      </form>
      <div className="px-4 pb-2 text-[0.7rem] text-base-content/50" data-caption={label} />
    </div>
  )
}

export function ProviderChipProof1812() {
  const theme = useMemo(() => readTheme(), [])
  const [href, setHref] = useState(() =>
    typeof window === 'undefined' ? PROVIDER_CHIP_PROOF_1812_PATH : window.location.href,
  )
  const [tier, setTier] = useState(() =>
    typeof window === 'undefined' ? 'desktop' : viewportTierFromWidth(window.innerWidth),
  )
  const rows = useChipRows()
  const openPicker =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('open') === '1'

  useEffect(() => {
    setHref(window.location.href)
    const onResize = () => setTier(viewportTierFromWidth(window.innerWidth))
    window.addEventListener('resize', onResize)
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.style.colorScheme = theme
    document.title = `Operating Swarm — #1812 ${theme} — ${PROVIDER_CHIP_PROOF_1812_PATH}`
    // `open=1` mounts the provider-only dialog for the "opening selects a
    // provider, nothing else" half of the proof.
    const t = openPicker
      ? window.setTimeout(() => {
          document.querySelector<HTMLElement>('[data-testid="routing-pill-agent"]')?.click()
        }, 80)
      : undefined
    return () => {
      window.removeEventListener('resize', onResize)
      if (t) window.clearTimeout(t)
    }
  }, [openPicker, theme])

  const client = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }),
    [],
  )

  return (
    <QueryClientProvider client={client}>
      <div
        className="flex os-app-viewport min-h-0 flex-col bg-base-100 text-base-content"
        data-theme={theme}
        data-testid="provider-chip-1812-proof"
        data-proof-theme={theme}
        data-proof-tier={tier}
      >
        <ProofAddressBar href={href} tier={tier} />
        <main
          id="os-main"
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
          tabIndex={-1}
        >
          <div className="min-h-0 flex-1 px-6 py-4">
            <p className="text-sm text-base-content/60" data-testid="proof-caption-1812">
              Closed composer chip by breakpoint — mobile is the provider icon alone, laptop adds the
              bound agent or model, desktop adds the full provider label beside it. Opening the chip
              selects a provider and nothing else.
            </p>
            <ul className="mt-3 space-y-1 text-xs text-base-content/50">
              {rows.map((row) => (
                <li key={row.id} data-testid={`proof-caption-${row.id}`}>
                  · {row.caption}
                </li>
              ))}
            </ul>
          </div>
          <div className="space-y-0">
            {rows.map((row) => (
              <div key={row.id} data-proof-row={row.id}>
                <div className="px-4 pt-2 text-[0.7rem] text-base-content/50">{row.caption}</div>
                <ProofComposerRow label={row.id}>{row.picker}</ProofComposerRow>
              </div>
            ))}
          </div>
        </main>
      </div>
    </QueryClientProvider>
  )
}

export default ProviderChipProof1812

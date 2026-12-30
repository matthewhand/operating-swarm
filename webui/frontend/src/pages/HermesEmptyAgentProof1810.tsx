/**
 * Vite/Playwright harness for #1810 visual proof.
 *
 * Unique route: `/__proof__/hermes-empty-1810?theme=dark|light`
 *
 * The ticket makes four claims about what the operator SEES on a Hermes seat,
 * and jsdom cannot show any of them: it has no layout engine, no tooltips, and
 * no way to prove a control is greyed rather than merely styled that way. So the
 * four states are mounted here, in the real chrome, and
 * `scripts/capture-hermes-empty-1810.mjs` shoots and MEASURES them:
 *
 *   empty   — zero Hermes agents: the selector is greyed, its reason names the
 *             provider AND the action, and a real remedy button sits beside it
 *             (the failure this issue exists for: a silent blank).
 *   agents  — Hermes has agents: the menu lists those and ONLY those. The third
 *             row is a gateway that mirrors its run id into `name`, which used
 *             to be painted raw in the menu.
 *   chip    — the closed composer chip on a Hermes binding, at each #833 tier.
 *   session — the session control scoped to `remote:hermes`.
 *
 * The in-frame URL bar repeats `window.location.href` so each screenshot
 * carries a distinct path without secrets.
 */
import { useEffect, useMemo, useState } from 'react'
import { History } from 'lucide-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import NavbarAgentPicker from '../components/NavbarAgentPicker'
import NavbarRoutingPicker from '../components/NavbarRoutingPicker'
import NavbarSessionPicker from '../components/NavbarSessionPicker'
import type { ComposerProviderOption } from '../lib/composerPicker'
import { viewportTierFromWidth } from '../lib/responsivePrefs'
import { humanizeRemoteAgentLabel } from '../lib/remoteAgentLabels'
import { providerScopeKey } from '../lib/seatRouting'
import { HERMES_PROOF_1810_PATH } from './proofPaths'

export { HERMES_PROOF_1810_PATH } from './proofPaths'

export type Proof1810Theme = 'dark' | 'light'

const TIER_LABEL: Record<string, string> = {
  mobile: 'mobile · <640px · provider icon only',
  tablet: 'laptop / tablet · 640–1023px · icon + agent or model',
  desktop: 'desktop · ≥1024px · icon + provider label + agent or model',
}

const HERMES_PROVIDERS: ComposerProviderOption[] = [
  { id: 'remote:hermes', label: 'Hermes', kind: 'remote', defaultOptionId: 'hermes-planner' },
  { id: 'remote:omb', label: 'OpenMousBot', kind: 'remote' },
]

function readTheme(): Proof1810Theme {
  return new URLSearchParams(window.location.search).get('theme') === 'light' ? 'light' : 'dark'
}

function ProofAddressBar({ href, tier }: { href: string; tier: string }) {
  return (
    <header
      data-testid="proof-chrome-1810"
      className="shrink-0 border-b border-base-300 bg-base-200 px-3 py-2"
    >
      <div className="mb-1 text-xs font-medium text-base-content/70">
        Operating Swarm — Issue #1810 proof · Hermes remote UX
      </div>
      <div
        className="flex items-center gap-2 rounded-box border border-base-300 bg-base-100 px-3 py-1.5"
        data-testid="proof-url-bar-1810"
        aria-label="Proof URL bar"
      >
        <span className="flex gap-1" aria-hidden="true">
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-error/70" />
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-warning/70" />
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-success/70" />
        </span>
        <span className="truncate font-mono text-xs" data-testid="proof-url-1810">
          {href}
        </span>
      </div>
      <div
        className="mt-1.5 font-mono text-[0.7rem] text-base-content/60"
        data-testid="proof-tier-1810"
      >
        {TIER_LABEL[tier] ?? tier}
      </div>
    </header>
  )
}

/**
 * The two Hermes states, side by side in one navbar-shaped row.
 *
 * `state` on each block drives the capture script: the script asserts on
 * `[data-proof-block="<state>"]` and nothing else, so this page never has to
 * change shape just to add an assertion.
 *
 * The row is right-aligned below `lg` and left-aligned above it. The agent menu
 * is a `dropdown-end`, so it right-aligns a 15rem panel against its trigger: a
 * trigger parked at the left edge of a 390px or 820px viewport pushes most of
 * the list off-screen. `lg` is where the 38rem strip leaves ~200px of margin —
 * enough for the panel. Flipping the row keeps it on screen at every tier the
 * proof shoots, without touching the control.
 */
function ProofNavbarControls({ withAgents }: { withAgents: boolean }) {
  const providerName = 'Hermes'
  const emptyReason = `${providerName} lists no agents. Add one in ${providerName}, then re-sync the remote.`
  // The gateway that mirrors its own run id into `name` — the payload shape
  // that used to reach the menu verbatim.
  const mirrored = { id: 'run_4712', name: 'run_4712' }
  const agents = withAgents
    ? [
        { id: 'hermes-planner', label: 'Hermes Planner' },
        { id: 'run_4711', label: 'Agent 4711' },
        {
          id: mirrored.id,
          label: humanizeRemoteAgentLabel(mirrored.id, mirrored),
        },
      ]
    : []

  return (
    <div
      data-proof-block={withAgents ? 'agents' : 'empty'}
      className="flex items-center justify-end gap-1.5 lg:justify-start"
    >
      <NavbarAgentPicker
        disabled={!withAgents}
        reason={withAgents ? '' : emptyReason}
        disabledAction={
          withAgents
            ? undefined
            : {
                label: `Add agents in ${providerName}`,
                reason: emptyReason,
                onSelect: () => undefined,
              }
        }
        label="Select agent"
        agents={agents}
        selectedId=""
        onSelect={() => undefined}
      />
      <span className="text-[0.7rem] text-base-content/50">
        {withAgents ? 'Hermes lists 3 agents' : 'Hermes lists no agents'}
      </span>
    </div>
  )
}

/** The live composer chrome: row → `.os-composer` → the routing picker. */
function ProofComposerRow() {
  return (
    <div
      className="os-chat-bottom-dock border-t border-base-content/5 bg-base-100"
      data-proof-block="chip"
    >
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
            <NavbarRoutingPicker
              seatKind="remote"
              aria-label="Remote"
              placeholder="Hermes"
              agents={[{ id: 'hermes', label: 'Hermes', kind: 'remote' }]}
              selectedAgent="hermes"
              models={['run_4711', 'hermes-planner']}
              modelOptions={[
                // A gateway that mirrors its run id into the model's own label —
                // the chip must still paint a readable name.
                { id: 'run_4711', label: 'run_4711' },
                { id: 'hermes-planner', label: 'Hermes Planner' },
              ]}
              selectedModel="run_4711"
              twoStage={{
                providers: HERMES_PROVIDERS,
                getProviderOptions: () => [],
                providerOnly: true,
              }}
              footerAction={{ id: 'manage', label: 'Manage providers', onSelect: () => undefined }}
              onChange={() => undefined}
            />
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
    </div>
  )
}

/**
 * The session control, scoped the way `ChatHeader` scopes it: the same
 * `providerScopeKey` the child switcher stamps on every row it fetches, so the
 * picker lists this seat's sessions and no other provider's.
 */
function ProofSessionControl() {
  const scope = providerScopeKey({ kind: 'remote', id: 'hermes' })
  return (
    <div data-proof-block="session" className="flex items-center gap-2">
      <NavbarSessionPicker provider={scope}>
        <button
          type="button"
          className="btn btn-ghost btn-sm btn-square"
          aria-label="Select Hermes session"
          title="Select session"
          data-testid="proof-session-control-1810"
        >
          <History aria-hidden="true" />
        </button>
      </NavbarSessionPicker>
      <span className="text-[0.7rem] text-base-content/50">
        Sessions scoped to <code className="font-mono">{scope}</code>
      </span>
    </div>
  )
}

export function HermesEmptyAgentProof1810() {
  const theme = useMemo(() => readTheme(), [])
  const [href, setHref] = useState(() =>
    typeof window === 'undefined' ? HERMES_PROOF_1810_PATH : window.location.href,
  )
  const [tier, setTier] = useState(() =>
    typeof window === 'undefined' ? 'desktop' : viewportTierFromWidth(window.innerWidth),
  )

  useEffect(() => {
    setHref(window.location.href)
    const onResize = () => setTier(viewportTierFromWidth(window.innerWidth))
    window.addEventListener('resize', onResize)
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.style.colorScheme = theme
    document.title = `Operating Swarm — #1810 ${theme} — ${HERMES_PROOF_1810_PATH}`
    return () => window.removeEventListener('resize', onResize)
  }, [theme])

  const client = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }),
    [],
  )

  return (
    <QueryClientProvider client={client}>
      <div
        className="flex os-app-viewport min-h-0 flex-col bg-base-100 text-base-content"
        data-theme={theme}
        data-testid="hermes-empty-1810-proof"
        data-proof-theme={theme}
        data-proof-tier={tier}
      >
        <ProofAddressBar href={href} tier={tier} />
        <main
          id="os-main"
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
          tabIndex={-1}
        >
          <div className="px-6 py-4">
            <p className="text-sm text-base-content/60" data-testid="proof-caption-1810">
              A Hermes seat with no agents says so and offers the fix; with agents it lists only
              those; the closed chip spells out its run id; the session control is scoped to this
              remote.
            </p>
            <ul className="mt-3 space-y-1 text-xs text-base-content/50">
              <li data-proof-legend="empty">
                · Zero agents — greyed control, reason naming the provider and the action, remedy
                button beside it
              </li>
              <li data-proof-legend="agents">
                · Agents — the menu lists Hermes agents only, including one whose gateway mirrored
                its run id into the name
              </li>
              <li data-proof-legend="chip">
                · Closed composer chip on the same seat — the binding is `run_4711`, never painted
              </li>
              <li data-proof-legend="session">· Session control scoped to `remote:hermes`</li>
            </ul>
          </div>
          {/* One navbar-shaped strip carrying both agent-selector states, so the
              two read against each other: the same control, greyed with a
              remedy on one row and listing three agents on the next.

              The strip is centred and width-capped because the agent menu is
              a `dropdown dropdown-end`: it right-aligns a 15rem panel against
              its trigger, so a trigger parked against the viewport's left edge
              pushes most of the list off-screen and the shot shows a sliver.
              Centring the block is the harness's job, not the control's. */}
          <div className="border-y border-base-content/10 bg-base-200/40 px-4 py-3">
            <div className="mx-auto flex w-[38rem] max-w-full flex-col gap-2">
              <ProofNavbarControls withAgents={false} />
              <ProofNavbarControls withAgents />
              <ProofSessionControl />
            </div>
          </div>
          <ProofComposerRow />
        </main>
      </div>
    </QueryClientProvider>
  )
}

export default HermesEmptyAgentProof1810
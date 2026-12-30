/**
 * Vite/Playwright harness for the floating agent pill's chrome.
 *
 * Unique route:
 *   `/__proof__/pill-chrome?seat=api|cli|remote|team&folder=unset|bound&theme=dark|light`
 *
 * The claim this harness exists to show is a GEOMETRY claim: the pill's
 * idle width must equal its no-chrome width, and the pencil must appear on the
 * seats that own an agent-config surface — including the ones that are not
 * API-managed. jsdom computes no layout, so every `getBoundingClientRect()`
 * there is 0x0 and a unit test can only pin which controls exist. This page
 * mounts the LIVE `ChatHeader` once per seat shape with the same props except
 * the ones that ARE the claim, so any difference between two shots is a
 * difference about the chrome and not about two different harnesses.
 *
 * The in-frame URL bar repeats `window.location.href` so each screenshot carries
 * a distinct path without secrets.
 */
import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { Folder, PanelLeft, Pencil, Settings } from 'lucide-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import AgentAvatar from '../components/AgentAvatar'
import { AuxActivityIndicator } from '../components/AuxActivityIndicator'
import { ComputerControlStub } from '../components/ComputerControlStub'
import GroupAvatar from '../components/GroupAvatar'
import { OPEN_SETTINGS_EVENT } from '../components/settings/kernel'
import ThemeToggle from '../components/ThemeToggle'
import { ChatHeader } from '../features/chat/ChatHeader'
import { roleCssClass } from '../lib/agentRoles'
import { PILL_CHROME_PROOF_PATH } from './proofPaths'

export { PILL_CHROME_PROOF_PATH } from './proofPaths'

export type PillChromeProofSeat = 'api' | 'cli' | 'remote' | 'team'
export type PillChromeProofTheme = 'dark' | 'light'

const BOUND_SUBTITLE = '/srv/swarm/workspaces/engineering — branch: main'
const BOUND_SUBTITLE_DISPLAY = '.../engineering — branch: main'

function param(): URLSearchParams {
  return new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search)
}

function readSeat(): PillChromeProofSeat {
  const value = param().get('seat')
  if (value === 'cli' || value === 'remote' || value === 'team') return value
  return 'api'
}

function readTheme(): PillChromeProofTheme {
  return param().get('theme') === 'light' ? 'light' : 'dark'
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
}

type ProofFetchWindow = Window & { __pillChromeProofRestore?: () => void }

/**
 * The header reads a handful of catalogs on mount. Stub them so the harness
 * opens offline and every shot shows the same rows — a catalog that raced in
 * differently between two seats would make the widths incomparable, which is
 * the one thing this page must not be.
 */
function installProofFetch(): () => void {
  const marked = window as ProofFetchWindow
  if (marked.__pillChromeProofRestore) return marked.__pillChromeProofRestore
  const original = window.fetch
  const callOriginal = original.bind(window)
  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/llm-profiles')) {
      return jsonResponse({
        object: 'llm_profiles',
        profiles: [{ id: 'profile-1', name: 'Profile One', model: 'gpt-x' }],
        default_llm_profile: '',
        warnings: [],
      })
    }
    if (url.includes('/skills') || url.endsWith('/v1/skills/')) {
      return jsonResponse({ data: [] })
    }
    return callOriginal(input, init)
  }) as typeof fetch
  const restore = () => {
    if (window.fetch === wrapped) window.fetch = original
    if (marked.__pillChromeProofRestore === restore) delete marked.__pillChromeProofRestore
  }
  marked.__pillChromeProofRestore = restore
  window.fetch = wrapped
  return restore
}

function ProofAddressBar({ href }: { href: string }) {
  return (
    <header
      data-testid="proof-chrome-pill"
      className="border-b border-base-300 bg-base-200 px-3 py-2"
    >
      <div className="mb-1 text-xs font-medium text-base-content/70">
        Operating Swarm — floating badge chrome proof
      </div>
      <div
        className="flex items-center gap-2 rounded-box border border-base-300 bg-base-100 px-3 py-1.5"
        data-testid="proof-url-bar-pill"
        aria-label="Proof URL bar"
      >
        <span className="flex gap-1" aria-hidden="true">
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-error/70" />
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-warning/70" />
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-success/70" />
        </span>
        <span className="truncate font-mono text-xs" data-testid="proof-url-pill">
          {href}
        </span>
      </div>
    </header>
  )
}

/**
 * One seat per shape, resolved the way `ChatPage` resolves it.
 *
 * The remote seat is the interesting one: a remote seat carries NO
 * `?blueprint=`, so `selectedBlueprint` is empty and the seat's agent id
 * arrives through `headerFaceAgentId` alone. That is exactly the shape that
 * used to render the pill with no chrome at all.
 */
function LiveChatHeader({ seat, bound }: { seat: PillChromeProofSeat; bound: boolean }) {
  const shared = {
    AgentAvatar,
    GroupAvatar,
    AuxActivityIndicator,
    ComputerControlStub,
    ThemeToggle,
    Settings,
    Pencil,
    Folder,
    PanelLeft,
    OPEN_SETTINGS_EVENT,
    roleCssClass,
    auxTasks: [] as unknown[],
    requestAuxCancel: () => undefined,
    wsRef: { current: null },
    setSearchParams: () => undefined,
    setGenerationsOpen: () => undefined,
    openAgentEditor: () => undefined,
    openWorkspacePicker: () => undefined,
    openTeamEditor: () => undefined,
    openRail: () => undefined,
    openSettingsSheet: () => undefined,
    navigateToPaletteAgent: () => undefined,
    allPaletteAgents: [{ id: 'codey', label: 'Codey', kind: 'api', provider: 'api' }],
    navbarCapabilities: {
      agents: { enabled: true, reason: '' },
      sessions: { enabled: false, reason: 'Proof seat has no session backend' },
    },
    hideUnsupportedSessionPicker: true,
    showEmptyRemoteChrome: false,
    configuredRemoteRows: [] as unknown[],
    cliRemoteSession: null,
    remoteNavbarAgents: [] as unknown[],
    seatEffortBinding: null,
    sessionFromUrl: '',
    mobileHeaderHidden: false,
  }
  const subtitle = bound ? BOUND_SUBTITLE : ''
  const subtitleDisplay = bound ? BOUND_SUBTITLE_DISPLAY : ''

  if (seat === 'remote') {
    return (
      <ChatHeader
        {...shared}
        remoteFromUrl="anythingllm"
        selectedRemote={{ id: 'anythingllm', kind: 'anythingllm', title: 'AnythingLLM' }}
        activeRemoteId="anythingllm"
        selectedBlueprint=""
        selectedAgentName="AnythingLLM"
        headerFaceAgentId="anythingllm:gpt-4o"
        activeChatAgentId="anythingllm:gpt-4o"
        remoteNavbarAgents={[{ id: 'anythingllm:gpt-4o', label: 'GPT-4o' }]}
        // The capability flags a caller MIGHT derive from a remote that claims
        // to accept a folder binding. Both are true here on purpose: the pill
        // must still withhold the picker, because a bridge owns a different
        // filesystem. See `agentPillChrome`.
        workspaceFolderEditable
        workspaceFolderPickerSeat
        workspaceSubtitle={subtitle}
        workspaceSubtitleDisplay={subtitleDisplay}
      />
    )
  }

  if (seat === 'team') {
    const count = Math.max(0, Math.min(12, Number(param().get('members') || 0)))
    const members = Array.from({ length: count }, (_, i) => ({ id: 'member-' + i, name: ['Architect', 'Engineer', 'Tester', 'Skeptic', 'Designer', 'Reviewer'][i % 6] + ' ' + (i + 1) }))
    return (
      <ChatHeader
        {...shared}
        teamFromUrl="demo-team"
        selectedTeam={{ id: 'demo-team', name: 'Demo Team', members }}
        headerGroupMembers={members}
        teamChatMemberId={members[0]?.id || ''}
        selectedBlueprint=""
        selectedAgentName="Demo Team"
        headerFaceAgentId="demo-team"
        activeChatAgentId="demo-team"
        workspaceFolderEditable
        workspaceFolderPickerSeat
        workspaceSubtitle={subtitle}
        workspaceSubtitleDisplay={subtitleDisplay}
      />
    )
  }

  const cli = seat === 'cli'
  return (
    <ChatHeader
      {...shared}
      selectedBlueprint={cli ? 'cli_codey' : 'api_codey'}
      selectedAgentName="Codey"
      headerFaceAgentId={cli ? 'cli_codey' : 'api_codey'}
      activeChatAgentId={cli ? 'cli_codey' : 'api_codey'}
      selectedAgent={{
        id: cli ? 'cli_codey' : 'api_codey',
        name: 'Codey',
        kind: cli ? 'cli' : 'api',
        instructions: 'You are Codey.',
        provider: 'openai',
        model: 'gpt-x',
      }}
      agentKind={cli ? 'cli' : 'api'}
      // Only a CLI seat's editor has a folder control, so only a CLI seat is
      // offered the picker. An API seat's picker would land on a stub.
      workspaceFolderEditable
      workspaceFolderPickerSeat={cli}
      workspaceSubtitle={subtitle}
      workspaceSubtitleDisplay={subtitleDisplay}
    />
  )
}

export function PillChromeProof() {
  const seat = useMemo(() => readSeat(), [])
  const theme = useMemo(() => readTheme(), [])
  const bound = useMemo(() => param().get('folder') === 'bound', [])
  const [href, setHref] = useState(() =>
    typeof window === 'undefined' ? PILL_CHROME_PROOF_PATH : window.location.href,
  )

  useLayoutEffect(() => installProofFetch(), [])

  useEffect(() => {
    const previous = document.documentElement.getAttribute('data-theme')
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.style.colorScheme = theme
    setHref(window.location.href)
    document.title = `Operating Swarm — pill chrome ${seat} ${theme} — ${PILL_CHROME_PROOF_PATH}`
    return () => {
      if (previous) document.documentElement.setAttribute('data-theme', previous)
      else document.documentElement.removeAttribute('data-theme')
    }
  }, [theme, seat])

  const client = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }),
    [],
  )

  return (
    <QueryClientProvider client={client}>
      <div
        className="os-app-viewport-min bg-base-100 text-base-content"
        data-testid="pill-chrome-proof"
        data-proof-theme={theme}
        data-proof-seat={seat}
        data-proof-folder={bound ? 'bound' : 'unset'}
      >
        <ProofAddressBar href={href} />
        <p className="px-3 py-2 text-sm text-base-content/60" data-testid="proof-caption-pill">
          {seat === 'remote'
            ? 'Remote seat — the pencil is the only chrome, revealed on hover or focus. No folder control: a bridge owns a different filesystem. Idle, the pill is exactly as wide as it is with no chrome at all.'
            : seat === 'team'
              ? 'Team seat — the pencil opens the team editor. No folder control: a roster owns no single working folder.'
              : seat === 'cli'
                ? 'CLI seat — pencil plus the folder picker, which is the one seat whose editor has a working-folder control.'
                : 'API-managed seat — pencil only. Its editor has no folder control, so offering a picker would be a dead end.'}
        </p>
        <LiveChatHeader seat={seat} bound={bound} />
      </div>
    </QueryClientProvider>
  )
}

export default PillChromeProof

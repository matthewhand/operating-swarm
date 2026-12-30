/**
 * #856 slice 3 — AgentSidebar module-scope rail-row surface, moved verbatim.
 *
 * Owns the rail seat vocabulary: the SidebarAgent view model, its mappers
 * (CLI / Herdr / dynamic subagent rows), kind guards, href resolution, and
 * the menu/picker/notify state shapes the rail component threads through.
 * AgentSidebar re-imports every name, so the component body and the
 * './AgentSidebar' import surface are unchanged.
 */
import type { Blueprint, CliRailAgent, HerdrAgent } from '../../lib/api'
import type { DynamicSubagent } from '../../lib/dynamicSubagents'
import { seatAvatarSrc } from '../../lib/seatAvatar'
import { chatHrefForRowId, type NotifyEnableOutcome } from '../../lib/agentNotifications'
import { isAgyProjectSeatId } from '../../lib/cliAgentContext'
import { herdrChatHref } from '../../lib/railHotkeys'
import { agentChatHref } from '../../lib/agentChat'
import type { MemberSession } from '../../lib/sessionPicker'
import type { CliProviderSession, CliSessionListState } from '../../lib/cliSessions'
import type { AgentSession } from '../../lib/scaleOutSessions'
import type { OsSessionListState } from '../../lib/agentSessions'
import type { TeamRoster } from '../../lib/teamRosters'
import type { RemoteEntry } from '../../lib/remotesCatalog'
import type { RailMenuKind } from '../../lib/railContextMenu'
import { classifyAgentKind } from '../../lib/agentKind'
export const EMPTY_BLUEPRINTS: Blueprint[] = []

/** REQ-912 (#511): verbatim copy requested for the disabled hover/reason. */
export const API_ONLY_REASON = 'Currently only supported for OS API agents'

export interface AgentSidebarProps {
  /** Mobile drawer open. Desktop (lg+) is always visible. */
  open?: boolean
  /** Below Tailwind `lg` — drawer + inert when closed. */
  narrow?: boolean
  onClose?: () => void
  /** Agent / conversation / team pick — parent may tuck the rail (REQ-54). */
  onPick?: () => void
  onOpenSearch?: () => void
  blueprints?: Blueprint[]
  /** #1073: tablet tier pinned in-flow — no backdrop, X hidden, no auto-dismiss. */
  tabletDocked?: boolean
  /** #1073: toggle for the tablet pin button in the drawer header. */
  onToggleTabletDock?: () => void
}

export interface ContextMenuState {
  agentId: string
  agentName: string
  hidden: boolean
  pinned: boolean
  x: number
  y: number
  kind: RailMenuKind
  entityId: string
  sessions?: MemberSession[]
  isCli?: boolean
  cli?: string
}

export interface SectionMenuState {
  sectionId: string
  sectionName: string
  x: number
  y: number
}

export interface CliPickerState {
  agentId: string
  agentName: string
  cli: string
  sessions: CliProviderSession[]
  /**
   * The one honest answer for this list, resolved by `cliSessionListState`.
   * Replaces the old `canList` / `emptyReason` / `loading` triple, which could
   * not tell a failed request from an empty store.
   */
  listState: CliSessionListState
}

export interface SessionPickerState {
  agentId: string
  agentName: string
  sessions: AgentSession[]
  /** Resolved by `osSessionListState`; `rows: null` until the fetch lands. */
  listState: OsSessionListState
}

/**
 * Rail seat view of a Blueprint. `kind` widens to `string | null` to match the
 * wire type (GET /v1/blueprints/ rows may send kind: null).
 */
export type SidebarAgent = Blueprint & {
  kind?: string | null
  remote?: string
  cli?: string | null
}

export type RailRow =
  | { kind: 'agent'; id: string; agent: SidebarAgent }
  | { kind: 'team'; id: string; team: TeamRoster }
  | { kind: 'remote'; id: string; remote: RemoteEntry }

export function isHerdrAgent(agent: { id: string; kind?: string | null }): boolean {
  return agent.kind === 'herdr' || String(agent.id).startsWith('herdr:')
}

/** #546: which permission outcome to explain, and for which seat. */
export interface NotifyOutcomeHint {
  agentId: string
  outcome: Exclude<NotifyEnableOutcome, 'granted'>
  requestFailed: boolean
}

export function railSeatChatHref(agentId: string): string {
  return isAgyProjectSeatId(agentId) ? chatHrefForRowId(agentId) : agentChatHref(agentId)
}

export function sidebarHref(agent: {
  id: string
  kind?: string | null
  cli?: string | null
}): string {
  // #543: a herdr seat chats like every other kind — the agent name rides the
  // remote-harness session param. Settings' member roster stays reachable from
  // the row menu, not from stealing the row's primary click.
  if (isHerdrAgent(agent)) return herdrChatHref(agent.id)
  const cli = typeof agent.cli === 'string' ? agent.cli.trim() : ''
  // A project avatar selects the server's active conversation. The seat's
  // declared engine is a fallback after any saved or explicit engine choice.
  if (isAgyProjectSeatId(agent.id)) return railSeatChatHref(agent.id)
  const href = railSeatChatHref(agent.id)
  // A derived per-CLI rail row (`<name>_agent`) is classified as an API seat
  // client-side, so route it through the explicit blueprint+cli query; every
  // other CLI seat carries its declared `cli` on the normal href.
  if (cli && agent.id !== 'cli_agent' && agent.id.endsWith('_agent')) {
    return `/chat?blueprint=cli_agent&cli=${encodeURIComponent(cli)}`
  }
  return cli ? `${href}&cli=${encodeURIComponent(cli)}` : href}

export function toSidebarCli(row: CliRailAgent): SidebarAgent {
  const kind = row.kind === 'api' ? 'api' : 'cli'
  return {
    id: row.id,
    object: 'blueprint',
    name: row.name,
    avatar_path: seatAvatarSrc(row),
    description:
      kind === 'cli' && !row.installed ? `${row.description} (not on PATH)` : row.description,
    abbreviation: null,
    required_mcp_servers: [],
    tags: [kind],
    installed: row.installed,
    compiled: true,
    kind,
    cli: row.cli,
    rail: true,
  }
}

/**
 * A derived rail seat for one discovered/configured CLI `name`.
 *
 * The wire rail only ships the generic `cli_agent` seat, so the sidepane
 * synthesises one row per host CLI it knows about. The id is the Grok-rail
 * `<name>_agent` shape; because that id alone is classified as an API seat
 * client-side, {@link sidebarHref} sends this row to
 * `?blueprint=cli_agent&cli=<name>` rather than to the bare id.
 */
export function toSidebarCliName(name: string): SidebarAgent {
  const cli = String(name).trim()
  return {
    id: `${cli}_agent`,
    object: 'blueprint',
    name: cli,
    description: `Host CLI — ${cli}`,
    abbreviation: null,
    required_mcp_servers: [],
    tags: ['cli'],
    installed: true,
    compiled: true,
    kind: 'cli',
    cli,
    rail: true,
  }
}

/** Named kind rows (cli_agent, api_agent) stay on the rail. */
export function isCliRailAgent(agent: { id?: string; kind?: string | null }): boolean {
  return agent.kind === 'cli'
}

export function isApiRailAgent(agent: { id?: string; kind?: string | null }): boolean {
  return agent.kind === 'api' || agent.id === 'api_agent'
}

export function isBlueprintRailAgent(agent: { id?: string; kind?: string | null }): boolean {
  return agent.kind === 'blueprint'
}

/**
 * Remote-kind rail seats: the `{kind:'remote'}` catalog entries plus
 * remote-impl agents (herdr, hermes, anythingllm, …). ADR-011 keeps remote
 * implementations out of the user-facing kind vocabulary, so the wire kind
 * and the namespaced id both have to be probed. Kind wins over id: a CLI
 * seat bound to a remote endpoint stays CLI.
 */
export function isRemoteRailAgent(agent: {
  id?: string
  kind?: string | null
  remote?: string
}): boolean {
  if (isHerdrAgent({ id: agent.id ?? '', kind: agent.kind })) return true
  // classifyAgentKind gives an explicit kind precedence over the id, so a
  // deliberately API/blueprint seat named like a remote impl stays its kind.
  return classifyAgentKind(agent.id, agent.kind) === 'remote'
}

export function toSidebarHerdr(row: HerdrAgent): SidebarAgent {
  return {
    id: `herdr:${row.name}`,
    object: 'blueprint',
    name: 'herdr',
    description: 'Saved history',
    abbreviation: null,
    required_mcp_servers: [],
    tags: [],
    installed: true,
    compiled: true,
    kind: 'herdr',
    remote: row.remote || '',
    rail: true,
  }
}

export function toSidebarDynamic(subagent: DynamicSubagent): SidebarAgent {
  return {
    id: subagent.id,
    object: 'blueprint',
    name: subagent.name || subagent.id,
    description:
      subagent.summary || subagent.task || `Dynamic subagent (${subagent.role || 'subagent'})`,
    abbreviation: null,
    required_mcp_servers: [],
    tags: ['subagent', 'dynamic'],
    installed: true,
    compiled: true,
    role: subagent.role || 'subagent',
    kind: 'subagent',
    rail: true,
    // #1692: one avatar contract. `DynamicSubagent` is a `[key: string]: unknown`
    // bag assembled from a spawn event, so it can carry its face under any of
    // the four spellings `lib/seatAvatar` owns. Copying `avatar_path` alone
    // dropped the other three here, at the producer, so the rail — which
    // resolves through `seatAvatarSrc` — fell back to the themed default for a
    // subagent that every other surface showed a face for.
    avatar_path: seatAvatarSrc(subagent),
    // #843: spawn/execution time feeds the rail's time slot — previously
    // dropped here, which is why subagent rows never showed a timestamp.
    last_message_at: subagent.timestamp ?? null,
  }
}

export interface PickerState {
  title: string
  sessions: MemberSession[]
}

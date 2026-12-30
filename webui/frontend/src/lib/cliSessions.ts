/**
 * REQ-104 — CLI Select session (provider list + paste id + design A bind).
 *
 * Activity SoT: provider `updated_at` when the CLI can list; else last swarm-touch.
 * Prior foreign history is a UI pill (`kind: prior_history`), not CLI turns.
 */

import { folderRequestValue } from './agentFolder'
import { apiGet, apiPost } from './api'
import {
  agentIdFromBlueprint,
  conversationIdForAgent,
  setConversationIdForAgent,
} from './agentChat'
import { messagesFromThreadPayload } from './transcriptReconstruct'

export { setConversationIdForAgent } from './agentChat'

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const SECRET_PREFIX = /^(sk-|gsk_|xai-|AIza|ghp_|github_pat_|xox[baprs]-|Bearer )/i

/** Mirror of swarm.core.cli_sessions.sanitize_cli_session_id (ids only, no secrets). */
export function sanitizeCliSessionId(raw: string | null | undefined): string | null {
  if (raw == null) return null
  const text = String(raw).trim()
  if (!text || text.length > 128) return null
  if (/[= \n\t/\\]/.test(text)) return null
  if (SECRET_PREFIX.test(text)) return null
  if (!SESSION_ID_RE.test(text)) return null
  return text
}

export const CLI_SESSION_SWITCHED_EVENT = 'swarm:cli-session-switched'
export const RECENT_SESSION_LIMIT = 10

export type CliSessionSource = 'provider' | 'swarm'

export interface SessionWorkspace {
  state: 'ready' | 'unknown' | 'unavailable'
  path?: string
}

export interface QuickWorkspace {
  available: boolean
  host?: string
  host_label?: string
  current?: SessionWorkspace
  default?: SessionWorkspace
  path?: string
}

export function readQuickWorkspace(agentId: string, cli: string, conversation: string, path?: string, host?: string) {
  const qs = new URLSearchParams({ agent: agentIdFromBlueprint(agentId), cli, conversation_id: conversation, workspace: '1' })
  if (path !== undefined) qs.set('path', path)
  if (host) qs.set('host', host)
  return apiGet<QuickWorkspace>(`/v1/cli-sessions/?${qs}`)
}

export { sessionGroup as workspaceGroup } from './sessionDisplay'

export const workspaceGroupLabels = ['Current folder', 'Other folders', 'Folder unknown or unavailable']

export interface CliProviderSession {
  cwd?: string
  workspace?: SessionWorkspace
  id: string
  title: string
  snippet: string
  updated_at: string
  source: CliSessionSource
  /** Owning folder/cwd hint when the provider store exposes one (qwen). */
  folder?: string
}

export interface CliSessionList {
  object: 'cli_session_list'
  agent_id: string
  cli: string
  can_list: boolean
  live_acp?: boolean
  workspace_available?: boolean
  workspace_host?: string
  workspace_default?: SessionWorkspace
  workspace_current?: SessionWorkspace
  list_capability?: 'works' | 'paste-only' | 'unsupported'
  sessions: CliProviderSession[]
  recent: CliProviderSession[]
  empty_reason: string | null
  warning?: string | null
  activity_sot: 'provider' | 'swarm'
}

export interface CliSessionSelectResult {
  object: 'cli_session_select'
  agent_id: string
  cli: string
  conversation_id: string
  cli_session_id: string | null
  messages: Array<{
    role: string
    content: string
    kind?: string
    from_conversation_id?: string
  }>
  turns?: Array<{ role: string; content: string; kind?: string }>
  ui_events?: Array<{ role: string; content: string; kind?: string; ts?: string }>
  status: string
  collapsed_prior: boolean
  import: 'none' | 'full' | 'partial'
  folder?: string | null
  git_branch?: string | null
  /** #1900 — the checkout's origin remote, ALREADY SANITIZED to `host/path`.
   *  Never the raw URL: a remote routinely carries an operator token, and this
   *  value goes straight into persisted per-agent state and a rendered badge. */
  git_remote?: string | null
  /** #1900 — `owner/repo` from that remote. Precomputed server-side because the
   *  sanitized URL alone is ambiguous once the host is stripped for github. */
  git_repo?: string | null
  /** #1900 — short sha when the checkout is on a detached HEAD. */
  git_detached_sha?: string | null
  same_session?: boolean
}

/**
 * @param opts.titles Set false when the caller reads only timestamps. The rail's
 *   activity sweep is that caller: it reduces each list to a single `updated_at`
 *   via `latestCliActivityMs` and never looks at a title, while the qwen store
 *   builds one by opening each session file and parsing its first 40 lines. On a
 *   store of a few thousand sessions that is a few thousand opens and a hundred
 *   thousand parses to produce values the caller discards. Opt-in, so the picker
 *   — which does render titles — is byte-identical.
 */
export async function fetchCliSessions(
  agentId: string,
  cli: string,
  opts?: { titles?: boolean; workspaceHistory?: boolean; conversation?: string },
): Promise<CliSessionList> {
  const folder = folderRequestValue(agentId)
  const qs = new URLSearchParams({
    agent: agentIdFromBlueprint(agentId),
    cli,
  })
  if (folder) qs.set('folder', folder)
  if (opts?.workspaceHistory) qs.set('workspace_history', '1')
  if (opts?.conversation) qs.set('conversation_id', opts.conversation)
  if (opts?.titles === false) qs.set('titles', '0')
  else if (cli === 'opencode') qs.set('limit', '2000')
  return apiGet<CliSessionList>(`/v1/cli-sessions/?${qs.toString()}`)
}

/** Newest provider activity across sessions+recent as epoch ms (rail timestamps, #67). */
export function latestCliActivityMs(
  list: { sessions?: Array<{ updated_at?: string | null }>; recent?: Array<{ updated_at?: string | null }> } | null | undefined,
): number | null {
  if (!list) return null
  let best: number | null = null
  for (const row of [...(list.sessions ?? []), ...(list.recent ?? [])]) {
    const raw = row?.updated_at
    if (!raw) continue
    const ms = Date.parse(String(raw))
    if (Number.isFinite(ms) && (best == null || ms > best)) best = ms
  }
  return best
}

/**
 * REQ-104 — the one place that answers "why is this list empty?".
 *
 * A `sessions: []` payload is six different situations and only two of them are
 * "there is nothing to pick". Before this, every caller inferred the answer from
 * `can_list` + `empty_reason`, which silently merged them:
 *
 * * **never loaded / in flight** — nothing has been asked yet. Saying "No
 *   sessions found" here is a claim about a store nobody read.
 * * **request failed** — the transport's own words. Rendering the catalog's
 *   `paste-only` sentence for a 500 or a dropped socket states a capability the
 *   server never said anything about.
 * * **`paste-only` / `unsupported`** — a declared catalog fact
 *   (`cli_catalog.list_capability`), correct as its own state.
 * * **the provider list command failed** — `list_provider_sessions` returns
 *   `can_list=True` with the real reason in `warning`, and `list_cli_sessions`
 *   still fills `empty_reason` with "No sessions found". A timeout, a missing
 *   binary or a non-zero exit therefore reads as an empty store unless the
 *   caller looks at `warning` — which nothing did.
 * * **genuinely empty** — `can_list`, no warning, no rows.
 * * **rows** — and rows win over every message above: a warning beside real
 *   rows is a note, not a reason to hide a session.
 *
 * Two callers render this (`CliSessionSwitcher` in the header,
 * `useRailSessionCommands` in the rail), so it is resolved once, here, next to
 * the payload type — they cannot drift into disagreeing about the same response.
 */
export type CliSessionListStatus =
  | 'loading'
  | 'request-error'
  | 'paste-only'
  | 'unsupported'
  | 'list-failed'
  | 'empty'
  | 'rows'

export interface CliSessionListState {
  status: CliSessionListStatus
  /**
   * The sentence for the status row, '' when there are rows and nothing to
   * report. For `rows` it carries the server's `warning` so a partial list can
   * still say why it is partial.
   */
  message: string
}

/** Kept byte-identical to the pre-existing copy so nothing user-visible shifts. */
export const CLI_SESSION_LOADING_MESSAGE = 'Loading sessions…'
export const CLI_SESSION_PASTE_ONLY_MESSAGE = "This CLI can't list sessions"
export const CLI_SESSION_EMPTY_MESSAGE = 'No sessions found'
export const CLI_SESSION_UNSUPPORTED_MESSAGE = "This CLI can't list or resume sessions"

export function cliSessionListState(input: {
  loading?: boolean
  /** The transport's own words. Never replaced with a capability sentence. */
  error?: string | null
  /** `null` means "not fetched yet", which is `loading`, not "empty". */
  list?: Pick<
    CliSessionList,
    'can_list' | 'list_capability' | 'sessions' | 'warning' | 'empty_reason'
  > | null
}): CliSessionListState {
  const { loading = false, error = null, list = null } = input
  if (loading) return { status: 'loading', message: CLI_SESSION_LOADING_MESSAGE }
  const failure = (error ?? '').trim()
  if (failure) return { status: 'request-error', message: failure }
  if (!list) return { status: 'loading', message: CLI_SESSION_LOADING_MESSAGE }
  const rows = Array.isArray(list.sessions) ? list.sessions : []
  const warning = (list.warning ?? '').trim()
  if (rows.length > 0) return { status: 'rows', message: warning }
  if (!list.can_list) {
    const unsupported = list.list_capability === 'unsupported'
    return {
      status: unsupported ? 'unsupported' : 'paste-only',
      message:
        (list.empty_reason ?? '').trim() ||
        (unsupported ? CLI_SESSION_UNSUPPORTED_MESSAGE : CLI_SESSION_PASTE_ONLY_MESSAGE),
    }
  }
  if (warning) return { status: 'list-failed', message: warning }
  return {
    status: 'empty',
    message: (list.empty_reason ?? '').trim() || CLI_SESSION_EMPTY_MESSAGE,
  }
}

/**
 * The status row for the CLI picker, or `null` when there is nothing to say.
 *
 * `visibleRows` is the count AFTER the query filter: an unfiltered count would
 * make `no-match` unreachable and put "No sessions found" on screen while real
 * rows sit one keystroke away. Mirrors `composerStage2Status`, the resolver the
 * composer palette landed for the same four-way question.
 */
export function cliSessionPickerStatus(
  state: CliSessionListState,
  visibleRows: number,
  query = '',
): { status: CliSessionListStatus | 'no-match'; label: string } | null {
  if (state.status === 'loading') return { status: 'loading', label: state.message }
  if (visibleRows > 0) return state.message ? { status: state.status, label: state.message } : null
  // A request error, a failed list command and a declared capability outrank the
  // query: they are the reason the rows are absent, and "no matches" would
  // quietly replace a real failure with a sentence about the keystrokes.
  if (state.status === 'request-error' || state.status === 'list-failed') {
    return { status: state.status, label: state.message }
  }
  const q = query.trim()
  // `no-match` requires that the store HAD rows and the filter removed them.
  // A seat with no sessions at all stays `empty`: typing into a filter cannot
  // turn "this CLI has no sessions" into "your search matched nothing", and
  // claiming otherwise hides the real reason behind a keystroke.
  if (q !== '' && state.status === 'rows') {
    return { status: 'no-match', label: `No sessions match “${q}”` }
  }
  return state.message ? { status: state.status, label: state.message } : null
}

export async function selectCliSession(opts: {
  agentId: string
  cli: string
  sessionId?: string | null
  startNew?: boolean
  liveAcp?: boolean
  fromConversationId?: string
  title?: string
  snippet?: string
  folder?: string | null
  /** Skip local persistence if navigation superseded this request. */
  canCommit?: () => boolean
  quickWorkspace?: boolean
  workspaceHost?: string
}): Promise<CliSessionSelectResult> {
  const from =
    (opts.fromConversationId || '').trim() || conversationIdForAgent(opts.agentId)
  const folder = (opts.folder || '').trim() || (opts.quickWorkspace ? undefined : folderRequestValue(opts.agentId))
  const data = await apiPost<CliSessionSelectResult>('/v1/cli-sessions/select/', {
    agent: agentIdFromBlueprint(opts.agentId),
    cli: opts.cli,
    session_id: opts.startNew ? undefined : opts.sessionId,
    start_new: Boolean(opts.startNew),
    ...(opts.quickWorkspace ? { quick_workspace: true, workspace_host: opts.workspaceHost } : {}),
    ...(opts.liveAcp === undefined ? {} : { live_acp: opts.liveAcp }),
    from_conversation_id: from,
    title: opts.title || '',
    snippet: opts.snippet || '',
    ...(folder ? { folder } : {}),
  })
  // A provider-native session key and a Swarm conversation are distinct.
  // Reject a mismatched selection before persisting or navigating to it.
  if (!opts.startNew && opts.sessionId && (
    data.cli_session_id !== opts.sessionId || data.cli !== opts.cli ||
    data.agent_id !== agentIdFromBlueprint(opts.agentId) ||
    typeof data.conversation_id !== 'string' || !data.conversation_id.trim()
  )) throw new Error('The selected session could not be verified. Refresh the session list.')
  if (data.conversation_id && (!opts.canCommit || opts.canCommit())) {
    setConversationIdForAgent(opts.agentId, data.conversation_id)
  }
  return {
    ...data,
    messages: messagesFromThreadPayload(data),
  }
}

export function dispatchCliSessionSwitched(detail: {
  agentId: string
  conversationId: string
  status: string
}): void {
  try {
    window.dispatchEvent(new CustomEvent(CLI_SESSION_SWITCHED_EVENT, { detail }))
  } catch {
    /* tests / non-browser */
  }
}

/** Relative activity stamp: `2m ago` / `Yesterday` / date. */
export function formatActivityAge(updatedAt: string | number, nowMs = Date.now()): string {
  if (!updatedAt) return ''
  const ms = typeof updatedAt === 'number' ? updatedAt : Date.parse(updatedAt)
  if (!Number.isFinite(ms)) return ''
  const delta = Math.max(0, nowMs - ms)
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (delta < minute) return 'just now'
  if (delta < hour) return `${Math.floor(delta / minute)}m ago`
  if (delta < day) return `${Math.floor(delta / hour)}h ago`
  const startToday = new Date(nowMs)
  startToday.setHours(0, 0, 0, 0)
  const startStamp = new Date(ms)
  startStamp.setHours(0, 0, 0, 0)
  const days = Math.round((startToday.getTime() - startStamp.getTime()) / day)
  if (days === 1) return 'Yesterday'
  if (days < 7) return `${days}d ago`
  return startStamp.toLocaleDateString()
}

export function looksLikeSessionId(raw: string): boolean {
  return sanitizeCliSessionId(raw) != null
}

export function filterCliSessions(
  sessions: readonly CliProviderSession[],
  query: string,
): CliProviderSession[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...sessions]
  return sessions.filter((row) => {
    const title = (row.title || '').toLowerCase()
    const snippet = (row.snippet || '').toLowerCase()
    const id = (row.id || '').toLowerCase()
    return title.includes(q) || snippet.includes(q) || id.includes(q) ||
      [row.workspace?.path, row.cwd, row.folder].some(path => path?.toLowerCase().includes(q))
  })
}

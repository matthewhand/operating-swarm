/**
 * The ADB / Android control source for the computer pane.
 *
 * The pane never reaches for a device itself. It renders the *seat's own* MCP
 * grant: an Android connector is recognised in the catalog (name, command,
 * args, discovered tool names) and the pane only binds when the active seat
 * is allowed to use that connector. A frame is pulled by executing the
 * seat's granted screenshot tool through
 * `POST /v1/agents/<id>/mcp/tools/<tool>/execute/`, so the server re-checks
 * the grant on every pull — a revoked tool fails closed instead of leaking a
 * screen the seat may not be allowed to see.
 *
 * Everything below the transport is pure so the gate is testable with no
 * emulator, no device, and no socket.
 */
import { isToolPrechecked, type AgentMcpRecord, type McpToolsMap } from './agentMcp'
import { apiPost } from './api/client'

export const ADB_SOURCE_LABEL = 'ADB / Android MCP'

/** Prose name for the connector itself — the picker label is longer. */
export const ADB_CONNECTOR_NAME = 'ADB MCP'

/** Headline for the empty state. The agent's name makes the ask specific. */
export function ADB_UNASSIGNED_HEADLINE(agentName: string): string {
  return `Assign the ${ADB_CONNECTOR_NAME} to ${agentName}`
}

export const ADB_NO_SERVER_HEADLINE = 'No ADB MCP connector configured'
export const ADB_NO_FRAME_TOOL_HEADLINE = 'No screenshot tool granted'

/**
 * The opt-in open-pane poll. Deliberately slow: the default refresh is the
 * finished-turn event, and this only exists for an operator watching a
 * device change without a turn in flight. It is armed while the pane is open
 * and torn down the moment it closes.
 */
export const ADB_LIVE_POLL_MS = 5_000

/**
 * Token-bounded on purpose: `shadowdb` is not an Android connector, and a
 * substring match would bind the pane to it. The alternation covers the
 * spellings operators actually install (adb, android, uiautomator, appium,
 * scrcpy) plus the `mobile-mcp` family.
 */
const ADB_CONNECTOR_RE =
  /(^|[^a-z0-9])(adb|android|uiautomator|appium|scrcpy)([^a-z0-9]|$)|(^|[^a-z0-9])mcp[-_ ]?mobile([^a-z0-9]|$)|(^|[^a-z0-9])mobile[-_ ]?mcp([^a-z0-9]|$)/i

/** Ranked so the sharpest screenshot tool wins when a server offers several. */
const ADB_FRAME_TOOL_RANKS: readonly string[] = [
  'screencap',
  'screen_shot',
  'screenshot',
  'screen_capture',
  'capture_screen',
  'grab_screen',
  'get_screen',
  'screen_frame',
  'screen_image',
  'device_screen',
  'screen',
]

export interface AdbServerLike {
  id?: string
  name?: string
  label?: string
  enabled?: boolean
  command?: string
  args?: readonly string[]
  url?: string
  provides?: readonly string[]
  tools?: readonly ({ name?: string } | string)[]
}

/**
 * The seat's saved grant. Spelled structurally so both grant models that
 * exist today can be passed straight in: the per-server `mcp_tools` map from
 * the agent MCP record, and the flat plugin tool-id list.
 */
export interface AdbGrantInput {
  mcp_mode?: string
  mcp_servers?: readonly string[]
  mcp_tools?: Readonly<Record<string, '*' | readonly string[]>>
  tool_ids?: readonly string[]
}

export type AdbAssignmentReason = 'ok' | 'no_server' | 'unassigned' | 'no_frame_tool'

export interface AdbAssignment {
  /** The pane may bind a live viewport to this seat. */
  assigned: boolean
  /** An Android connector exists in the catalog. */
  configured: boolean
  /** Catalog server name the grant resolved to ('' when none). */
  server: string
  /** Granted screenshot tool to pull frames with ('' when none is usable). */
  tool: string
  reason: AdbAssignmentReason
}

function toolName(tool: { name?: string } | string): string {
  return typeof tool === 'string' ? tool.trim() : String(tool?.name ?? '').trim()
}

function toolNames(server: AdbServerLike): string[] {
  const fromTools = (server.tools ?? []).map(toolName).filter(Boolean)
  if (fromTools.length > 0) return fromTools
  return (server.provides ?? []).map((name) => String(name).trim()).filter(Boolean)
}

/**
 * Every identifier the catalog exposes for one server.
 *
 * The grant map is keyed by the connector's config key, while the display
 * name is a separate field — so a server whose label differs from its key
 * would never match a grant if only `name` were considered.
 */
function serverKeys(server: AdbServerLike): string[] {
  const keys: string[] = []
  for (const value of [server.id, server.name, server.label]) {
    const key = String(value ?? '').trim()
    if (key && !keys.includes(key)) keys.push(key)
  }
  return keys
}

function haystack(server: AdbServerLike): string {
  return [
    server.name,
    server.label,
    server.id,
    server.command,
    server.url,
    ...(server.args ?? []),
    ...(server.provides ?? []),
    ...(server.tools ?? []).map(toolName),
  ]
    .filter(Boolean)
    .join(' ')
}

/** Does this catalog entry look like an Android/ADB connector? */
export function looksLikeAdbServer(server: AdbServerLike): boolean {
  if (!server || server.enabled === false) return false
  return ADB_CONNECTOR_RE.test(haystack(server))
}

function asMcpRecord(grants: AdbGrantInput): AgentMcpRecord {
  const tools: McpToolsMap = {}
  for (const [server, entry] of Object.entries(grants.mcp_tools ?? {})) {
    const name = String(server).trim()
    if (!name) continue
    tools[name] = entry === '*' ? '*' : (entry ?? []).map((tool) => String(tool)).filter(Boolean)
  }
  return {
    mcp_mode: typeof grants.mcp_mode === 'string' ? grants.mcp_mode : 'off',
    mcp_servers: (grants.mcp_servers ?? []).map((server) => String(server).trim()).filter(Boolean),
    mcp_tools: tools,
  }
}

/**
 * Does the seat's grant cover this server at all? Delegates the actual
 * decision to `isToolPrechecked` so this gate and the Agent Editor checkbox
 * tree can never disagree about what "assigned" means.
 */
function grantCoversServer(grants: AdbGrantInput, server: string, tools: readonly string[]): boolean {
  const record = asMcpRecord(grants)
  if (Object.keys(record.mcp_tools).length === 0) {
    // No per-tool policy saved: the server-level selection decides.
    return isToolPrechecked(record, server, tools[0] ?? '')
  }
  if (record.mcp_tools[server] === undefined) return false
  if (record.mcp_tools[server] === '*') return true
  return tools.some((tool) => isToolPrechecked(record, server, tool))
}

/** The flat plugin tool-id grant, when it names a tool this server offers. */
function pluginGrantCovers(grants: AdbGrantInput, tools: readonly string[]): boolean {
  const ids = new Set((grants.tool_ids ?? []).map((id) => String(id).trim()).filter(Boolean))
  if (ids.size === 0) return false
  return tools.some((tool) => ids.has(tool))
}

function frameToolRank(name: string): number {
  return ADB_FRAME_TOOL_RANKS.findIndex((needle) => name.includes(needle))
}

function pickFrameTool(names: readonly string[]): string {
  return names
    .map((name) => ({ name, rank: frameToolRank(name) }))
    .filter((row) => row.rank !== -1)
    .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))[0]?.name ?? ''
}

/**
 * Resolve the Android connector for one seat: which server the grant points
 * at, and which granted tool pulls a frame.
 *
 * `assigned` answers the gate question — may this seat use the Android
 * connector at all — and stays true when the connector offers no screenshot
 * tool. In that case `tool` is empty and `reason` is `no_frame_tool`, so the
 * pane says "no screenshot tool granted" instead of rendering something that
 * looks like a live screen.
 */
export function adbAssignment(grants: AdbGrantInput, servers: readonly AdbServerLike[]): AdbAssignment {
  const candidates = (servers ?? []).filter(looksLikeAdbServer)
  if (candidates.length === 0) {
    return { assigned: false, configured: false, server: '', tool: '', reason: 'no_server' }
  }
  let granted: AdbAssignment | null = null
  for (const server of candidates) {
    const keys = serverKeys(server)
    if (keys.length === 0) continue
    const discovered = toolNames(server)
    const grantedKey =
      keys.find((key) => grantCoversServer(grants, key, discovered)) ??
      (pluginGrantCovers(grants, discovered) ? keys[0] : undefined)
    if (!grantedKey) continue
    const saved = grants.mcp_tools?.[grantedKey]
    const usable =
      saved === undefined || saved === '*' || Object.keys(grants.mcp_tools ?? {}).length === 0
        ? discovered
        : saved
    const tool = pickFrameTool(usable.filter((candidate) => discovered.includes(candidate)))
    if (tool) return { assigned: true, configured: true, server: grantedKey, tool, reason: 'ok' }
    if (!granted) granted = { assigned: true, configured: true, server: grantedKey, tool: '', reason: 'no_frame_tool' }
  }
  return granted ?? { assigned: false, configured: true, server: '', tool: '', reason: 'unassigned' }
}

/** The gate itself: may this seat's pane bind the Android source? */
export function isAdbMcpAssigned(grants: AdbGrantInput, servers: readonly AdbServerLike[]): boolean {
  return adbAssignment(grants, servers).assigned
}

const DATA_URL_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/i

function imageFromContentBlock(block: unknown): string | null {
  if (!block || typeof block !== 'object') return null
  const row = block as Record<string, unknown>
  if (String(row.type ?? '') === 'text') {
    const text = typeof row.text === 'string' ? row.text : ''
    return DATA_URL_RE.exec(text)?.[0] ?? null
  }
  const data = typeof row.data === 'string' ? row.data.trim() : ''
  if (!data) return null
  const mime = typeof row.mimeType === 'string' && row.mimeType.trim() ? row.mimeType.trim() : 'image/png'
  return DATA_URL_RE.test(data) ? data : `data:${mime};base64,${data}`
}

/**
 * Pull a data URL out of an MCP tool result. Anything without an image
 * resolves to `null` so the caller shows an honest reason instead of a
 * broken image or a fabricated feed.
 */
export function adbFrameFromToolResult(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const result = (payload as Record<string, unknown>).result
  if (!result || typeof result !== 'object') return null
  const row = result as Record<string, unknown>
  const content = Array.isArray(row.content) ? row.content : null
  if (content) {
    for (const block of content) {
      const url = imageFromContentBlock(block)
      if (url) return url
    }
    return null
  }
  return imageFromContentBlock(row)
}

export interface AdbFrame {
  agentId: string
  server: string
  tool: string
  imageUrl: string
}

/**
 * Execute the seat's granted screenshot tool once. The server enforces the
 * grant on this call, so an unassigned seat cannot pull a frame even if the
 * client gate were bypassed.
 */
export async function pullAdbFrame(agentId: string, tool: string): Promise<AdbFrame> {
  const seat = String(agentId ?? '').trim()
  if (!seat || !tool) throw new Error('adb frame pull needs an agent and a tool')
  const payload = await apiPost<unknown>(
    `/v1/agents/${encodeURIComponent(seat)}/mcp/tools/${encodeURIComponent(tool)}/execute/`,
    { arguments: {} },
  )
  const imageUrl = adbFrameFromToolResult(payload)
  if (!imageUrl) throw new Error('the ADB screenshot tool returned no image')
  const row = (payload ?? {}) as Record<string, unknown>
  return {
    agentId: seat,
    server: typeof row.server === 'string' ? row.server : '',
    tool: typeof row.tool === 'string' ? row.tool : tool,
    imageUrl,
  }
}

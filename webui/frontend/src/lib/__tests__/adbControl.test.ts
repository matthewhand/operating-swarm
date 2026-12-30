/**
 * The ADB control source: which MCP connector counts as "the Android one",
 * whether the active seat is actually allowed to use it, and what a pulled
 * frame looks like.
 *
 * All of it is pure, so the gate can be pinned without an emulator, a
 * device, or a socket. The only impure part is the transport, which the
 * component tests drive through a stubbed fetch.
 */
import { describe, expect, it } from 'vitest'
import {
  ADB_UNASSIGNED_HEADLINE,
  adbAssignment,
  adbFrameFromToolResult,
  isAdbMcpAssigned,
  looksLikeAdbServer,
} from '../adbControl'

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function adbServer(overrides: Record<string, unknown> = {}) {
  return {
    name: 'android-adb',
    id: 'android-adb',
    enabled: true,
    command: 'npx',
    args: ['-y', 'mcp-adb'],
    provides: ['screencap', 'adb_tap'],
    tools: [{ name: 'screencap', description: 'Capture the device screen.' }],
    ...overrides,
  }
}

function gitServer() {
  return {
    name: 'git',
    id: 'git',
    enabled: true,
    command: 'uvx',
    args: ['mcp-server-git'],
    provides: ['git_status'],
    tools: [{ name: 'git_status', description: '' }],
  }
}

describe('looksLikeAdbServer', () => {
  it('recognises the common Android / ADB connector spellings', () => {
    expect(looksLikeAdbServer(adbServer())).toBe(true)
    expect(looksLikeAdbServer({ name: 'android-mcp' })).toBe(true)
    expect(looksLikeAdbServer({ name: 'mcp_adb', args: [] })).toBe(true)
    expect(looksLikeAdbServer({ name: 'phone', args: ['-y', '@mobile-mcp/server'] })).toBe(true)
    expect(looksLikeAdbServer({ name: 'driver', args: ['-y', 'appium-mcp'] })).toBe(true)
    // A discovered tool name is enough — the server may be named after nothing.
    expect(looksLikeAdbServer({ name: 'driver', tools: [{ name: 'screencap' }, { name: 'adb_shell' }] })).toBe(true)
  })

  it('leaves unrelated connectors alone', () => {
    expect(looksLikeAdbServer(gitServer())).toBe(false)
    expect(looksLikeAdbServer({ name: 'Playwright', args: ['-y', '@playwright/mcp@latest'] })).toBe(false)
    // `shadowdb` is not ADB: the match is token-bounded, not a substring.
    expect(looksLikeAdbServer({ name: 'shadowdb' })).toBe(false)
  })

  it('ignores a disabled ADB server — it cannot be bound to', () => {
    expect(looksLikeAdbServer(adbServer({ enabled: false }))).toBe(false)
  })
})

describe('isAdbMcpAssigned', () => {
  const servers = [gitServer(), adbServer()]

  it('is true when the seat grant covers the ADB server', () => {
    expect(
      isAdbMcpAssigned({ mcp_mode: 'all', mcp_servers: [], mcp_tools: { 'android-adb': ['screencap'] } }, servers),
    ).toBe(true)
  })

  it('matches a grant keyed by the connector id even when the label differs', () => {
    // The grant map is keyed by the connector's config key; the display
    // label is a separate field. Matching on the label alone would leave a
    // renamed connector permanently unbound.
    const servers = [adbServer({ label: 'Android (ADB)' })]
    expect(
      adbAssignment({ mcp_tools: { 'android-adb': ['screencap'] } }, servers).server,
    ).toBe('android-adb')
  })

  it('is true for a wildcard grant on the ADB server', () => {
    expect(
      isAdbMcpAssigned({ mcp_mode: 'all', mcp_servers: [], mcp_tools: { 'android-adb': '*' } }, servers),
    ).toBe(true)
  })

  it('is true for a server-level selection with no per-tool policy', () => {
    expect(isAdbMcpAssigned({ mcp_mode: 'all', mcp_servers: ['android-adb'], mcp_tools: {} }, servers)).toBe(true)
    // No server list at all means every enabled server is in play.
    expect(isAdbMcpAssigned({ mcp_mode: 'all', mcp_servers: [], mcp_tools: {} }, servers)).toBe(true)
  })

  it('is false when the grant is off, empty, or only covers other connectors', () => {
    expect(isAdbMcpAssigned({ mcp_mode: 'off', mcp_servers: [], mcp_tools: {} }, servers)).toBe(false)
    expect(isAdbMcpAssigned({ mcp_mode: 'all', mcp_servers: [], mcp_tools: { 'android-adb': [] } }, servers)).toBe(
      false,
    )
    expect(isAdbMcpAssigned({ mcp_mode: 'all', mcp_servers: [], mcp_tools: { git: ['git_status'] } }, servers)).toBe(
      false,
    )
    expect(isAdbMcpAssigned({ mcp_mode: 'all', mcp_servers: ['git'], mcp_tools: {} }, servers)).toBe(false)
  })

  it('is false when no ADB connector is configured at all', () => {
    expect(isAdbMcpAssigned({ mcp_mode: 'all', mcp_servers: [], mcp_tools: { git: '*' } }, [gitServer()])).toBe(
      false,
    )
    expect(isAdbMcpAssigned({ mcp_mode: 'all', mcp_servers: [], mcp_tools: {} }, [])).toBe(false)
  })

  it('never binds a grant to a different seat — the seat id is not an input', () => {
    // The predicate is a pure function of (this seat's grant, the catalog);
    // cross-agent bleed is impossible by construction because nothing about
    // other seats is readable here. This pins that shape on purpose.
    const grant = { mcp_mode: 'all', mcp_servers: [], mcp_tools: { 'android-adb': ['screencap'] } }
    expect(adbAssignment(grant, servers)).toMatchObject({ assigned: true, server: 'android-adb', tool: 'screencap' })
  })
})

describe('adbAssignment', () => {
  it('picks the screencap tool the grant actually allows', () => {
    const servers = [
      adbServer({
        tools: [
          { name: 'list_devices', description: '' },
          { name: 'screencap', description: 'Capture the device screen.' },
        ],
      }),
    ]
    expect(adbAssignment({ mcp_tools: { 'android-adb': ['screencap'] } }, servers)).toMatchObject({
      assigned: true,
      tool: 'screencap',
    })
    // A grant that omits the screencap tool must not pull a frame with it.
    expect(
      adbAssignment({ mcp_tools: { 'android-adb': ['list_devices'] } }, servers).tool,
    ).toBe('')
  })

  it('reports an unassigned seat with copy that says what to do', () => {
    const assignment = adbAssignment({ mcp_mode: 'off', mcp_tools: {} }, [adbServer()])
    expect(assignment.assigned).toBe(false)
    expect(assignment.configured).toBe(true)
    expect(assignment.reason).toBe('unassigned')
    expect(ADB_UNASSIGNED_HEADLINE('Codey')).toBe('Assign the ADB MCP to Codey')
  })

  it('distinguishes "no ADB connector configured" from "not granted"', () => {
    expect(adbAssignment({ mcp_mode: 'all', mcp_tools: { git: '*' } }, [gitServer()])).toMatchObject({
      assigned: false,
      configured: false,
      reason: 'no_server',
    })
  })

  it('reports a granted server with no screenshot tool instead of faking a feed', () => {
    const assignment = adbAssignment(
      { mcp_tools: { 'android-adb': ['list_devices'] } },
      [adbServer({ tools: [{ name: 'list_devices', description: '' }] })],
    )
    expect(assignment.assigned).toBe(true)
    expect(assignment.reason).toBe('no_frame_tool')
  })
})

describe('adbFrameFromToolResult', () => {
  it('turns an MCP image content block into a data URL', () => {
    const url = adbFrameFromToolResult({
      tool: 'screencap',
      server: 'android-adb',
      result: { content: [{ type: 'image', mimeType: 'image/png', data: PNG_B64 }] },
    })
    expect(url).toBe(`data:image/png;base64,${PNG_B64}`)
  })

  it('accepts a data URL carried in a text block', () => {
    const url = adbFrameFromToolResult({
      result: { content: [{ type: 'text', text: `data:image/jpeg;base64,${PNG_B64}` }] },
    })
    expect(url).toBe(`data:image/jpeg;base64,${PNG_B64}`)
  })

  it('returns null for a result with no image, so the pane can say so', () => {
    expect(adbFrameFromToolResult({ result: { content: [{ type: 'text', text: 'no devices attached' }] } })).toBeNull()
    expect(adbFrameFromToolResult({ result: {} })).toBeNull()
    expect(adbFrameFromToolResult(null)).toBeNull()
  })
})

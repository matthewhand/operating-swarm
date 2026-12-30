/**
 * #1900 — the floating badge's folder display, as RENDERED.
 *
 * `lib/agentWorkspace` owns the string. This file owns the claim that the
 * string reaches the screen, that its accessible name stays unambiguous, and —
 * the part that must not be got wrong — that a remote URL carrying a token
 * never becomes painted text or an accessible name. The badge is a thing people
 * screenshot, so a credential that lands here lands in a bug report.
 */
import { render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ChatHeader } from '../ChatHeader'

vi.mock('lucide-react', async () => {
  const actual = await vi.importActual<typeof import('lucide-react')>('lucide-react')
  const Stub = (props: Record<string, unknown>) => <svg data-stub {...props} />
  return {
    ...actual,
    Folder: (p: Record<string, unknown>) => (
      <Stub data-testid="folder-glyph" className="h-4 w-4" {...p} />
    ),
    Pencil: (p: Record<string, unknown>) => (
      <Stub data-testid="pencil-glyph" className="h-4 w-4" {...p} />
    ),
    PanelLeft: Stub,
    Settings: Stub,
  }
})

const css = readFileSync(resolve(__dirname, '../../../index.css'), 'utf8')

const TOKEN = 'ghp_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH'
const PATH = '/home/demo-user/open-swarm-private'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function ruleDeclarations(selector: string): Record<string, string> {
  const pattern = new RegExp(`^[ \\t]*${escapeRegExp(selector)}[ \\t]*\\{`, 'gm')
  const matches = [...css.matchAll(pattern)]
  expect(matches.length, `index.css declares "${selector} {…}"`).toBeGreaterThan(0)
  const last = matches[matches.length - 1]
  const start = (last?.index ?? 0) + (last?.[0].length ?? 0)
  const body = css.slice(start, css.indexOf('}', start)).replace(/\/\*[\s\S]*?\*\//g, '')
  const out: Record<string, string> = {}
  for (const part of body.split(';')) {
    const colon = part.indexOf(':')
    if (colon < 0) continue
    const prop = part.slice(0, colon).trim()
    if (prop) out[prop] = part.slice(colon + 1).trim()
  }
  return out
}

function baseProps(over: Record<string, unknown> = {}) {
  return {
    AgentAvatar: (p: Record<string, unknown>) => <div data-testid="avatar" {...p} />,
    GroupAvatar: () => null,
    AuxActivityIndicator: () => null,
    ComputerControlStub: () => null,
    ThemeToggle: () => null,
    Settings: (p: Record<string, unknown>) => <svg {...p} />,
    Pencil: (p: Record<string, unknown>) => (
      <svg data-testid="pencil-glyph" className="h-4 w-4" {...p} />
    ),
    Folder: (p: Record<string, unknown>) => (
      <svg data-testid="folder-glyph" className="h-4 w-4" {...p} />
    ),
    PanelLeft: (p: Record<string, unknown>) => <svg {...p} />,
    OPEN_SETTINGS_EVENT: 'os:open-settings',
    roleCssClass: () => '',
    activeChatAgentId: 'codey',
    headerFaceAgentId: 'codey',
    selectedBlueprint: 'codey',
    selectedAgentName: 'Codey',
    selectedAgent: { id: 'codey', name: 'Codey', kind: 'cli' },
    agentKind: 'cli',
    isCliAgent: true,
    showHeaderRole: false,
    allPaletteAgents: [{ id: 'codey', label: 'Codey', kind: 'cli' }],
    navbarCapabilities: {
      agents: { enabled: true, reason: '' },
      sessions: { enabled: false, reason: 'test' },
    },
    hideUnsupportedSessionPicker: true,
    auxTasks: [],
    requestAuxCancel: () => undefined,
    wsRef: { current: null },
    setSearchParams: () => undefined,
    setGenerationsOpen: () => undefined,
    openAgentEditor: () => undefined,
    navigateToPaletteAgent: () => undefined,
    workspaceFolderEditable: true,
    workspaceSubtitle: '',
    workspaceSubtitleDisplay: '',
    ...over,
  }
}

function renderBadge(over: Record<string, unknown>) {
  render(<ChatHeader {...(baseProps(over) as React.ComponentProps<typeof ChatHeader>)} />)
  return screen.getByTestId('selected-agent-header')
}



describe('#1900 truncation cannot fight the badge at the narrowest width', () => {
  it('keeps the folder row shrinkable and clipped, not a hard push', () => {
    const rule = ruleDeclarations('.os-navbar-identity-subtitle')
    // A long identity must not be able to widen the pill: the row clips, and
    // the column above it can shrink to zero.
    expect(rule['white-space']).toBe('nowrap')
    expect(rule['overflow']).toBe('hidden')
    expect(rule['max-width']).toBe('100%')
    const column = ruleDeclarations('.os-navbar-identity-text')
    expect(column['min-width']).toBe('0')
    expect(column['max-width']).toBe('100%')
  })

  it('theme tokens, never a raw hex, in the badge folder row', () => {
    const rule = ruleDeclarations('.os-navbar-identity-subtitle')
    const declarations = Object.values(rule).join(' ')
    expect(declarations).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(declarations).toContain('var(--')
  })
})

it('keeps even token-bearing workspace labels out of the identity pill', () => {
  const credentials = 'https://' + TOKEN + '@github.com/org/repo'
  renderBadge({ workspaceSubtitle: PATH, workspaceSubtitleDisplay: credentials, workspaceSubtitleAccessible: credentials })
  const pill = screen.getByTestId('selected-agent-header')
  expect(pill).not.toHaveTextContent(TOKEN)
  expect(pill).not.toHaveTextContent(PATH)
  expect(pill).not.toHaveAccessibleName(new RegExp(TOKEN))
  expect(screen.queryByTestId('os-navbar-workspace-subtitle')).toBeNull()
})

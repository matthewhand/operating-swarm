/**
 * A seat face is a self-sizing box, not 100%-of-nothing.
 *
 * A remote themed face once declared `width/height: 100%` while nothing sized
 * the AgentAvatar root, so the inner glyph SVG fell back to its intrinsic ~150px
 * default — the "comically large" AnythingLLM face. Seats are blob/theme now,
 * so the invariant rides the theme faces instead: every tier declares its own
 * box with `flex: 0 0 auto` so a stretchy flex parent cannot inflate it, and a
 * pinned remote seat keeps pin-size parity.
 */
/* eslint-disable testing-library/no-container, testing-library/no-node-access --
   The pins here are "this declared box exists and this face carries it", which
   is a CSS/sizing question, not a queryable-accessibility question. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import fs from 'node:fs'
import path from 'node:path'
import AgentAvatar from '../AgentAvatar'
import { RailSections } from '../sidebar/RailSections'

function readCss(): string {
  return fs.readFileSync(path.resolve(__dirname, '../../index.css'), 'utf8')
}

function blockFor(css: string, selector: string): string {
  // Anchored to a line start so a `.os-blob-avatar` nested inside a shape or
  // motion rule cannot answer for the base rule.
  const start = css.indexOf(`\n${selector}`)
  if (start < 0) throw new Error(`${selector} is missing from index.css`)
  const open = css.indexOf('{', start)
  const close = css.indexOf('}', open)
  return css.slice(open + 1, close)
}

describe('seat face sizing contract (css)', () => {
  it('the seat face declares its own box: flex 0 0 auto + per-size metrics', () => {
    const css = readCss()
    const base = blockFor(css, '.os-blob-avatar {')
    // Without flex-basis protection a stretchy flex parent inflates the face.
    expect(base).toContain('flex: 0 0 auto')
    const sizes: Array<[string, string]> = [
      ['xs', '1.5rem'],
      ['sm', '2.15rem'],
      ['md', '2.35rem'],
      ['lg', '2.75rem'],
      ['xl', '3.5rem'],
    ]
    for (const [size, rem] of sizes) {
      const block = blockFor(css, `.os-blob-avatar--${size} {`)
      expect(block).toContain(`width: ${rem}`)
      expect(block).toContain(`height: ${rem}`)
    }
  })

  it('a pinned seat face gets pin-size parity', () => {
    const block = blockFor(readCss(), '.os-fav-tile .os-blob-avatar {')
    expect(block).toContain('width: 3rem')
    expect(block).toContain('height: 3rem')
  })
})

describe('seat face sizing contract (dom)', () => {
  beforeEach(() => {
    localStorage.setItem('os.animatedAvatars', 'off')
  })

  it('renders the size modifier class so the declared box applies', () => {
    const { container } = render(<AgentAvatar agentId="agenty-1" alt="Agenty" size="sm" />)
    const face = container.querySelector('.os-blob-avatar')
    expect(face).not.toBeNull()
    expect(face).toHaveClass('os-blob-avatar--sm')
  })

  it('header size (lg) gets the same self-sizing treatment', () => {
    const { container } = render(<AgentAvatar agentId="agenty-1" alt="Agenty" size="lg" />)
    expect(container.querySelector('.os-blob-avatar')).toHaveClass('os-blob-avatar--lg')
  })
})

describe('a pinned remote seat renders a seat face, not the generic team mark', () => {
  beforeEach(() => {
    localStorage.setItem('os.animatedAvatars', 'off')
  })

  const remotes = [
    { id: 'agenty-1', title: 'Agenty', kind: 'anythingllm' },
  ]

  function pinProps(): Record<string, unknown> {
    return {
      AgentAvatar,
      Link: ({ children, ...rest }: { children?: React.ReactNode; [key: string]: unknown }) => (
        <a {...rest}>{children}</a>
      ),
      RailSectionHeader: ({ name }: { name: string }) => (
        <div data-testid="section-header">{name}</div>
      ),
      RailSectionEmpty: () => null,
      agents: [],
      teams: [],
      remotes,
      visiblePins: [{ id: 'remote:agenty-1', name: 'Agenty' }],
      sectionBlocks: [],
      orderedRows: [],
      hiddenCount: 0,
      loadingList: false,
      loadFailed: false,
      visibleCount: 0,
      draggingId: null,
      dropActive: false,
      listDropActive: false,
      sectionDropId: null,
      editingSectionId: null,
      editingSectionName: '',
      activeRail: null,
      unreadIds: [],
      approvalWaitIds: new Set<string>(),
      cliRunningIds: new Set<string>(),
      resolvedHiddenIds: [],
      isAvatarOnly: () => false,
      isPinnedId: () => true,
      isUnassignedSection: () => false,
      isHerdrAgent: () => false,
      agentLabel: (agent: { name?: string }) => agent?.name || 'agent',
      agentRole: () => 'default',
      roleBadgeLabel: () => '',
      roleCssClass: () => '',
      markStackWorking: (faces: unknown[]) => ({ faces, anyWorking: false }),
      stackFacesForTeam: () => [],
      teamSidepaneStack: (faces: unknown[]) => ({ faces }),
      teamChatFaceStack: () => ({ face: null }),
      defaultSessionForTeam: () => null,
      peekApprovalWait: () => false,
      peekCliRunning: () => false,
      resolveMenuKind: () => 'remote',
      rowMenuHandlers: () => ({}),
      beginRowDrag: vi.fn(),
      finishDrag: vi.fn(),
      allowRowDrop: vi.fn(),
      dropPinReorder: vi.fn(),
      dropPin: vi.fn(),
      setDropActive: vi.fn(),
      navigate: vi.fn(),
      agentChatHref: (id: string) => `/chat?agent=${id}`,
      openDefinition: vi.fn(),
      pickOrClose: vi.fn(),
      navScrollRef: { current: null },
      updateCanScroll: vi.fn(),
      openPaneMenuAt: vi.fn(),
      openSectionMenuAt: vi.fn(),
      setSectionState: vi.fn(),
      setEditingSectionName: vi.fn(),
      setEditingSectionId: vi.fn(),
      cancelSectionRename: vi.fn(),
      commitSectionRename: vi.fn(),
      toggleSectionCollapsed: vi.fn(),
      toggleSectionInternalOnly: vi.fn(),
      setSubagentsCollapsed: vi.fn(),
      setListDropActive: vi.fn(),
      allowSectionDrop: vi.fn(),
      allowListUnfavourite: vi.fn(),
      dropUnfavourite: vi.fn(),
      remoteHideId: (id: string) => `remote:${id}`,
    }
  }

  it('renders the seat theme face at pin size', () => {
    render(<RailSections {...(pinProps() as any)} />)
    const grid = screen.getByTestId('agent-fav-grid')
    expect(grid.querySelector('.os-agent-team-icon')).toBeNull()
    expect(grid.querySelector('.os-blob-avatar')).toHaveClass('os-blob-avatar--lg')
  })
})

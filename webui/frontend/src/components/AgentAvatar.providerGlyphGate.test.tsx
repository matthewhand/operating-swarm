/**
 * Agent seats are blob-theme. A provider or brand mark belongs to the composer
 * provider control and nowhere else, so a seat named after a remote or a
 * provider ("AnythingLLM", "Open WebUI", "Hermes") must never pick up platform
 * art just because its name resembles one.
 *
 * The gate has three edges, and all three are pinned here:
 *   - the seat face resolves the avatar theme, never a brand glyph;
 *   - a retired `remoteKind` prop cannot bring one back through a stale caller;
 *   - a custom upload the user set still wins over the theme.
 * The provider registries themselves stay intact for provider UI, so the last
 * describe pins that this gate did not gut the composer marks.
 */
/* eslint-disable testing-library/no-container, testing-library/no-node-access --
   Every assertion below is an *absence* pin ("this selector appears nowhere in
   the seat face"), which has no Testing Library query. The container is the
   honest instrument for that. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import AgentAvatar from './AgentAvatar'
import { createRowRenderers } from './sidebar/rowsRender'
import { GenericProviderIcon, providerIconFor } from './icons/ProviderIcons'
import { getProviderIcon } from '../lib/providerIcons'
import { VENDOR_CATALOG_FIXTURE } from '../lib/__tests__/fixtures/vendorCatalog'

/** Seat names that collide with remote / provider vocabulary. */
const REMOTE_NAMED_SEATS = [
  { name: 'AnythingLLM', kind: 'anythingllm' },
  { name: 'Open WebUI', kind: 'openwebui' },
  { name: 'Hermes', kind: 'hermes' },
]

/** Every shape a brand face can take on a seat, so none of them is a hole. */
const BRAND_FACE_SELECTORS = [
  '.os-remote-face',
  '.os-remote-face__glyph',
  '.os-remote-monogram',
  "[data-avatar-theme='remote']",
  '[data-agent-avatar="remote-themed"]',
  '[data-remote-kind]',
  '[data-remote-face]',
  '[data-provider-icon]',
]

/** Which brand faces, if any, this tree wears. Empty is the whole assertion. */
function brandFacesWorn(root: HTMLElement): string[] {
  return BRAND_FACE_SELECTORS.filter((selector) => root.querySelector(selector) !== null)
}

describe('agent seats never render provider or brand art', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('os.animatedAvatars', 'off')
  })

  for (const seat of REMOTE_NAMED_SEATS) {
    it(`${seat.name} renders the blob theme, not the ${seat.kind} platform face`, () => {
      const { container } = render(
        <AgentAvatar agentId={seat.kind} alt={seat.name} size="sm" />,
      )
      const face = container.querySelector('[data-agent-avatar]')
      expect(face).toHaveAttribute('data-agent-avatar', 'default')
      expect(face).toHaveAttribute('data-avatar-theme', 'blobs')
      expect(container.querySelector('.os-blob-avatar')).not.toBeNull()
      expect(brandFacesWorn(container)).toEqual([])
    })

    it(`${seat.name} cannot re-acquire a brand face through a stale remoteKind prop`, () => {
      // The cast is the point: a caller that has not been cleaned up yet hands
      // this component a remote kind, and the seat must ignore it.
      const staleCallerProps = { remoteKind: seat.kind } as unknown as Record<string, unknown>
      const { container } = render(
        <AgentAvatar agentId={seat.kind} alt={seat.name} size="sm" {...staleCallerProps} />,
      )
      expect(container.querySelector('.os-blob-avatar')).not.toBeNull()
      expect(brandFacesWorn(container)).toEqual([])
    })
  }

  it('a custom avatar the user set still wins over the blob theme', () => {
    const { container } = render(
      <AgentAvatar
        agentId="anythingllm"
        alt="AnythingLLM"
        size="sm"
        src="data:image/png;base64,iVBORw0KGgo="
      />,
    )
    expect(container.querySelector('img')).not.toBeNull()
    expect(container.querySelector('[data-agent-avatar="custom"]')).not.toBeNull()
    expect(brandFacesWorn(container)).toEqual([])
  })
})

describe('the rail row for a remote seat renders a blob seat, not platform art', () => {
  function rowDeps(overrides: Record<string, unknown> = {}) {
    return {
      AgentAvatar,
      Link: ({ to, children, ...rest }: { to: string; children?: React.ReactNode }) => (
        <a href={to} {...rest}>{children}</a>
      ),
      RailRowSlot: () => <span />,
      StackedAvatars: () => null,
      agentLabel: (agent: { name?: string }) => agent?.name || 'agent',
      agentRole: () => 'default',
      roleBadgeLabel: () => '',
      roleCssClass: () => '',
      isHerdrAgent: () => false,
      isCliRailAgent: () => false,
      isAvatarOnly: () => false,
      rowMenuHandlers: () => ({}),
      formatRailTimestamp: () => '',
      getRowLastMessage: () => ({ snippet: '', timestamp: null }),
      shouldOpenSessionPicker: () => false,
      activeTaskSessionCount: () => 0,
      loadLocalNewChatPerTask: () => false,
      sessionsByAgent: {},
      sessionsForRemote: () => [],
      sessionsForTeam: () => [],
      cliActivityByAgent: {},
      cliRunningIds: new Set<string>(),
      unreadIds: [],
      approvalWaitIds: new Set<string>(),
      peekApprovalWait: () => false,
      peekCliRunning: () => false,
      peekRailDrag: () => null,
      parseAgentDragPayload: () => null,
      isPinnedId: () => false,
      isRemoteOffline: () => false,
      isRemoteKindOffline: () => false,
      markStackWorking: (faces: unknown[]) => ({ faces, anyWorking: false }),
      stackFacesForRemote: () => [],
      stackFacesForTeam: () => [],
      teamChatFaceStack: () => ({ face: null }),
      teamSidepaneStack: () => ({ faces: [] }),
      defaultSessionForRemote: () => null,
      defaultSessionForTeam: () => null,
      remoteHideId: (id: string) => `remote:${id}`,
      navigate: vi.fn(),
      onClose: vi.fn(),
      activeRail: null,
      activeHerdrRow: null,
      draggingId: null,
      dropTargetId: null,
      settingsTick: 0,
      isMac: false,
      allowRowDrop: vi.fn(),
      beginRowDrag: vi.fn(),
      finishDrag: vi.fn(),
      dropOnSelf: vi.fn(),
      dropReorder: vi.fn(),
      openDefinition: vi.fn(),
      openGroupPicker: vi.fn(),
      pickOrClose: vi.fn(),
      sidebarHref: () => '#',
      catalog: {},
      rosterById: {},
      declaredRosterForTeam: () => null,
      railTeamStackLayout: () => ({}),
      activeTaskSessions: {},
      activeCliRail: false,
      agentTurns: null,
      ...overrides,
    }
  }

  for (const seat of REMOTE_NAMED_SEATS) {
    it(`the ${seat.kind} row with no member faces renders the blob seat`, () => {
      const { renderRemoteRow } = createRowRenderers(rowDeps())
      const { container } = render(
        renderRemoteRow(
          { id: seat.kind, title: seat.name, kind: seat.kind, agents: [] } as never,
          false,
        ),
      )
      // Not the generic team mark either: the seat still has its own face.
      expect(container.querySelector('.os-agent-team-icon')).toBeNull()
      expect(container.querySelector('.os-blob-avatar')).not.toBeNull()
      expect(brandFacesWorn(container)).toEqual([])
    })
  }

  it('a working remote seat still signals the turn on its blob face', () => {
    // Losing the brand face must not cost the live-turn signal the old
    // platform glyph carried.
    const { renderRemoteRow } = createRowRenderers(
      rowDeps({
        agentTurns: {
          'remote:anythingllm': {
            turnId: 'turn-1',
            agentId: 'remote:anythingllm',
            state: 'running',
            activeTool: null,
          },
        },
      }),
    )
    const { container } = render(
      renderRemoteRow(
        { id: 'anythingllm', title: 'AnythingLLM', kind: 'anythingllm', agents: [] } as never,
        false,
      ),
    )
    expect(container.querySelector('.os-blob-avatar')).not.toBeNull()
    expect(container.querySelector('[data-eye-state="active"]')).not.toBeNull()
    expect(brandFacesWorn(container)).toEqual([])
  })
})

describe('provider marks stay available to provider UI', () => {
  it('the composer provider resolver still returns brand marks', () => {
    const BrandMark = providerIconFor('anthropic', VENDOR_CATALOG_FIXTURE)
    const { container } = render(<BrandMark />)
    expect(container.querySelector('svg')).not.toBeNull()
    expect(providerIconFor('unheard-of', VENDOR_CATALOG_FIXTURE)).toBe(
      GenericProviderIcon,
    )
  })

  it('the routing picker provider glyph still stamps its resolved key', () => {
    const { container } = render(
      <>{getProviderIcon({ seatKind: 'remote', providerId: 'herdr' })}</>,
    )
    expect(container.querySelector('[data-provider-icon="herdr"]')).not.toBeNull()
  })
})

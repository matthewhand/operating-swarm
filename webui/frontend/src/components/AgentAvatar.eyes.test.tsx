/**
 * Animated eyes on the two seat surfaces that were showing bouncing dots only,
 * plus the properties that make that safe: the style is fixed per agent, and
 * an explicit `system` preference lets `prefers-reduced-motion` take the
 * movement away without taking the face. The unset preference animates.
 *
 * What is asserted here is what the DOM does, not what the stylesheet says.
 * jsdom computes no layout and runs no keyframes, so a CSS-only assertion would
 * pass whether or not a browser animated anything. The seam used instead is the
 * one the component builds its contract around: the class that carries
 * `animation:` is present when motion is allowed and ABSENT when it is not. If
 * that class is emitted while the operator has saved `system` and the OS asks
 * for reduced motion, these fail. The unset preference is always, so the same
 * class stays when nothing has been saved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type React from 'react'
import fs from 'node:fs'
import path from 'node:path'
import AgentAvatar from './AgentAvatar'
import { createRowRenderers } from './sidebar/rowsRender'
import { ChatHeader } from '../features/chat/ChatHeader'
import {
  AVATAR_THEME_STORAGE_KEY,
  AVATAR_THEMES_ENABLED_KEY,
  isEyeAnimationStyle,
  saveAvatarTheme,
  type EyeAnimationStyle,
} from '../lib/avatarTheme'
import {
  AVATAR_MOTION_STORAGE_KEY,
  saveAvatarMotionPreference,
} from '../lib/motionPreference'
import { saveAnimatedAvatarsPreference } from '../lib/animatedAvatar/preference'

const ANIMATION_CLASS = /^os-avatar-eyes--(bounce|spiral|pulse)$/

/**
 * The class that declares the animation. Under reduced motion the component
 * must not emit it, so its absence is the whole contract — and it is
 * independent of whether this environment can evaluate a stylesheet.
 */
function animationClasses(container: HTMLElement): string[] {
  return [...container.querySelectorAll('.os-avatar-eyes')].flatMap((el) =>
    [...el.classList].filter((name) => ANIMATION_CLASS.test(name)),
  )
}

function eyes(container: HTMLElement): HTMLElement {
  const node = container.querySelector<HTMLElement>('[data-testid="avatar-waiting-dots"]')
  expect(node, 'the animated eye indicator').not.toBeNull()
  return node as HTMLElement
}

function setReducedMotion(on: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: on && query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  })
}

const originalMatchMedia = window.matchMedia

beforeEach(() => {
  saveAnimatedAvatarsPreference('off')
})

afterEach(() => {
  localStorage.removeItem(AVATAR_THEME_STORAGE_KEY)
  localStorage.removeItem(AVATAR_THEMES_ENABLED_KEY)
  localStorage.removeItem(AVATAR_MOTION_STORAGE_KEY)
  saveAnimatedAvatarsPreference('off')
  document.documentElement.removeAttribute('data-avatar-motion')
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  })
})

describe('the sidepane row and the floating badge animate their eyes', () => {
  it('shows the animated indicator in a real rail row for a working seat', () => {
    // The rail row's own renderer, with the real avatar behind it — not a
    // stand-in for it, because the stand-in is what hid this from the operator.
    const deps = railDeps({ cliRunningIds: new Set(['codey']) })
    const { renderAgentRow } = createRowRenderers(deps)
    const { container } = render(
      <>{renderAgentRow({ id: 'codey', name: 'Codey' } as never, false)}</>,
    )
    expect(container.querySelector('.os-agent-row')).not.toBeNull()
    const indicator = eyes(container)
    expect(indicator).toHaveAttribute('data-eye-motion', 'animated')
    expect(animationClasses(container)).toHaveLength(1)
    expect(indicator.querySelectorAll('.os-avatar-eyes__dot')).toHaveLength(3)
  })

  it('shows the animated indicator in the real floating pill', () => {
    stubProfileFetch()
    const { container } = render(
      <ChatHeader {...(headerProps({ isWorking: true }) as React.ComponentProps<typeof ChatHeader>)} />,
    )
    const pill = container.querySelector('[data-pill="agent"]')
    expect(pill, 'the floating pill').not.toBeNull()
    expect(eyes(pill as HTMLElement)).toHaveAttribute('data-eye-motion', 'animated')
  })

  it('gives one agent the same eyes in both surfaces', () => {
    const rowDeps = railDeps({ cliRunningIds: new Set(['codey']) })
    const { renderAgentRow } = createRowRenderers(rowDeps)
    const row = render(<>{renderAgentRow({ id: 'codey', name: 'Codey' } as never, false)}</>)
    const rowStyle = eyes(row.container).getAttribute('data-eye-anim')

    stubProfileFetch()
    const pill = render(
      <ChatHeader {...(headerProps({ isWorking: true }) as React.ComponentProps<typeof ChatHeader>)} />,
    )
    const pillStyle = eyes(
      pill.container.querySelector('[data-pill="agent"]') as HTMLElement,
    ).getAttribute('data-eye-anim')

    expect(rowStyle).toBeTruthy()
    expect(pillStyle).toBe(rowStyle)
  })

  it('shows the indicator only while the seat is working', () => {
    const working = createRowRenderers(railDeps({ cliRunningIds: new Set(['codey']) }))
    const active = render(
      <>{working.renderAgentRow({ id: 'codey', name: 'Codey' } as never, false)}</>,
    )
    expect(eyes(active.container)).toHaveAttribute('data-eye-motion', 'animated')
    active.unmount()

    const idle = createRowRenderers(railDeps({ cliRunningIds: new Set<string>() }))
    const { container } = render(
      <>{idle.renderAgentRow({ id: 'codey', name: 'Codey' } as never, false)}</>,
    )
    expect(container.querySelector('[data-testid="avatar-waiting-dots"]')).toBeNull()
    expect(container.querySelector('.os-blob-eyes')).not.toBeNull()
  })
})

describe('the spiral triple-dot style exists and is selectable', () => {
  it.each<EyeAnimationStyle>(['bounce', 'spiral', 'pulse'])(
    'renders the %s style on both the HTML and the SVG face',
    (style) => {
      const html = render(
        <AgentAvatar agentId="codey" active eyeAnimation={style} theme="bland" alt="Codey" />,
      )
      const indicator = eyes(html.container)
      expect(indicator).toHaveAttribute('data-eye-anim', style)
      expect(indicator).toHaveClass(`os-avatar-eyes--${style}`)
      expect(indicator.querySelectorAll('.os-avatar-eyes__dot')).toHaveLength(3)
      html.unmount()

      const svg = render(
        <AgentAvatar agentId="codey" active eyeAnimation={style} theme="blobs" alt="Codey" />,
      )
      const svgIndicator = eyes(svg.container)
      expect(svgIndicator).toHaveAttribute('data-eye-anim', style)
      expect(svgIndicator).toHaveClass(`os-avatar-eyes--${style}`)
      expect(svgIndicator.querySelectorAll('circle')).toHaveLength(3)
    },
  )

  it('puts the spiral dots on a ring and the bounce dots on a line', () => {
    const dotsOf = (style: EyeAnimationStyle) => {
      const view = render(
        <AgentAvatar agentId="codey" active eyeAnimation={style} theme="blobs" alt="Codey" />,
      )
      const coords = [...view.container.querySelectorAll('circle')].map((c) => [
        Number(c.getAttribute('cx')),
        Number(c.getAttribute('cy')),
      ])
      view.unmount()
      return coords
    }
    const spiral = dotsOf('spiral')
    const radii = spiral.map(([cx, cy]) => Math.hypot(cx - 20, cy - 20))
    expect(Math.max(...radii) - Math.min(...radii)).toBeLessThan(0.01)
    const bounce = dotsOf('bounce')
    expect(new Set(bounce.map(([, cy]) => cy)).size).toBe(1)
    // …and the two styles are genuinely different arrangements, so the spiral
    // is not the bounce under a new class name.
    expect(spiral).not.toEqual(bounce)
  })

  it('keeps the existing bouncing-dots behaviour and covers both face renderings', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../index.css'), 'utf8')
    // The bounce keyframes the shipped behaviour ran on, still present.
    expect(css).toMatch(/@keyframes os-avatar-eye-bounce/)
    expect(css).toMatch(/@keyframes os-blob-dot-bounce/)
    // And the stagger that made it read as one typing indicator.
    expect(css).toMatch(
      /\.os-avatar-eyes--html\.os-avatar-eyes--bounce > \.os-avatar-eyes__dot:nth-child\(2\)\s*\{\s*animation-delay: 0\.15s/,
    )

    const html = render(<AgentAvatar agentId="codey" active theme="bland" alt="Codey" />)
    expect(eyes(html.container)).toHaveAttribute('data-eye-anim', 'bounce')
    html.unmount()
    const svg = render(<AgentAvatar agentId="codey" active theme="blobs" alt="Codey" />)
    expect(eyes(svg.container)).toHaveAttribute('data-eye-anim', 'bounce')
  })
})

describe('an agent keeps its face between renders and between reloads', () => {
  it('picks the same style on a second render of the same agent', () => {
    const first = render(<AgentAvatar agentId="codey" active theme="blobs" alt="Codey" />)
    const style = eyes(first.container).getAttribute('data-eye-anim')
    // Not `toEqual(null) === toEqual(null)`: the style has to be a real one, or
    // "the same" is true for a face that never chose anything.
    expect(isEyeAnimationStyle(style)).toBe(true)
    first.unmount()
    const second = render(<AgentAvatar agentId="codey" active theme="blobs" alt="Codey" />)
    expect(eyes(second.container).getAttribute('data-eye-anim')).toBe(style)
  })

  it('picks the same style after a state change, not only on a clean mount', () => {
    // A style computed during render would survive a remount by luck and change
    // on a re-render driven by anything else. Re-render into the same tree.
    const view = render(<AgentAvatar agentId="codey" active theme="blobs" alt="Codey" />)
    const style = eyes(view.container).getAttribute('data-eye-anim')
    expect(isEyeAnimationStyle(style)).toBe(true)
    view.rerender(
      <AgentAvatar agentId="codey" active status="waiting" theme="blobs" alt="Codey" />,
    )
    expect(eyes(view.container).getAttribute('data-eye-anim')).toBe(style)
  })

  it('spins no render loop: the indicator does not rewrite state on mount', () => {
    // The #1897 shape — an animation choice that churns under state updates —
    // would surface as repeated effect-driven state writes. A pure derivation
    // produces none, so the indicator must not dispatch anything either.
    const before = Object.getOwnPropertyNames(localStorage).length
    const view = render(<AgentAvatar agentId="codey" active theme="blobs" alt="Codey" />)
    expect(Object.getOwnPropertyNames(localStorage).length).toBe(before)
    expect(view.container.querySelectorAll('[data-eye-anim]')).toHaveLength(1)
  })
})

describe('prefers-reduced-motion takes the movement and keeps the face', () => {
  beforeEach(() => {
    setReducedMotion(true)
    // Empty storage is the always default, which keeps the animation class.
    // These cases are the explicit system choice.
    saveAvatarMotionPreference('system')
  })

  it.each<EyeAnimationStyle>(['bounce', 'spiral', 'pulse'])(
    'declares no animation at all for the %s style',
    (style) => {
      for (const theme of ['bland', 'blobs'] as const) {
        const view = render(
          <AgentAvatar agentId="codey" active eyeAnimation={style} theme={theme} alt="Codey" />,
        )
        // Nothing to animate: the class that declares the keyframes is absent.
        expect(animationClasses(view.container)).toEqual([])
        expect(eyes(view.container)).toHaveAttribute('data-eye-motion', 'reduced')
        // …and the dots are still there, still three, still where the style puts
        // them. Reduced motion means no movement, not no indicator.
        expect(eyes(view.container).querySelectorAll('.os-avatar-eyes__dot')).toHaveLength(3)
        view.unmount()
      }
    },
  )

  it('still arranges the spiral dots on their ring, so the face reads', () => {
    const view = render(
      <AgentAvatar agentId="codey" active eyeAnimation="spiral" theme="blobs" alt="Codey" />,
    )
    const coords = [...view.container.querySelectorAll('circle')].map((c) => [
      Number(c.getAttribute('cx')),
      Number(c.getAttribute('cy')),
    ])
    const radii = coords.map(([cx, cy]) => Math.hypot(cx - 20, cy - 20))
    expect(Math.max(...radii) - Math.min(...radii)).toBeLessThan(0.01)
  })

  it('keeps the animation when the preference was never saved', () => {
    localStorage.removeItem(AVATAR_MOTION_STORAGE_KEY)
    const view = render(
      <AgentAvatar agentId="codey" active eyeAnimation="bounce" theme="blobs" alt="Codey" />,
    )
    expect(animationClasses(view.container)).toEqual(['os-avatar-eyes--bounce'])
    expect(eyes(view.container)).toHaveAttribute('data-eye-motion', 'animated')
  })

  it('lets the operator opt animation back in, for every style', () => {
    saveAvatarMotionPreference('always')
    for (const style of ['bounce', 'spiral', 'pulse'] as const) {
      const view = render(
        <AgentAvatar agentId="codey" active eyeAnimation={style} theme="blobs" alt="Codey" />,
      )
      expect(animationClasses(view.container)).toEqual([`os-avatar-eyes--${style}`])
      expect(eyes(view.container)).toHaveAttribute('data-eye-motion', 'animated')
      view.unmount()
    }
  })

  it('animates normally when the system does not ask for reduce', () => {
    setReducedMotion(false)
    const view = render(<AgentAvatar agentId="codey" active theme="blobs" alt="Codey" />)
    expect(animationClasses(view.container)).toHaveLength(1)
    expect(eyes(view.container)).toHaveAttribute('data-eye-motion', 'animated')
  })
})

describe('the indicator never speaks, and never changes who the seat is', () => {
  it('keeps the seat’s accessible name, and hides itself inside it', () => {
    const named = render(<AgentAvatar agentId="codey" active theme="bland" alt="Codey" />)
    const indicator = eyes(named.container)
    expect(indicator).toHaveAttribute('aria-hidden', 'true')
    expect(indicator).toHaveAttribute('data-eye-motion', 'animated')
    expect(indicator).not.toHaveAttribute('aria-label')
    // The label the rail row announces is the seat’s, not “avatar waiting”.
    const labelled = named.container.querySelector('[aria-label="Codey"]')
    expect(labelled).not.toBeNull()
    expect(labelled?.getAttribute('aria-label')).toBe('Codey')
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryAllByLabelText(/wait|working|thinking/i)).toHaveLength(0)
    named.unmount()

    // An unnamed seat stays hidden, as it was before the indicator existed, and
    // the dots stay out of every name query — the waiting state is announced by
    // the seat’s own status, not by decorative markup.
    const unnamed = render(<AgentAvatar agentId="codey" active theme="bland" />)
    expect(unnamed.container.querySelector('[data-agent-avatar]')).toHaveAttribute(
      'aria-hidden',
      'true',
    )
    expect(eyes(unnamed.container)).toHaveAttribute('aria-hidden', 'true')
    expect(screen.queryAllByLabelText(/wait|working|thinking/i)).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------ deps --- */

function stubProfileFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ profiles: [], data: [] }),
    }),
  )
}

/**
 * The rail's row renderers take their collaborators as props. Everything except
 * the avatar is a stub — the avatar is the real component, because the stub is
 * how this defect hid in the first place.
 */
function railDeps(overrides: Record<string, unknown>): Record<string, unknown> {
  const source = fs.readFileSync(
    path.resolve(__dirname, 'sidebar', 'rowsRender.tsx'),
    'utf8',
  )
  const names =
    source.match(/const \{([^}]*)\} = props as any/)?.[1]
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean) ?? []
  const deps: Record<string, unknown> = {
    AgentAvatar,
    cliRunningIds: new Set<string>(),
    unreadIds: [],
    approvalWaitIds: new Set<string>(),
    draggingId: null,
    dropTargetId: null,
    activeRail: null,
    activeHerdrRow: null,
    settingsTick: 0,
    isMac: false,
    Link: ({
      to,
      children,
      ...rest
    }: { to: string; children?: React.ReactNode } & Record<string, unknown>) => (
      // A real anchor: the row element IS the link, and a fragment stub would
      // swallow the very wrapper whose classes are under test.
      <a href={to} {...rest}>
        {children}
      </a>
    ),
    RailRowSlot: () => <span />,
    StackedAvatars: () => <span />,
    agentLabel: (agent: { name: string }) => agent.name,
    agentRole: () => 'default',
    roleBadgeLabel: () => null,
    roleCssClass: () => '',
    isHerdrAgent: () => false,
    isCliRailAgent: () => false,
    rowMenuHandlers: () => ({}),
    formatRailTimestamp: () => '',
    getRowLastMessage: () => ({ snippet: '', timestamp: null }),
    shouldOpenSessionPicker: () => false,
    activeTaskSessionCount: () => 0,
    loadLocalNewChatPerTask: () => false,
    sessionsByAgent: {},
    cliActivityByAgent: {},
    peekApprovalWait: () => false,
    peekCliRunning: () => false,
  }
  const noop = vi.fn(() => '')
  for (const name of names) {
    if (name in deps) continue
    if (/^(sessions|stack|faces|ordered|RailRow)/.test(name)) deps[name] = []
    else if (/Id$/.test(name)) deps[name] = ''
    else if (/^[A-Z]/.test(name)) {
      deps[name] = ({ children }: { children?: React.ReactNode }) => <>{children}</>
    } else deps[name] = noop
  }
  return { ...deps, ...overrides }
}

/** The chat header takes its collaborators as props too; the avatar is real. */
function headerProps(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    AgentAvatar,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    GroupAvatar: () => null,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => null,
    Pencil: () => null,
    Folder: () => null,
    PanelLeft: () => null,
    roleCssClass: () => '',
    ThemeToggle: () => null,
    activeChatAgentId: 'codey',
    selectedBlueprint: 'codey',
    selectedAgentName: 'Codey',
    selectedAgent: { id: 'codey', name: 'Codey' },
    headerFaceAgentId: 'codey',
    auxTasks: [],
    requestAuxCancel: vi.fn(),
    wsRef: { current: null },
    showEmptyRemoteChrome: false,
    showRemotesControl: false,
    activeRemoteId: null,
    configuredRemoteRows: [],
    selectedRemote: null,
    setSearchParams: vi.fn(),
    setGenerationsOpen: vi.fn(),
    cliRemoteSession: null,
    openAgentEditor: vi.fn(),
    openRail: vi.fn(),
    openSettingsSheet: vi.fn(),
    openTeamEditor: vi.fn(),
    isWorking: false,
    ...overrides,
  }
}

beforeEach(() => {
  saveAvatarTheme('blobs')
})
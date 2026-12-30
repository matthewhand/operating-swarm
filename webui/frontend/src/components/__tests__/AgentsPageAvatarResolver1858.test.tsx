/**
 * REQ-194 wiring (#1858) — the SECOND avatar resolver must not flatten a seat.
 *
 * ## The bug
 *
 * `components/AgentSidebar/AgentAvatar.tsx` is the Agents page's resolver. Every
 * call site of it is on `/agents`: the transcript bubbles in
 * `AgentChat/AgentMessageBubble` and the header in `AgentRouterPage`. It had no
 * `src` prop and did
 *
 *     const robotTheme = isRobotPackTheme(resolvedTheme) ? resolvedTheme : 'chassis'
 *
 * so **every** theme outside the ten-body robot pack became the generic
 * `chassis` robot, and an uploaded face was unreachable because there was no
 * prop to carry it.
 *
 * The consequence is the one this file exists to pin: on `/agents` a seat with an
 * uploaded face shows the real face in the rail and a generic robot in every
 * transcript bubble it has ever spoken in. One agent, two faces, same screen,
 * same moment.
 *
 * The same flattening swallowed the `robot3d` theme, which is why this is
 * REQ-194 work and not only a page bug: the theme is selectable in Settings, and
 * the Agents page is where you go to look at a seat.
 *
 * ## What is asserted, and why not by reading the source
 *
 * Every assertion is on **rendered output** — the `data-avatar-theme` /
 * `data-agent-avatar` attributes the components already publish. A source-text
 * pin would pass on a comment, and would keep passing after the branch that
 * reads it was deleted, which is the failure mode that let this bug sit
 * documented-but-unfixed for a whole issue cycle.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { AgentAvatar as AgentsPageAvatar } from '../AgentSidebar/AgentAvatar'
import AgentAvatar from '../AgentAvatar'
import {
  AVATAR_THEMES_ENABLED_KEY,
  AVATAR_THEME_STORAGE_KEY,
  saveAvatarTheme,
} from '../../lib/avatarTheme'
import { useAgentStore } from '../../lib/agent-store'
import type { Agent } from '../../types/agent'

const AGENT: Agent = {
  agent_id: 'codey',
  name: 'codey',
  specialty: 'engineering',
  color: '#6366f1',
  icon: '',
  type: 'builtin',
}

/** A real uploaded face: a non-blank, non-generated `src`. */
const UPLOADED_FACE = 'https://example.invalid/faces/codey.png'

function renderFace(node: React.ReactElement) {
  const { container, unmount } = render(node)
  const theme = container.querySelector('[data-avatar-theme]')
  const result = {
    theme: theme?.getAttribute('data-avatar-theme') ?? null,
    kind: container.querySelector('[data-agent-avatar]')?.getAttribute('data-agent-avatar') ?? null,
    isRobot3d: container.querySelector('[data-avatar-theme="robot3d"]') !== null,
    packVariant: container.querySelector('[data-pack-variant]')?.getAttribute('data-pack-variant') ?? null,
  }
  unmount()
  return result
}

describe('the Agents page avatar resolver is a resolver, not a flattener (#1858)', () => {
  beforeEach(() => {
    // Install only the theme under test, so `resolveAvatarTheme` cannot answer
    // with a neighbour and make the assertion pass for the wrong reason.
    localStorage.setItem(AVATAR_THEME_STORAGE_KEY, 'blobs')
    localStorage.setItem('os.animatedAvatars', 'off')
  })

  afterEach(() => {
    localStorage.clear()
    useAgentStore.setState({ avatarThemeByAgent: {} })
  })

  it('shows an uploaded face instead of a generic chassis robot', () => {
    // The rail row's resolver, given the same uploaded face, for comparison.
    const rail = renderFace(<AgentAvatar agentId={AGENT.agent_id} src={UPLOADED_FACE} />)
    expect(rail.kind).toBe('custom')

    const page = renderFace(<AgentsPageAvatar agent={AGENT} size={32} src={UPLOADED_FACE} />)
    expect(page.kind).toBe('custom')
    // The specific regression: it used to render `chassis` here.
    expect(page.packVariant).not.toBe('chassis')
  })

  it('does not flatten the blobs theme to a robot', () => {
    saveAvatarTheme('blobs')
    const page = renderFace(<AgentsPageAvatar agent={AGENT} size={32} />)
    expect(page.theme).toBe('blobs')
  })

  it('does not flatten the bee theme to a robot', () => {
    saveAvatarTheme('bee')
    const page = renderFace(<AgentsPageAvatar agent={AGENT} size={32} />)
    expect(page.theme).toBe('bee')
  })

  it('renders the robot3d theme as a 3D robot, not a 2D chassis', () => {
    saveAvatarTheme('robot3d')
    const page = renderFace(<AgentsPageAvatar agent={AGENT} size={32} />)
    expect(page.isRobot3d).toBe(true)
    expect(page.packVariant).toBeNull()
  })

  it('still honours an explicit robot-pack theme prop', () => {
    // The flattening fix must not break the one path that legitimately wants a
    // pack body: the /agents header's own pack swatches pass `theme` directly.
    const page = renderFace(<AgentsPageAvatar agent={AGENT} size={32} theme="crystal" />)
    expect(page.packVariant).toBe('crystal')
  })

  it('resolves the same face the rail row resolves, for the same agent', () => {
    // The invariant, stated once: one agent, one face, on one screen. Both
    // resolvers are asked the same question with the same inputs.
    saveAvatarTheme('bee')
    useAgentStore.setState({ avatarThemeByAgent: { codey: 'bee' } })
    const rail = renderFace(<AgentAvatar agentId={AGENT.agent_id} />)
    const page = renderFace(<AgentsPageAvatar agent={AGENT} size={32} />)
    expect(page.theme).toBe(rail.theme)
  })

  it('keeps the enabled-theme set as the only install surface', () => {
    // `robot3d` must be installable from Settings, so it is a real family and
    // not a reserved value that merely appears in the avatar union.
    localStorage.setItem(AVATAR_THEMES_ENABLED_KEY, JSON.stringify(['robot3d']))
    const page = renderFace(<AgentsPageAvatar agent={AGENT} size={32} />)
    expect(page.isRobot3d).toBe(true)
  })
})

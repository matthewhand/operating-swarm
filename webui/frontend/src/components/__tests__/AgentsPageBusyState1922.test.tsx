import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, render, within } from '@testing-library/react'
import TranscriptAgentAvatar from '../AgentAvatar'
import { ChatMessageList } from '../../features/chat/ChatMessageList'
import { getBubbleTheme } from '../../lib/bubbleTheme'
import { AgentMessageBubble } from '../AgentChat/AgentMessageBubble'
import { ToastProvider } from '../DaisyUI'
import { AgentAvatar as SidebarAgentAvatar } from '../AgentSidebar/AgentAvatar'
import {
  isAgentTurnActive,
  recordTurnFrame,
  resetTurnRegistry,
} from '../../lib/agentTurns'
import {
  AVATAR_THEME_STORAGE_KEY,
  AVATAR_THEMES_ENABLED_KEY,
} from '../../lib/avatarTheme'
import type { Agent, ChatMessage } from '../../types/agent'

const agent: Agent = {
  agent_id: 'codey',
  name: 'Codey',
  specialty: 'software',
  color: '#6366f1',
  type: 'specialist',
} as Agent

/**
 * The distinct eye states on the view.
 *
 * A single face carries `data-eye-state` on more than one node — the robot path
 * sets it on both the wrapper and the inner `<svg>` — so the count is not the
 * assertion. The contract is that they all agree, which is what a single value
 * here means.
 */
function eyeState(container: HTMLElement): string | null {
  const states = new Set(
    [...container.querySelectorAll('[data-eye-state]')].map((node) =>
      node.getAttribute('data-eye-state') ?? '',
    ),
  )
  if (states.size === 0) return null
  if (states.size > 1) {
    throw new Error(`one face disagreed with itself: ${[...states].join(', ')}`)
  }
  return [...states][0]
}

function seatFace() {
  return render(<SidebarAgentAvatar agent={agent} size={32} />)
}

const group = {
  id: 'build-team',
  members: [{ id: 'codey', name: 'Codey' }, { id: 'reviewer', name: 'Reviewer' }],
}

function renderTranscript(selectedTeam: typeof group | null, streaming: boolean) {
  const message = { key: 'm1', role: 'assistant', text: 'On it.', streaming, producerAgentId: 'codey' }
  return render(
    <ToastProvider>
      <ChatMessageList
        AgentAvatar={TranscriptAgentAvatar}
        ChatMessageBubble={({ text, avatar }: { text: string; avatar?: ReactNode }) => (
          <div>{avatar}{text}</div>
        )}
        MessageRowActions={() => null}
        getBubbleTheme={getBubbleTheme}
        isStatusRole={(role: string) => role === 'status'}
        personaForAgentMessage={() => null}
        selectedBlueprint="codey"
        selectedAgentName="Codey"
        selectedTeam={selectedTeam}
        teamFromUrl={selectedTeam?.id}
        bubbleTheme="speech"
        messages={[message]}
        displayItems={[{ kind: 'message', message }]}
        hiddenMessageKeys={[]}
        expandedThinkingKeys={new Set()}
        contextMeta={{ start_offset: 0 }}
        threadReady
        workingTip="Thinking…"
      />
    </ToastProvider>,
  )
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
  resetTurnRegistry()
  localStorage.setItem(AVATAR_THEMES_ENABLED_KEY, JSON.stringify(['robots']))
  localStorage.setItem(AVATAR_THEME_STORAGE_KEY, 'chassis')
})

afterEach(() => {
  resetTurnRegistry()
  localStorage.removeItem(AVATAR_THEME_STORAGE_KEY)
  localStorage.removeItem(AVATAR_THEMES_ENABLED_KEY)
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  })
})

describe('a busy seat animates in the agent identity', () => {
  it('shows the working face for the seat that owns a live turn', () => {
    recordTurnFrame({ kind: 'turn_started', turnId: 't1', agentId: 'codey' })
    const { container } = seatFace()
    expect(eyeState(container)).toBe('active')
  })

  it('rests when the seat has no live turn', () => {
    const { container } = seatFace()
    expect(eyeState(container)).toBe('idle')
  })

  it('goes back to rest when the turn finishes', () => {
    recordTurnFrame({ kind: 'turn_started', turnId: 't1', agentId: 'codey' })
    const busy = seatFace()
    expect(eyeState(busy.container)).toBe('active')
    recordTurnFrame({ kind: 'turn_finished', turnId: 't1', agentId: 'codey' })
    const idle = seatFace()
    expect(eyeState(idle.container)).toBe('idle')
  })

  it('resolves a team-member turn for the member, not for the whole team', () => {
    // The wire keys a member-targeted turn `team:<id>#<member>`. If this
    // resolver read only the bare id, a member's turn would light up nothing —
    // and the inverse, reading the team half, would light up every member.
    recordTurnFrame({
      kind: 'turn_started',
      turnId: 't2',
      agentId: 'team:demo-team#codey',
    })
    expect(isAgentTurnActive('codey')).toBe(true)
    expect(isAgentTurnActive('reviewer')).toBe(false)
    const { container } = seatFace()
    expect(eyeState(container)).toBe('active')
  })
})

describe('busy state in the transcript', () => {
  it('preserves the Agents-page thinking text without mounting an inline face', () => {
    const message: ChatMessage = {
      key: 'm1',
      role: 'assistant',
      text: 'Thinking & routing…',
      agent: 'Codey',
      agent_id: 'codey',
      timestamp: new Date(0),
      streaming: true,
    }
    const view = render(
      <ToastProvider>
        <AgentMessageBubble message={message} agent={agent} />
      </ToastProvider>,
    )
    expect(view.getByText('Thinking & routing…')).toBeInTheDocument()
    expect(eyeState(view.container)).toBeNull()
  })

  it('shows working status without a presenter face in a direct conversation', () => {
    const view = renderTranscript(null, true)
    expect(view.getByRole('status', { name: 'Thinking…' })).toHaveTextContent('Working…')
    expect(view.container.querySelector('[data-seat-face]')).toBeNull()
    expect(eyeState(view.container)).toBeNull()
  })

  it.each([[true, 'active'], [false, 'idle']] as const)(
    'keeps the group presenter face in the right state when streaming is %s',
    (streaming, expected) => {
      const view = renderTranscript(group, streaming)
      const presenter = view.container.querySelector<HTMLElement>('[data-seat-face="presenter"]')
      expect(presenter).toHaveAttribute('data-face-presenter', group.id)
      expect(eyeState(presenter!)).toBe(expected)
      expect(within(presenter!).queryByTestId('composer-working-indicator') !== null).toBe(streaming)
    },
  )
})

describe('the busy state survives navigating away and back', () => {
  it('rehydrates from the registry on a fresh mount, with no prop supplied', () => {
    // The registry is a module global, so it outlives the component. A seat that
    // went busy on another page must come back busy here — this is the whole
    // point of reading live state instead of a prop.
    recordTurnFrame({ kind: 'turn_started', turnId: 't3', agentId: 'codey' })
    const before = seatFace()
    expect(eyeState(before.container)).toBe('active')
    // Navigate away.
    before.unmount()
    // …and back.
    const after = seatFace()
    expect(eyeState(after.container)).toBe('active')
  })

  it('is not sticky: a seat that finished while away comes back idle', () => {
    recordTurnFrame({ kind: 'turn_started', turnId: 't4', agentId: 'codey' })
    const first = seatFace()
    expect(eyeState(first.container)).toBe('active')
    first.unmount()
    recordTurnFrame({ kind: 'turn_finished', turnId: 't4', agentId: 'codey' })
    const second = seatFace()
    expect(eyeState(second.container)).toBe('idle')
  })

  it('follows a turn that starts and finishes while the page is mounted', () => {
    const view = seatFace()
    expect(eyeState(view.container)).toBe('idle')
    // `act`, because the registry notifies a mounted subscriber synchronously
    // and the re-render it schedules is the thing under test — without it the
    // assertion would read the DOM from before the bookend landed.
    act(() => {
      recordTurnFrame({ kind: 'turn_started', turnId: 't5', agentId: 'codey' })
    })
    expect(eyeState(view.container)).toBe('active')
    act(() => {
      recordTurnFrame({ kind: 'turn_finished', turnId: 't5', agentId: 'codey' })
    })
    expect(eyeState(view.container)).toBe('idle')
  })
})

describe('a busy seat under prefers-reduced-motion still shows it', () => {
  it('keeps the working face, with the motion taken away', () => {
    // The same decision the eye indicator already made: reduced motion asks for
    // no movement, not for no state. Blanking the face of a seat that is still
    // working would make it read as broken rather than busy, and this resolver's
    // robot path still has a static `data-eye-state` to carry the fact.
    setReducedMotion(true)
    recordTurnFrame({ kind: 'turn_started', turnId: 't6', agentId: 'codey' })
    const { container } = seatFace()
    expect(eyeState(container)).toBe('active')
  })
})

describe('an explicit status still wins when no turn is live', () => {
  it('renders the error face for an errored seat with no live turn', () => {
    // Reading live state must not swallow what the caller already knows. The
    // live turn only ever adds busy; it never invents it for a resting seat.
    const view = render(
      <SidebarAgentAvatar agent={agent} size={32} status="error" />,
    )
    expect(view.container.querySelector('[data-eye-state="idle"]')).toBeTruthy()
  })

  it('keeps an explicit working status working', () => {
    const view = render(
      <SidebarAgentAvatar agent={agent} size={32} status="working" />,
    )
    expect(view.container.querySelector('[data-eye-state="active"]')).toBeTruthy()
  })
})

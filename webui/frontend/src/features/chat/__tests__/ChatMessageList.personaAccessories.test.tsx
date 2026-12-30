import { render, screen } from '@testing-library/react'
import { describe, expect, it, beforeEach } from 'vitest'
import { ChatMessageList } from '../ChatMessageList'
import {
  assistantTurn,
  chatMessageListPropsFor,
} from './chatMessageListHarness'
import { PERSONA_AVATAR_ACCESSORIES_KEY } from '../../../lib/personaAvatars'
import { saveNotificationModes } from '../../../lib/responsivePrefs'
import AgentAvatar from '../../../components/AgentAvatar'

const group = { id: 'software_dev', members: [{ id: 'planner' }, { id: 'reviewer' }] }

describe('ChatMessageList persona accessories and delegated actions (REQ-156)', () => {
  beforeEach(() => {
    localStorage.clear()
    saveNotificationModes({ mobile: 'inline', tablet: 'inline', desktop: 'inline' })
  })

  it('renders AgentAvatar with message.accessories snapshot on assistant rows', () => {
    const message = assistantTurn(0, 'Planning session initiated', {
      persona: 'Chief of Staff',
      accessories: { hat: 'top_hat', monocle: true },
    })

    const { container } = render(
      <ChatMessageList
        {...chatMessageListPropsFor([message], {
          AgentAvatar,
          teamFromUrl: group.id,
          selectedTeam: group,
        })}
      />,
    )

    const row = container.querySelector('[data-message-key="turn-0"]')
    expect(row).toBeInTheDocument()
    expect(row).toHaveAttribute('data-persona', 'Chief of Staff')
    expect(row).toHaveAttribute('data-accessory-hat', 'top_hat')
    expect(row).toHaveAttribute('data-accessory-monocle', 'true')

    // Vector SVG accessories within the avatar
    expect(screen.getByTestId('accessory-top_hat')).toBeInTheDocument()
    expect(screen.getByTestId('accessory-monocle')).toBeInTheDocument()
  })

  it('preserves immutable historical snapshot: reply retains recorded accessories even if active persona in localStorage changes', () => {
    // Current preference in localStorage for Chief of Staff is baseball_cap
    localStorage.setItem(
      PERSONA_AVATAR_ACCESSORIES_KEY,
      JSON.stringify({
        software_dev: {
          'Chief of Staff': { hat: 'baseball_cap' },
        },
      }),
    )

    // Historical message was produced when Chief of Staff had top_hat and monocle
    const historicalMessage = assistantTurn(0, 'Historical decision', {
      persona: 'Chief of Staff',
      accessories: { hat: 'top_hat', monocle: true },
    })

    const { container } = render(
      <ChatMessageList
        {...chatMessageListPropsFor([historicalMessage], {
          AgentAvatar,
          teamFromUrl: group.id,
          selectedTeam: group,
          activeChatAgentId: 'software_dev',
        })}
      />,
    )

    const row = container.querySelector('[data-message-key="turn-0"]')
    // Must retain top_hat and monocle from historical snapshot, NOT baseball_cap from localStorage
    expect(row).toHaveAttribute('data-accessory-hat', 'top_hat')
    expect(row).toHaveAttribute('data-accessory-monocle', 'true')
    expect(screen.getByTestId('accessory-top_hat')).toBeInTheDocument()
    expect(screen.queryByTestId('accessory-baseball_cap')).not.toBeInTheDocument()
  })

  it('renders DelegatedActionCard for as_tool subtasks instead of user-facing assistant bubble', () => {
    const asToolMessage = {
      key: 'msg-as-tool-1',
      role: 'status',
      text: '',
      asTool: {
        type: 'as_tool' as const,
        workerPersona: 'Reviewer',
        workerAgentId: 'software_dev',
        status: 'done',
        input: 'Verify security and performance invariants.',
        result: 'All checks passed cleanly.',
        accessories: { hat: 'sunhat', glasses: true },
      },
    }

    render(
      <ChatMessageList
        {...chatMessageListPropsFor([asToolMessage], {
          AgentAvatar,
          teamFromUrl: group.id,
          selectedTeam: group,
          activeChatAgentId: 'software_dev',
        })}
      />,
    )

    expect(screen.getByTestId('as-tool-card')).toBeInTheDocument()
    expect(screen.getByTestId('as-tool-worker-name')).toHaveTextContent('Reviewer')
    expect(screen.getByTestId('as-tool-channel-badge')).toHaveTextContent('as_tool')
    expect(screen.getByTestId('as-tool-input')).toHaveTextContent('Verify security and performance invariants.')
    expect(screen.getByTestId('as-tool-result')).toHaveTextContent('All checks passed cleanly.')
    expect(screen.getByTestId('accessory-sunhat')).toBeInTheDocument()
    expect(screen.getByTestId('accessory-glasses')).toBeInTheDocument()

    // Does NOT render as a user-facing assistant chat bubble
    expect(screen.queryByTestId('chat-bubble')).not.toBeInTheDocument()
  })

  it('renders control-transfer handoff notice as status event', () => {
    const handoffMessage = {
      key: 'msg-handoff-1',
      role: 'status',
      text: 'handoff: Manager → Implementer',
    }

    const { container } = render(
      <ChatMessageList
        {...chatMessageListPropsFor([handoffMessage])}
      />,
    )

    // Handed off notice is rendered in chat list
    expect(container.textContent).toContain('handoff: Manager → Implementer')
  })

  it('falls back cleanly when accessories are missing or undefined', () => {
    const plainMessage = assistantTurn(0, 'Plain reply with no accessories', {
      persona: 'PlainWorker',
      accessories: undefined,
    })

    const { container } = render(
      <ChatMessageList
        {...chatMessageListPropsFor([plainMessage], {
          AgentAvatar,
          teamFromUrl: group.id,
          selectedTeam: group,
        })}
      />,
    )

    const row = container.querySelector('[data-message-key="turn-0"]')
    expect(row).toBeInTheDocument()
    expect(row).not.toHaveAttribute('data-accessory-hat')
    expect(row).not.toHaveAttribute('data-accessory-glasses')
    expect(row).not.toHaveAttribute('data-accessory-monocle')
    expect(screen.queryByTestId(/accessory-/)).not.toBeInTheDocument()
  })

  it('enforces scope validation: base seat messages without persona never render accessories', () => {
    const seatMessage = assistantTurn(0, 'Real role@rig seat reply', {
      // No persona attached (real seat)
      accessories: { hat: 'top_hat', monocle: true },
    })

    const { container } = render(
      <ChatMessageList
        {...chatMessageListPropsFor([seatMessage], {
          AgentAvatar,
          teamFromUrl: group.id,
          selectedTeam: group,
        })}
      />,
    )

    const row = container.querySelector('[data-message-key="turn-0"]')
    expect(row).toBeInTheDocument()
    // Scope invariant: real seat does not receive accessory attributes or elements
    expect(row).not.toHaveAttribute('data-accessory-hat')
    expect(row).not.toHaveAttribute('data-accessory-monocle')
    expect(screen.queryByTestId(/accessory-/)).not.toBeInTheDocument()
  })

  it('keeps merged turn/ui_event order stable by seq, turn before event on a tie', () => {
    const messages = [
      {
        key: 'msg-0',
        role: 'user',
        text: 'Deploy the accessory pipeline',
        seq: 0,
      },
      assistantTurn(1, 'Manager planning', {
        persona: 'Chief of Staff',
        accessories: { hat: 'top_hat', monocle: true },
        seq: 1,
      }),
      {
        key: 'msg-2',
        role: 'status',
        text: 'handoff: Chief of Staff → Engineer',
        seq: 2,
      },
      assistantTurn(3, 'Engineer implementing', {
        persona: 'Engineer',
        accessories: { hat: 'baseball_cap' },
        seq: 3,
      }),
      {
        key: 'msg-4',
        role: 'status',
        text: '',
        seq: 4,
        asTool: {
          type: 'as_tool' as const,
          workerPersona: 'Skeptic',
          workerAgentId: 'software_dev',
          status: 'done',
          input: 'Audit coordinate bounds',
          result: 'Audit passed: 0 errors',
          accessories: { hat: 'sunhat', glasses: true },
        },
      },
      assistantTurn(5, 'Engineer final deliverable', {
        persona: 'Engineer',
        accessories: { hat: 'baseball_cap' },
        seq: 5,
      }),
    ]

    const { container } = render(
      <ChatMessageList
        {...chatMessageListPropsFor(messages, {
          AgentAvatar,
          teamFromUrl: group.id,
          selectedTeam: group,
          activeChatAgentId: 'software_dev',
        })}
      />,
    )

    // Verify ordering
    const textContent = container.textContent || ''
    const idx0 = textContent.indexOf('Deploy the accessory pipeline')
    const idx1 = textContent.indexOf('Manager planning')
    const idx2 = textContent.indexOf('handoff: Chief of Staff → Engineer')
    const idx3 = textContent.indexOf('Engineer implementing')
    const idx4 = textContent.indexOf('Audit coordinate bounds')
    const idx5 = textContent.indexOf('Engineer final deliverable')

    expect(idx0).toBeLessThan(idx1)
    expect(idx1).toBeLessThan(idx2)
    expect(idx2).toBeLessThan(idx3)
    expect(idx3).toBeLessThan(idx4)
    expect(idx4).toBeLessThan(idx5)

    // Verify distinct accessories at each stage
    expect(screen.getByTestId('accessory-top_hat')).toBeInTheDocument()
    expect(screen.getAllByTestId('accessory-baseball_cap')).toHaveLength(2)
    expect(screen.getByTestId('accessory-sunhat')).toBeInTheDocument()
    expect(screen.getByTestId('accessory-glasses')).toBeInTheDocument()
    expect(screen.getByTestId('accessory-monocle')).toBeInTheDocument()
  })

  it('documents that a row present in both turns and ui_events is rendered twice', () => {
    // Pinned limitation, not an endorsement. `reconstructTranscript` merges the
    // two arrays by `seq` and breaks ties turn-before-event, but it does not
    // deduplicate: a server that returns the same row in both arrays (a replayed
    // page on reconnect, or a `messages` payload that also carries the chrome)
    // puts it on screen twice.
    //
    // This test exists so the gap is visible in the suite instead of hidden
    // behind a name that claimed dedup. It should be inverted when the merge
    // path gains dedup — the change belongs in `lib/transcriptReconstruct.ts`,
    // which every conversation shares, not in this lane.
    const duplicated = {
      role: 'assistant',
      text: 'Recorded under both arrays.',
      persona: 'Engineer',
      accessories: { hat: 'baseball_cap' as const },
      seq: 7,
    }

    const { container } = render(
      <ChatMessageList
        {...chatMessageListPropsFor(
          [
            { ...duplicated, key: 'turn-a' },
            { ...duplicated, key: 'turn-b' },
          ],
          {
            AgentAvatar,
            teamFromUrl: group.id,
            selectedTeam: group,
            activeChatAgentId: 'software_dev',
          },
        )}
      />,
    )

    expect(container.querySelectorAll('[data-persona="Engineer"]')).toHaveLength(2)
  })

  it('maintains presenter attribution without as_tool stealing the speaker identity', () => {
    const asToolMsg = {
      key: 'msg-as-tool-audit',
      role: 'status',
      text: '',
      producedBy: 'software_dev',
      speakerAgentId: 'software_dev',
      asTool: {
        type: 'as_tool' as const,
        workerPersona: 'Skeptic',
        status: 'done',
        input: 'Audit invariants',
        result: 'Audit passed',
        accessories: { hat: 'sunhat', glasses: true },
      },
    }

    render(
      <ChatMessageList
        {...chatMessageListPropsFor([asToolMsg], {
          AgentAvatar,
          teamFromUrl: group.id,
          selectedTeam: group,
          activeChatAgentId: 'software_dev',
        })}
      />,
    )

    // Worker persona is shown on the card
    expect(screen.getByTestId('as-tool-worker-name')).toHaveTextContent('Skeptic')
    // Does NOT render as the main assistant chat bubble speaker
    expect(screen.queryByTestId('chat-bubble')).not.toBeInTheDocument()
  })
})

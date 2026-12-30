/**
 * An agent that asked something must be visible, and answerable.
 *
 * Before this, a question the agent was blocked on never reached the
 * transcript at all, so the chat showed a seat that had gone silent. These
 * tests assert the rendered result — the card the operator sees — rather than
 * that a particular source line exists.
 *
 * Interactions use `fireEvent`, the house style here. Keyboard reachability
 * is asserted as what actually makes it reachable: a native `button`, focusable
 * and operable, rather than a div with a click handler.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

import { AgentQuestionCard, parseAgentQuestion } from '../AgentQuestionCard'

/** The payload shape the backend emits, off a real opencode store. */
const PENDING_QUESTION = {
  kind: 'question',
  call_id: 'call_function_j4c8pafkuyr0_1',
  pending: true,
  decline_label: 'Neither of these — skip this and continue',
  questions: [
    {
      question: 'What should I push?',
      header: 'What to push',
      options: [
        {
          label: 'Put it under version control (Recommended)',
          description: 'Yes, under version control.',
        },
        { label: 'Leave the remotes alone', description: 'No, leave them.' },
      ],
    },
  ],
}

const PENDING_PERMISSION = {
  kind: 'permission',
  call_id: 'nzz2L9Gn2NmCRS1YA0iuEZpT3x7zLC6',
  pending: true,
  decline_label: 'No — deny and stop',
  questions: [
    {
      question: 'bash',
      header: 'Permission',
      options: [
        { label: 'Yes — allow once', description: '' },
        { label: 'Always allow', description: '' },
      ],
    },
  ],
}

describe('parseAgentQuestion', () => {
  it('reads a question the agent is blocked on', () => {
    const parsed = parseAgentQuestion(PENDING_QUESTION)
    expect(parsed).not.toBeNull()
    expect(parsed!.kind).toBe('question')
    expect(parsed!.callId).toBe('call_function_j4c8pafkuyr0_1')
    expect(parsed!.pending).toBe(true)
    expect(parsed!.questions[0].header).toBe('What to push')
    expect(parsed!.questions[0].options.map((option) => option.label)).toEqual([
      'Put it under version control (Recommended)',
      'Leave the remotes alone',
    ])
    expect(parsed!.questions[0].options[0].description).toBe('Yes, under version control.')
  })

  it('refuses a payload it cannot vouch for', () => {
    // A permission card renders a button labelled "allow". Rendering one from
    // a blob this code never checked would be inventing a decision.
    expect(parseAgentQuestion(null)).toBeNull()
    expect(parseAgentQuestion('yes')).toBeNull()
    expect(parseAgentQuestion([])).toBeNull()
    expect(parseAgentQuestion({})).toBeNull()
    expect(parseAgentQuestion({ kind: 'something-else', questions: [{ question: 'x' }] })).toBeNull()
    expect(parseAgentQuestion({ questions: [] })).toBeNull()
    expect(parseAgentQuestion({ questions: [{ question: '   ' }] })).toBeNull()
  })

  it('drops an option with no label rather than rendering an empty button', () => {
    const parsed = parseAgentQuestion({
      questions: [{ question: 'pick', options: [{ description: 'orphan' }, '  ', 'keep'] }],
    })
    expect(parsed!.questions[0].options).toEqual([{ label: 'keep', description: '' }])
  })
})

describe('AgentQuestionCard', () => {
  it('shows the question and the options the agent offered', () => {
    render(<AgentQuestionCard question={parseAgentQuestion(PENDING_QUESTION)!} onAnswer={() => {}} />)

    expect(screen.getByText('What should I push?')).toBeTruthy()
    expect(screen.getByText('What to push')).toBeTruthy()
    expect(screen.getByText(/Put it under version control/)).toBeTruthy()
    expect(screen.getByText('Leave the remotes alone')).toBeTruthy()
  })

  it('offers an explicit decline, so a prompt is never a trap', () => {
    const onAnswer = vi.fn()
    render(<AgentQuestionCard question={parseAgentQuestion(PENDING_QUESTION)!} onAnswer={onAnswer} />)

    const decline = screen.getByRole('button', {
      name: 'Neither of these — skip this and continue',
    })
    expect(decline).toBeTruthy()
    fireEvent.click(decline)
    expect(onAnswer).toHaveBeenCalledWith('Neither of these — skip this and continue')
  })

  it('says it is a permission decision rather than a question', () => {
    render(<AgentQuestionCard question={parseAgentQuestion(PENDING_PERMISSION)!} onAnswer={() => {}} />)

    expect(screen.getByTestId('agent-question-banner').textContent).toMatch(/waiting for your permission/i)
    expect(screen.getByTestId('agent-question-card').dataset.questionKind).toBe('permission')
    expect(screen.getByText('Always allow')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'No — deny and stop' })).toBeTruthy()
  })

  it('sends the chosen option', () => {
    const onAnswer = vi.fn()
    render(<AgentQuestionCard question={parseAgentQuestion(PENDING_QUESTION)!} onAnswer={onAnswer} />)

    fireEvent.click(screen.getByRole('button', { name: 'Leave the remotes alone' }))
    expect(onAnswer).toHaveBeenCalledWith('Leave the remotes alone')
  })

  it('answers from the keyboard: native buttons, focusable and operable', () => {
    const onAnswer = vi.fn()
    render(<AgentQuestionCard question={parseAgentQuestion(PENDING_QUESTION)!} onAnswer={onAnswer} />)

    const choice = screen.getByRole('button', {
      name: 'Put it under version control (Recommended)',
    }) as HTMLButtonElement
    // A native button is what makes this reachable by Tab and answerable with
    // Enter/Space. A div with onClick would fail this and nothing else.
    expect(choice.tagName).toBe('BUTTON')
    expect(choice.getAttribute('type')).toBe('button')
    expect(choice.disabled).toBe(false)
    choice.focus()
    expect(document.activeElement).toBe(choice)
    fireEvent.click(choice)
    expect(onAnswer).toHaveBeenCalledWith('Put it under version control (Recommended)')

    const detail = screen.getByLabelText('Answer in your own words')
    expect((detail as HTMLInputElement).disabled).toBe(false)
    detail.focus()
    expect(document.activeElement).toBe(detail)
  })

  it('takes an answer typed in the operator’s own words', () => {
    const onAnswer = vi.fn()
    render(<AgentQuestionCard question={parseAgentQuestion(PENDING_QUESTION)!} onAnswer={onAnswer} />)

    fireEvent.change(screen.getByLabelText('Answer in your own words'), {
      target: { value: 'do the second one' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(onAnswer).toHaveBeenCalledWith('do the second one')
  })

  it('stops offering once answered', () => {
    const onAnswer = vi.fn()
    render(
      <AgentQuestionCard
        question={parseAgentQuestion(PENDING_QUESTION)!}
        answered
        onAnswer={onAnswer}
      />,
    )

    expect(screen.getByTestId('agent-question-answered')).toBeTruthy()
    const choice = screen.getByRole('button', { name: 'Leave the remotes alone' })
    expect(choice).toBeDisabled()
    fireEvent.click(choice)
    expect(onAnswer).not.toHaveBeenCalled()
  })

  it('says so when the seat cannot be replied to, instead of offering dead buttons', () => {
    render(<AgentQuestionCard question={parseAgentQuestion(PENDING_QUESTION)!} onAnswer={null} />)

    expect(screen.getByTestId('agent-question-unreachable')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Leave the remotes alone' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Neither of these — skip this and continue' })).toBeDisabled()
  })
})

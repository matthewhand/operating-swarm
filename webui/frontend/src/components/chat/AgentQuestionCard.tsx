/**
 * An agent stopped and asked the operator something.
 *
 * A provider agent can halt mid-run on a permission decision, or on a
 * question it could only answer by asking. That arrives on its own turn role
 * (`agent_question`) rather than as a bubble, because it is not something the
 * agent said and pretending otherwise makes it read as a message the operator
 * already ignored.
 *
 * Two things this card owes the operator:
 *
 *  1. **Every prompt is escapable.** opencode blocks until the request is
 *     answered, so "always" is an answer and so has to be "no". An operator
 *     who does not understand a prompt must still be able to get out of it.
 *  2. **Keyboard reachable, with a visible focus ring.** A seat that is
 *     waiting is a seat burning a turn; the answer being mouse-only is the
 *     same stall with extra steps.
 *
 * The options come from the agent's own store, so they are untrusted text —
 * every field is validated at the wire boundary in `parseAgentQuestion`
 * before it reaches this component.
 */
import { useState, type FormEvent } from 'react'

import { Card } from '../DaisyUI'

/** One question the agent asked, with the options it offered. */
export interface AgentQuestionEntry {
  question: string
  header: string
  options: Array<{ label: string; description: string }>
}

export interface AgentQuestion {
  /** `permission` is a tool held on `pending`; `question` is the question tool. */
  kind: 'question' | 'permission'
  /** The provider's own call id — the only handle a reply could be addressed to. */
  callId: string
  /** False once the store says the decision already happened. */
  pending: boolean
  declineLabel: string
  questions: AgentQuestionEntry[]
}

export const AGENT_QUESTION_ROLE = 'agent_question' as const
export const AGENT_QUESTION_KIND = 'agent_question' as const

function asText(value: unknown, limit: number): string {
  if (typeof value === 'string') return value.trim().slice(0, limit)
  if (typeof value === 'number' && Number.isFinite(value)) return String(value).slice(0, limit)
  return ''
}

/**
 * `null` for anything that cannot be vouched for.
 *
 * This is a permission decision: a card rendered from an unvalidated blob
 * would put a button labelled "allow" in front of an operator on the strength
 * of text this code never checked.
 */
export function parseAgentQuestion(raw: unknown): AgentQuestion | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const row = raw as Record<string, unknown>
  const kind = asText(row.kind, 32) || 'question'
  if (kind !== 'question' && kind !== 'permission') return null

  const entries: AgentQuestionEntry[] = []
  const rawQuestions = row.questions
  if (Array.isArray(rawQuestions)) {
    for (const entry of rawQuestions.slice(0, 8)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const item = entry as Record<string, unknown>
      const ask = asText(item.question, 4000)
      if (!ask) continue
      const options: AgentQuestionEntry['options'] = []
      if (Array.isArray(item.options)) {
        for (const rawOption of item.options.slice(0, 12)) {
          let label = ''
          let description = ''
          if (typeof rawOption === 'string') {
            label = asText(rawOption, 512)
          } else if (rawOption && typeof rawOption === 'object' && !Array.isArray(rawOption)) {
            const option = rawOption as Record<string, unknown>
            label = asText(option.label, 512)
            description = asText(option.description, 2048)
          }
          if (label) options.push({ label, description })
        }
      }
      entries.push({ question: ask, header: asText(item.header, 200), options })
    }
  }
  if (!entries.length) return null

  return {
    kind,
    callId: asText(row.call_id, 200),
    pending: row.pending !== false,
    declineLabel: asText(row.decline_label, 200),
    questions: entries,
  }
}

export interface AgentQuestionCardProps {
  question: AgentQuestion
  /** True once the operator has answered, so the card can stop offering. */
  answered?: boolean
  /**
   * What answering does. `null` means the seat has no channel this card can
   * reach — the card then says so rather than offering buttons that go
   * nowhere, which is the silent stall in a new costume.
   */
  onAnswer: ((answer: string) => boolean | void) | null
}

export function AgentQuestionCard({
  question,
  answered = false,
  onAnswer,
}: AgentQuestionCardProps) {
  const [detail, setDetail] = useState('')
  const disabled = answered || onAnswer === null
  const ask = question.questions

  const submitDetail = (event: FormEvent) => {
    event.preventDefault()
    const value = detail.trim()
    if (!value || !onAnswer || disabled) return
    if (onAnswer(value) === false) return
    setDetail('')
  }

  return (
    <Card
      bordered
      compact
      className="os-agent-question card-sm border-warning/40 border-l-4 bg-warning/5 w-full max-w-xl"
      data-testid="agent-question-card"
      data-question-kind={question.kind}
      role="group"
      aria-label={question.kind === 'permission' ? 'Permission requested' : 'Question from agent'}
    >
      <p
        className="os-agent-question__banner mb-2 text-xs font-bold uppercase tracking-wide text-warning"
        data-testid="agent-question-banner"
      >
        {question.kind === 'permission'
          ? 'This tool is waiting for your permission.'
          : 'The agent is waiting on your answer.'}
      </p>

      {ask.map((entry, index) => (
        <section
          key={`${entry.header}-${index}`}
          className="os-agent-question__item not-first:mt-3 not-first:border-t not-first:border-base-content/10 not-first:pt-3"
          data-testid="agent-question-item"
        >
          {entry.header ? (
            <h4 className="os-agent-question__header mb-1 text-xs font-bold">{entry.header}</h4>
          ) : null}
          <p className="os-agent-question__ask mb-2 whitespace-pre-wrap">{entry.question}</p>
          {entry.options.length ? (
            <div className="os-agent-question__choices flex flex-col gap-1.5">
              {entry.options.map((option) => (
                <button
                  key={option.label}
                  type="button"
                  className="os-agent-question__choice btn btn-outline btn-sm h-auto w-full justify-start whitespace-normal border-base-content/20 bg-base-200 py-1.5 text-left hover:border-primary hover:bg-primary/10 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary"
                  // The label alone is the accessible name. Left to the
                  // name-from-content algorithm the description is appended
                  // to it with no separator, so the button announces as
                  // "Leave the remotes aloneNo, leave them."
                  aria-label={option.label}
                  disabled={disabled}
                  onClick={() => onAnswer?.(option.label)}
                >
                  <span className="flex w-full flex-col items-start gap-0.5">
                    <span className="os-agent-question__choice-label text-xs font-semibold">
                      {option.label}
                    </span>
                    {option.description ? (
                      <span className="os-agent-question__choice-note text-[0.7rem] font-normal opacity-80">
                        {option.description}
                      </span>
                    ) : null}
                  </span>
                </button>
              ))}
            </div>
          ) : null}
        </section>
      ))}

      <div className="os-agent-question__decline mt-3 border-t border-dashed border-base-content/15 pt-2">
        <button
          type="button"
          className="os-agent-question__decline-btn btn btn-ghost btn-sm h-auto w-full justify-start whitespace-normal border border-base-content/15 py-1.5 text-left text-xs hover:border-base-content/40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary"
          disabled={disabled}
          onClick={() => onAnswer?.(question.declineLabel)}
        >
          {question.declineLabel || 'Neither of these — skip and continue'}
        </button>
        <form className="os-agent-question__other mt-1.5 flex gap-1.5" onSubmit={submitDetail}>
          <label className="sr-only" htmlFor="os-agent-question-detail">
            Answer in your own words
          </label>
          <input
            id="os-agent-question-detail"
            type="text"
            className="os-agent-question__other-input input input-sm min-w-0 flex-1 border-base-content/15 bg-base-200 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary"
            placeholder="Answer in your own words"
            value={detail}
            disabled={disabled}
            onChange={(event) => setDetail(event.target.value)}
          />
          <button
            type="submit"
            className="os-agent-question__other-send btn btn-primary btn-sm shrink-0"
            disabled={disabled || !detail.trim()}
          >
            Send
          </button>
        </form>
      </div>

      {answered ? (
        <p className="os-agent-question__answered mt-2 text-xs opacity-85" data-testid="agent-question-answered">
          Answered.
        </p>
      ) : null}
      {onAnswer === null && !answered ? (
        <p
          className="os-agent-question__unreachable mt-2 text-xs opacity-85"
          data-testid="agent-question-unreachable"
        >
          This seat cannot be replied to from the chat. Answer it in the seat&apos;s own terminal to
          let it continue.
        </p>
      ) : null}
    </Card>
  )
}

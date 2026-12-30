import { useId, useState } from 'react'
import type { DecisionQuestion, DecisionStatus } from '../lib/decisionQuestion'

export type TeamSetupChoice = { goal: string; sequential: boolean }

const settledLabel = {
  answered: 'Answered',
  dismissed: 'Dismissed',
  replaced: 'Replaced',
}

export default function DecisionControls({ question, status, onAnswer, onDismiss, onReviewSetup }: {
  question: DecisionQuestion
  status?: DecisionStatus
  onAnswer: (text: string, setup?: TeamSetupChoice) => Promise<boolean>
  onDismiss: () => Promise<boolean>
  onReviewSetup?: (setup: TeamSetupChoice) => void
}) {
  const id = useId()
  const [choice, setChoice] = useState<number | null>(null)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const team = question.kind === 'team_setup'
  const saved = team && status?.state === 'answered'
    ? status.answer?.match(/^Team goal: ([\s\S]{1,4000})\nCollaboration: (Collaborate freely|Sequential handoffs)$/)
    : null
  const custom = choice === question.choices.length
  const disabled = status?.state !== 'pending' || busy
  const complete = choice !== null && (!(team || custom) || Boolean(text.trim()))

  async function act(action: () => Promise<boolean>) {
    if (disabled) return
    setBusy(true)
    setError(false)
    try {
      setError(!await action())
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  if (!status) return <p className="whitespace-pre-wrap break-words">{question.ask}</p>

  return (
    <form className="os-question-card"
      data-testid="decision-controls" onSubmit={event => {
        event.preventDefault()
        if (!complete || choice === null) return
        const label = question.choices[choice]
        void act(() => team
          ? onAnswer(`Team goal: ${text.trim()}\nCollaboration: ${label}`, { goal: text.trim(), sequential: choice === 1 })
          : onAnswer(custom ? text.trim() : label))
      }}>
      <fieldset disabled={disabled} className={`space-y-2 min-w-0 ${status.state !== 'pending' ? 'opacity-60' : ''}`}>
        <legend className="os-question-ask">{question.ask}</legend>
        {team && (
          <label className="block text-sm" htmlFor={id}>
            Team goal
            <textarea id={id} className="textarea textarea-bordered w-full" rows={2}
              maxLength={4000} value={text} onChange={event => setText(event.target.value)} />
          </label>
        )}
        <div className="flex flex-wrap gap-2">
          {[...question.choices, ...(!team ? [question.other] : [])].map((label, idx) => (
            <label className="os-question-choice flex items-center gap-2" key={idx}>
              <input type="radio" name={id} checked={choice === idx} onChange={() => setChoice(idx)} />
              {label}
            </label>
          ))}
        </div>
        {!team && custom && (
          <label className="block text-sm" htmlFor={id}>
            Custom response
            <textarea id={id} className="textarea textarea-bordered w-full" rows={2}
              maxLength={4000} value={text} onChange={event => setText(event.target.value)} />
          </label>
        )}
        <div className="flex flex-wrap gap-2">
          <button className="btn btn-primary btn-sm" type="submit" disabled={!complete}>
            {team ? 'Continue to roster' : 'Send answer'}
          </button>
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => void act(onDismiss)}>Dismiss</button>
        </div>
      </fieldset>
      {status?.state && status.state !== 'pending' && (
        <p className="whitespace-pre-wrap break-words text-sm" role="status">
          {settledLabel[status.state]}{status.answer ? ` · ${status.answer}` : ''}
        </p>
      )}
      {saved && onReviewSetup && (
        <button type="button" className="btn btn-outline btn-sm"
          onClick={() => onReviewSetup({ goal: saved[1], sequential: saved[2] === 'Sequential handoffs' })}>
          Review roster
        </button>
      )}
      {error && <p className="text-sm" role="status">Could not confirm. Your response is still here.</p>}
    </form>
  )
}

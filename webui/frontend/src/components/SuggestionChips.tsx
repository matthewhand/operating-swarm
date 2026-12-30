import type { SuggestionResult } from '../lib/suggestions'

/**
 * REQ-85: clickable suggestion chips. DaisyUI controls, not assistant bubbles.
 */

export function SuggestionChips({
  chips,
  disabled = false,
  variant,
  onChoose,
}: {
  chips: readonly string[]
  disabled?: boolean
  /** Roomy empty-chat box. Dock / in-thread chips omit this and keep the compact shared rule. */
  variant?: 'empty' | 'followup'
  onChoose: (value: string) => void
}) {
  if (chips.length === 0) return null
  return (
    <div
      className={variant ? `os-suggestion-chips os-suggestion-chips--${variant}` : 'os-suggestion-chips'}
      role="group"
      aria-label="Suggested messages"
      data-testid="suggestion-chips"
    >
      {chips.map((chip) => (
        <button
          key={chip}
          type="button"
          className="btn btn-soft btn-sm os-suggestion-chip"
          disabled={disabled}
          data-testid="suggestion-chip"
          data-suggestion-chip={chip}
          onClick={() => {
            if (disabled) return
            onChoose(chip)
          }}
        >
          {chip}
        </button>
      ))}
    </div>
  )
}


export function FollowupSuggestions({
  result,
  onChoose,
}: {
  result: SuggestionResult
  onChoose: (prompt: string) => void
}) {
  const decision = result.decision
  return (
    <div className="my-2 w-full max-w-xl space-y-2 px-1" data-testid="followup-suggestions">
      {decision ? (
        <section
          className="space-y-2 rounded-box border border-base-300 bg-base-200/40 p-3"
          aria-label={decision.heading}
          data-testid="suggestion-decision"
        >
          <p className="text-sm font-medium break-words">{decision.heading}</p>
          <ul className="grid grid-cols-1 gap-2 sm:grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))]">
            {decision.options.map(({ label, prompt }) => (
              <li key={label}>
                <button
                  type="button"
                  className="btn btn-outline min-h-11 h-auto w-full justify-start whitespace-normal break-words py-2 text-start"
                  data-testid="suggestion-decision-option"
                  onClick={() => onChoose(prompt)}
                >
                  {label}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <SuggestionChips chips={result.suggestions} variant="followup" onChoose={onChoose} />
      )}
    </div>
  )
}

import { useId } from 'react'
import { ListOrdered } from 'lucide-react'
import { supportsSequentialRun, type TeamRosterMember } from '../lib/teamRoster'

/**
 * The sequential-run switch for supported API and CLI roster members.
 *
 * "Sequential" means the members run **one at a time in roster order**, each
 * handed the replies of the members before it — it serialises *execution*, not
 * just the order the answers are shown in. With the switch off, one send fans
 * every member out concurrently and the roster order is cosmetic.
 *
 * Because the order decides the group's answer, the switch says so: moving a
 * member up the roster changes what the group replies, which is the same class
 * of consequence as the rail's Alt+Arrow reorder.
 *
 * The control renders only for a roster whose members the backend executor can
 * sequence: every member is either an API `blueprint:` seat or a `cli:` seat.
 * Other or malformed member sources hide this control without changing the
 * saved roster execution mode.
 *
 * A11y: a real `<button>` with `role="switch"` + `aria-checked`, so it is in
 * the tab order and Enter/Space activate it natively; the visible focus ring is
 * on the button rather than on the decorative DaisyUI toggle inside it.
 */
export interface TeamSequentialToggleProps {
  members: TeamRosterMember[]
  on: boolean
  onChange: (next: boolean) => void
}

export const SEQUENTIAL_TOGGLE_LABEL = 'Run members one at a time'

export const SEQUENTIAL_TOGGLE_HINT =
  'Members run top to bottom instead of all at once, and each one sees the ' +
  'replies before it. Supported for API (blueprint) and CLI members. ' +
  'Reordering the roster changes what the group answers.'

export default function TeamSequentialToggle({ members, on, onChange }: TeamSequentialToggleProps) {
  const hintId = useId()
  if (!supportsSequentialRun(members)) return null

  return (
    <div
      className="flex items-start gap-2 rounded-lg border border-base-300 bg-base-200/40 px-3 py-2"
      data-testid="team-sequential-toggle"
    >
      <ListOrdered className="mt-0.5 h-4 w-4 shrink-0 text-base-content/60" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label={SEQUENTIAL_TOGGLE_LABEL}
          aria-describedby={hintId}
          data-testid="team-sequential-switch"
          onClick={() => onChange(!on)}
          className="flex min-h-11 min-w-11 items-center gap-2 rounded text-left text-sm text-base-content transition-colors hover:text-base-content focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-base-100 motion-reduce:transition-none"
        >
          <input
            type="checkbox"
            className="toggle toggle-sm toggle-primary pointer-events-none"
            checked={on}
            readOnly
            tabIndex={-1}
            aria-hidden="true"
          />
          <span className="font-medium">{SEQUENTIAL_TOGGLE_LABEL}</span>
          <span className="text-xs font-semibold text-base-content/70">{on ? 'On' : 'Off'}</span>
        </button>
        <p id={hintId} className="mt-1 text-xs text-base-content/60" data-testid="team-sequential-hint">
          {SEQUENTIAL_TOGGLE_HINT}
        </p>
      </div>
    </div>
  )
}

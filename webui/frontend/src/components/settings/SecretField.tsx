/**
 * #1828 — the one write-only credential field.
 *
 * The whole design, in one sentence: **a labelled reveal exists only while the
 * operator is entering something; once it is stored there is nothing to reveal.**
 * So this component has two mutually exclusive faces and never renders both.
 *
 * ## What OpenRig stores
 *
 * Not a secret. A *credential reference*: the name of an environment variable
 * whose value the server reads. `POST /v1/llm-profiles/` takes `api_key_env`,
 * the server turns it into `${NAME}`, and no value crosses the wire in either
 * direction. That is the product decision and this ticket does not revisit it —
 * see `swarm.core.llm_profile_credentials`.
 *
 * Measured, because it is why this component looks the way it does: the API
 * refuses any credential value that is not a `${NAME}` reference with a 400
 * `plaintext_secret`, so the in-chat setup card's masked "API key" box could
 * never save what it collected. It is not a stored-secret surface with a missing
 * presence indicator; it was a field whose submit always failed.
 *
 * ## The two faces
 *
 * | face                   | what it renders                                        |
 * | ---------------------- | ------------------------------------------------------ |
 * | `configured`           | presence + the variable's name + when it was set        |
 * | `entering`             | the input, plus a reveal when `sensitive`                |
 *
 * `configured` renders **no input at all**. That is what makes "the value must
 * never reach the client after save" structural rather than a convention: there
 * is no element for the value to live in, and no reveal to disable.
 *
 * ## `sensitive`
 *
 * * `false` (default) — the field holds a credential **reference**, which is a
 *   variable name and not a secret. Unmasked, no reveal.
 * * `true` — the field holds a value the operator has just pasted and has **not**
 *   yet saved anywhere. Masked, with a labelled reveal, so a mis-paste is caught
 *   before it is committed. This is the only reveal in the component, and it only
 *   exists in this state.
 *
 * ## Accessibility
 *
 * * presence is never colour alone: a glyph **and** the words "Configured" /
 *   "Not configured" carry it, so it survives a monochrome render and a screen
 *   reader;
 * * the reveal is a real `<button>` with `aria-label`, `aria-pressed` and
 *   `title`, so its state is announced and it is keyboard reachable;
 * * the Replace disclosure is a `<button>` with `aria-expanded` /
 *   `aria-controls`, and it renders *after* the stored face, so the keyboard
 *   order for an operator who never opens it is the order they already know.
 *
 * ## Why `type="password"` and not a class swap
 *
 * OWUI's `SensitiveInput` masks with a deliberate class swap instead of
 * `type="password"` so browser autofill keeps working. That depends on
 * `-webkit-text-security`, which Firefox does not implement — a masked class
 * renders the value in cleartext there. Trading autofill for a cleartext secret
 * on one engine is the worse failure, so this masks with the type and keeps
 * `autoComplete="off"`. Raised in the PR body rather than chosen silently.
 */
import { useId, useState, type ReactNode } from 'react'
import { Eye, EyeOff, RotateCcw } from 'lucide-react'

export interface SecretFieldProps {
  /** Human label. Never a bare env-var name. */
  label: string
  /**
   * The credential reference — an environment variable *name*.
   *
   * This is the **editor's** value, and it is deliberately *not* what the
   * configured face displays: `storedEnvName` is. Conflating the two is how a
   * stored face ends up naming a vendor default while claiming to report what is
   * stored, and an operator then edits the wrong variable on the host.
   */
  value: string
  onChange: (value: string) => void
  /**
   * The reference the **server** reports as stored. Shown by the configured
   * face. Empty simply omits the name, never falls back to `value`.
   */
  storedEnvName?: string
  /** The conventional name for this vendor, as secondary hint text. */
  envHint?: string
  /** True when the server reports a stored credential. */
  configured: boolean
  /** ISO timestamp of the last set / rotation, when the server knows one. */
  setAt?: string | null
  /** Copy for the empty state: what a credential is for, and what it is not. */
  emptyState?: ReactNode
  /** True when the field holds a pasted value, so mask it and offer a reveal. */
  sensitive?: boolean
  disabled?: boolean
  /** Input `name`, so a form can address the control. */
  name: string
  testId?: string
}

/** `2026-09-30` from an ISO stamp; the raw text when it will not parse. */
export function formatSetAt(raw: string | null | undefined): string {
  const text = (raw || '').trim()
  if (!text) return ''
  const parsed = new Date(text)
  if (Number.isNaN(parsed.getTime())) return text
  return parsed.toISOString().slice(0, 10)
}

export default function SecretField({
  label,
  value,
  onChange,
  storedEnvName = '',
  envHint,
  configured,
  setAt,
  emptyState,
  sensitive = false,
  disabled = false,
  name,
  testId = 'secret-field',
}: SecretFieldProps) {
  const inputId = useId()
  const hintId = `${inputId}-hint`
  const editorId = `${inputId}-editor`
  // Rotation sits behind an explicit disclosure, not inline next to a working
  // field, so there is never a live input that might be saved by accident.
  const [replacing, setReplacing] = useState(false)
  const [revealed, setRevealed] = useState(false)
  const entering = replacing || !configured
  const stamp = formatSetAt(setAt)
  const masked = sensitive && !revealed

  const cancel = () => {
    // Nothing was submitted, so there is nothing to undo: back to the stored face
    // with the stored reference intact. This is the "aborted rotation preserves"
    // path on the client.
    setRevealed(false)
    setReplacing(false)
  }

  if (!entering) {
    return (
      <div className="space-y-1" data-testid={`${testId}-configured`}>
        {/* Presence is a glyph *and* a word. Colour alone fails a monochrome
            render; a bare icon fails a screen reader. The "no credential" case is
            rendered by the *list* row that owns the profile, not here: with no
            credential this field is in its entering face, offering to set one. */}
        <p
          className="flex flex-wrap items-center gap-1 text-sm"
          data-testid={`${testId}-presence`}
          data-configured="true"
        >
          <span aria-hidden="true">✓</span>
          <span className="font-medium">Configured</span>
          {storedEnvName ? (
            <code className="rounded bg-base-300 px-1 text-xs" data-testid={`${testId}-env`}>
              {storedEnvName}
            </code>
          ) : null}
        </p>
        <p className="text-xs text-base-content/60" data-testid={`${testId}-setat`}>
          {stamp
            ? `Last set ${stamp}. `
            : ''}
          The value is read from the server’s environment and is never sent back.
        </p>
        <button
          type="button"
          className="inline-flex items-center gap-1 text-xs underline-offset-2 hover:underline"
          aria-expanded={replacing}
          aria-controls={editorId}
          disabled={disabled}
          onClick={() => setReplacing(true)}
          data-testid={`${testId}-replace`}
        >
          <RotateCcw className="h-3 w-3" aria-hidden="true" />
          Replace
        </button>
      </div>
    )
  }

  return (
    <div className="space-y-1" id={editorId} data-testid={`${testId}-editor`}>
      {configured ? (
        <p className="text-xs text-base-content/70" data-testid={`${testId}-replace-notice`}>
          Replacing points this profile at a different environment variable. The
          current one keeps working until you save.
        </p>
      ) : (
        <p className="text-xs text-base-content/70" data-testid={`${testId}-empty`}>
          {emptyState ??
            'A credential is the name of an environment variable on this host. OpenRig reads the value from the server’s environment and never sends it back.'}
        </p>
      )}
      <div className="flex items-end gap-1">
        <div className="flex-1">
          <label htmlFor={inputId} className="mb-1 block text-sm font-medium">
            {label}
          </label>
          <input
            id={inputId}
            name={name}
            className="input input-bordered w-full"
            type={masked ? 'password' : 'text'}
            value={value}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={hintId}
            onChange={(event) => onChange(event.target.value)}
            data-testid={`${testId}-input`}
          />
        </div>
        {sensitive ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={revealed ? 'Hide pasted key' : 'Show pasted key'}
            aria-pressed={revealed}
            title={revealed ? 'Hide pasted key' : 'Show pasted key'}
            disabled={disabled}
            onClick={() => setRevealed((prev) => !prev)}
            data-testid={`${testId}-reveal`}
          >
            {revealed ? (
              <EyeOff className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Eye className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        ) : null}
      </div>
      <p id={hintId} className="text-xs text-base-content/60" data-testid={`${testId}-hint`}>
        {envHint
          ? `Conventional name: ${envHint}`
          : 'Environment variable name, e.g. VENDOR_API_KEY.'}
      </p>
      {configured ? (
        <button
          type="button"
          className="text-xs underline-offset-2 hover:underline"
          onClick={cancel}
          disabled={disabled}
          data-testid={`${testId}-cancel`}
        >
          Cancel
        </button>
      ) : null}
    </div>
  )
}
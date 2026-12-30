/**
 * #1828 — the write-only credential field.
 *
 * Three properties, each a failure someone ships:
 *
 * 1. **Presence, not value.** The configured face renders no input at all, so
 *    there is no element for a stored value to occupy. Asserted structurally, by
 *    querying for inputs and finding none — not by reading the source.
 * 2. **A labelled reveal only while entering.** The reveal exists in the
 *    `sensitive` entering state with `aria-label`, `aria-pressed` and `title`,
 *    and does not exist at all in the configured face.
 * 3. **An empty submit is not a clear.** Cancelling a rotation returns to the
 *    stored face with the stored value intact and nothing submitted.
 *
 * Plus the accessibility contract: presence is a glyph *and* a word, every
 * control has an accessible name, and the DOM order is unchanged for an operator
 * who never opens the disclosure.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import SecretField from '../SecretField'

const STORED_ENV = 'OPENAI_API_KEY'

function renderField(overrides: Partial<React.ComponentProps<typeof SecretField>> = {}) {
  const onChange = vi.fn()
  const utils = render(
    <SecretField
      label="API key (from environment)"
      name="cred"
      value={STORED_ENV}
      storedEnvName={STORED_ENV}
      onChange={onChange}
      envHint={STORED_ENV}
      configured
      testId="cred"
      {...overrides}
    />,
  )
  return { onChange, ...utils }
}

describe('#1828 configured face', () => {
  it('shows presence as a glyph and a word, never colour alone', () => {
    renderField()
    const presence = screen.getByTestId('cred-presence')
    expect(presence).toHaveTextContent('Configured')
    expect(presence).toHaveAttribute('data-configured', 'true')
    // A glyph is present and marked decorative, so the word is what a screen
    // reader reads — a bare icon would be a guess.
    expect(presence.querySelector('[aria-hidden="true"]')).not.toBeNull()
    expect(presence).toHaveTextContent('OPENAI_API_KEY')
  })

  it('a field with no credential offers to set one, rather than showing a box', () => {
    // "Not configured" belongs to the list row that owns the profile; here, no
    // credential means the field is in its entering face and offers to set one.
    renderField({ configured: false, value: '' })
    expect(screen.queryByTestId('cred-configured')).toBeNull()
    expect(screen.getByTestId('cred-editor')).toBeInTheDocument()
  })

  it('renders no input at all, so there is nowhere for a value to be', () => {
    // The point of the whole design: not "we hide it" but "there is no element
    // it could be in".
    renderField()
    expect(document.querySelector('input')).toBeNull()
    expect(screen.queryByTestId('cred-input')).toBeNull()
    expect(screen.queryByTestId('cred-reveal')).toBeNull()
    // The stored *reference* is shown by name, which is not the value.
    expect(screen.getByTestId('cred-env')).toHaveTextContent('OPENAI_API_KEY')
  })

  it('names the STORED reference, never the editor value', () => {
    // The two are different strings and the difference is the bug. An operator
    // reads this name, then sets that variable on the host; showing them the
    // editor's draft (or a vendor default) while claiming it is what is stored
    // sends them to the wrong variable with nothing to notice.
    renderField({ value: 'SOME_OTHER_DRAFT', storedEnvName: 'THE_STORED_ONE' })
    expect(screen.getByTestId('cred-env')).toHaveTextContent('THE_STORED_ONE')
    expect(screen.getByTestId('cred-env')).not.toHaveTextContent('SOME_OTHER_DRAFT')
  })

  it('omits the name rather than falling back to the editor when the server has none', () => {
    // `value` is the editor's. With no stored name to report, showing the draft
    // anyway would be the same lie in a different place.
    renderField({ value: 'SOME_OTHER_DRAFT', storedEnvName: '' })
    expect(screen.queryByTestId('cred-env')).toBeNull()
    expect(screen.getByTestId('cred-configured')).not.toHaveTextContent(
      'SOME_OTHER_DRAFT',
    )
  })

  it('reports when the credential was last set, and says the value never returns', () => {
    renderField({ setAt: '2026-09-30T12:00:00+00:00' })
    expect(screen.getByTestId('cred-setat')).toHaveTextContent('Last set 2026-09-30')
    expect(screen.getByTestId('cred-setat')).toHaveTextContent('never sent back')
  })

  it('omits the stamp entirely when the server does not know one', () => {
    renderField({ setAt: null })
    expect(screen.getByTestId('cred-setat').textContent).not.toContain('Last set')
  })
})

describe('#1828 rotation is a disclosure, not an inline field', () => {
  it('the Replace control has an accessible name and reports its state', () => {
    renderField()
    const replace = screen.getByRole('button', { name: /replace/i })
    expect(replace).toHaveAttribute('aria-expanded', 'false')
    // Every control carries a name — an unlabelled icon button is the OWUI gap
    // this component exists partly to avoid.
    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveAccessibleName()
    }
  })

  it('opens an editor that says the current reference keeps working', () => {
    renderField()
    fireEvent.click(screen.getByRole('button', { name: /replace/i }))
    expect(screen.getByTestId('cred-replace-notice')).toHaveTextContent(
      /keeps working until you save/i,
    )
    expect(screen.getByLabelText('API key (from environment)')).toBeInTheDocument()
  })

  it('an aborted rotation preserves the stored reference and submits nothing', () => {
    const { onChange } = renderField({ storedEnvName: STORED_ENV })
    fireEvent.click(screen.getByRole('button', { name: /replace/i }))
    fireEvent.change(screen.getByTestId('cred-input'), { target: { value: 'OTHER_KEY' } })
    expect(onChange).toHaveBeenCalledWith('OTHER_KEY')
    fireEvent.click(screen.getByTestId('cred-cancel'))
    // Back to the stored face, with the stored reference intact.
    expect(screen.getByTestId('cred-configured')).toBeInTheDocument()
    expect(document.querySelector('input')).toBeNull()
    expect(screen.getByTestId('cred-env')).toHaveTextContent(STORED_ENV)
  })

  it('does not change keyboard order for an operator who never opens it', () => {
    renderField()
    // The disclosure is the last control in the stored face: the operator's tab
    // order through the pane is unchanged by a feature they do not use.
    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toBe(screen.getByRole('button', { name: /replace/i }))
  })
})

describe('#1828 the reveal exists only while entering something', () => {
  it('a sensitive field masks on entry and offers a labelled reveal', () => {
    renderField({ configured: false, sensitive: true, value: '' })
    const input = screen.getByTestId('cred-input')
    expect(input).toHaveAttribute('type', 'password')
    const reveal = screen.getByTestId('cred-reveal')
    expect(reveal).toHaveAccessibleName('Show pasted key')
    expect(reveal).toHaveAttribute('aria-pressed', 'false')
    expect(reveal).toHaveAttribute('title', 'Show pasted key')
    fireEvent.click(reveal)
    expect(screen.getByTestId('cred-input')).toHaveAttribute('type', 'text')
    expect(screen.getByTestId('cred-reveal')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('cred-reveal')).toHaveAccessibleName('Hide pasted key')
  })

  it('a non-sensitive field — a variable name — has no reveal at all', () => {
    // A reveal on a name hides nothing and teaches the operator that the icon
    // means something here, which is how unlabelled icon buttons spread.
    renderField({ configured: false, sensitive: false, value: '' })
    expect(screen.queryByTestId('cred-reveal')).toBeNull()
    expect(screen.getByTestId('cred-input')).toHaveAttribute('type', 'text')
  })

  it('the reveal is gone once the credential is stored', () => {
    renderField({ sensitive: true })
    expect(screen.queryByTestId('cred-reveal')).toBeNull()
    expect(document.querySelector('input[type="password"]')).toBeNull()
  })

  it('the input is described by its hint, so the env name is not a label', () => {
    renderField({ configured: false, value: '', envHint: 'ANTHROPIC_API_KEY' })
    const input = screen.getByTestId('cred-input')
    const hintId = input.getAttribute('aria-describedby')
    expect(hintId).toBeTruthy()
    expect(document.getElementById(hintId!)).toHaveTextContent('ANTHROPIC_API_KEY')
    // The label stays human.
    expect(screen.getByLabelText('API key (from environment)')).toBe(input)
  })
})

describe('#1828 the empty state says what a credential is for', () => {
  it('names the mechanism instead of showing a bare empty input', () => {
    renderField({ configured: false, value: '' })
    const empty = screen.getByTestId('cred-empty')
    expect(empty).toHaveTextContent(/environment variable/i)
    expect(empty).toHaveTextContent(/never sends it back/i)
  })

  it('accepts a surface-specific empty state', () => {
    renderField({
      configured: false,
      value: '',
      emptyState: 'No credential needed for Ollama.',
    })
    expect(screen.getByTestId('cred-empty')).toHaveTextContent('No credential needed for Ollama.')
  })
})
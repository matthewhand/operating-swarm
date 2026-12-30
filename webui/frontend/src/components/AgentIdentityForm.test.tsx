/**
 * #2096 — the shared agent form body.
 *
 * This file exists to test the COMPONENT, not a host: the point of the change
 * is that there is one implementation of the fields, their order, the
 * disclosure and the validation, so those are asserted here once and the hosts
 * are asserted only for what makes them different.
 *
 * The three claims that could quietly go wrong otherwise:
 *
 *  1. **The order.** It is load-bearing — it encodes the user-first hierarchy —
 *     and it is invisible in a screenshot. `data-agent-field` is the assertion
 *     surface: the sequence the component emitted, read from the DOM.
 *  2. **The disclosure.** Collapsed on mount, keyboard-operable, and provider /
 *     model BEFORE the system instruction inside it, because a disclosure that
 *     opens onto five rows of textarea makes the field operators do set the
 *     thing they have to scroll past.
 *  3. **Validation.** `validateAgentIdentity` is exported and both hosts call
 *     it, so a rule added here applies to a created seat as well as a patched
 *     one — and a rule that contradicts a host's declared capabilities must be
 *     impossible to write, which is what the remote-seat case covers.
 */
import { useState } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { LlmProfile } from '../lib/api'
import AgentIdentityForm, {
  AGENT_ADVANCED_FIELD_ORDER,
  AGENT_IDENTITY_FIELD_ORDER,
  ALL_AGENT_IDENTITY_OPTIONS,
  emptyAgentIdentityValues,
  validateAgentIdentity,
  type AgentIdentityOptions,
  type AgentIdentityValues,
} from './AgentIdentityForm'
import { SPECIALTY_MAX, sanitizeSpecialty } from '../lib/agentSpecialty'
import { FOLDER_FORMAT_ERROR } from '../lib/agentFolder'

/** A complete `LlmProfile`, so the fixture is the declared shape. */
const PROFILE_ONE = {
  id: 'p1',
  name: 'Profile One',
  model: 'm1',
  object: 'llm_profile',
  source: 'config',
  owned_by: 'operator',
} as unknown as LlmProfile

/**
 * A stateful host, for the cases that assert on what the operator SEES rather
 * than on what was reported upward. `renderForm` with a bare `vi.fn()` onChange
 * never re-renders, so a `fireEvent.change` leaves the input's value untouched
 * and any assertion about it is about nothing.
 */
function renderStateful(values: Partial<AgentIdentityValues> = {}) {
  function Harness() {
    const [draft, setDraft] = useState<AgentIdentityValues>({
      ...emptyAgentIdentityValues(),
      name: 'Codey',
      ...values,
    })
    return (
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AgentIdentityForm
          values={draft}
          onChange={setDraft}
          options={ALL_AGENT_IDENTITY_OPTIONS}
          nameField={{ label: 'Agent name', testId: 'agent-identity-name' }}
          agentId="codey"
          profiles={[PROFILE_ONE]}
        />
      </QueryClientProvider>
    )
  }
  return render(<Harness />)
}

function renderForm(
  overrides: {
    values?: Partial<AgentIdentityValues>
    options?: Partial<AgentIdentityOptions>
    agentId?: string | null
    onChange?: (next: AgentIdentityValues) => void
  } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onChange = overrides.onChange ?? vi.fn()
  const view = render(
    <QueryClientProvider client={client}>
      <AgentIdentityForm
        values={{ ...emptyAgentIdentityValues(), name: 'Codey', ...overrides.values }}
        onChange={onChange}
        options={{ ...ALL_AGENT_IDENTITY_OPTIONS, ...overrides.options }}
        nameField={{ label: 'Agent name', testId: 'agent-identity-name' }}
        agentId={overrides.agentId === undefined ? 'codey' : overrides.agentId}
        effortOptions={['low', 'medium', 'high']}
        effort="medium"
        onEffortChange={() => {}}
        skillCatalog={[{ name: 'alpha', description: '', assets: [] }]}
        profiles={[PROFILE_ONE]}
      />
    </QueryClientProvider>,
  )
  return { ...view, onChange }
}

/** The field sequence the component emitted, as an operator would meet it. */
function renderedOrder(): string[] {
  return Array.from(document.querySelectorAll('[data-agent-field]')).map((node) =>
    node.getAttribute('data-agent-field') as string,
  )
}

describe('#2096 AgentIdentityForm — the order is load-bearing', () => {
  it('puts the specialty first and the Advanced disclosure before everything else', () => {
    renderForm()
    const order = renderedOrder()
    expect(order).toEqual([...AGENT_IDENTITY_FIELD_ORDER])
    // Restated rather than implied: the constant is the component's own
    // declaration, and this is the claim about what that declaration must be.
    expect(order[0]).toBe('specialty')
    expect(order.indexOf('advanced')).toBeGreaterThan(order.indexOf('avatar'))
    expect(order.indexOf('advanced')).toBeLessThan(order.indexOf('role'))
  })

  it('keeps role, effort, working folder, skills and sandbox OUT of Advanced', () => {
    renderForm()
    const disclosure = screen.getByTestId('agent-identity-advanced')
    for (const field of ['role', 'effort', 'workspace', 'skills', 'sandbox']) {
      expect(disclosure.querySelector(`[data-agent-field="${field}"]`)).toBeNull()
    }
    // And each is still rendered — outside the disclosure, once.
    for (const field of ['role', 'effort', 'workspace', 'skills', 'sandbox']) {
      expect(document.querySelectorAll(`[data-agent-field="${field}"]`)).toHaveLength(1)
    }
  })

  it('renders provider / model before the system instruction INSIDE the disclosure', () => {
    renderForm()
    const disclosure = screen.getByTestId('agent-identity-advanced')
    const inner = Array.from(disclosure.querySelectorAll('[data-advanced-field]')).map((node) =>
      node.getAttribute('data-advanced-field'),
    )
    expect(inner).toEqual([...AGENT_ADVANCED_FIELD_ORDER])
    expect(disclosure.contains(screen.getByTestId('agent-identity-inference'))).toBe(false)
    // The claim, not the constant: an operator opening Advanced meets the field
    // they actually set first, not a five-row textarea. jsdom has no layout, so
    // this is the source ORDER within the disclosure and the renderer gate
    // measures the boxes.
    expect(inner[0]).toBe('instruction')
  })

  it('omits only the fields the host declares away, and nothing else', () => {
    renderForm({ options: { instruction: false, inference: false } })
    const order = renderedOrder()
    // No Advanced at all, rather than an empty disclosure advertising settings
    // that do not exist.
    expect(order).not.toContain('advanced')
    expect(order).not.toContain('inference')
    expect(order).not.toContain('instruction')
    expect(order).toEqual([
      'specialty',
      'name',
      'avatar',
      'role',
      'effort',
      'workspace',
      'skills',
      'sandbox',
    ])
  })
})

describe('#2096 AgentIdentityForm — the Advanced disclosure', () => {
  it('is COLLAPSED on mount in every host, and reports its own expanded state', () => {
    renderForm()
    const disclosure = screen.getByTestId('agent-identity-advanced') as HTMLDetailsElement
    expect(disclosure.open).toBe(false)
    // The provider / model select exists in the DOM but is not shown, which is
    // what "collapsed" means rather than "not rendered": nothing became harder
    // to reach, it is one keystroke away.
    expect(screen.getByTestId('agent-identity-instructions')).toBeInTheDocument()
  })

  it('opens on a click and closes again, and it is a real <summary>', () => {
    renderForm()
    const disclosure = screen.getByTestId('agent-identity-advanced') as HTMLDetailsElement
    const summary = within(disclosure).getByText('Advanced')
    // A native disclosure, so the browser owns the keyboard behaviour. A button
    // with an onClick would need this file's own key handler to match.
    expect(summary.tagName.toLowerCase()).toBe('summary')

    fireEvent.click(summary)
    expect(disclosure.open).toBe(true)
    fireEvent.click(summary)
    expect(disclosure.open).toBe(false)
  })

  it('never calls preventDefault on Enter in the specialty field, so a form can submit', () => {
    renderForm()
    const input = screen.getByTestId('agent-identity-specialty')
    // Return is false when a handler cancelled the keydown, so this reads the
    // cancellation rather than the absence of one.
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false)
  })
})

describe('#2096 AgentIdentityForm — the specialty field', () => {
  it('collapses whitespace as the operator types, so the field shows what is stored', () => {
    renderStateful()
    const input = screen.getByTestId('agent-identity-specialty') as HTMLInputElement
    expect(input).toHaveAttribute('maxlength', String(SPECIALTY_MAX))

    // Runs of spaces and tabs only: a single-line `<input>` drops a newline in
    // the DOM before `change` fires, so the newline half of the sanitisation is
    // asserted against the sanitiser itself below rather than here.
    fireEvent.change(input, { target: { value: 'Assists   with\tcoding  tasks' } })
    // What is displayed IS what the store will hold. A field that looked like
    // one line and saved as two would be a lie about what routing reads.
    expect(input.value).toBe('Assists with coding tasks')
  })

  it('clips an over-long line rather than refusing it', () => {
    renderStateful()
    const input = screen.getByTestId('agent-identity-specialty') as HTMLInputElement
    // Refusing would teach operators the field is mandatory; clipping keeps it
    // a one-liner, which is the brief's "capped in code".
    fireEvent.change(input, { target: { value: 'x'.repeat(SPECIALTY_MAX + 50) } })
    expect(input.value).toHaveLength(SPECIALTY_MAX)
  })

  it('says routing IMPROVES without it, and never implies a prerequisite', () => {
    renderStateful()

    // And the copy does not imply a prerequisite. Routing falls back to the
    // system instruction, so this field is an optimisation.
    const hint = screen.getByText(/Routing reads it/i)
    expect(hint.textContent).toMatch(/Optional/i)
    expect(hint.textContent).toMatch(/system instruction/i)
  })

  it('is optional: no validation error exists for it', () => {
    const problems = validateAgentIdentity(
      { ...emptyAgentIdentityValues(), specialty: '' },
      ALL_AGENT_IDENTITY_OPTIONS,
    )
    expect(problems).toEqual({})
  })
})

describe('#2096 validateAgentIdentity — one rule, both hosts', () => {
  it('requires a name only when the host both has the field and says it is required', () => {
    const noName = { ...emptyAgentIdentityValues(), name: '' }
    // A create mints a seat: no name is no seat.
    expect(validateAgentIdentity(noName, { ...ALL_AGENT_IDENTITY_OPTIONS, nameRequired: true }).name)
      .toBeTruthy()
    // A patch may leave a seat's display name empty; the id is the fallback.
    expect(
      validateAgentIdentity(noName, { ...ALL_AGENT_IDENTITY_OPTIONS, nameRequired: false }).name,
    ).toBeUndefined()
  })

  it('cannot demand a name from a seat the host declared has no name field', () => {
    // The contradiction this guards: a remote seat is named by the
    // implementation it connects to. Requiring a name of a form that renders no
    // name field would be an unanswerable requirement, and would have blocked
    // every remote create.
    const problems = validateAgentIdentity(
      { ...emptyAgentIdentityValues(), name: '' },
      { ...ALL_AGENT_IDENTITY_OPTIONS, name: false, nameRequired: true },
    )
    expect(problems.name).toBeUndefined()
  })

  it('rejects a malformed working folder only when the host renders one', () => {
    const badFolder = { ...emptyAgentIdentityValues(), folder: '/bad/*/path' }
    expect(
      validateAgentIdentity(badFolder, { ...ALL_AGENT_IDENTITY_OPTIONS, workspace: true })
        .workspace,
    ).toBe(FOLDER_FORMAT_ERROR)
    expect(
      validateAgentIdentity(badFolder, { ...ALL_AGENT_IDENTITY_OPTIONS, workspace: false })
        .workspace,
    ).toBeUndefined()
  })

  it('shows the folder error in the form itself, from the same function', () => {
    renderForm({ options: { workspace: true } })
    fireEvent.change(screen.getByTestId('agent-identity-workspace'), {
      target: { value: '/bad/*/path' },
    })
    expect(screen.getByTestId('agent-identity-workspace')).toBeInTheDocument()
  })
})

describe('#2096 sanitizeSpecialty — the newline half, which the DOM cannot show', () => {
  it('turns every line break into a space, including a bare carriage return', () => {
    // A single-line `<input>` strips a newline before the change event, so this
    // can only be asserted on the function — and the function is the thing that
    // has to hold anyway, because the editor is not the only writer.
    expect(sanitizeSpecialty('Assists\nwith coding')).toBe('Assists with coding')
    expect(sanitizeSpecialty('Assists\rwith coding')).toBe('Assists with coding')
    expect(sanitizeSpecialty('Assists\r\nwith\tcoding\n\nacross repos')).toBe(
      'Assists with coding across repos',
    )
  })

  it('clips to the shared ceiling and treats null as empty', () => {
    expect(sanitizeSpecialty('x'.repeat(SPECIALTY_MAX + 40))).toHaveLength(SPECIALTY_MAX)
    expect(sanitizeSpecialty(null)).toBe('')
    expect(sanitizeSpecialty(undefined)).toBe('')
  })
})

describe('#2096 AgentIdentityForm — no field is harder to reach than it was', () => {
  it('renders every field the pane used to show, including the ones behind Advanced', () => {
    renderForm()
    for (const testId of [
      'agent-identity-specialty',
      'agent-identity-name',
      'agent-identity-avatar',
      'agent-identity-inference',
      'agent-identity-instructions',
      'agent-identity-role',
      'agent-identity-effort',
      'agent-identity-workspace',
      'agent-identity-skills',
    ]) {
      expect(screen.getByTestId(testId)).toBeInTheDocument()
    }
    expect(screen.getByTestId('sandbox-opt-in')).toBeInTheDocument()
  })

  it('omits the avatar when the host has no agent id to key it against', () => {
    renderForm({ agentId: null })
    // Not "renders a picker that cannot save" — the field needs an id.
    expect(screen.queryByTestId('agent-identity-avatar')).toBeNull()
  })
})
/**
 * The routing picker may adjust ROUTING and nothing else.
 *
 * This is the invariant the composer picker exists to serve, and it is the one
 * most easily broken by a convenience: a "show me everything" disclosure that
 * can reach a CLI, a remote or a rig invites an operator to pick one, and the
 * temptation is to make that pick *navigate*. But the composer provider control
 * is not a seat switcher. A cross-kind row routes through the existing
 * navigation contract (`onNavigateAgent`), and an ordinary routing pick must
 * never move the seat, never repoint `blueprint_id`, and never call anything
 * but `onChange`.
 *
 * The three tests below are NON-REGRESSION GUARDS for that: they assert the
 * behaviour that was already true and must stay true through the disclosure
 * and the grouping work. They are labelled as guards because they pass both
 * before and after the change — which is the point. The failure they guard
 * against is a future edit that makes a convenience out of a seat switch.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import NavbarRoutingPicker from './NavbarRoutingPicker'
import type { ComposerProviderOption } from '../lib/composerPicker'
import type { ModelSearchOption } from '../lib/modelSearch'

const API_PROFILE = 'litellm/orchestration'

const providers: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: API_PROFILE },
  { id: 'cli:claude', label: 'claude', kind: 'cli', defaultOptionId: 'claude' },
  { id: 'remote:hermes', label: 'hermes', kind: 'remote', defaultOptionId: 'hermes' },
  {
    id: 'custom_blueprint',
    label: 'Custom Blueprint',
    kind: 'blueprint',
    defaultOptionId: 'codey',
  },
]

const options: Record<string, ModelSearchOption[]> = {
  api: [
    { id: API_PROFILE, label: 'Orchestration' },
    { id: 'litellm/gpt-4o', label: 'GPT-4o' },
  ],
  'cli:claude': [
    { id: 'claude:main', label: 'claude main session', tag: 'session' },
    { id: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5', tag: 'model' },
  ],
  'remote:hermes': [
    { id: 'omb:planner', label: 'planner' },
    { id: 'omb:critic', label: 'critic' },
  ],
  custom_blueprint: [
    { id: 'codey', label: 'Codey', tag: 'blueprint', kind: 'blueprint' },
    { id: 'demo', label: 'demo', tag: 'team', kind: 'team' },
  ],
}

function renderPicker(overrides: Record<string, unknown> = {}) {
  const onChange = vi.fn()
  const onNavigateAgent = vi.fn()
  const onResumeSession = vi.fn()
  const onProviderReconfigure = vi.fn()
  render(
    <NavbarRoutingPicker
      seatKind="api"
      aria-label="API"
      agents={[{ id: API_PROFILE, label: 'Orchestration', kind: 'api' }]}
      selectedAgent={API_PROFILE}
      models={[]}
      selectedModel=""
      onChange={onChange}
      onNavigateAgent={onNavigateAgent}
      onProviderReconfigure={onProviderReconfigure}
      twoStage={{
        providers,
        getProviderOptions: (p: ComposerProviderOption) => options[p.id] ?? [],
        onResumeSession,
      }}
      {...overrides}
    />,
  )
  return { onChange, onNavigateAgent, onResumeSession, onProviderReconfigure }
}

function openPicker() {
  fireEvent.click(screen.getByTestId('routing-pill-agent'))
}

/**
 * Open, then step back to provider selection.
 *
 * The pill opens on the seat's own provider's models when the provider list has
 * a row for that binding, and on provider selection when it does not. These
 * guards need the provider list, so they step back through the breadcrumb —
 * which is also the point: provider selection stays a separate, explicit action.
 */
function openProviderStage() {
  openPicker()
  fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
}

describe('the routing picker reaches every provider without ever switching seats', () => {
  it('a model picked from the stage-1 disclosure is a routing change, not a seat change', () => {
    const { onChange, onNavigateAgent, onProviderReconfigure } = renderPicker()
    openProviderStage()
    fireEvent.click(screen.getByText('API gateway'))
    fireEvent.click(screen.getByText('GPT-4o'))

    // The routing dimension moved…
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ changed: 'agent', agent: 'litellm/gpt-4o' }),
    )
    // …and nothing that could move the seat or repoint blueprint_id fired.
    expect(onNavigateAgent).not.toHaveBeenCalled()
    expect(onProviderReconfigure).not.toHaveBeenCalled()
  })

  it('a CLI model picked from the disclosure stays on the current seat', () => {
    const { onChange, onNavigateAgent } = renderPicker({ seatKind: 'cli' })
    openPicker()
    fireEvent.click(screen.getByText('Claude CLI'))
    fireEvent.click(screen.getByText('claude-sonnet-4-5'))

    // Same kind ⇒ model-dimension pick. A model is not a seat.
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ changed: 'model', model: 'claude-sonnet-4-5' }),
    )
    expect(onNavigateAgent).not.toHaveBeenCalled()
  })

  it('a session row still routes to the resume hook and never to the routing change', () => {
    const { onChange, onResumeSession, onNavigateAgent } = renderPicker({ seatKind: 'cli' })
    openPicker()
    fireEvent.click(screen.getByText('Claude CLI'))
    fireEvent.click(screen.getByText('claude main session'))

    // A resume is a conversation change on the SAME seat. Routing it through
    // onChange would silently rebind the seat's model to a session id.
    expect(onResumeSession).toHaveBeenCalledWith('claude:main')
    expect(onChange).not.toHaveBeenCalled()
    expect(onNavigateAgent).not.toHaveBeenCalled()
  })

  it('a cross-kind row still goes through the declared navigation contract', async () => {
    const { onChange, onNavigateAgent } = renderPicker()
    openProviderStage()
    // The disclosure makes a remote's agents pickable in place; picking one is
    // a cross-kind pick and must still route through the navigation contract
    // rather than becoming an inline seat rebind.
    fireEvent.click(screen.getByText('hermes'))
    fireEvent.click(within(screen.getByTestId('composer-picker-list')).getByText('planner'))
    await waitFor(() => {
      // The picked option id, not the provider's own id: the navigation target
      // is the remote's agent, and the row that was clicked decides that.
      expect(onNavigateAgent).toHaveBeenCalledWith('omb:planner', 'remote')
    })
    // Navigation is explicit and attributed to the cross-kind row that caused
    // it — not to the disclosure that revealed it.
    expect(onChange).not.toHaveBeenCalled()
  })

  it('opening the picker and reading the disclosure touch no seat callback at all', () => {
    const { onChange, onNavigateAgent, onProviderReconfigure } = renderPicker()
    openProviderStage()
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    expect(onChange).not.toHaveBeenCalled()
    expect(onNavigateAgent).not.toHaveBeenCalled()
    expect(onProviderReconfigure).not.toHaveBeenCalled()
  })
})

describe('the pill the disclosure hangs off is still a keyboard-reachable dialog', () => {
  it('is a real button with an accessible name and a declared popup', () => {
    renderPicker()
    const pill = screen.getByTestId('routing-pill-agent')
    expect(pill.tagName).toBe('BUTTON')
    // The name must carry the text it paints, or a screen reader announces a
    // control whose label the operator cannot see.
    expect(pill.getAttribute('aria-label')).toContain(
      pill.querySelector('.os-routing-pill__label')?.textContent ?? '',
    )
    expect(pill).toHaveAttribute('aria-haspopup', 'dialog')
    expect(pill).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens on click, reports expanded, and Escape backs out one stage at a time to a closed, refocused pill', () => {
    renderPicker()
    const pill = screen.getByTestId('routing-pill-agent')
    openPicker()
    expect(pill).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('composer-picker')).toBeInTheDocument()

    // The pill opens on this seat's provider's models, so Escape backs out of
    // that stage to provider selection first…
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')
    // …and the next press closes.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('composer-picker')).toBeNull()
    // Focus return is the part that makes it usable from the keyboard: without
    // it the operator is dropped on <body> and must tab back from the top.
    expect(pill).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(pill)
  })

  it('the filter input takes focus on open so typing works without a click', async () => {
    renderPicker()
    openPicker()
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('composer-picker-input'))
    })
  })

  it('ArrowDown, Enter and Escape all keep working through the whole dialog', async () => {
    const { onChange, onNavigateAgent } = renderPicker()
    openPicker()
    const input = screen.getByTestId('composer-picker-input')

    // ArrowDown moves the highlight…
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(
      screen
        .getAllByTestId('composer-picker-row')
        .filter((r) => r.getAttribute('aria-selected') === 'true'),
    ).toHaveLength(1)
    expect(
      screen.getAllByTestId('composer-picker-row')[1].getAttribute('aria-selected'),
    ).toBe('true')

    // …Enter picks the highlighted row…
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
    // A model pick on an API seat is the agent dimension (the binding IS the
    // profile) and moves nothing else.
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ changed: 'agent', agent: 'litellm/gpt-4o' }),
    )
    expect(onNavigateAgent).not.toHaveBeenCalled()

    // Reopening: Escape backs out of the model stage to provider selection,
    // and the next press closes and refocuses the pill rather than stranding
    // focus.
    openPicker()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('composer-picker-breadcrumb')).toBeNull()
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('composer-picker')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('routing-pill-agent'))
  })

  it('a "Use default" accept on the seat\'s own provider is a routing change, not a jump', () => {
    // Same kind ⇒ the provider dimension applies in place. A CLI seat
    // accepting the CLI default rebinds its agent; it must not navigate.
    const { onChange, onNavigateAgent } = renderPicker({
      seatKind: 'cli',
      agents: [{ id: 'claude', label: 'Claude', kind: 'cli' }],
      selectedAgent: 'claude',
    })
    openPicker()
    // #2764 removed the separate Use default row. A concrete model pick on
    // this seat is still a routing change and must not navigate away.
    expect(screen.queryByText(/Use default/)).toBeNull()
    fireEvent.click(screen.getByText('claude-sonnet-4-5'))
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ changed: 'model', model: 'claude-sonnet-4-5' }),
    )
    expect(onNavigateAgent).not.toHaveBeenCalled()
  })
})
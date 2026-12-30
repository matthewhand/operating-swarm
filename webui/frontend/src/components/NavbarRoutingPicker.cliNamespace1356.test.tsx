/**
 * #1356 — a CLI seat lists the selected CLI provider's models only. API /
 * LiteLLM profile ids are a different namespace and must never be offered to a
 * CLI seat (they would fail at `<cli> --model`).
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import NavbarRoutingPicker from './NavbarRoutingPicker'

describe('#1356 NavbarRoutingPicker — CLI model namespace', () => {
  it('never lists an API/LiteLLM profile id on a CLI seat', () => {
    render(
      <NavbarRoutingPicker
        seatKind="cli"
        aria-label="CLI"
        agents={[{ id: 'opencode', label: 'opencode', kind: 'cli' }]}
        selectedAgent="opencode"
        models={['opencode-go/x', 'litellm/orchestration']}
        selectedModel=""
        foreignModelIds={['litellm/orchestration']}
        onChange={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId('routing-pill-agent'))
    expect(screen.getByTestId('os-model-row-opencode-go/x')).toBeInTheDocument()
    expect(screen.queryByTestId('os-model-row-litellm/orchestration')).toBeNull()
  })

  it('an API seat is unaffected (its profile ids are its own namespace)', () => {
    render(
      <NavbarRoutingPicker
        seatKind="api"
        aria-label="API"
        agents={[{ id: 'codey', label: 'Codey', kind: 'api' }]}
        selectedAgent="codey"
        models={['litellm/orchestration']}
        selectedModel="litellm/orchestration"
        foreignModelIds={['litellm/orchestration']}
        onChange={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId('routing-pill-agent'))
    expect(screen.getByTestId('os-model-row-litellm/orchestration')).toBeInTheDocument()
  })

  it('the two-stage CLI provider drops API profile ids from its model rows', () => {
    render(
      <NavbarRoutingPicker
        seatKind="cli"
        aria-label="CLI"
        agents={[{ id: 'opencode', label: 'opencode', kind: 'cli' }]}
        selectedAgent="opencode"
        models={['opencode-go/x']}
        selectedModel=""
        foreignModelIds={['litellm/orchestration']}
        twoStage={{
          providers: [{ id: 'cli:opencode', label: 'opencode', kind: 'cli' }],
          getProviderOptions: () => [
            { id: 'opencode-go/x', label: 'opencode-go/x', tag: 'model' as const },
            { id: 'litellm/orchestration', label: 'litellm/orchestration', tag: 'model' as const },
            { id: 'sess-1', label: 'session 1', tag: 'session' as const },
          ],
        }}
        onChange={vi.fn()}
      />,
    )
    // The chip opens on this CLI's own rows, so the namespace guard is applied
    // where the operator lands first — no provider selection needed to see it.
    fireEvent.click(screen.getByTestId('routing-pill-agent'))
    expect(screen.getAllByText('opencode-go/x').length).toBeGreaterThan(0)
    expect(screen.queryByText('litellm/orchestration')).toBeNull()
    // A conversation is not a model, so the model stage never offers one.
    // Resuming stays in the navbar session switcher, and provider selection
    // still lists the session row where it is resumable.
    expect(screen.queryByText('session 1')).toBeNull()
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    fireEvent.click(screen.getByText('Opencode CLI'))
    expect(screen.getByText('session 1')).toBeInTheDocument()
  })
})

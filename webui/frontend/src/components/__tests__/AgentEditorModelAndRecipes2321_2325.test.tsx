import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentEditor from '../AgentEditor'
import { ToastProvider } from '../DaisyUI'
import { assignedBlueprintId, saveAgentEdit } from '../../lib/agentEdits'

const MOCK_BLUEPRINTS = [
  {
    id: 'researcher-alpha',
    object: 'blueprint',
    name: 'Researcher',
    role: 'researcher',
    description: 'Alpha deep search agent',
    source: 'system',
    kind: 'api',
    tags: [],
    required_mcp_servers: [],
    installed: true,
    compiled: true,
  },
  {
    id: 'researcher-beta',
    object: 'blueprint',
    name: 'Researcher',
    role: 'researcher',
    description: 'Beta web scrape agent',
    source: 'workspace',
    kind: 'api',
    tags: [],
    required_mcp_servers: [],
    installed: true,
    compiled: true,
  },
  {
    id: 'coder-bot',
    object: 'blueprint',
    name: 'Software Engineer',
    role: 'coder',
    description: 'Code synthesis and refactoring',
    source: 'system',
    kind: 'api',
    tags: [],
    required_mcp_servers: [],
    installed: true,
    compiled: true,
  },
]

function json(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

describe('AgentEditor #2321 & #2325', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
      },
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/v1/blueprints/')) {
          return json({ data: MOCK_BLUEPRINTS })
        }
        if (url.includes('/v1/skills')) {
          return json({ data: [] })
        }
        if (url.includes('/v1/models')) {
          return json({ data: [] })
        }
        if (url.includes('/v1/llm-profiles')) {
          return json({ profiles: [], default_llm_profile: 'default' })
        }
        return json({})
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps model controls primary and puts skills under compact disclosure (#2321)', async () => {
    saveAgentEdit('researcher-alpha', { name: 'Alpha Agent' })

    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <AgentEditor isOpen agentId="researcher-alpha" onClose={() => {}} />
        </ToastProvider>
      </QueryClientProvider>,
    )

    // Switch to Model / Provider tab
    const modelTab = screen.getByRole('tab', { name: 'Model / Provider' })
    fireEvent.click(modelTab)

    // Primary controls are immediately present
    expect(screen.getByTestId('blueprint-chooser-container')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Blueprint' })).toBeInTheDocument()

    // Switch to Connectors tab where Skills & Packs is rendered as a compact disclosure (#2564)
    fireEvent.click(screen.getByRole('tab', { name: 'Connectors' }))
    const skillsDisclosure = screen.getByTestId('agent-skills-section')
    expect(skillsDisclosure).toBeInTheDocument()
    expect(skillsDisclosure).toHaveTextContent('Skills & Packs')
    expect(skillsDisclosure).toHaveTextContent(/Custom instructions, library attachments/i)

    // Manage skills toggle button exists
    const toggleBtn = screen.getByTestId('toggle-skills-manager')
    expect(toggleBtn).toHaveTextContent('Manage skills')

    // Toggling open reveals full skills editor
    fireEvent.click(toggleBtn)
    expect(screen.getByTestId('agent-skills-expanded')).toBeInTheDocument()
  })

  it('searches colliding blueprint labels and commits the original id (#2325)', async () => {
    saveAgentEdit('researcher-alpha', { name: 'Custom Name' })

    const view = render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <AgentEditor isOpen agentId="researcher-alpha" onClose={() => {}} />
        </ToastProvider>
      </QueryClientProvider>,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Model / Provider' }))
    const trigger = await screen.findByRole('button', { name: 'Blueprint' })
    await waitFor(() => expect(trigger).toBeEnabled())
    expect(trigger).toHaveAttribute('data-recipe-id', 'researcher-alpha')
    fireEvent.click(trigger)

    const alpha = await screen.findByRole('option', { name: /Alpha deep search/ })
    const beta = screen.getByRole('option', { name: /Beta web scrape/ })
    expect(alpha).toHaveAttribute('data-agent-id', 'researcher-alpha')
    expect(beta).toHaveAttribute('data-agent-id', 'researcher-beta')
    expect(alpha.textContent).not.toBe(beta.textContent)
    const engineer = screen.getByRole('option', { name: /Software Engineer/ })
    expect(engineer.textContent).not.toContain('coder-bot')

    const search = screen.getByRole('combobox', { name: /Search Blueprint recipes/i })
    fireEvent.change(search, { target: { value: 'nonexistent-xyz' } })
    expect(screen.getByTestId('blueprint-recipe-nomatch')).toHaveTextContent('No matching recipes.')
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(trigger).toHaveAttribute('data-recipe-id', 'researcher-alpha')

    fireEvent.change(search, { target: { value: 'Beta web scrape' } })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(trigger).toHaveAttribute('data-recipe-id', 'researcher-alpha')
    fireEvent.keyDown(search, { key: 'Enter' })
    await waitFor(() => {
      expect(assignedBlueprintId('researcher-alpha')).toBe('researcher-beta')
    })
    view.unmount()
    expect(assignedBlueprintId('researcher-alpha')).toBe('researcher-beta')
  })
})

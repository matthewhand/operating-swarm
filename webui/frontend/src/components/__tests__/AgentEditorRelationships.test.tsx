import { fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ROLE_ASSIGNMENTS_CACHE_KEY,
  __resetRoleAssignmentsCacheForTests,
  flushRoleAssignmentsSync,
  loadRoleConsumers,
} from '../../lib/roleConsumers'
import type { Blueprint } from '../../lib/api'
import AgentEditor from '../AgentEditor'
import { ToastProvider } from '../DaisyUI'
import { OPEN_TEAM_COMPOSER_EVENT } from '../teamComposerKernel'

function blueprint(id: string, role: string, overrides: Partial<Blueprint> = {}): Blueprint {
  return {
    id, name: id, role, object: 'blueprint', description: '', abbreviation: null,
    required_mcp_servers: [], tags: [], installed: true, compiled: true, kind: 'api',
    ...overrides,
  }
}

const catalog = [
  blueprint('followups', 'suggestions', { name: 'Follow-up specialist' }),
  blueprint('support', 'primary', { name: 'Support' }),
  blueprint('uninstalled', 'suggestions', { installed: false }),
  blueprint('blocked', 'suggestions', { chat_ready: false }),
  blueprint('cli-source', 'suggestions', { kind: 'cli' }),
  blueprint('named-only', 'default', { name: 'Suggestions' }),
]

function mount(agentId = 'omp_agent') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AgentEditor isOpen agentId={agentId} agentName="OMP" initialSection="role" onClose={vi.fn()} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('AgentEditor consumer relationships', () => {
  beforeEach(() => {
    localStorage.clear()
    __resetRoleAssignmentsCacheForTests()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const body = url.includes('/v1/blueprints') && !url.includes('/source')
        ? { object: 'list', data: catalog }
        : { object: 'list', data: [] }
      return { ok: true, status: 200, json: async () => body } as Response
    }))
  })

  afterEach(async () => {
    await flushRoleAssignmentsSync()
    vi.unstubAllGlobals()
    __resetRoleAssignmentsCacheForTests()
    localStorage.clear()
  })

  it('adds and removes only the concrete OMP consumer using a genuinely configured Suggestions provider', async () => {
    localStorage.setItem(ROLE_ASSIGNMENTS_CACHE_KEY, JSON.stringify({
      followups: { suggestions: ['existing-consumer'], gate: ['peer'] },
      withdrawn: { suggestions: [] },
      elsewhere: { skeptic: ['existing-consumer'] },
    }))
    mount()
    const editor = screen.getByRole('dialog', { name: 'Edit OMP' })
    const relationships = within(editor).getByRole('region', { name: 'Relationships' })
    fireEvent.click(within(relationships).getByRole('button', { name: 'Add relationship' }))

    const picker = await screen.findByTestId('relationship-picker')
    const role = within(picker).getByLabelText('Relationship role')
    expect(role).toHaveValue('suggestions')
    const provider = await within(picker).findByRole('option', { name: 'Follow-up specialist' })
    expect(within(picker).getAllByRole('option').filter((option) => option.tagName !== 'OPTION')).toEqual([provider])
    fireEvent.click(provider)
    expect(loadRoleConsumers('followups', 'suggestions')).toEqual(['existing-consumer', 'omp_agent'])
    await within(relationships).findByText('Follow-up specialist · Suggestions')

    const openGroup = vi.fn()
    window.addEventListener(OPEN_TEAM_COMPOSER_EVENT, openGroup)
    try {
      fireEvent.click(within(relationships).getByRole('button', { name: 'Group chat with Follow-up specialist' }))
      expect(openGroup).toHaveBeenCalledWith(expect.objectContaining({
        detail: { memberIds: ['omp_agent', 'followups'] },
      }))
      expect(loadRoleConsumers('followups', 'suggestions')).toContain('omp_agent')
    } finally {
      window.removeEventListener(OPEN_TEAM_COMPOSER_EVENT, openGroup)
    }

    fireEvent.click(within(relationships).getByRole('button', { name: 'Remove Follow-up specialist as suggestions provider' }))
    expect(loadRoleConsumers('followups', 'suggestions')).toEqual(['existing-consumer'])
    expect(loadRoleConsumers('followups', 'gate')).toEqual(['peer'])
    expect(loadRoleConsumers('elsewhere', 'skeptic')).toEqual(['existing-consumer'])
    expect(JSON.parse(localStorage.getItem(ROLE_ASSIGNMENTS_CACHE_KEY) || '{}').withdrawn).toEqual({ suggestions: [] })
    expect(loadRoleConsumers('support', 'suggestions')).toEqual([])
  })

  it('explains the provider requirement when every available agent has another role', async () => {
    localStorage.setItem(ROLE_ASSIGNMENTS_CACHE_KEY, JSON.stringify({
      followups: { suggestions: ['omp_agent'] },
    }))
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Add relationship' }))
    const picker = await screen.findByTestId('relationship-picker')
    expect(within(picker).getByText(/Primary and Support keep their own roles/)).toBeInTheDocument()
    expect(within(picker).queryByRole('option', { name: 'Support' })).toBeNull()
  })

  it('requires a concrete CLI before offering relationship mutations', () => {
    mount('cli_agent')
    const relationships = screen.getByRole('region', { name: 'Relationships' })
    expect(within(relationships).getByText(/Open a specific CLI agent/)).toBeInTheDocument()
    expect(within(relationships).queryByRole('button', { name: 'Add relationship' })).toBeNull()
  })
})

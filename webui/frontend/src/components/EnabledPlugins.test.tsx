import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EnabledPlugins } from './EnabledPlugins'
import ComposerPluginsBadge from './ComposerPluginsBadge'
import { CURRENT_AGENT_STORAGE_KEY, publishCurrentAgent } from '../lib/currentAgent'
import { enabledToolsParam, saveEnabledPluginToolIds } from '../lib/chatPluginTools'
import { fetchAgentPlugins } from '../lib/api'

vi.mock('../lib/api', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/api')>(),
  fetchAgentPlugins: vi.fn(async () => ({ agent_id: 'other', plugins: [
    { name: 'Foreign pack', description: 'Elsewhere', pluginId: 'foreign', status: 'enabled' },
  ] })),
}))

function seat(id: string) {
  act(() => publishCurrentAgent({ id, kind: 'api' }))
}

describe('Enabled plugins shortcut', () => {
  afterEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
  })

  it('opens the summary without launching search and replaces it on Add', async () => {
    seat('api_agent')
    const toggle = vi.fn()
    const closed = vi.fn()
    const catalog = vi.fn()
    {
      render(<ComposerPluginsBadge alwaysShow onToggle={toggle} expanded={false} />)
      fireEvent.click(screen.getByTestId('composer-plugins-badge'))
      expect(toggle).toHaveBeenCalledOnce()
      expect(catalog).not.toHaveBeenCalled()
      render(<EnabledPlugins localSeat="api_agent" onAdd={catalog} onClose={closed} />)
      expect(screen.getByText('No tools enabled for this agent.')).toBeVisible()
      expect(await screen.findByText('Plugin pack status unavailable.')).toBeVisible()
      expect(screen.queryByText('Foreign pack')).toBeNull()
      fireEvent.click(screen.getByText('Add tools or skills'))
      expect(closed.mock.invocationCallOrder[0]).toBeLessThan(catalog.mock.invocationCallOrder[0])
      expect(catalog).toHaveBeenCalledOnce()
    }
  })

  it('only removes an explicit selection on the current agent and stays in sync', async () => {
    seat('api_agent')
    saveEnabledPluginToolIds('api_agent', ['web_search'])
    saveEnabledPluginToolIds('other', ['web_search'])
    render(<EnabledPlugins localSeat="api_agent" onAdd={vi.fn()} onClose={vi.fn()} />)
    act(() => {
      localStorage.setItem(CURRENT_AGENT_STORAGE_KEY, JSON.stringify({ id: 'cli_agent', kind: 'cli' }))
      window.dispatchEvent(new StorageEvent('storage', { key: CURRENT_AGENT_STORAGE_KEY }))
    })
    expect(fetchAgentPlugins).toHaveBeenCalledWith('api_agent')
    fireEvent.click(await screen.findByRole('button', { name: /^Disable / }))
    expect(enabledToolsParam('api_agent').enabled_tools).toEqual([])
    expect(enabledToolsParam('other').enabled_tools).toEqual(['web_search'])
    act(() => { saveEnabledPluginToolIds('api_agent', ['web_fetch']) })
    await waitFor(() => expect(screen.getByText('Enabled tools · 1')).toBeVisible())
  })
})

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import McpServersPane from '../McpServersPane'
import { ToastProvider } from '../DaisyUI'

const fixture = {
  time: { command: 'mcp-server-time', args: ['--zone=UTC', '', 'one, argument'],
    discovered_tools: [{ name: 'get_current_time', description: 'Read time' }] },
  'desktop-pool': { preset: 'desktop-pool', provides: ['list_desktops'] },
  remote: { kind: 'remote', type: 'sse', url: 'https://example.invalid/sse', enabled: ' False ' },
  declared: { kind: 'remote', type: 'sse', url: 'https://old.example.invalid/sse', provides: ['old_tool'] },
  managed: { kind: 'remote', type: 'sse', url: 'https://managed.example.invalid/sse', headers: { Authorization: '${FIXTURE_ONLY}' } },
}
afterEach(() => vi.unstubAllGlobals())
function setup() {
  const requests: { method: string; body?: string; url: string }[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    requests.push({ method: init?.method ?? 'GET', body: init?.body as string, url: String(input) })
    return new Response(JSON.stringify({ data: fixture }), { headers: { 'Content-Type': 'application/json' } })
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><ToastProvider><McpServersPane /></ToastProvider></QueryClientProvider>)
  return requests
}

it('labels cached time tools and virtual Desktop Pool without probing connections', async () => {
  const requests = setup()
  expect(await screen.findByText(/Cached discovery · 1 tool/)).toBeVisible()
  expect(screen.getByText(/Desktop Pool integration/)).toBeVisible()
  expect(screen.getByText(/HTTP\/SSE · Disabled/)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Edit desktop-pool' })).toBeNull()
  fireEvent.click(screen.getByText('View cached tools'))
  expect(screen.getByText('get_current_time')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Reload saved data' }))
  await waitFor(() => expect(requests).toHaveLength(2))
  expect(requests.every(row => row.method === 'GET' && row.url.includes('/mcpServers/'))).toBe(true)
})

it('saves an HTTP connection disabled with a secret reference', async () => {
  const requests = setup()
  await screen.findByText('time')
  fireEvent.click(screen.getByRole('button', { name: 'Add MCP server' }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'new-remote' } })
  fireEvent.change(screen.getByLabelText('Transport'), { target: { value: 'streamable-http' } })
  fireEvent.change(screen.getByLabelText('MCP endpoint URL'), { target: { value: 'https://example.invalid/mcp?token=bad' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save MCP server' }))
  expect(screen.getByRole('alert')).toHaveTextContent('without credentials, query or fragment')
  expect(requests.some(row => row.method === 'PATCH')).toBe(false)
  fireEvent.change(screen.getByLabelText('MCP endpoint URL'), { target: { value: 'https://example.invalid/mcp' } })
  fireEvent.change(screen.getByLabelText('Secret env name (optional)'), { target: { value: 'MCP_KEY' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save MCP server' }))
  await waitFor(() => expect(requests.find(row => row.method === 'PATCH')).toBeDefined())
  expect(JSON.parse(requests.find(row => row.method === 'PATCH')!.body!).upsert['new-remote']).toEqual({
    enabled: false, kind: 'remote', type: 'streamable-http', url: 'https://example.invalid/mcp',
    headers: { Authorization: '$' + '{MCP_KEY}' },
  })
})

it('keeps argument boundaries and cached tools when editing a saved row unchanged', async () => {
  const requests = setup()
  fireEvent.click(await screen.findByRole('button', { name: 'Edit time' }))
  expect(screen.getByLabelText('Arguments (one per line)')).toHaveValue('--zone=UTC\n\none, argument')
  fireEvent.click(screen.getByRole('button', { name: 'Save MCP server' }))
  await waitFor(() => expect(requests.find(row => row.method === 'PATCH')).toBeDefined())
  const saved = JSON.parse(requests.find(row => row.method === 'PATCH')!.body!).upsert.time
  expect(saved.args).toEqual(fixture.time.args)
  expect(saved.discovered_tools).toEqual(fixture.time.discovered_tools)
})


it('saves a changed endpoint disabled without reusing its declared tools', async () => {
  const requests = setup()
  fireEvent.click(await screen.findByRole('button', { name: 'Edit declared' }))
  fireEvent.change(screen.getByLabelText('MCP endpoint URL'), { target: { value: 'https://new.example.invalid/sse' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save MCP server' }))
  await waitFor(() => expect(requests.find(row => row.method === 'PATCH')).toBeDefined())
  const saved = JSON.parse(requests.find(row => row.method === 'PATCH')!.body!).upsert.declared
  expect(saved).toEqual({ enabled: false, kind: 'remote', type: 'sse', url: 'https://new.example.invalid/sse' })
  expect(requests.every(row => row.url.includes('/mcpServers/'))).toBe(true)
})

it('leaves host-managed entries without edit or removal actions', async () => {
  const requests = setup()
  const listItem = (await screen.findByText('managed')).closest('li')!
  expect(within(listItem).getByText('Managed in host configuration')).toBeVisible()
  expect(within(listItem).queryByRole('button', { name: 'Remove' })).toBeNull()
  expect(within(listItem).queryByRole('button', { name: 'Edit managed' })).toBeNull()
  expect(requests.every(row => row.method === 'GET')).toBe(true)
})

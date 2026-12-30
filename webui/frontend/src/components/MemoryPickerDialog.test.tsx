import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ApiAuthError } from '../lib/api'
import { MemoryPickerDialog } from './MemoryPickerDialog'
import { listLocalMemories } from '../lib/api/memory'

vi.mock('../lib/api/memory', () => ({
  listLocalMemories: vi.fn(),
}))

const list = vi.mocked(listLocalMemories)

const item = {
  object: 'global_memory' as const,
  id: 'mem-1',
  tier: 'global' as const,
  title: '',
  content: 'ALPHA',
  created_at: '',
}

describe('MemoryPickerDialog', () => {
  beforeEach(() => {
    list.mockReset()
  })

  it('shows a denial instead of an empty library on 403', async () => {
    list.mockRejectedValue(new ApiAuthError(403, 'Local memory is not granted for this principal.'))
    render(
      <MemoryPickerDialog
        open
        seatId="api_agent"
        credential="session"
        onClose={vi.fn()}
        onInsert={vi.fn()}
      />,
    )
    expect(await screen.findByTestId('memory-picker-denied')).toHaveTextContent(
      'Local memory access was denied',
    )
    expect(screen.queryByTestId('memory-picker-empty')).toBeNull()
    expect(screen.queryByTestId('memory-picker-item')).toBeNull()
  })


  it.each(['global', 'project'] as const)(
    'preserves permitted tier rows while %s tier denies access',
    async (deniedTier) => {
      list.mockImplementation((query) => {
        if (query.tier === deniedTier) {
          return Promise.reject(new ApiAuthError(403, 'Not granted.'))
        }
        return Promise.resolve({
          object: 'list',
          data: [{ ...item, tier: query.tier, object: query.tier === 'global' ? 'global_memory' : 'project_memory' }],
        })
      })
      render(
        <MemoryPickerDialog open seatId="api_agent" projectKey="/workspace/demo"
          credential="session" onClose={vi.fn()} onInsert={vi.fn()} />,
      )
      expect(await screen.findByTestId('memory-picker-partial-denied')).toHaveTextContent('denied')
      expect(screen.getByText('ALPHA')).toBeTruthy()
      expect(screen.queryByTestId('memory-picker-empty')).toBeNull()
    },
  )

  it('reports a denied tier as denial, not an empty library, when other tier is empty', async () => {
    list.mockImplementation((query) => query.tier === 'project'
      ? Promise.reject(new ApiAuthError(403, 'Not granted.'))
      : Promise.resolve({ object: 'list', data: [] }))
    render(
      <MemoryPickerDialog open seatId="api_agent" projectKey="/workspace/demo"
        credential="session" onClose={vi.fn()} onInsert={vi.fn()} />,
    )
    expect(await screen.findByTestId('memory-picker-denied')).toBeTruthy()
    expect(screen.queryByTestId('memory-picker-empty')).toBeNull()
  })

  it('inserts a selected memory and names an honest empty library', async () => {
    list.mockResolvedValue({ object: 'list', data: [item] })
    const onInsert = vi.fn()
    const { rerender } = render(
      <MemoryPickerDialog
        open
        seatId="api_agent"
        credential="session"
        onClose={vi.fn()}
        onInsert={onInsert}
      />,
    )
    fireEvent.click(await screen.findByTestId('memory-picker-item'))
    expect(onInsert).toHaveBeenCalledWith('ALPHA')

    list.mockResolvedValue({ object: 'list', data: [] })
    rerender(
      <MemoryPickerDialog
        open
        seatId="api_agent"
        credential="token"
        onClose={vi.fn()}
        onInsert={onInsert}
      />,
    )
    expect(await screen.findByTestId('memory-picker-empty')).toHaveTextContent(
      'No local memories stored.',
    )
    expect(screen.queryByText('ALPHA')).toBeNull()
  })

  it('drops a late list after the project changes or the dialog closes', async () => {
    let resolveAlpha: (value: { object: 'list'; data: typeof item[] }) => void = () => {}
    list.mockImplementation((query) => {
      if (query.tier === 'global') {
        return Promise.resolve({ object: 'list', data: [] })
      }
      if (query.projectKey === '/opt/swarm/workspace/alpha') {
        return new Promise((resolve) => {
          resolveAlpha = resolve
        })
      }
      return Promise.resolve({
        object: 'list',
        data: [{ ...item, id: 'beta', object: 'project_memory', tier: 'project', content: 'BETA' }],
      })
    })
    const { rerender, unmount } = render(
      <MemoryPickerDialog
        open
        seatId="api_agent"
        projectKey="/opt/swarm/workspace/alpha"
        credential="session"
        onClose={vi.fn()}
        onInsert={vi.fn()}
      />,
    )
    await waitFor(() => expect(list).toHaveBeenCalled())
    rerender(
      <MemoryPickerDialog
        open
        seatId="api_agent"
        projectKey="/opt/swarm/workspace/beta"
        credential="session"
        onClose={vi.fn()}
        onInsert={vi.fn()}
      />,
    )
    expect(await screen.findByText('BETA')).toBeTruthy()
    resolveAlpha({
      object: 'list',
      data: [{ ...item, content: 'STALE ALPHA' }],
    })
    await waitFor(() => expect(screen.queryByText('STALE ALPHA')).toBeNull())
    expect(screen.getByText('BETA')).toBeTruthy()

    let resolveLate: (value: { object: 'list'; data: typeof item[] }) => void = () => {}
    list.mockImplementation(() => new Promise((resolve) => {
      resolveLate = resolve
    }))
    rerender(
      <MemoryPickerDialog
        open
        seatId="api_agent"
        credential="session"
        onClose={vi.fn()}
        onInsert={vi.fn()}
      />,
    )
    unmount()
    resolveLate({ object: 'list', data: [{ ...item, content: 'AFTER CLOSE' }] })
    await Promise.resolve()
    expect(screen.queryByText('AFTER CLOSE')).toBeNull()
  })

  it('clears listed memories when the saved token changes', async () => {
    list.mockResolvedValue({ object: 'list', data: [item] })
    render(
      <MemoryPickerDialog
        open
        seatId="api_agent"
        credential="session"
        onClose={vi.fn()}
        onInsert={vi.fn()}
      />,
    )
    expect(await screen.findByText('ALPHA')).toBeTruthy()
    let resolveNext: (value: { object: 'list'; data: [] }) => void = () => {}
    list.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveNext = resolve
        }),
    )
    fireEvent(window, new StorageEvent('storage', { key: 'swarm_api_token' }))
    await waitFor(() => expect(screen.queryByText('ALPHA')).toBeNull())
    expect(screen.getByTestId('memory-picker-loading')).toBeTruthy()
    await act(async () => {
      resolveNext({ object: 'list', data: [] })
    })
  })
})

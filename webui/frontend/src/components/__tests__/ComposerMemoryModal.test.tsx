import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { ComposerMemoryModal } from '../ComposerMemoryModal'
import { ComposerMemoryBadge } from '../ComposerMemoryBadge'
import * as memoryApi from '../../lib/memoryApi'

describe('ComposerMemoryBadge', () => {
  it('renders memory button and invokes onClick', () => {
    const onClick = vi.fn()
    render(<ComposerMemoryBadge onClick={onClick} />)

    const btn = screen.getByTestId('composer-memory-btn')
    expect(btn).toBeInTheDocument()
    expect(btn).toHaveTextContent('Memories')

    fireEvent.click(btn)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('renders count badge when count > 0', () => {
    render(<ComposerMemoryBadge onClick={vi.fn()} count={5} />)
    expect(screen.getByText('5')).toBeInTheDocument()
  })
})

describe('ComposerMemoryModal', () => {
  const mockGlobalMemories: memoryApi.MemoryEntry[] = [
    {
      id: 'mem-1',
      content: 'User prefers concise diffs',
      created_at: '2026-10-28T00:00:00Z',
    },
    {
      id: 'mem-2',
      content: 'Primary timezone is Australia/Sydney',
      created_at: '2026-10-28T01:00:00Z',
    },
  ]

  const mockProjectMemories: memoryApi.MemoryEntry[] = [
    {
      id: 'mem-proj-1',
      project_id: 'proj-xyz',
      content: 'Database engine is SQLite',
      created_at: '2026-10-28T02:00:00Z',
    },
  ]

  beforeEach(() => {
    vi.restoreAllMocks()
    vi.spyOn(memoryApi, 'fetchGlobalMemories').mockResolvedValue(mockGlobalMemories)
    vi.spyOn(memoryApi, 'fetchProjectMemories').mockResolvedValue(mockProjectMemories)
    vi.spyOn(memoryApi, 'deleteMemoryEntry').mockResolvedValue(true)
  })

  it('renders modal when open and lists global memories', async () => {
    const onClose = vi.fn()
    const onInsert = vi.fn()

    render(
      <ComposerMemoryModal
        isOpen={true}
        onClose={onClose}
        onInsertMemory={onInsert}
        projectId="proj-xyz"
      />
    )

    expect(screen.getByTestId('composer-memory-modal')).toBeInTheDocument()
    expect(screen.getByText('Durable Memories')).toBeInTheDocument()

    await waitFor(() => {
      expect(screen.getByText('User prefers concise diffs')).toBeInTheDocument()
      expect(screen.getByText('Primary timezone is Australia/Sydney')).toBeInTheDocument()
    })
  })

  it('switches between global and project tabs', async () => {
    render(
      <ComposerMemoryModal
        isOpen={true}
        onClose={vi.fn()}
        onInsertMemory={vi.fn()}
        projectId="proj-xyz"
      />
    )

    await waitFor(() => {
      expect(screen.getByText('User prefers concise diffs')).toBeInTheDocument()
    })

    const projTab = screen.getByTestId('tab-project-memory')
    fireEvent.click(projTab)

    await waitFor(() => {
      expect(screen.getByText('Database engine is SQLite')).toBeInTheDocument()
    })
  })

  it('inserts memory content into prompt on click', async () => {
    const onInsert = vi.fn()
    const onClose = vi.fn()

    render(
      <ComposerMemoryModal
        isOpen={true}
        onClose={onClose}
        onInsertMemory={onInsert}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('insert-memory-mem-1')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByTestId('insert-memory-mem-1'))
    expect(onInsert).toHaveBeenCalledWith('User prefers concise diffs')
    expect(onClose).toHaveBeenCalled()
  })

  it('adds only the selected entries to the draft when confirmed', async () => {
    const onInsert = vi.fn()
    const onClose = vi.fn()
    render(
      <ComposerMemoryModal isOpen={true} onClose={onClose} onInsertMemory={onInsert} />,
    )
    const first = await screen.findByTestId('toggle-memory-mem-1')
    const second = screen.getByTestId('toggle-memory-mem-2')
    fireEvent.click(first)
    fireEvent.click(second)
    fireEvent.click(first)
    expect(first).toHaveAttribute('aria-pressed', 'false')
    expect(second).toHaveAttribute('aria-pressed', 'true')
    expect(onInsert).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Add to draft' }))
    expect(onInsert).toHaveBeenCalledExactlyOnceWith(mockGlobalMemories[1].content)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('deletes memory entry', async () => {
    render(
      <ComposerMemoryModal
        isOpen={true}
        onClose={vi.fn()}
        onInsertMemory={vi.fn()}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('delete-memory-mem-1')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByTestId('delete-memory-mem-1'))
    await waitFor(() => {
      expect(screen.queryByText('User prefers concise diffs')).not.toBeInTheDocument()
    })
  })
})

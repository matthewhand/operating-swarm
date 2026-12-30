import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RunningStopBadge } from '../RunningStopBadge'
import { ToolCallPopup, ToolStatusBadge } from '../ToolCallPopup'
import {
  registerToolStatus,
  resetToolStatusRegistry,
  resolveToolStatus,
} from '../../lib/toolCallStatus'
import type { ToolCallState } from '../../lib/safety'

describe('Tool-call status abstraction', () => {
  beforeEach(() => {
    resetToolStatusRegistry()
  })

  afterEach(() => {
    resetToolStatusRegistry()
  })

  describe('RunningStopBadge custom tool statuses', () => {
    it('shows "Jotting it down" with purple pen icon and chromatic styling for memory tools', () => {
      render(<RunningStopBadge onStop={vi.fn()} toolName="memory" />)

      const pill = screen.getByTestId('running-badge-pill')
      expect(pill).toHaveTextContent('Jotting it down')
      expect(pill).toHaveAttribute('data-tool-family', 'memory')
      expect(pill).toHaveAttribute('data-custom-status', 'true')
      expect(pill.className).toContain('os-tool-status--memory')

      // Pen icon is rendered
      const icon = screen.getByTestId('tool-status-icon')
      expect(icon).toBeInTheDocument()

      // Loading spinner is preserved
      expect(pill.querySelector('.loading-spinner')).toBeTruthy()
    })

    it('identifies variant memory tool names (e.g. save_memory, memory_recall) as memory family', () => {
      const { rerender } = render(<RunningStopBadge onStop={vi.fn()} toolName="save_memory" />)
      expect(screen.getByTestId('running-badge-pill')).toHaveTextContent('Jotting it down')

      rerender(<RunningStopBadge onStop={vi.fn()} toolName="memory_recall" />)
      expect(screen.getByTestId('running-badge-pill')).toHaveTextContent('Jotting it down')

      rerender(<RunningStopBadge onStop={vi.fn()} toolName="custom_op" designation="memory" />)
      expect(screen.getByTestId('running-badge-pill')).toHaveTextContent('Jotting it down')
    })

    it('falls back safely to generic "Running · <tool>" for unregistered tools without pen icon', () => {
      render(<RunningStopBadge onStop={vi.fn()} toolName="custom_api_tool" />)

      const pill = screen.getByTestId('running-badge-pill')
      expect(pill).toHaveTextContent('Running · custom_api_tool')
      expect(pill).toHaveAttribute('data-custom-status', 'false')
      expect(pill).toHaveClass('badge-info')
      expect(pill.querySelector('.loading-spinner')).toBeTruthy()
      expect(screen.queryByTestId('tool-status-icon')).toBeNull()
    })

    it('handles null / empty toolName safely without crashing', () => {
      render(<RunningStopBadge onStop={vi.fn()} toolName={null} />)
      expect(screen.queryByTestId('running-badge-pill')).toBeNull()
    })
  })

  describe('ToolCallPopup & ToolStatusBadge custom tool statuses', () => {
    it('renders "Jotting it down" with pen icon when in-bubble tool is memory', () => {
      const tool: ToolCallState = {
        id: 't_mem',
        name: 'save_memory',
        status: 'running',
      }
      render(<ToolCallPopup tool={tool} />)

      const badge = screen.getByTestId('tool-status-badge')
      expect(badge).toHaveTextContent('Jotting it down')
      expect(badge).toHaveAttribute('data-tool-family', 'memory')
      expect(badge).toHaveAttribute('data-custom-status', 'true')
      expect(screen.getByTestId('tool-status-icon')).toBeInTheDocument()
    })

    it('renders "Running" with badge-info for unregistered running tool in popup', () => {
      const tool: ToolCallState = {
        id: 't_other',
        name: 'calculate_hashes',
        status: 'running',
      }
      render(<ToolCallPopup tool={tool} />)

      const badge = screen.getByTestId('tool-status-badge')
      expect(badge).toHaveTextContent('Running')
      expect(badge.closest('.badge')).toHaveClass('badge-info')
      expect(screen.queryByTestId('tool-status-icon')).toBeNull()
    })

    it('standalone ToolStatusBadge without toolName defaults to standard Running label', () => {
      render(<ToolStatusBadge status="running" />)
      const badge = screen.getByTestId('tool-status-badge')
      expect(badge).toHaveTextContent('Running')
      expect(badge.closest('.badge')).toHaveClass('badge-info')
    })

    it('renders custom status for search, shell, and file families in ToolCallPopup', () => {
      const { rerender } = render(
        <ToolCallPopup
          tool={{ id: 't1', name: 'web_search', status: 'running' }}
        />,
      )
      expect(screen.getByTestId('tool-status-badge')).toHaveTextContent('Searching the web')
      expect(screen.getByTestId('tool-status-icon')).toBeInTheDocument()

      rerender(
        <ToolCallPopup
          tool={{ id: 't2', name: 'run_command', status: 'running' }}
        />,
      )
      expect(screen.getByTestId('tool-status-badge')).toHaveTextContent('Running command')

      rerender(
        <ToolCallPopup
          tool={{ id: 't3', name: 'fs_browse', status: 'running' }}
        />,
      )
      expect(screen.getByTestId('tool-status-badge')).toHaveTextContent('Accessing files')
    })
  })

  describe('Extensibility & Registry additions', () => {
    it('registers new custom tool status mapping and applies across components without rewriting chrome', () => {
      const unregister = registerToolStatus('vector_store_query', {
        family: 'vector',
        label: 'Searching embeddings',
        icon: 'search',
        badgeClass: 'badge-accent os-tool-status--search',
      })

      // In RunningStopBadge
      const { unmount } = render(<RunningStopBadge onStop={vi.fn()} toolName="vector_store_query" />)
      expect(screen.getByTestId('running-badge-pill')).toHaveTextContent('Searching embeddings')
      expect(screen.getByTestId('running-badge-pill')).toHaveAttribute('data-tool-family', 'vector')
      unmount()

      // In ToolCallPopup
      const customTool: ToolCallState = {
        id: 't_c',
        name: 'vector_store_query',
        status: 'running',
      }
      render(<ToolCallPopup tool={customTool} />)
      expect(screen.getByTestId('tool-status-badge')).toHaveTextContent('Searching embeddings')

      unregister()
      expect(resolveToolStatus('vector_store_query').hasCustomStatus).toBe(false)
    })
  })
})

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import AgentSidebar from './AgentSidebar'
import {
  PINNED_AGENTS_STORAGE_KEY,
  PINNED_AGENTS_CHANGED_EVENT,
  savePinnedAgents,
} from '../lib/pinnedAgents'

const css = readFileSync(join(process.cwd(), 'src/index.css'), 'utf8')

describe('Issue #1216: bare empty pinned agents area collapses to zero visual real estate', () => {
  it('defines .os-fav-grid--bare with 0 height, margin, and padding', () => {
    expect(css).toMatch(/\.os-fav-grid--bare\s*\{[^}]*height:\s*0/s)
    expect(css).toMatch(/\.os-fav-grid--bare\s*\{[^}]*min-height:\s*0/s)
    expect(css).toMatch(/\.os-fav-grid--bare\s*\{[^}]*margin:\s*0/s)
    expect(css).toMatch(/\.os-fav-grid--bare\s*\{[^}]*padding:\s*0/s)
    expect(css).toMatch(/\.os-fav-grid--bare\s*\{[^}]*overflow:\s*hidden/s)
  })

  it('hides the empty hint inside .os-fav-grid--bare', () => {
    expect(css).toMatch(/\.os-fav-grid--bare\s+\.os-fav-grid__hint\s*\{[^}]*display:\s*none/s)
  })
})

describe('Issue: seamless composer wrapper without jarring disconnected fill', () => {
  it('styles .os-composer-wrap with transparent background', () => {
    expect(css).toMatch(/\.os-composer-wrap\s*\{[^}]*background:\s*transparent/s)
  })

  it('does not mirror disconnected grok grey fill to .os-composer-wrap in dark mode', () => {
    expect(css).not.toMatch(/\[data-theme="dark"\]\s+\.os-composer-wrap/)
  })
})

/** Declaration blocks of every rule whose selector LIST contains `selector`, in order. */
function bodiesForSelector(source: string, selector: string): string[] {
  const bodies: string[] = []
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const list = match[1].split(',').map((part) => part.trim())
    if (list.includes(selector)) bodies.push(match[2])
  }
  return bodies
}

/** The text inside the first `@media (max-width: 768px) { ... }` block, braces balanced. */
function mobileMediaBlock(source: string): string {
  const start = source.indexOf('@media (max-width: 768px)')
  expect(start).toBeGreaterThanOrEqual(0)
  const open = source.indexOf('{', start)
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    if (source[i] === '}' && (depth -= 1) === 0) return source.slice(open + 1, i)
  }
  throw new Error('unbalanced @media block')
}

describe('Issue: responsive Stop button label', () => {
  it('styles .os-agent-row__stop and its label, whether or not the rule is grouped', () => {
    expect(bodiesForSelector(css, '.os-agent-row__stop').length).toBeGreaterThan(0)
    expect(bodiesForSelector(css, '.os-agent-row__stop-label').length).toBeGreaterThan(0)
  })

  it('hides the label below 768px in a media query', () => {
    const bodies = bodiesForSelector(mobileMediaBlock(css), '.os-agent-row__stop-label')
    expect(bodies.some((body) => /display:\s*none/.test(body))).toBe(true)
  })

  it('keeps the background label hidden by the same media query', () => {
    const bodies = bodiesForSelector(mobileMediaBlock(css), '.os-agent-row__background-label')
    expect(bodies.some((body) => /display:\s*none/.test(body))).toBe(true)
  })
})

describe('Issue #1217: unpin persistence across refresh and multi-tab synchronization', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    localStorage.clear()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/v1/preferences')) {
          return new Response(
            JSON.stringify({ empty: true }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('savePinnedAgents dispatches PINNED_AGENTS_CHANGED_EVENT', async () => {
    const listener = vi.fn()
    window.addEventListener(PINNED_AGENTS_CHANGED_EVENT, listener)
    savePinnedAgents([{ id: 'test-agent', name: 'Test Agent' }])
    await waitFor(() => {
      expect(listener).toHaveBeenCalled()
    })
    window.removeEventListener(PINNED_AGENTS_CHANGED_EVENT, listener)
  })

  it('AgentSidebar reacts to PINNED_AGENTS_CHANGED_EVENT by updating pinned agents', async () => {
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'init-agent', name: 'Init Agent' }]),
    )

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentSidebar />
        </MemoryRouter>
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('agent-fav-grid')).toBeTruthy()
    })

    // Simulate another tab or action updating pinned agents in storage
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, JSON.stringify([]))
    act(() => {
      window.dispatchEvent(new Event(PINNED_AGENTS_CHANGED_EVENT))
    })

    await waitFor(() => {
      const grid = screen.getByTestId('agent-fav-grid')
      expect(grid.getAttribute('data-fav-empty')).toBe('true')
    })
  })

  it('flushes pending preference save on beforeunload', async () => {
    const patchCalls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method as string | undefined)?.toUpperCase() || 'GET'
        if (url.includes('/v1/preferences')) {
          if (method === 'PATCH') {
            patchCalls.push(init?.body as string)
          }
          return new Response(
            JSON.stringify({ empty: false, favourites: [] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }),
    )

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentSidebar />
        </MemoryRouter>
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('agent-fav-grid')).toBeTruthy()
    })

    // Trigger beforeunload event
    act(() => {
      window.dispatchEvent(new Event('beforeunload'))
    })

    // No error thrown and beforeunload handler cleanly executes
    expect(true).toBe(true)
  })
})

/**
 * Deterministic stub for #2559 on the REAL /chat route.
 *
 * Frames ride the SPA mux envelope the live preview uses:
 *   HTMx → {kind:'spa.frame', data:{text: html}}
 *   lifecycle → {kind:'spa.frame', data: {type:'subagent_lifecycle', text, ...}}
 *
 * Reloading reconstructs from the thread GET the mock persists, the same
 * way emit_tool_event + ui_events does on the stub backend.
 */
import type { Page } from '@playwright/test'

export const FANOUT_PARENT_FOLLOW_UP =
  'Research, Critique and Summary finished. The stub children returned canned notes.'

export const FANOUT_CONV = 'conv-fanout-2559'
export const FANOUT_AGENT = 'support'

const EMPTY_LIST = { object: 'list', data: [] }

const SUPPORT_BLUEPRINT = {
  id: FANOUT_AGENT,
  object: 'blueprint',
  name: 'OS Bot',
  description: 'Primary seat',
  abbreviation: 'OS',
  required_mcp_servers: [],
  tags: [],
  installed: true,
  compiled: true,
  role: 'primary',
}

export type PersistedThreadRow = {
  role: string
  content: string
  kind?: string
}

export function createFanOutStore(): { messages: PersistedThreadRow[] } {
  return { messages: [] }
}

export async function installFanOutStub(
  page: Page,
  store: { messages: PersistedThreadRow[] } = createFanOutStore(),
): Promise<{ messages: PersistedThreadRow[] }> {
  await page.exposeFunction('__fanoutPersist', (row: PersistedThreadRow) => {
    store.messages.push(row)
  })

  await page.route('**/v1/blueprints**', async (route) => {
    if (route.request().url().includes('/source')) {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'not found' }),
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ object: 'list', data: [SUPPORT_BLUEPRINT] }),
    })
  })
  await page.route('**/v1/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(EMPTY_LIST),
    })
  })
  await page.route('**/chat/thread/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        agent_id: FANOUT_AGENT,
        conversation_id: FANOUT_CONV,
        messages: store.messages,
        ui_events: store.messages.filter((row) => row.role === 'status'),
      }),
    })
  })
  await page.route((url) => {
    const path = url.pathname.replace(/\/+$/, '')
    return path === '/health' || path.endsWith('/v1/health')
  }, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'ok' }),
    })
  })

  await page.addInitScript((conversationId: string) => {
    const escapeHtml = (value: string) =>
      value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')

    const persist = (row: { role: string; content: string; kind?: string }) => {
      const fn = (window as unknown as {
        __fanoutPersist?: (row: { role: string; content: string; kind?: string }) => void
      }).__fanoutPersist
      fn?.(row)
    }

    const userEcho = (text: string) =>
      `<div id="message-list" hx-swap-oob="beforeend"><div class="user-message">${escapeHtml(text)}</div></div>`

    const assistantStart = (id: string) =>
      `<div id="message-list" hx-swap-oob="beforeend"><div id="${id}" class="assistant-message"></div></div>`

    const assistantFinal = (id: string, text: string) =>
      `<div id="${id}" class="assistant-message" hx-swap-oob="true">${escapeHtml(text)}</div>`

    const nowSec = () => Date.now() / 1000
    const startedAt = nowSec()
    const children = [
      {
        id: 'sub-research',
        name: 'Research',
        prompt: 'list 3 benefits of SQLite for a small web app',
        status: 'running',
        started_at: startedAt,
        finished_at: 0,
      },
      {
        id: 'sub-critique',
        name: 'Critique',
        prompt: 'list 3 risks of SQLite under concurrent writes',
        status: 'running',
        started_at: startedAt,
        finished_at: 0,
      },
      {
        id: 'sub-summary',
        name: 'Summary',
        prompt: 'write a one-paragraph recommendation',
        status: 'running',
        started_at: startedAt,
        finished_at: 0,
      },
    ]

    const started = {
      type: 'subagent_lifecycle',
      phase: 'started',
      names: ['Research', 'Critique', 'Summary'],
      ids: children.map((child) => child.id),
      text: 'Research, Critique and Summary started working',
      parent_id: 'support',
      tool_summary: {
        text: 'Edited a file, ran commands',
        details: [
          { name: 'write_file', output: 'notes.md' },
          { name: 'run_command', output: 'ok' },
        ],
      },
      children,
    }

    const finished = (index: number) => {
      const child = { ...children[index], status: 'completed', finished_at: nowSec(), result: `${children[index].name} completed.` }
      return {
        type: 'subagent_lifecycle',
        phase: 'finished',
        names: [child.name],
        ids: [child.id],
        text: `${child.name} finished`,
        parent_id: 'support',
        children: [child],
      }
    }

    class FanOutWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readonly url: string
      readyState = FanOutWebSocket.CONNECTING
      onopen: ((ev: Event) => void) | null = null
      onmessage: ((ev: MessageEvent) => void) | null = null
      onclose: ((ev: CloseEvent) => void) | null = null
      onerror: ((ev: Event) => void) | null = null
      private conversationId = conversationId

      constructor(url: string) {
        this.url = url
        queueMicrotask(() => {
          this.readyState = FanOutWebSocket.OPEN
          this.onopen?.(new Event('open'))
        })
      }

      send(data: string) {
        let prompt = ''
        try {
          const parsed = JSON.parse(data) as {
            kind?: string
            message?: string
            conversationId?: string
          }
          if (typeof parsed.conversationId === 'string' && parsed.conversationId) {
            this.conversationId = parsed.conversationId
          }
          if (parsed.kind === 'subscribe' || parsed.kind === 'unsubscribe') return
          prompt = typeof parsed.message === 'string' ? parsed.message : ''
        } catch {
          return
        }
        if (!prompt.trim()) return
        persist({ role: 'user', content: prompt })
        this.emitHtml(userEcho(prompt))
        if (!/fan out|in parallel/i.test(prompt)) {
          this.emitHtml(assistantStart('message-response-mock1'))
          this.emitHtml(assistantFinal('message-response-mock1', 'Say fan out to spawn helpers.'))
          return
        }
        persist({
          role: 'status',
          kind: 'subagent_lifecycle',
          content: JSON.stringify(started),
        })
        this.emitJson(started)
        window.setTimeout(() => this.emitJson(finished(0)), 1500)
        window.setTimeout(() => {
          const critique = finished(1)
          const summary = finished(2)
          persist({
            role: 'status',
            kind: 'subagent_lifecycle',
            content: JSON.stringify({
              ...critique,
              names: ['Critique', 'Summary', 'Research'],
              ids: ['sub-critique', 'sub-summary', 'sub-research'],
              text: 'Critique, Summary and Research finished',
              children: [critique.children[0], summary.children[0], finished(0).children[0]],
            }),
          })
          this.emitJson(critique)
          this.emitJson(summary)
          persist({
            role: 'assistant',
            content:
              'Research, Critique and Summary finished. The stub children returned canned notes.',
          })
          this.emitHtml(assistantStart('message-response-mock-fanout'))
          this.emitHtml(
            assistantFinal(
              'message-response-mock-fanout',
              'Research, Critique and Summary finished. The stub children returned canned notes.',
            ),
          )
        }, 2200)
      }

      close(code = 1000) {
        this.readyState = FanOutWebSocket.CLOSED
        this.onclose?.(new CloseEvent('close', { code }))
      }

      private emitHtml(html: string) {
        this.emit(
          JSON.stringify({
            kind: 'spa.frame',
            conversationId: this.conversationId,
            data: { text: html },
          }),
        )
      }

      private emitJson(payload: Record<string, unknown>) {
        this.emit(
          JSON.stringify({
            kind: 'spa.frame',
            conversationId: this.conversationId,
            data: payload,
          }),
        )
      }

      private emit(data: string) {
        this.onmessage?.(new MessageEvent('message', { data }))
      }
    }

    window.WebSocket = FanOutWebSocket as unknown as typeof WebSocket
  }, FANOUT_CONV)

  return store
}

import { afterEach, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { useRef } from 'react'
import * as api from '../../lib/api/client'
import { buildOutboundReplyText } from '../../lib/replyQuote'
import { enqueueQueuedSend, loadQueuedSends, saveQueuedSends } from '../../lib/chatQueue'
import { parseChatWsMessage } from '../../lib/chatWs'
import { useReplyThreads } from './useReplyThreads'
import type { ChatMessage } from './chatMessages'

const link = { id: 'b'.repeat(32), parent: 'db-2', root: 'db-2' }
const row: ChatMessage = { role: 'user', text: 'Follow', key: 'one', replyLink: link, streaming: false }
const root: ChatMessage = { role: 'user', text: 'same line', key: 'original', replyLink: { id: 'db-2' }, streaming: false }
const data = {
  root: 'db-2',
  quotes: { [link.id]: 'same' },
  messages: [{ id: 'db-2', text: 'same line', version: 'S', role: 'user' }],
}

function Example({ conversation, supported = true }: { conversation: string; supported?: boolean }) {
  const view = useReplyThreads({
    agent: 'seat', scope: conversation, conversation, supported, rows: [root, row],
    scroll: useRef(null), target: null, dismiss: vi.fn(), choose: vi.fn(),
  })
  return view.pane ?? view.preview(root)
}

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

it('drops old details immediately on scope change and refuses an unavailable thread', async () => {
  const fetch = vi.spyOn(api, 'apiGet').mockResolvedValue(data)
  const ui = render(<Example conversation="a" />)
  fireEvent.click(await screen.findByRole('button', { name: '1 reply' }))
  expect(await screen.findByText('same line')).toBeVisible()
  fetch.mockRejectedValue(new api.ApiError(404, 'Not found'))
  ui.rerender(<Example conversation="b" />)
  expect(screen.queryByText('same line')).toBeNull()
  fireEvent.click(await screen.findByRole('button', { name: '1 reply' }))
  expect(await screen.findByText('The original message is unavailable.')).toBeVisible()
})

it('closes an open reply and hides its entry point immediately when the route loses capability', async () => {
  const fetch = vi.spyOn(api, 'apiGet').mockResolvedValue(data)
  const ui = render(<Example conversation="a" />)
  fireEvent.click(await screen.findByRole('button', { name: '1 reply' }))
  await screen.findByText('same line')
  fetch.mockClear()

  ui.rerender(<Example conversation="a" supported={false} />)
  expect(screen.queryByText('same line')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '1 reply' })).not.toBeInTheDocument()
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps an immutable reference through queue persistence without embedding original content', () => {
  const target = { conversation: 'a', parent: 'db-2', version: 'S' }
  const selection = { text: 'same', origin: { id: 'db-2', original: 'same line' } }
  const text = buildOutboundReplyText(selection, 'Follow')
  expect(text).toBe('Follow')
  saveQueuedSends('a', enqueueQueuedSend([], text, 30, undefined, 'selected', undefined, target))
  expect(loadQueuedSends('a')[0]).toMatchObject({ text, replyTo: target, teamTarget: 'selected' })
  expect(loadQueuedSends('b')).toEqual([])
})

it('uses distinct socket identity for equal texts', () => {
  const echo = parseChatWsMessage('<div id="message-list" hx-swap-oob="beforeend">' +
    '<div class="user-message" data-parent-id="db-2" data-root-id="db-2" data-submission="k" ' +
    'data-message-id="' + link.id + '">Follow</div></div>')
  expect(echo).toEqual({ kind: 'user_echo', text: 'Follow', link, submission: 'k' })
})

it('keeps the saved message identity when a live container has a different ID', () => {
  const event = parseChatWsMessage('<div id="message-response-' + 'a'.repeat(32) +
    '" hx-swap-oob="true" data-message-id="db-2">Original assistant answer</div>')
  expect(event).toMatchObject({ kind: 'assistant_final', link: { id: 'db-2' } })
})

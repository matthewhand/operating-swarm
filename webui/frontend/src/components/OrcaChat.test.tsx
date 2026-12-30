import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { operateRemote } from '../lib/api'
import OrcaChat from './OrcaChat'

vi.mock('../lib/api', () => ({ operateRemote: vi.fn() }))

it('reopens a lost reply without replaying the prompt and discards a stale view', async () => {
  vi.mocked(operateRemote).mockReset()
  let confirmed = ''
  const calls = vi.mocked(operateRemote)
  calls.mockImplementation(async (remote, body) => {
    if (body.op === 'orca-send') {
      confirmed = body.send_id!
      throw new Error('Lost browser response')
    }
    const data = { thread_id: body.thread_id, view: confirmed ? 'second' : 'first',
      confirmed_send: confirmed, entries: confirmed ? [{ role: 'assistant', text: 'Saved reply' }] : [] }
    return { remote, op: body.op, detail: 'Read', ok: true, data }
  })
  const { rerender } = render(<OrcaChat remoteId="orca" chats={['one']} />)
  fireEvent.change(screen.getByLabelText('Assigned Orca chat'), { target: { value: 'one' } })
  const open = screen.getByRole('button', { name: 'Open Orca chat' })
  fireEvent.click(open)
  const input = await screen.findByLabelText('Message to Orca')
  fireEvent.change(input, { target: { value: 'Test' } })
  const send = screen.getByRole('button', { name: 'Send to Orca' }) as HTMLButtonElement
  fireEvent.click(send)
  await screen.findByText(/Connection interrupted/)
  expect(send.disabled).toBe(true)
  expect(screen.getByLabelText('Assigned Orca chat')).toBeDisabled()
  expect(calls.mock.calls[1][1].view).toBe('first')
  fireEvent.click(open)
  await screen.findByText('Saved reply')
  expect(screen.getByLabelText('Assigned Orca chat')).toBeEnabled()
  expect((input as HTMLTextAreaElement).value).toBe('')
  expect(send.disabled).toBe(true)
  expect(calls.mock.calls.filter(([, body]) => body.op === 'orca-send')).toHaveLength(1)
  rerender(<OrcaChat remoteId="other" chats={['one']} />)
  expect(screen.queryByText('Saved reply')).toBeNull()
  expect(screen.queryByLabelText('Message to Orca')).toBeNull()
})

it('keeps the draft on its original assigned chat and locks selection while sending', async () => {
  const calls = vi.mocked(operateRemote)
  calls.mockReset()
  let release!: () => void
  const wait = new Promise<void>(done => { release = done })
  calls.mockImplementation(async (remote, body) => {
    if (body.op === 'orca-send') await wait
    const data = {
      thread_id: body.thread_id,
      view: 'version',
      entries: [],
      pending: false,
      confirmed_send: body.op === 'orca-send' ? body.send_id : '',
    }
    return { remote, op: body.op, detail: body.op === 'orca-send' ? 'Confirmed' : 'Read', ok: true, data }
  })
  render(<OrcaChat remoteId="orca" chats={['one', 'two']} />)
  const select = screen.getByLabelText('Assigned Orca chat')
  async function open(chat: string) {
    fireEvent.change(select, { target: { value: chat } })
    fireEvent.click(screen.getByRole('button', { name: 'Open Orca chat' }))
    return await screen.findByLabelText('Message to Orca')
  }
  fireEvent.change(await open('one'), { target: { value: 'only for one' } })
  expect(await open('two')).toHaveValue('')
  expect(await open('one')).toHaveValue('only for one')
  fireEvent.click(screen.getByRole('button', { name: 'Send to Orca' }))
  expect(select).toBeDisabled()
  release()
  await screen.findByText('Confirmed')
  expect(select).toBeEnabled()
  expect(screen.getByLabelText('Message to Orca')).toHaveValue('')
})

it.each(['confirmed_send', 'failed_send'])('keeps the draft when %s does not match the attempt', async (receiptField) => {
  vi.mocked(operateRemote).mockReset()
  vi.mocked(operateRemote).mockImplementation(async (remote, body) => {
    const data = {
      thread_id: body.thread_id,
      view: 'version',
      entries: [{ role: 'assistant', text: 'Unconfirmed' }],
      pending: false,
      [receiptField]: 'someone-else',
    }
    return { remote, op: body.op, detail: 'Saved without a receipt', ok: true, data }
  })
  render(<OrcaChat remoteId="orca" chats={['one']} />)
  fireEvent.change(screen.getByLabelText('Assigned Orca chat'), { target: { value: 'one' } })
  fireEvent.click(screen.getByRole('button', { name: 'Open Orca chat' }))
  const input = await screen.findByLabelText('Message to Orca')
  fireEvent.change(input, { target: { value: 'keep me' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send to Orca' }))
  await screen.findByText('Saved without a receipt')
  expect((input as HTMLTextAreaElement).value).toBe('keep me')
})

it('uses the exact terminal failure receipt to show status, clear only its submitted draft, and allow a new message', async () => {
  const calls = vi.mocked(operateRemote)
  calls.mockReset()
  let failed = ''
  calls.mockImplementation(async (remote, body) => {
    if (body.op === 'orca-send') {
      if (!failed) failed = body.send_id!
      else return { remote, op: body.op, ok: true, detail: 'Reply confirmed', data: {
        thread_id: body.thread_id, entries: [{ role: 'user', text: body.prompt! }, { role: 'assistant', text: 'Fresh answer' }],
        view: 'fresh-version', pending: false, confirmed_send: body.send_id, failed_send: '',
      }}
    }
    return { remote, op: body.op, ok: true, detail: failed ? 'Orca received your message, but no model reply was returned.' : 'Read', data: {
      thread_id: body.thread_id, view: failed ? 'failed-version' : 'initial-version', pending: false,
      confirmed_send: '', failed_send: failed, entries: failed ? [
        { role: 'user', text: 'Original' },
        { role: 'status', text: 'Compaction could not finish. No reply.', code: 'compaction_output_limit' },
      ] : [],
    }}
  })
  render(<OrcaChat remoteId="orca" chats={['one']} />)
  fireEvent.change(screen.getByLabelText('Assigned Orca chat'), { target: { value: 'one' } })
  fireEvent.click(screen.getByRole('button', { name: 'Open Orca chat' }))
  const input = await screen.findByLabelText('Message to Orca')
  const send = screen.getByRole('button', { name: 'Send to Orca' })
  fireEvent.change(input, { target: { value: 'Original' } })
  fireEvent.click(send)
  const error = await screen.findByText('Compaction could not finish. No reply.')
  expect(error).toHaveAttribute('role', 'status')
  expect(error.textContent).not.toContain('OrcaCompaction')
  expect(input).toHaveValue('')
  expect(input).toBeEnabled()
  expect(send).toBeDisabled()
  fireEvent.change(input, { target: { value: 'New explicit turn' } })
  fireEvent.click(send)
  await screen.findByText('Fresh answer')
  const sends = calls.mock.calls.filter(([, body]) => body.op === 'orca-send')
  expect(sends).toHaveLength(2)
  expect(sends[1][1].send_id).not.toBe(sends[0][1].send_id)
  expect(sends[1][1].view).toBe('failed-version')
})

it('renders native Markdown and code with shared controls, shows a pending question without fake answer choices', async () => {
  const calls = vi.mocked(operateRemote)
  calls.mockReset()
  let questionPending = true
  calls.mockImplementation(async (remote, body) => ({ remote, op: body.op, ok: true,
    detail: questionPending ? 'Answer the pending native prompt in Orca.' : 'Chat opened.',
    data: {
      thread_id: body.thread_id, view: questionPending ? 'waiting' : 'resolved', pending: false,
      native_prompt_pending: questionPending, confirmed_send: '', failed_send: '',
      entries: [
        { role: 'assistant', text: "**Native result**\n\n```python\nprint('ready')\n```\n\n<img src=\"https://invalid.example/pixel\" onerror=\"evil()\"><svg onload=\"evil()\"></svg>" },
        { role: 'question', text: 'Which environment?', pending: questionPending },
      ],
    },
  }))
  render(<OrcaChat remoteId="orca" chats={['one','two']} />)
  const selector = screen.getByLabelText('Assigned Orca chat')
  fireEvent.change(selector, { target: { value: 'one' } })
  fireEvent.click(screen.getByRole('button', { name: 'Open Orca chat' }))
  const result = await screen.findByText('Native result')
  expect(result.tagName).toBe('STRONG')
  const code = result.closest('.chat-md')?.querySelector('pre code')
  expect(code).toHaveTextContent("print('ready')")
  expect(screen.getByRole('button', { name: 'Copy code' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Wrap code' })).toBeInTheDocument()
  expect(result.closest('.chat-md')?.querySelector('img,svg,script,[onerror],[onload]')).toBeNull()
  expect(await screen.findByText('Which environment?')).toBeVisible()
  expect(screen.queryByRole('button', { name: /answer|cancel|environment/i })).toBeNull()
  expect(screen.getByLabelText('Message to Orca')).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Send to Orca' })).toBeDisabled()
  expect(selector).toBeEnabled() // unrelated assigned chats are still available
  expect(calls.mock.calls.filter(([, body]) => body.op === 'orca-send')).toHaveLength(0)
  questionPending = false
  fireEvent.click(screen.getByRole('button', { name: 'Open Orca chat' }))
  await screen.findByText('Chat opened.')
  expect(screen.getByLabelText('Message to Orca')).toBeEnabled()
  expect(calls.mock.calls.filter(([, body]) => body.op === 'orca-send')).toHaveLength(0)
})

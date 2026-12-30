import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { operateRemote } from '../lib/api'
import OpenMousBotThreads from './OpenMousBotThreads'

vi.mock('../lib/api', () => ({ operateRemote: vi.fn() }))

const mockOperate = vi.mocked(operateRemote)

beforeEach(() => {
  mockOperate.mockReset()
})

it.each(['direct', 'removed', 'accepted', 'conflict'])('keeps the send ID on %s recovery', async recovery => {
  let sends = 0
  let reads = 0
  mockOperate.mockImplementation(async (remote, request) => {
    const scope = { bot_id: request.target, thread_id: request.thread_id ?? '' }
    let data: unknown
    if (request.op === 'list-threads') {
      data = { ...scope, threads: [{ id: 'inactive', title: 'Exact thread' }] }
    } else if (request.op === 'activate-thread') {
      data = { ...scope, active_thread_id: 'inactive' }
    } else if (request.op === 'open-thread') {
      reads++
      if ((recovery === 'removed' || recovery === 'accepted') && reads === 1) {
        return { remote, op: request.op, detail: 'Not listed', ok: false, gap: 'omb_thread_not_owned', data: scope }
      }
      if (recovery === 'removed' && reads === 3) throw new Error('Read interrupted')
      data = recovery === 'accepted'
        ? { ...scope, messages: [], user_message_id: 'original' }
        : { ...scope, messages: [{ id: 'native-reply', role: 'bot', text: 'Persisted reply' }] }
    } else {
      sends++
      if (sends === 1) throw new Error('Connection lost')
      if (recovery === 'conflict' && sends === 2) {
        return { remote, op: request.op, detail: 'Conflict', ok: false, gap: 'omb_thread_conflict', data: scope }
      }
      data = { ...scope, text: 'Confirmed reply', confirmed_send_id: request.send_id }
    }
    return { remote, op: request.op, detail: 'OK', ok: true, data }
  })

  const queryClient = new QueryClient()
  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <OpenMousBotThreads remoteId="omb-qa" botId="qa-bot" />
    </QueryClientProvider>,
  )
  const details = container.querySelector('details')!
  details.open = true
  fireEvent(details, new Event('toggle'))

  fireEvent.change(await screen.findByLabelText('Native thread'), { target: { value: 'inactive' } })
  expect(screen.queryByRole('button', { name: 'Send to thread' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Activate thread' }))

  fireEvent.change(await screen.findByLabelText('Message to native thread'), { target: { value: 'Hello' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send to thread' }))
  await screen.findByText('Connection lost')
  if (recovery !== 'direct') {
    const open = screen.getByRole('button', { name: 'Open thread' })
    const activate = screen.getByRole('button', { name: 'Activate thread' }) as HTMLButtonElement
    if (recovery === 'conflict') {
      fireEvent.click(screen.getByRole('button', { name: 'Retry same send' }))
      await screen.findByText('Conflict')
    } else {
      fireEvent.click(open)
      await screen.findByText('Not listed')
    }
    expect(activate.disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Retry same send' })).toBeNull()
    fireEvent.click(open)
    if (recovery === 'accepted') {
      await screen.findByText(/Accepted\. Open/)
      expect(activate.disabled).toBe(true)
      expect(screen.queryByRole('button', { name: 'Retry same send' })).toBeNull()
      expect(sends).toBe(1)
      return
    }
    await screen.findByText('Persisted reply')
    expect(activate.disabled).toBe(false)
    if (recovery === 'removed') {
      fireEvent.click(open)
      await screen.findByText('Read interrupted')
      expect(activate.disabled).toBe(true)
      fireEvent.click(open)
      await screen.findByText('Persisted reply')
      expect(activate.disabled).toBe(false)
    }
    fireEvent.click(activate)
    await screen.findByRole('button', { name: 'Retry same send' })
  }
  fireEvent.click(screen.getByRole('button', { name: 'Retry same send' }))
  await screen.findByText('Confirmed reply')
  const calls = mockOperate.mock.calls.filter(([, body]) => body.op === 'send-thread')
  expect(calls).toHaveLength(recovery === 'conflict' ? 3 : 2)
  expect(calls[0][1].send_id).toMatch(/^[a-f0-9]{32}$/)
  for (const call of calls.slice(1)) expect(call).toEqual(calls[0])

  fireEvent.click(screen.getByRole('button', { name: 'Open thread' }))
  await screen.findByText('Persisted reply')
  await waitFor(() => expect(mockOperate).toHaveBeenLastCalledWith(
    'omb-qa', { op: 'open-thread', target: 'qa-bot', thread_id: 'inactive' },
  ))
})

it.each(['refused', 'not-owned', 'pending', 'removed-on-read'])('preserves thread scope on %s and unlocks safely', async outcome => {
  let id = ''
  mockOperate.mockImplementation(async (remote, request) => {
    const data = { bot_id: request.target, thread_id: request.thread_id ?? '' }
    const reply = { remote, op: request.op, ok: true, detail: 'OK', data }
    if (request.op === 'list-threads') return { ...reply, data: { ...data, threads: [
      { id: 'a', title: 'A' }, { id: 'b', title: 'B' },
    ] } }
    if (request.op === 'activate-thread') return { ...reply, data: { ...data, active_thread_id: data.thread_id } }
    if (request.op === 'open-thread') {
      if (outcome === 'removed-on-read') {
        return { ...reply, ok: false, gap: 'omb_thread_not_owned', detail: 'Refused' }
      }
      return { ...reply, detail: 'Read back', data: {
        ...data, messages: [{ id: 'done', role: 'bot', text: 'Done' }],
        confirmed_send_id: request.send_id, user_message_id: 'u', message_id: 'done',
      } }
    }
    id = request.send_id!
    return outcome === 'pending'
      ? { ...reply, ok: false, detail: 'Pending', gap: 'omb_thread_reply_pending', data: { ...data, user_message_id: 'u' } }
      : { ...reply, ok: false, detail: 'Refused', gap: outcome === 'refused' ? 'omb_thread_conflict' : 'omb_thread_not_owned' }
  })
  const { container } = render(<QueryClientProvider client={new QueryClient()}>
    <OpenMousBotThreads remoteId="omb" botId="bot" />
  </QueryClientProvider>)
  const details = container.querySelector('details')!
  details.open = true
  fireEvent(details, new Event('toggle'))
  const select = await screen.findByLabelText('Native thread')
  const activate = async (key: string) => {
    fireEvent.change(select, { target: { value: key } })
    fireEvent.click(screen.getByRole('button', { name: 'Activate thread' }))
    return await screen.findByLabelText('Message to native thread') as HTMLTextAreaElement
  }
  const first = await activate('a')
  fireEvent.change(first, { target: { value: 'draft A' } })
  if (outcome === 'removed-on-read') {
    fireEvent.click(screen.getByRole('button', { name: 'Open thread' }))
    await screen.findByText('Refused')
    expect(screen.queryByRole('button', { name: 'Send to thread' })).toBeNull()
    expect((await activate('a')).value).toBe('draft A')
    expect(mockOperate.mock.calls.some(([, req]) => req.op === 'send-thread')).toBe(false)
    return
  }
  fireEvent.click(screen.getByRole('button', { name: 'Send to thread' }))
  await screen.findByText(outcome === 'pending' ? 'Pending' : 'Refused')
  expect(screen.queryByText('Retry same send')).toBeNull()
  if (outcome === 'pending') {
    fireEvent.click(screen.getByRole('button', { name: 'Open thread' }))
    await screen.findByText('Read back')
    expect(mockOperate.mock.calls.at(-1)?.[1].send_id).toBe(id)
    expect(first.value).toBe('')
  } else {
    expect(first.value).toBe('draft A')
    expect(screen.queryByRole('button', { name: 'Send to thread' })).toBeNull()
    expect((await activate('a')).value).toBe('draft A')
  }
  expect((select as HTMLSelectElement).disabled).toBe(false)
  const other = await activate('b')
  expect(other.value).toBe('')
  expect(mockOperate.mock.calls.filter(([, req]) => req.op === 'send-thread')).toHaveLength(1)
})


it('keeps the bot and send identity stable across pending model and thread receipts', async () => {
  const { NativeChat } = await import('../features/chat/NativeChat')
  let releaseModel!: () => void
  let releaseSend!: () => void
  const model = new Promise<void>(resolve => { releaseModel = resolve })
  const sent = new Promise<void>(resolve => { releaseSend = resolve })
  let sends = 0
  mockOperate.mockImplementation(async (remote, request) => {
    const scope = { bot_id: request.target, thread_id: request.thread_id ?? '' }
    let data: unknown = scope
    if (request.op === 'list-threads') {
      data = { ...scope, threads: [{ id: 'one', title: 'First' }] }
    } else if (request.op === 'activate-thread') {
      data = { ...scope, active_thread_id: 'one' }
    } else if (request.op === 'bot-models') {
      data = { ...scope, current: 'a', models: ['a', 'b'], editable: true, view: 'version' }
    } else if (request.op === 'set-bot-model') {
      await model
      data = { ...scope, current: 'b' }
    } else if (request.op === 'send-thread') {
      sends++
      await sent
      if (sends === 1) throw new Error('Lost response')
      data = { ...scope, text: 'Reply confirmed', confirmed_send_id: request.send_id }
    }
    return { remote, op: request.op, detail: 'OK', ok: true, data }
  })
  const { container } = render(<QueryClientProvider client={new QueryClient()}>
    <NativeChat kind="omb" remote="example" selected="a" bots={[{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]} />
  </QueryClientProvider>)
  container.querySelector('dialog')!.open = true
  const details = container.querySelector('details')!
  details.open = true
  fireEvent(details, new Event('toggle'))
  fireEvent.change(await screen.findByLabelText('Native thread'), { target: { value: 'one' } })
  fireEvent.click(screen.getByRole('button', { name: 'Activate thread' }))
  fireEvent.change(await screen.findByLabelText('Message to native thread'), { target: { value: 'hello' } })
  fireEvent.click(screen.getByRole('button', { name: 'Bot model' }))
  fireEvent.change(await screen.findByLabelText('Bot model'), { target: { value: 'b' } })
  fireEvent.click(screen.getByRole('button', { name: 'Apply to this bot' }))
  const agent = screen.getByLabelText('Agent')
  expect(agent).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Send to thread' })).toBeDisabled()
  expect(sends).toBe(0)
  releaseModel()
  await screen.findByText('Bot model confirmed · b')
  fireEvent.click(screen.getByRole('button', { name: 'Send to thread' }))
  expect(agent).toBeDisabled()
  releaseSend()
  await screen.findByText('Lost response')
  expect(agent).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Retry same send' }))
  await screen.findByText('Reply confirmed')
  expect(agent).toBeEnabled()
  const calls = mockOperate.mock.calls.filter(([, body]) => body.op === 'send-thread')
  expect(calls).toHaveLength(2)
  expect(calls[0][1].send_id).toBeTruthy()
  expect(calls[1]).toEqual(calls[0])
})

it('keeps the draft when the send receipt does not match the attempt', async () => {
  mockOperate.mockImplementation(async (remote, request) => {
    const scope = { bot_id: request.target, thread_id: request.thread_id ?? '' }
    const data = request.op === 'list-threads'
      ? { ...scope, threads: [{ id: 'one', title: 'First' }] }
      : request.op === 'activate-thread'
        ? { ...scope, active_thread_id: 'one' }
        : { ...scope, text: 'No matching receipt', confirmed_send_id: 'someone-else' }
    return { remote, op: request.op, detail: 'OK', ok: true, data }
  })
  const { container } = render(<QueryClientProvider client={new QueryClient()}>
    <OpenMousBotThreads remoteId="omb" botId="bot" />
  </QueryClientProvider>)
  const details = container.querySelector('details')!
  details.open = true
  fireEvent(details, new Event('toggle'))
  fireEvent.change(await screen.findByLabelText('Native thread'), { target: { value: 'one' } })
  fireEvent.click(screen.getByRole('button', { name: 'Activate thread' }))
  const box = await screen.findByLabelText('Message to native thread') as HTMLTextAreaElement
  fireEvent.change(box, { target: { value: 'keep me' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send to thread' }))
  await screen.findByText('No matching receipt')
  expect(box.value).toBe('keep me')
})

it('clears the draft when the first send receipt matches the attempt', async () => {
  mockOperate.mockImplementation(async (remote, request) => {
    const scope = { bot_id: request.target, thread_id: request.thread_id ?? '' }
    const data = request.op === 'list-threads'
      ? { ...scope, threads: [{ id: 'one', title: 'First' }] }
      : request.op === 'activate-thread'
        ? { ...scope, active_thread_id: 'one' }
        : { ...scope, text: 'Sent', confirmed_send_id: request.send_id }
    return { remote, op: request.op, detail: 'OK', ok: true, data }
  })
  const { container } = render(<QueryClientProvider client={new QueryClient()}>
    <OpenMousBotThreads remoteId="omb" botId="bot" />
  </QueryClientProvider>)
  const details = container.querySelector('details')!
  details.open = true
  fireEvent(details, new Event('toggle'))
  fireEvent.change(await screen.findByLabelText('Native thread'), { target: { value: 'one' } })
  fireEvent.click(screen.getByRole('button', { name: 'Activate thread' }))
  const box = await screen.findByLabelText('Message to native thread') as HTMLTextAreaElement
  fireEvent.change(box, { target: { value: 'send me' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send to thread' }))
  await screen.findByText('Sent')
  expect(box.value).toBe('')
})

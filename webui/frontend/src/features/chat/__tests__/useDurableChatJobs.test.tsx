import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDurableChatJobs, type ChatJob, type ChatJobInput } from '../useDurableChatJobs'

const job: ChatJob = { id: 'job-one', request_id: 'request-one', conversation_id: 'conversation-one', agent_id: 'api:test', status: 'running', cancel_requested: false, output_text: '', error: '' }
const input: ChatJobInput = { conversation_id: job.conversation_id, agent_id: job.agent_id, model: 'api_agent', input: 'Do the work', params: { model: 'configured-profile' } }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const fetchMock = vi.fn()
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }

/** A response (or a failure) that only happens when the test says so, so a test
 * can hold one answer behind a later one and observe the real ordering. */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject })
  return { promise, resolve, reject }
}
const postCalls = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')
const postedBodies = () => postCalls().map(([, init]) => JSON.parse(init.body as string) as Record<string, unknown>)
const discoveryPaths = () => fetchMock.mock.calls.filter(([path]) => String(path).includes('request_id=')).map(([path]) => String(path))

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
  window.localStorage.clear()
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('server-owned background chat jobs', () => {
  it('discovers existing jobs after reload and reports canonical terminal completion once', async () => {
    const done = { ...job, status: 'completed', output_text: 'Done' }
    fetchMock.mockResolvedValue(json({ jobs: [done] }))
    const terminal = vi.fn()
    const { result } = renderHook(() => useDurableChatJobs(job.conversation_id, true, terminal))
    await waitFor(() => expect(result.current.jobs).toHaveLength(1))
    act(() => { window.dispatchEvent(new Event('online')) })
    await flush()
    expect(terminal).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls.every(([, init]) => !init.method)).toBe(true)
    expect(window.localStorage.length).toBe(0)
  })

  it('starts once on double click and recovers a lost POST receipt without posting again', async () => {
    let startedBody: Record<string, unknown> | undefined
    fetchMock.mockImplementation(async (path: string, init: RequestInit) => {
      if (init.method === 'POST') { startedBody = JSON.parse(init.body as string); throw new TypeError('lost receipt') }
      return json({ jobs: path.includes('request_id=') ? [{ ...job, request_id: startedBody?.request_id }] : [] })
    })
    const { result } = renderHook(() => useDurableChatJobs(job.conversation_id, true, vi.fn()))
    await waitFor(() => expect(result.current.ready).toBe(true))
    let accepted: boolean[] = []
    await act(async () => { accepted = await Promise.all([result.current.start(input), result.current.start(input)]) })
    expect(accepted).toEqual([true, false])
    expect(fetchMock.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1)
    expect(startedBody).toMatchObject(input)
  })

  // The receipt body is immutable and the request id is what the server keys on,
  // so "the same request" has to mean the WHOLE serialized request. Comparing
  // input/seat/conversation alone let a changed model or routing parameter ride
  // out on the previous body, and the server then refused the retry the operator
  // was entitled to make. These three tests pin both halves of that: an identical
  // intent reconciles under one id, a changed value is a new request carrying the
  // payload that was actually asked for, and incidental shape is not a change.
  it('retries an unchanged request under the same id, reconciling one accepted operation', async () => {
    const first = deferred<Response>()
    fetchMock.mockImplementation(async (_path: string, init: RequestInit) => {
      if (init.method === 'POST') {
        // Attempt 1 dies in flight; attempt 2 is answered.
        return postCalls().length === 1 ? first.promise : json({ ...job, request_id: (JSON.parse(init.body as string) as Record<string, unknown>).request_id })
      }
      // Discovery after the lost attempt finds nothing accepted.
      return json({ jobs: [] })
    })
    const { result } = renderHook(() => useDurableChatJobs(job.conversation_id, true, vi.fn()))
    await waitFor(() => expect(result.current.ready).toBe(true))
    let lost!: Promise<boolean>
    act(() => { lost = result.current.start(input) })
    await waitFor(() => expect(postCalls()).toHaveLength(1))
    await act(async () => { first.reject(new TypeError('network lost')); expect(await lost).toBe(false) })
    expect(result.current.error).toContain('network lost')
    // The lost receipt was looked up under the id that was sent, not a new one.
    expect(discoveryPaths()).toHaveLength(1)
    expect(discoveryPaths()[0]).toContain(postedBodies()[0].request_id as string)
    // The operator retries the same request: accepted, under that same id, so the
    // server has one receipt and one execution rather than a duplicate.
    await act(async () => { expect(await result.current.start(input)).toBe(true) })
    const bodies = postedBodies()
    expect(bodies).toHaveLength(2)
    expect(bodies[1].request_id).toBe(bodies[0].request_id)
    expect(bodies[1]).toEqual(bodies[0])
  })

  it('sends the intended payload when the routing parameter or model changes', async () => {
    const first = deferred<Response>()
    let attempt = 0
    fetchMock.mockImplementation(async (_path: string, init: RequestInit) => {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body as string) as Record<string, unknown>
        attempt += 1
        if (attempt === 1) return first.promise
        return json({ ...job, request_id: body.request_id })
      }
      return json({ jobs: [] })
    })
    const { result } = renderHook(() => useDurableChatJobs(job.conversation_id, true, vi.fn()))
    await waitFor(() => expect(result.current.ready).toBe(true))
    let lost!: Promise<boolean>
    act(() => { lost = result.current.start(input) })
    await waitFor(() => expect(postCalls()).toHaveLength(1))
    await act(async () => { first.reject(new TypeError('network lost')); expect(await lost).toBe(false) })
    await act(async () => { expect(await result.current.start({ ...input, params: { model: 'changed-profile' } })).toBe(true) })
    await act(async () => { expect(await result.current.start({ ...input, model: 'api:other-seat', params: { model: 'changed-profile' } })).toBe(true) })

    const bodies = postedBodies()
    expect(bodies).toHaveLength(3)
    // A changed parameter is a different request...
    expect(bodies[1].request_id).not.toBe(bodies[0].request_id)
    expect(bodies[1].params).toEqual({ model: 'changed-profile' })
    // ...and a changed model is a different one again, still carrying the
    // payload that was asked for rather than the previous immutable body.
    expect(bodies[2].request_id).not.toBe(bodies[0].request_id)
    expect(bodies[2].request_id).not.toBe(bodies[1].request_id)
    expect(bodies[2].model).toBe('api:other-seat')
    expect(bodies[2].params).toEqual({ model: 'changed-profile' })
    expect(bodies[2].input).toBe(input.input)
    expect(result.current.error).toBe('')
  })

  it('treats absent params as empty ones, reorders as nothing, and a changed value as new', async () => {
    // Odd-numbered posts lose their receipt in flight, even-numbered ones are
    // accepted: an uncertain window opens, then the operator retries.
    const pending: Array<ReturnType<typeof deferred<Response>>> = []
    let posts = 0
    fetchMock.mockImplementation(async (_path: string, init: RequestInit) => {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body as string) as Record<string, unknown>
        posts += 1
        if (posts % 2 === 1) { const held = deferred<Response>(); pending.push(held); return held.promise }
        return json({ ...job, request_id: body.request_id })
      }
      return json({ jobs: [] })
    })
    const { result } = renderHook(() => useDurableChatJobs(job.conversation_id, true, vi.fn()))
    await waitFor(() => expect(result.current.ready).toBe(true))
    const bare = { conversation_id: input.conversation_id, agent_id: input.agent_id, model: input.model, input: input.input }
    const loseTheReceipt = async (next: ChatJobInput) => {
      let lost!: Promise<boolean>
      act(() => { lost = result.current.start(next) })
      await waitFor(() => expect(pending.length).toBeGreaterThan(0))
      const held = pending.pop() as ReturnType<typeof deferred<Response>>
      await act(async () => { held.reject(new TypeError('network lost')); expect(await lost).toBe(false) })
    }

    await loseTheReceipt(bare)
    // `params: {}` is the same request as no params (the server reads
    // `data.get("params", {})`), so the retry reconciles under the same id.
    await act(async () => { expect(await result.current.start({ ...bare, params: {} })).toBe(true) })
    await loseTheReceipt({ ...bare, params: { a: 1, b: 2 } })
    // The order routing keys were written in is not a different request.
    await act(async () => { expect(await result.current.start({ ...bare, params: { b: 2, a: 1 } })).toBe(true) })
    await loseTheReceipt({ ...bare, params: { a: 1, b: 2 } })
    // A changed routing value is a different request, with its own id.
    await act(async () => { expect(await result.current.start({ ...bare, params: { a: 9, b: 2 } })).toBe(true) })
    // And so is the seat/model, measured inside ONE uncertain window: after an
    // accepted receipt there is nothing left to reconcile, so a later attempt is
    // new by definition and the identity comparison never runs again. Measuring
    // it only after an acceptance would pass for the wrong reason.
    await loseTheReceipt({ ...bare, model: 'api_agent' })
    await act(async () => { expect(await result.current.start({ ...bare, model: 'api:other-seat' })).toBe(true) })

    const bodies = postedBodies()
    expect(bodies).toHaveLength(8)
    expect(bodies[1].request_id).toBe(bodies[0].request_id)
    expect(bodies[3].request_id).toBe(bodies[2].request_id)
    expect(bodies[5].request_id).not.toBe(bodies[4].request_id)
    expect(bodies[5].params).toEqual({ a: 9, b: 2 })
    expect(bodies[7].request_id).not.toBe(bodies[6].request_id)
    expect(bodies[7].model).toBe('api:other-seat')
  })

  it('suspends hidden/offline polling and refreshes on foreground/online without restarting work', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation(async () => json({ jobs: [job] }))
    const { result } = renderHook(() => useDurableChatJobs(job.conversation_id, true, vi.fn()))
    await flush()
    expect(result.current.ready).toBe(true)
    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(12000) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    act(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
      window.dispatchEvent(new Event('offline'))
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(12000) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    act(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
      window.dispatchEvent(new Event('online'))
    })
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls.every(([, init]) => !init.method)).toBe(true)
  })

  it('unmount aborts only polling and never cancels the server job', async () => {
    fetchMock.mockResolvedValue(json({ jobs: [job] }))
    const { result, unmount } = renderHook(() => useDurableChatJobs(job.conversation_id, true, vi.fn()))
    await waitFor(() => expect(result.current.ready).toBe(true))
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal
    unmount()
    expect(signal.aborted).toBe(true)
    window.dispatchEvent(new Event('online'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls.some(([path]) => path.includes('/cancel/'))).toBe(false)
  })

  it('explicit Stop remains requested until the worker acknowledges cancellation', async () => {
    fetchMock.mockImplementation(async (_path: string, init: RequestInit) => json(init.method === 'POST' ? { ...job, cancel_requested: true } : { jobs: [{ ...job, cancel_requested: true }] }))
    const { result } = renderHook(() => useDurableChatJobs(job.conversation_id, true, vi.fn()))
    await waitFor(() => expect(result.current.ready).toBe(true))
    await act(async () => { await result.current.stop(job) })
    expect(result.current.jobs[0]).toMatchObject({ status: 'running', cancel_requested: true })
    expect(fetchMock.mock.calls.filter(([path]) => path.endsWith('/cancel/'))).toHaveLength(1)
  })

  // start() already scoped its late receipt to the epoch it was issued in. A
  // cancel answer arrives on the same untrusted path and used to be applied on
  // nothing but `mounted`, so a slow answer for one conversation could clear the
  // NEXT conversation's in-flight stop and write the old conversation's failure
  // into the new panel. Both halves are held open deliberately here.
  it('a late cancel success cannot clear the next conversation in-flight stop', async () => {
    const other = { ...job, id: 'job-two', request_id: 'request-two', conversation_id: 'conversation-two' }
    const cancels = [deferred<Response>(), deferred<Response>()]
    fetchMock.mockImplementation(async (path: string, init: RequestInit) => {
      if (init.method === 'POST') return cancels[postCalls().length - 1].promise
      return json({ jobs: [String(path).includes('conversation-two') ? other : job] })
    })
    const { result, rerender } = renderHook(
      ({ conversation }: { conversation: string }) => useDurableChatJobs(conversation, true, vi.fn()),
      { initialProps: { conversation: job.conversation_id } },
    )
    await waitFor(() => expect(result.current.jobs.map((item) => item.id)).toEqual([job.id]))
    let first!: Promise<void>
    act(() => { first = result.current.stop(job) })
    expect(result.current.stopping).toBe(job.id)

    rerender({ conversation: other.conversation_id })
    await waitFor(() => expect(result.current.jobs.map((item) => item.id)).toEqual([other.id]))
    let second!: Promise<void>
    act(() => { second = result.current.stop(other) })
    expect(result.current.stopping).toBe(other.id)

    // The FIRST conversation's cancel answers now, successfully and far too late.
    await act(async () => { cancels[0].resolve(json({ ...job, status: 'cancelled' })); await first })
    expect(result.current.stopping).toBe(other.id)
    expect(result.current.jobs.map((item) => item.id)).toEqual([other.id])
    expect(result.current.error).toBe('')

    await act(async () => { cancels[1].resolve(json({ ...other, cancel_requested: true })); await second })
    expect(result.current.stopping).toBeNull()
  })

  it('a late cancel failure is never shown on the next conversation', async () => {
    const other = { ...job, id: 'job-two', request_id: 'request-two', conversation_id: 'conversation-two' }
    const cancels = [deferred<Response>(), deferred<Response>()]
    fetchMock.mockImplementation(async (path: string, init: RequestInit) => {
      if (init.method === 'POST') return cancels[postCalls().length - 1].promise
      return json({ jobs: [String(path).includes('conversation-two') ? other : job] })
    })
    const { result, rerender } = renderHook(
      ({ conversation }: { conversation: string }) => useDurableChatJobs(conversation, true, vi.fn()),
      { initialProps: { conversation: job.conversation_id } },
    )
    await waitFor(() => expect(result.current.jobs.map((item) => item.id)).toEqual([job.id]))
    let first!: Promise<void>
    act(() => { first = result.current.stop(job) })
    rerender({ conversation: other.conversation_id })
    await waitFor(() => expect(result.current.jobs.map((item) => item.id)).toEqual([other.id]))
    let second!: Promise<void>
    act(() => { second = result.current.stop(other) })
    expect(result.current.stopping).toBe(other.id)

    await act(async () => { cancels[0].reject(new TypeError('cancel socket died')); await first })
    expect(result.current.error).toBe('')
    expect(result.current.stopping).toBe(other.id)

    await act(async () => { cancels[1].resolve(json({ ...other, cancel_requested: true })); await second })
    expect(result.current.stopping).toBeNull()
    expect(result.current.error).toBe('')
  })

  it('never sends a cancel for a receipt belonging to another conversation', async () => {
    fetchMock.mockImplementation(async () => json({ jobs: [job] }))
    const { result } = renderHook(() => useDurableChatJobs(job.conversation_id, true, vi.fn()))
    await waitFor(() => expect(result.current.ready).toBe(true))
    await act(async () => { await result.current.stop({ ...job, conversation_id: 'conversation-elsewhere' }) })
    expect(postCalls()).toHaveLength(0)
    expect(result.current.stopping).toBeNull()
  })

  it('clears stale owner results after authorization failure and leaves the draft request unsent', async () => {
    fetchMock.mockResolvedValueOnce(json({ jobs: [job] })).mockResolvedValue(json({ detail: 'Sign in required' }, 401))
    const { result } = renderHook(() => useDurableChatJobs(job.conversation_id, true, vi.fn()))
    await waitFor(() => expect(result.current.jobs).toHaveLength(1))
    act(() => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(result.current.ready).toBe(false))
    expect(result.current.jobs).toEqual([])
    await act(async () => { expect(await result.current.start(input)).toBe(false) })
    expect(fetchMock.mock.calls.every(([, init]) => !init.method)).toBe(true)
  })

  it('ignores a late start receipt after switching conversations', async () => {
    let complete!: (response: Response) => void
    fetchMock.mockImplementation(async (_path: string, init: RequestInit) => init.method === 'POST' ? new Promise<Response>((resolve) => { complete = resolve }) : json({ jobs: [] }))
    const { result, rerender } = renderHook(({ conversation }) => useDurableChatJobs(conversation, true, vi.fn()), { initialProps: { conversation: job.conversation_id } })
    await waitFor(() => expect(result.current.ready).toBe(true))
    let receipt!: Promise<boolean>
    act(() => { receipt = result.current.start(input) })
    rerender({ conversation: 'different-conversation' })
    await waitFor(() => expect(result.current.ready).toBe(true))
    await act(async () => { complete(json(job)); expect(await receipt).toBe(false) })
    expect(result.current.jobs).toEqual([])
  })
})

it('binds explicit Background work to the reserved draft and reconciles a lost receipt without a second launch', async () => {
  const committed = vi.fn(async () => {})
  const cancel = vi.fn(async () => {})
  const reserve = vi.fn(async () => ({ id: job.request_id, owner: 'verified-owner', committed, cancel }))
  fetchMock.mockImplementation(async (path: string, init: RequestInit) => {
    if (init.method === 'POST') throw new TypeError('The POST response was lost')
    return json({ jobs: path.includes('request_id=') ? [job] : [] })
  })
  const { result } = renderHook(() => useDurableChatJobs(job.conversation_id, true, vi.fn()))
  await waitFor(() => expect(result.current.ready).toBe(true))
  await act(async () => { expect(await result.current.start(input, reserve)).toBe(true) })
  expect(reserve).toHaveBeenCalledExactlyOnceWith(input)
  expect(postedBodies()).toEqual([{ ...input, request_id: job.request_id }])
  const requests = fetchMock.mock.calls.filter(([path, init]) => init?.method === 'POST' || String(path).includes('request_id='))
  expect(requests).toHaveLength(2)
  expect(requests.every(([, init]) => init.headers['X-Chat-Draft-Owner'] === 'verified-owner')).toBe(true)
  expect(committed).toHaveBeenCalledTimes(1)
  expect(cancel).not.toHaveBeenCalled()
})

it('cancels only the local reservation if Background work becomes unavailable before the POST', async () => {
  const committed = vi.fn(async () => {})
  const cancel = vi.fn(async () => {})
  const held = deferred<{ id: string; owner: string; committed: typeof committed; cancel: typeof cancel }>()
  fetchMock.mockImplementation(async () => json({ jobs: [] }))
  const { result } = renderHook(() => useDurableChatJobs(job.conversation_id, true, vi.fn()))
  await waitFor(() => expect(result.current.ready).toBe(true))
  let available = true
  let launched!: Promise<boolean>
  act(() => { launched = result.current.start(input, () => held.promise, () => available) })
  available = false
  await act(async () => {
    held.resolve({ id: job.request_id, owner: 'verified-owner', committed, cancel })
    expect(await launched).toBe(false)
  })
  expect(postCalls()).toHaveLength(0)
  expect(committed).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledTimes(1)
})

it('waits for an explicit fresh-draft launch before discovering durable work', async () => {
  const committed = vi.fn(async () => {})
  const reserve = vi.fn(async () => ({ id: job.request_id, owner: 'verified-owner', committed, cancel: vi.fn() }))
  let created = false
  fetchMock.mockImplementation(async (_path: string, init: RequestInit) => {
    if (init.method === 'POST') {
      created = true
      return json(job, 202)
    }
    return created ? json({ jobs: [job] }) : json({ detail: 'Conversation not found.' }, 404)
  })
  const { result, rerender } = renderHook(
    ({ enabled }) => useDurableChatJobs(job.conversation_id, enabled, vi.fn(), true),
    { initialProps: { enabled: true } },
  )
  await flush()
  expect(fetchMock).not.toHaveBeenCalled()
  expect(result.current.ready).toBe(true)
  await act(async () => { expect(await result.current.start(input, reserve)).toBe(true) })
  expect(postedBodies()).toEqual([{ ...input, request_id: job.request_id, create_from_draft: true }])
  expect(postCalls()[0][1].headers['X-Chat-Draft-Owner']).toBe('verified-owner')
  expect(committed).toHaveBeenCalledOnce()
  await waitFor(() => expect(result.current.jobs).toEqual([job]))
  rerender({ enabled: false })
  expect(result.current.jobs).toEqual([])
  rerender({ enabled: true })
  await waitFor(() => expect(result.current.jobs).toEqual([job]))
})

it('discovers an admitted draft if availability changes while its receipt is in flight', async () => {
  const posted = deferred<Response>()
  const reserve = vi.fn(async () => ({
    id: job.request_id, owner: 'verified-owner', committed: vi.fn(async () => {}), cancel: vi.fn(async () => {}),
  }))
  fetchMock.mockImplementation(async (_path: string, init: RequestInit) =>
    init.method === 'POST' ? posted.promise : json({ jobs: [job] }))
  const { result, rerender } = renderHook(
    ({ enabled }) => useDurableChatJobs(job.conversation_id, enabled, vi.fn(), true, 'verified-owner'),
    { initialProps: { enabled: true } },
  )
  let pending!: Promise<boolean>
  act(() => { pending = result.current.start(input, reserve) })
  await waitFor(() => expect(postCalls()).toHaveLength(1))
  rerender({ enabled: false })
  rerender({ enabled: true })
  await act(async () => { posted.resolve(json(job, 202)); await pending })
  await waitFor(() => expect(result.current.jobs).toEqual([job]))
  expect(postCalls()).toHaveLength(1)
})

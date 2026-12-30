import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { operateRemote } from '../../../lib/api'
import { enqueueQueuedSend, loadQueuedSends, saveQueuedSends } from '../../../lib/chatQueue'
import { RemoteModelPicker, useRemoteModel } from '../RemoteModelPicker'

vi.mock('../../../lib/api', () => ({ operateRemote: vi.fn() }))

const api = vi.mocked(operateRemote)
let state: ReturnType<typeof useRemoteModel>
function Test({ remote, session }: { remote: string; session: string }) {
  state = useRemoteModel(remote, 'hermes', session)
  return <><RemoteModelPicker state={state} variant="bar" />
    {state.id && <div data-testid="model-actions"><RemoteModelPicker state={state}/></div>}</>
}
function setup() {
  const client = new QueryClient()
  const view = (remote: string, session: string) => <QueryClientProvider client={client}>
    <Test remote={remote} session={session} />
  </QueryClientProvider>
  const page = render(view('studio', 'a'))
  return (remote: string, session: string) => page.rerender(view(remote, session))
}
const picker = () => screen.getByTestId('remote-model-bar').querySelector('select') as HTMLSelectElement
const payload = (remote: string, scope: string, models: string[]) => ({
  remote, op: 'models', ok: true, detail: '', data: { scope, models },
})

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  api.mockReset().mockImplementation(async remote => payload(remote, 'owner', ['s', 't']))
})

it('isolates identical session names and restores a choice after switching back', async () => {
  const switchTo = setup()
  await waitFor(() => expect(picker().disabled).toBe(false))
  const url = location.href
  fireEvent.change(picker(), { target: { value: 't' } })
  const saved = state.snapshot
  expect(saved?.id).toBe('t')
  switchTo('studio', 'b')
  expect(picker().value).toBe('')
  expect(state.holds(saved)).toBe(true)
  switchTo('office', 'a')
  await waitFor(() => expect(picker().disabled).toBe(false))
  expect(picker().value).toBe('')
  expect(state.holds(saved)).toBe(true)
  switchTo('studio', 'a')
  await waitFor(() => expect(picker().value).toBe('t'))
  expect(state.holds(saved)).toBe(false)
  expect(location.href).toBe(url)
  fireEvent.click(screen.getByLabelText('Clear model override'))
  expect(state.id).toBe('')
  expect(screen.queryByTestId('remote-model-chip')).toBeNull()
})

it('holds unknown, retired and foreign choices and distinguishes an explicit default', async () => {
  setup()
  await waitFor(() => expect(state.snapshot?.id).toBe(''))
  const defaultChoice = state.snapshot
  expect(state.holds(undefined)).toBe(true)
  expect(state.holds(defaultChoice)).toBe(false)
  act(() => state.choose('s'))
  saveQueuedSends('fixture', enqueueQueuedSend([], 'test', 11, [], undefined, state.snapshot))
  act(() => state.choose('t'))
  const saved = loadQueuedSends('fixture')[0].remoteModel
  expect(saved?.id).toBe('s')
  expect(state.holds(saved)).toBe(false)
  api.mockResolvedValueOnce(payload('studio', 'owner', ['t']))
  fireEvent.click(screen.getByLabelText('Refresh remote models'))
  await waitFor(() => expect(state.models).toEqual(['t']))
  expect(state.holds(saved)).toBe(true)
  api.mockResolvedValueOnce(payload('studio', 'another', ['s', 't']))
  fireEvent.click(screen.getByLabelText('Refresh remote models'))
  await waitFor(() => expect(picker().value).toBe(''))
  expect(state.holds(saved)).toBe(true)
  expect(state.holds(defaultChoice)).toBe(true)
})

it.each(['mini','gemini-3.8-flash-high-long-model-name'])('keeps the full selected model accessible: %s', id => {
  const choose = vi.fn()
  render(<RemoteModelPicker state={{enabled:true, available:true, id, models:[id], choose} as unknown as ReturnType<typeof useRemoteModel>} />)
  const control = screen.getByRole('combobox',{name:'Remote model'})
  expect(control).toHaveAttribute('title',id)
  expect(control).toHaveValue(id)
  expect(choose).not.toHaveBeenCalled()
})

it('hides redundant optional singleton model choice but preserves provider-default send', async () => {
  api.mockResolvedValueOnce(payload('studio','owner',['hermes-agent']))
  setup()
  await waitFor(()=>expect(state.snapshot?.id).toBe(''))
  expect(screen.queryByTestId('remote-model-bar')).toBeNull()
  expect(state.holds(state.snapshot)).toBe(false)
})
it('keeps default chat operable when provider explicitly reports an optional unavailable catalog', async () => {
  api.mockResolvedValueOnce({remote:'studio',op:'models',ok:false,detail:'upstream unavailable',data:{scope:'owner',models:[],required:false}})
  setup()
  await waitFor(()=>expect(state.snapshot?.id).toBe(''))
  expect(state.holds(state.snapshot)).toBe(false)
  expect(screen.queryByTestId('remote-model-bar')).toBeNull()
})
it('does not bypass a required native model on unavailable catalog',async()=>{
  api.mockResolvedValueOnce({remote:'studio',op:'models',ok:false,detail:'upstream unavailable',data:{scope:'owner',models:[],required:true}})
  setup()
  await waitFor(()=>expect(state.required).toBe(true))
  expect(state.snapshot).toBeUndefined()
  expect(state.holds(undefined)).toBe(true)
  expect(screen.getByTestId('remote-model-bar')).toBeVisible()
})
it('holds an explicit unavailable override until the user deliberately clears it',async()=>{
  api.mockResolvedValueOnce(payload('studio','owner',['s','t']))
  setup()
  await waitFor(()=>expect(state.snapshot?.id).toBe(''))
  act(()=>state.choose('s'))
  api.mockResolvedValueOnce({remote:'studio',op:'models',ok:false,detail:'upstream unavailable',data:{scope:'owner',models:[],required:false}})
  fireEvent.click(screen.getByLabelText('Refresh remote models'))
  await waitFor(()=>expect(state.stale).toBe(true))
  expect(state.snapshot).toBeUndefined()
  expect(state.stale).toBe(true)
  fireEvent.click(screen.getByLabelText('Clear model override'))
  await waitFor(()=>expect(state.snapshot?.id).toBe(''))
  expect(state.holds(state.snapshot)).toBe(false)
})

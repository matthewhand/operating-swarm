import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import * as api from '../lib/api'
import FleetRoster from './FleetRoster'

const seat = { id: 'east', kind: 'rakazo', base_url: '', configured: true, title: 'East',
  capabilities: { list: true, agents: true, sessions: false, send: true } }
const view = (remote: api.RemoteConnection) => <MemoryRouter><FleetRoster remote={remote} /></MemoryRouter>
const reply = (data: unknown) => ({ remote: 'east', op: 'list', ok: true, detail: '', data })
const expand = () => fireEvent.click(screen.getByRole('button', { name: 'Agents and sessions' }))

afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('requests only a list on demand and opens the exact bot on its own instance', async () => {
  const op = vi.spyOn(api, 'operateRemote').mockResolvedValue(reply({ json: [{ id: 'a&b', name: 'Writer' }] }))
  const page = render(view(seat))
  expect(op).not.toHaveBeenCalled()
  expand()
  expect(await screen.findByRole('link', { name: 'Writer' })).toHaveAttribute('href', '/chat?remote=east&session=a%26b')
  expect(op).toHaveBeenCalledExactlyOnceWith('east', { op: 'list' }, expect.anything())
  expect(screen.queryByText(/Sessions/)).toBeNull()
  page.rerender(view({ ...seat, base_url: 'https://replacement.example' }))
  expect(screen.queryByText('Writer')).toBeNull()
})

it('keeps gateway models out of the roster and distinguishes missing, empty and failed reads', async () => {
  vi.spyOn(api, 'operateRemote')
    .mockResolvedValueOnce(reply({ models: [{ id: 'model' }], sessions: { data: [{ id: 's', title: 'Topic' }] } }))
    .mockResolvedValueOnce(reply({ agents: [], sessions: null }))
    .mockResolvedValueOnce({ ...reply({}), ok: false, detail: 'private diagnostic' })
  render(view({ ...seat, kind: 'custom', capabilities: { ...seat.capabilities, sessions: true } }))
  expand()
  expect(await screen.findByRole('link', { name: 'Topic' })).toHaveAttribute('href', '/chat?remote=east&session=s')
  expect(screen.queryByText('model')).toBeNull()
  expect(screen.getByText('List unavailable')).toBeInTheDocument()
  fireEvent.click(screen.getByText('Reload lists'))
  expect(await screen.findByText('None returned')).toBeInTheDocument()
  expect(screen.getByText('List unavailable')).toBeInTheDocument()
  expect(screen.queryByText('Topic')).toBeNull()
  fireEvent.click(screen.getByText('Reload lists'))
  expect(await screen.findByText(/Could not read/)).toBeInTheDocument()
  expect(screen.queryByText('private diagnostic')).toBeNull()
})

it('shows Hermes sessions even when stale capability metadata advertises bots', async () => {
  vi.spyOn(api, 'operateRemote').mockResolvedValue(reply({
    agents: [{ id: 'legacy', name: 'Legacy bot row' }],
    sessions: { data: [{ id: 's', title: 'Profile session' }] },
  }))
  render(view({ ...seat, kind: 'hermes', capabilities: { ...seat.capabilities, sessions: true } }))
  expand()
  expect(await screen.findByRole('link', { name: 'Profile session' })).toHaveAttribute('href', '/chat?remote=east&session=s')
  expect(screen.queryByText('Legacy bot row')).toBeNull()
  expect(screen.queryByText('List unavailable')).toBeNull()
})

it('does not show a stale result after a remote switch or accept a foreign list', async () => {
  let finish!: (result: api.RemoteOperateResult) => void
  vi.spyOn(api, 'operateRemote').mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(reply({ bots: [{ id: 'old' }] }))
  const page = render(view(seat))
  expand()
  page.rerender(view({ ...seat, id: 'west' }))
  expand()
  finish(reply({ bots: [{ id: 'old' }] }))
  expect(await screen.findByText(/Could not read/)).toBeInTheDocument()
  expect(screen.queryByText('old')).toBeNull()
})

it('keeps session-only rows out of the agent list and read-only rows out of chat', async () => {
  vi.spyOn(api, 'operateRemote').mockResolvedValue(reply([{ id: 's', title: 'Report' }]))
  render(view({ ...seat, kind: 'openmuse', capabilities: { list: true, agents: false, sessions: true, send: false } }))
  expand()
  expect(await screen.findByText('Report')).toBeInTheDocument()
  expect(screen.queryByText(/Agents \(/)).toBeNull()
  expect(screen.queryByRole('link')).toBeNull()
})

it('never probes placeholders, unsupported operations or the dedicated Orca chat route', () => {
  for (const remote of [{ ...seat, base_url_placeholder: true }, { ...seat, kind: 'orca' }, { ...seat, capabilities: {} }]) {
    expect(render(view(remote)).container).toBeEmptyDOMElement()
  }
})

it('rejects a catalog from another TrueForge instance before labeling it', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    remote: 'west', ok: true, sessions: [{ id: 'foreign' }], agents: [],
  }))
  render(view({ ...seat, kind: 'trueforge', capabilities: { ...seat.capabilities, sessions: true } }))
  expand()
  expect(await screen.findByText(/Could not read/)).toBeInTheDocument()
  expect(screen.queryByText('foreign')).toBeNull()
})

it('respects a tagged flat list when a remote offers both pickers', async () => {
  vi.spyOn(api, 'operateRemote').mockResolvedValue(reply({ rows_are: 'sessions', data: [{ id: 'only' }] }))
  render(view({ ...seat, kind: 'custom', capabilities: { ...seat.capabilities, sessions: true } }))
  expand()
  expect(await screen.findByRole('link', { name: 'only' })).toHaveAttribute('href', '/chat?remote=east&session=only')
  expect(screen.queryByText('Agents (1)')).toBeNull()
})

it('accepts a normalized instance ID while preserving the selected route spelling', async () => {
  vi.spyOn(api, 'operateRemote').mockResolvedValue(reply({ json: [{ id: 'actor' }] }))
  render(view({ ...seat, id: 'East' }))
  expand()
  expect(await screen.findByRole('link', { name: 'actor' })).toHaveAttribute('href', '/chat?remote=East&session=actor')
})

it('does not expose Herdr pane-as-chat legacy roster links',()=>{
  const operate=vi.spyOn(api,'operateRemote')
  render(view({id:'herdr',kind:'herdr',base_url:'',configured:true,title:'Herdr',
    capabilities:{list:true,agents:true,sessions:false,send:false}}))
  expect(screen.queryByRole('button',{name:/Agents and sessions/})).toBeNull()
  expect(operate).not.toHaveBeenCalled()
})

it('does not render chat deep-links when a remote is not send-eligible', async () => {
  vi.spyOn(api, 'operateRemote').mockResolvedValue(reply({ json: [{ id: 'actor', name: 'DraftBot' }] }))
  render(view({ ...seat, capabilities: { ...seat.capabilities, send: false } }))
  expand()
  expect(await screen.findByText('DraftBot')).toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'DraftBot' })).toBeNull()
})

it('aborts an in-flight list read on collapse without disabling the toggle', async () => {
  let capturedSignal: AbortSignal | undefined
  vi.spyOn(api, 'operateRemote').mockImplementation((_id, _body, opts) => {
    capturedSignal = opts?.signal
    return new Promise(() => {})
  })
  render(view(seat))
  const toggle = screen.getByRole('button', { name: 'Agents and sessions' })
  fireEvent.click(toggle)
  expect(toggle).not.toBeDisabled()
  expect(capturedSignal?.aborted).toBe(false)
  fireEvent.click(toggle)
  expect(capturedSignal?.aborted).toBe(true)
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
})

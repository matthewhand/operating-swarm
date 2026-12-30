/**
 * #789 + #1812 — a herdr seat's talk-to choice is a SESSION, and #1812 puts
 * sessions in the navbar, not the composer.
 *
 * #789 retired the dedicated herdr navbar popup (#543) in favour of the
 * composer's two-stage routing picker: stage 1 the Herdr remote, stage 2 the
 * configured panes from GET /v1/herdr-agents/, picking one landing in
 * `?remote=herdr&session=<name>`. #1812 supersedes the stage 2: the composer
 * control is a provider select. These tests pin both halves — the composer
 * offers providers only, and the navbar History switcher still lands a pick in
 * `?remote=herdr&session=<name>`. The retired surfaces (`herdr-agent-picker`
 * button, `herdr-agent-popup`) must stay gone.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { setDraftPrincipal } from '../../features/chat/usePerAgentDraft'
import { herdrTabKey } from '../../lib/herdrNative'
import { clearAllQueuedSends } from '../../lib/chatQueue'

class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: MockWebSocket[] = []
  readyState = MockWebSocket.CONNECTING
  onopen: ((ev?: Event) => void) | null = null
  onmessage: ((ev?: Event) => void) | null = null
  onclose: ((ev?: Event) => void) | null = null
  send = vi.fn()
  close = vi.fn()
  url: string
  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }
  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.(new Event('open'))
  }
}

function remotesCatalog() {
  return {
    object: 'list',
    kinds: [{ id: 'herdr', label: 'Herdr' }],
    configured: [
      {
        id: 'herdr',
        kind: 'herdr',
        title: 'Herdr',
        source: 'config',
        base_url: 'http://127.0.0.1:8930',
        // #1202 the real /v1/remotes/ row carries `capabilities`; herdr
        // declares resumable sessions, which the navbar Session picker gates
        // on. #1812 moved session resume out of the composer and onto it.
        capabilities: { list: true, send: false, sessions: false },
      },
    ],
  }
}

function stubFetch(state={terminal:"native-terminal", reject:false}) {
  return vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/operate/')) {
      const body=JSON.parse(String(init?.body||'{}'))
      const machine=body.machine_id||'local'
      const pane={pane_id:'w1B:p4',terminal_id:state.terminal,state:'idle',agent:true,label:'Terminal'}
      return {ok:true,status:200,json:async()=>({remote:'herdr',op:body.op,ok:body.op==='herdr-native-read'&&!state.reject||body.op!=='herdr-native-read',
        data:body.op==='herdr-native-read'?{kind:'terminal',text:'NATIVE-TEXT',pane,identity:{remote_id:'herdr',machine_id:machine,workspace_id:body.workspace_id,tab_id:body.tab_id,pane_id:body.pane_id,terminal_id:body.terminal_id}}:{
          machine_id:machine,machines:[{id:'local',label:'Local Herdr'},{id:'native-remote',label:'Ubuntu GTX'}],
          workspaces:[{id:'w1B',label:'Engineering',tabs:[{id:'w1B:tF',workspace_id:'w1B',label:'Review',panes:[pane]}]}]
        }})} as Response
    }
    if (url.includes('/v1/remotes') || url.includes('remotes_catalog')) {
      return { ok: true, status: 200, json: async () => remotesCatalog() } as Response
    }
    if (url.includes('/v1/herdr-agents/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'list',
          data: [
            { id: 3, object: 'herdr.agent', kind: 'herdr', name: 'w3:p1', remote: 'localhost', created_at: '', updated_at: '' },
            { id: 7, object: 'herdr.agent', kind: 'herdr', name: 'grok', remote: 'max', created_at: '', updated_at: '' },
          ],
        }),
      } as Response
    }
    return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
  })
}

/** MemoryRouter's location is internal — surface it for URL assertions. */
function LocationProbe() {
  const location = useLocation()
  return <span data-testid="router-location" data-search={location.search} />
}

function renderChat(initialEntry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <LocationProbe />
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('#789 — herdr routing through the composer picker', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    window.localStorage.clear()
    setDraftPrincipal('herdr-owner')
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal('fetch', stubFetch())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    clearAllQueuedSends()
    resetConversationThreads()
    window.localStorage.clear()
  })

  it('does not permit stale pane IDs, and uses the existing History palette for native grouped tabs', async () => {
    renderChat('/chat?remote=herdr&session=w3:p2')
    await act(async()=>{MockWebSocket.instances[0]?.open()})
    expect(screen.queryByTestId('herdr-agent-picker')).toBeNull()
    expect(screen.queryByTestId('herdr-agent-popup')).toBeNull()
    fireEvent.click(await screen.findByRole('button',{name:'Select Herdr session'}))
    expect(await screen.findByText('Engineering')).toBeTruthy()
    expect(await screen.findByRole('option',{name:/Review/})).toBeTruthy()
    expect(screen.queryByText('w3:p2')).toBeNull()
    expect(screen.queryByLabelText('Prompt the terminal agent')).toBeNull()
  })
  it('selects exact tab and renders terminal output, not fabricated chat',async()=>{
    renderChat('/chat?remote=herdr')
    fireEvent.click(await screen.findByRole('button',{name:'Select Herdr session'}))
    fireEvent.click(await screen.findByRole('option',{name:/Review/}))
    await waitFor(()=>{
      const params=new URLSearchParams(screen.getByTestId('router-location').getAttribute('data-search')||'')
      expect(params.get('session')).toBe(herdrTabKey('local','w1B','w1B:tF'))
      expect(params.get('machine')).toBe('local')
    })
    expect(await screen.findByLabelText('Native terminal output')).toHaveTextContent('NATIVE-TEXT')
  })
  it('loads native catalogue without issuing terminal input for an implicit target',async()=>{
    const fetchMock=stubFetch();vi.stubGlobal('fetch',fetchMock)
    renderChat('/chat?remote=herdr')
    await waitFor(()=>expect(fetchMock.mock.calls.some(c=>String(c[0]).includes('/operate/')&&String(c[1]?.body).includes('herdr-native-catalog'))).toBe(true))
    expect(fetchMock.mock.calls.some(c=>String(c[1]?.body).includes('herdr-native-send'))).toBe(false)
    expect(screen.queryByLabelText('Prompt the terminal agent')).toBeNull()
  })
  it('refreshes stale catalogue without reading or rebinding a reused pane until explicit selection',async()=>{
    const state={terminal:'native-terminal',reject:false}
    const fetchMock=stubFetch(state)
    vi.stubGlobal('fetch',fetchMock)
    renderChat('/chat?remote=herdr')
    fireEvent.click(await screen.findByRole('button',{name:'Select Herdr session'}))
    const row=await screen.findByRole('option',{name:/Review/})
    expect(row).toHaveAttribute('data-status','idle')
    fireEvent.click(row)
    expect(await screen.findByLabelText('Native terminal output')).toHaveTextContent('NATIVE-TEXT')
    const countCatalog=()=>fetchMock.mock.calls.filter(c=>String(c[1]?.body).includes('herdr-native-catalog')).length
    const before=countCatalog()
    state.terminal='replacement-terminal';state.reject=true
    fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
    await waitFor(()=>expect(countCatalog()).toBeGreaterThan(before))
    expect(await screen.findByText('The selected terminal changed. Explicitly select a terminal again.')).toBeTruthy()
    expect(screen.queryByLabelText('Native terminal output')).toBeNull()
    expect(fetchMock.mock.calls.some(c=>String(c[1]?.body).includes('herdr-native-read')&&String(c[1]?.body).includes('replacement-terminal'))).toBe(false)
    state.reject=false
    fireEvent.change(screen.getByRole('combobox',{name:'Terminal'}),{target:{value:JSON.stringify(['w1B:p4','replacement-terminal'])}})
    expect(await screen.findByLabelText('Native terminal output')).toHaveTextContent('NATIVE-TEXT')
  })

})

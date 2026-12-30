/**
 * #1352 — ChatPage wires the selected agent's provider (as configured for the
 * seat / Edit agent) onto the navbar agent options, so the picker lists only
 * that provider's agents. The default inference profile is never the source.
 *
 * The seat is an API agent (`codey`); the palette also carries an `opencode`
 * CLI seat, a `codex` CLI seat, and a `support` API agent. Only the selected
 * agent's provider may appear.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { clearAllQueuedSends } from '../../lib/chatQueue'
import { rememberNativeBot } from '../../lib/nativeBotPreference'
import { saveInferenceList } from '../../lib/agentEdits'

type WsHandler = ((ev?: Event) => void) | null

class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: MockWebSocket[] = []
  readyState = MockWebSocket.CONNECTING
  onopen: WsHandler = null
  onmessage: WsHandler = null
  onclose: WsHandler = null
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

function blueprint(id: string, name: string) {
  return {
    id,
    object: 'blueprint',
    name,
    description: '',
    required_mcp_servers: [],
    tags: [],
    installed: true,
    compiled: true,
    rail: true,
  }
}

const BLUEPRINTS = {
  object: 'list',
  data: [blueprint('codey', 'Codey'), blueprint('support', 'Support')],
}

const CLI_AGENTS = {
  clis: ['opencode', 'codex'],
  known: ['opencode', 'codex'],
  installed: ['opencode', 'codex'],
  configured: ['opencode', 'codex'],
  discovered: ['opencode', 'codex'],
  default_cli: 'opencode',
  list_models: {},
  native_consensus: {},
  catalog: {},
  remote_boxes: [],
  rail: [
    { id: 'opencode-seat', object: 'cli.agent', name: 'Opencode seat', cli: 'opencode', kind: 'cli' },
    { id: 'codex-seat', object: 'cli.agent', name: 'Codex seat', cli: 'codex', kind: 'cli' },
  ],
}

type PreferenceStub = {id:string;revision:number;offline?:boolean;patches?:string[]}
const HERMES=[
  {id:'hermes-os',kind:'hermes',title:'Hermes Operating Swarm',source:'config',base_url:'http://127.0.0.1:18642/p/operatingswarm',capabilities:{list:true,send:true,sessions:true,agents:false}},
  {id:'hermes-worker',kind:'hermes',title:'Hermes Worker',source:'config',base_url:'http://127.0.0.1:18642/p/worker',capabilities:{list:true,send:true,sessions:true,agents:false}},
  {id:'nemo',kind:'hermes',title:'Nemo',source:'config',base_url:'http://127.0.0.1:8642',capabilities:{list:true,send:true,sessions:true,agents:false}},
]
function stubSeatFetch(remoteBots: string[] = [], history = false, preference?: PreferenceStub,hermes=false) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/operate/') && url.includes('rakazo')) {
        return {ok:true,status:200,json:async()=>({remote:'rakazo',op:'list',ok:true,
          data:{json:remoteBots.map(id=>({id,name:id}))}})} as Response
      }
      if (url.includes('/v1/remotes')) return {ok:true,status:200,json:async()=>({
        object:'list', configured:hermes?HERMES:[{id:'rakazo',kind:'rakazo',title:'Rakazo',source:'config',
          base_url:'http://127.0.0.1:3100',capabilities:{list:true,send:true,sessions:false,agents:true}}]
      })} as Response
      if (url.includes('/v1/preferences/remote-bot/')) {
        if (!preference || preference.offline) throw new TypeError('Preferences backend unavailable')
        if (init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body))
          preference.patches?.push(body.bot_id)
          if (body.expected_revision !== preference.revision) {
            return {ok:false,status:409,headers:new Headers(),json:async()=>({
              object:'remote_bot_preference', owner:'a'.repeat(48), remote_id:hermes?'hermes-os':'rakazo',
              bot_id:preference.id,revision:preference.revision,
            })} as Response
          }
          preference.id=body.bot_id
          preference.revision++
        }
        return {ok:true,status:200,json:async()=>({object:'remote_bot_preference',
          owner:'a'.repeat(48),remote_id:hermes?'hermes-os':'rakazo',bot_id:preference.id,revision:preference.revision})} as Response
      }
      if (url.includes('/v1/preferences/')) return {ok:true,status:200,json:async()=>({guest:false,rail_cache_scope:'a'.repeat(48)})} as Response
      if (url.includes('/chat/thread/') && url.includes('rakazo')) {
        const parsed = new URL(url,'http://localhost')
        return {ok:true,status:200,json:async()=>({agent_id:'remote:rakazo',
          conversation_id:parsed.searchParams.get('conversation_id')||'remote-rakazo',
          messages:history?[{id:'historic',role:'user',content:'Old conversation'}]:[]})} as Response
      }
      if (url.includes('/v1/cli-agents/') && url.includes('/models/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ cli: 'opencode', models: ['opencode-go/x'] }),
        } as Response
      }
      if (url.includes('/v1/cli-agents/')) {
        return { ok: true, status: 200, json: async () => CLI_AGENTS } as Response
      }
      if (url.includes('/v1/blueprints/custom/')) {
        return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
      }
      if (url.includes('/v1/blueprints/')) {
        return { ok: true, status: 200, json: async () => BLUEPRINTS } as Response
      }
      if (url.includes('/v1/llm-profiles/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'llm_profiles',
            profiles: [],
            default_llm_profile: 'litellm/orchestration',
            default_is_auto: false,
            override_per_task: false,
            task_llm_profiles: {},
            routes: {},
            warnings: [],
            task_classes: [],
          }),
        } as Response
      }
      if (url.includes('team_rosters') || url.includes('team-rosters')) {
        return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
      }
      if (url.includes('/chat/thread/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ agent_id: 'codey', conversation_id: 'x', messages: [] }),
        } as Response
      }
      return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
    }),
  )
}

function Address(){return <output data-testid="current-route">{useLocation().search}</output>}
function renderChat(initialEntry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path="/chat" element={<><Address/><ChatPage /></>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

async function waitForHeader() {
  await act(async () => {
    MockWebSocket.instances[0]?.open()
  })
  await waitFor(() => {
    expect(screen.getByTestId('selected-agent-header')).toBeInTheDocument()
  })
}

describe('#1352 ChatPage navbar agent picker provider scoping', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    clearAllQueuedSends()
    window.localStorage.clear()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    stubSeatFetch()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    clearAllQueuedSends()
    resetConversationThreads()
    window.localStorage.clear()
  })

  it.each([false, true])('hides the native bot picker for API and CLI seats (%s)', async (cli) => {
    if (cli) saveInferenceList('codey', [{ id: 'opencode', kind: 'cli', label: 'opencode' }])
    renderChat('/chat?blueprint=codey')
    await waitForHeader()

    const seat = screen.getByTestId('selected-agent-header').getAttribute('data-seat')
    expect(seat).toMatch(/:codey$/)
    expect(screen.queryByTestId('os-navbar-agent-picker')).not.toBeInTheDocument()
    expect(screen.getByTestId('selected-agent-header')).toHaveAttribute('data-seat', seat)
    expect(screen.queryByTestId('os-navbar-agent-picker-menu')).not.toBeInTheDocument()
  })
  it('binds an empty native target route to its actual first bot and omits the single-bot selector', async () => {
    stubSeatFetch(['north'])
    renderChat('/chat?remote=rakazo')
    await waitFor(() => expect(screen.getByTestId('current-route')).toHaveTextContent('session=north'), {timeout:4000})
    expect(screen.queryByTestId('os-navbar-agent-picker')).not.toBeInTheDocument()
  })
  it('does not redirect a bound conversation to a different target', async () => {
    stubSeatFetch(['north','south'])
    renderChat('/chat?remote=rakazo&session=old')
    await waitFor(() => expect(screen.getByTestId('os-navbar-agent-picker')).toBeInTheDocument(), {timeout:4000})
    expect(screen.getByTestId('current-route')).toHaveTextContent('session=old')
  })
  it('restores the verified browser owner preference when returning to a provider', async () => {
    stubSeatFetch(['north','south'])
    rememberNativeBot('a'.repeat(48),'rakazo','south',[{id:'north',label:'North'},{id:'south',label:'South'}])
    renderChat('/chat?remote=rakazo')
    await waitFor(() => expect(screen.getByTestId('current-route')).toHaveTextContent('session=south'), {timeout:4000})
    expect(screen.getByTestId('os-navbar-agent-picker')).toBeInTheDocument()
  })
  it('restores the authoritative server target on a new device and does not save a historic deep link', async () => {
    const server={id:'south',revision:4,patches:[] as string[]}
    stubSeatFetch(['north','south'],false,server)
    const first=renderChat('/chat?remote=rakazo&session=north')
    await waitFor(()=>expect(screen.getByTestId('os-navbar-agent-picker')).toBeInTheDocument())
    expect(screen.getByTestId('current-route')).toHaveTextContent('session=north')
    first.unmount()
    window.localStorage.clear()
    renderChat('/chat?remote=rakazo')
    await waitFor(()=>expect(screen.getByTestId('current-route')).toHaveTextContent('session=south'))
    expect(server.patches).toEqual([])
  })
  it('persists an explicit picker choice and reloads that choice on another device', async () => {
    const server={id:'north',revision:2,patches:[] as string[]}
    stubSeatFetch(['north','south'],false,server)
    const first=renderChat('/chat?remote=rakazo')
    await waitFor(()=>expect(screen.getByTestId('current-route')).toHaveTextContent('session=north'))
    fireEvent.click(screen.getByTestId('os-navbar-agent-picker'))
    fireEvent.click(await screen.findByTestId('os-navbar-agent-option-south'))
    await waitFor(()=>expect(server.patches).toEqual(['south']))
    expect(screen.getByTestId('current-route')).toHaveTextContent('session=south')
    first.unmount()
    window.localStorage.clear()
    renderChat('/chat?remote=rakazo')
    await waitFor(()=>expect(screen.getByTestId('current-route')).toHaveTextContent('session=south'))
  })
  it('uses verified browser cache if preference backend is unavailable and then respects newer server revision', async () => {
    const server={id:'south',revision:2,patches:[] as string[],offline:false}
    stubSeatFetch(['north','south'],false,server)
    const first=renderChat('/chat?remote=rakazo')
    await waitFor(()=>expect(screen.getByTestId('current-route')).toHaveTextContent('session=south'))
    first.unmount()
    server.offline=true
    const second=renderChat('/chat?remote=rakazo')
    await waitFor(()=>expect(screen.getByTestId('current-route')).toHaveTextContent('session=south'))
    fireEvent.click(screen.getByTestId('os-navbar-agent-picker'))
    fireEvent.click(await screen.findByTestId('os-navbar-agent-option-north'))
    await waitFor(()=>expect(screen.getByTestId('current-route')).toHaveTextContent('session=north'))
    second.unmount()
    server.id='south';server.revision=3;server.offline=false
    renderChat('/chat?remote=rakazo')
    await waitFor(()=>expect(screen.getByTestId('current-route')).toHaveTextContent('session=south'))
    expect(server.patches).toEqual([])
  })
  it('never routes to a deleted saved target or writes the fallback as a choice', async () => {
    const server={id:'deleted',revision:7,patches:[] as string[]}
    stubSeatFetch(['north','south'],false,server)
    renderChat('/chat?remote=rakazo')
    await waitFor(()=>expect(screen.getByTestId('current-route')).toHaveTextContent('session=north'))
    expect(server.patches).toEqual([])
    expect(server.id).toBe('deleted')
  })
  it('does not automatically assign unbound historical messages to a bot', async () => {
    stubSeatFetch(['north'],true)
    renderChat('/chat?remote=rakazo')
    await waitFor(() => expect(screen.getByText('Choose a current bot')).toBeInTheDocument(), {timeout:4000})
    expect(screen.getByTestId('current-route')).not.toHaveTextContent('session=')
    expect(screen.queryByTestId('os-navbar-agent-picker')).not.toBeInTheDocument()
  })

  it('lists only configured sibling Hermes profiles and navigates to the exact profile without copying old session',async()=>{
    const server={id:'',revision:0,patches:[] as string[]}
    stubSeatFetch([],false,server,true)
    renderChat('/chat?remote=hermes-os&session=historic-os')
    await waitFor(()=>expect(screen.getByTestId('os-navbar-agent-picker')).toBeInTheDocument(),{timeout:4000})
    fireEvent.click(screen.getByTestId('os-navbar-agent-picker'))
    expect(screen.queryByTestId('os-navbar-agent-option-nemo')).not.toBeInTheDocument()
    fireEvent.click(await screen.findByTestId('os-navbar-agent-option-hermes-worker'))
    await waitFor(()=>expect(server.patches).toEqual(['hermes-worker']))
    expect(screen.getByTestId('current-route')).toHaveTextContent('remote=hermes-worker')
    expect(screen.getByTestId('current-route')).not.toHaveTextContent('historic-os')
    expect(screen.getByTestId('current-route')).not.toHaveTextContent('session=')
  })
  it('restores server choice only on connection launch, not explicit historic profile',async()=>{
    const server={id:'hermes-worker',revision:4,patches:[] as string[]}
    stubSeatFetch([],false,server,true)
    const first=renderChat('/chat?remote=hermes-os&session=historic-os')
    await waitFor(()=>expect(screen.getByTestId('os-navbar-agent-picker')).toBeInTheDocument(),{timeout:4000})
    expect(screen.getByTestId('current-route')).toHaveTextContent('session=historic-os')
    first.unmount()
    window.localStorage.clear()
    renderChat('/chat?remote=hermes-os&seatView=browse&hermesConnection=1')
    await waitFor(()=>expect(screen.getByTestId('current-route')).toHaveTextContent('remote=hermes-worker'),{timeout:4000})
    expect(server.patches).toEqual([])
  })
})

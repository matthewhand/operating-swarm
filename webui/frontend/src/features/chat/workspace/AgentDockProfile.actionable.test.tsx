import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentDockSettings, type AgentDockIdentity } from './AgentDockProfile'
import { ToastProvider } from '../../../components/DaisyUI'

const identity: AgentDockIdentity = {name:'API agent', editableId:'api_agent', desktopPool:true, editSpeech:vi.fn(), openDesktopPool:vi.fn(), signInHref:'/login/?next=%2Fchat'}
function mount(value=identity) {
  return render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
    <ToastProvider><AgentDockSettings identity={value}/></ToastProvider>
  </QueryClientProvider>)
}
function endpoints(runtime: unknown, pool:unknown={agent_id:'api_agent',desktop_pool:{mode:'off',desktop_ids:[]}}, speech:unknown={agent_id:'api_agent',speech_mode:'inherit'}) {
  const mock=vi.fn(async (input:RequestInfo|URL, opts?:RequestInit)=>{
    const url=String(input)
    const payload=url.includes('runtime-instruction') ? runtime : url.includes('desktop-pool')?pool:url.includes('/settings/')?speech:{description:'Profile-only copy'}
    if (payload instanceof Response) return payload.clone()
    if (opts?.method==='PATCH') {
      const body=JSON.parse(String(opts.body))
      return Response.json(url.includes('desktop-pool') ? {agent_id:'api_agent', desktop_pool:body.desktop_pool} : {supported:true,instruction:body.instruction})
    }
    if (url.includes('/desktop-pool/desktops/')) return Response.json({desktops:[]})
    return Response.json(payload)
  })
  vi.stubGlobal('fetch',mock)
  return mock
}
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks()})

describe('actionable profile settings',()=>{
  it('uses the runtime instruction only, and offers actual desktop and voice setup actions',async()=>{
    const fetch=endpoints({supported:true,instruction:'Be concise',max_length:8000})
    mount()
    expect(await screen.findByText('Be concise')).toBeVisible()
    expect(screen.getByText('Appended to this agent’s built-in system instructions.')).toBeVisible()
    expect(screen.queryByText('No desktop assigned')).not.toBeInTheDocument()
    expect(screen.getByText('Assign a desktop').closest('summary')).toBeTruthy()
    expect(screen.getByRole('button',{name:'Change playback voice'})).toBeVisible()
    expect(fetch.mock.calls.some(([url])=>String(url).includes('/profile/'))).toBe(false)
  })
  it('saves runtime Description and immediately reflects scoped desktop assignment',async()=>{
    const fetch=endpoints({supported:true,instruction:'Be concise',max_length:8000},{agent_id:'api_agent',desktop_pool:{mode:'off',desktop_ids:[],driver:'',os:'',ttl_seconds:300}})
    mount()
    fireEvent.click(await screen.findByTestId('dock-system-instruction-trigger'))
    fireEvent.change(screen.getByRole('textbox',{name:'Description'}),{target:{value:'New instructions'}})
    fireEvent.click(screen.getByTestId('dock-system-instruction-save'))
    await waitFor(()=>expect(screen.getByTestId('dock-system-instruction-trigger')).toHaveTextContent('New instructions'))
    expect(fetch.mock.calls.some(([url,opts])=>String(url).includes('runtime-instruction')&&opts?.method==='PATCH'&&JSON.parse(String(opts.body)).instruction==='New instructions')).toBe(true)
    fireEvent.click((await screen.findByText('Assign a desktop')).closest('summary')!)
    fireEvent.click(await screen.findByTestId('desktop-pool-mode-auto'))
    fireEvent.click(screen.getByRole('button',{name:'Save desktop pool'}))
    expect(await screen.findByText(/Automatic assignment/)).toBeVisible()
    expect(screen.getByText('Manage Desktop Pool assignment').closest('summary')).toBeTruthy()
  })
  it('hides unsupported runtime Description instead of falling back to a profile-only field',async()=>{
    const fetch=endpoints({supported:false})
    mount()
    await waitFor(()=>expect(fetch.mock.calls.some(([url])=>String(url).includes('runtime-instruction'))).toBe(true))
    await waitFor(()=>expect(screen.queryByRole('region',{name:'About'})).not.toBeInTheDocument())
    expect(fetch.mock.calls.some(([url])=>String(url).includes('/profile/'))).toBe(false)
    expect(screen.queryByText('Shown on the profile only.')).not.toBeInTheDocument()
  })
  it('offers an actual sign-in action for restricted description and computer setup, not dead warning labels',async()=>{
    endpoints(new Response('{}',{status:403}),new Response('{}',{status:403}))
    mount()
    const links=await screen.findAllByRole('link',{name:/Sign in to (edit description|manage desktops)/})
    expect(links).toHaveLength(2)
    for(const link of links) expect(link).toHaveAttribute('href',identity.signInHref)
    expect(screen.queryByText('Assignment unavailable')).not.toBeInTheDocument()
  })
  it('offers retry and global setup on malformed/unavailable configuration',async()=>{
    endpoints(new Response('{}',{status:500}),{agent_id:'api_agent'},new Response('{}',{status:500}))
    mount()
    expect(await screen.findByRole('button',{name:'Retry description'})).toBeVisible()
    expect(await screen.findByRole('button',{name:'Retry assignment'})).toBeVisible()
    fireEvent.click(screen.getByRole('button',{name:'Open Desktop Pool settings'}))
    expect(identity.openDesktopPool).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('button',{name:'Retry voice settings'})).toBeVisible()
    expect(screen.queryByText('Assignment unavailable')).not.toBeInTheDocument()
  })
})

it('does not mount or query computer assignment for a seat without the capability',async()=>{
  const fetch=endpoints({supported:false})
  mount({...identity,name:'Native CLI',editableId:'native-cli',desktopPool:false})
  await waitFor(()=>expect(fetch.mock.calls.some(([url])=>String(url).includes('runtime-instruction'))).toBe(true))
  expect(screen.queryByRole('region',{name:'Computer'})).not.toBeInTheDocument()
  expect(fetch.mock.calls.some(([url])=>String(url).includes('desktop-pool'))).toBe(false)
})

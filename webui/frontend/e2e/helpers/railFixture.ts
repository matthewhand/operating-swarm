import { readFileSync } from 'node:fs'
import type { Page } from '@playwright/test'

/** Real bundled UI, isolated API fixtures, no live requests or inference. */
export async function railFixture(page: Page, baseURL: string, side: 'left' | 'right', railWidth: number) {
  await page.addInitScript(({side, railWidth}) => {
    localStorage.setItem('swarm_rail_side', side)
    localStorage.setItem('swarm_rail_width', String(railWidth))
    localStorage.setItem('swarm_pinned_agents', JSON.stringify([
      {id:'support',name:'Support'}, {id:'codey',name:'Codey'}, {id:'poet',name:'Poet'},
    ]))
  }, {side, railWidth})
  const origin = new URL(baseURL).origin
  const stamp = JSON.parse(readFileSync('dist/oswarm-build.json','utf8'))
  const assets = [...readFileSync('dist/index.html','utf8').matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)].map(m => m[1])
  const blueprints = ['support','codey','poet','long-name'].map((id,i)=> ({
    id, object:'blueprint', name: ['Support','Codey','Poet','A very long assistant display name'][i],
    kind:'api', description:'Fixture assistant', installed:true, compiled:true, rail:true,
  }))
  await page.context().routeWebSocket('**/*', socket=>socket.onMessage(()=>{}))
  await page.context().route('**/*', async route => {
    const req=route.request(), url=new URL(req.url()), endpoint=url.pathname
    if(url.origin!==origin) return route.abort()
    if(req.isNavigationRequest()) return route.fulfill({response:await route.fetch({url:origin+'/'})})
    if(endpoint.startsWith('/assets/')) return route.continue()
    if(endpoint==='/v1/system/build/') return route.fulfill({json:{frontend:{assets},manifest:{source_revision_full:stamp.revision,dist:{status:'compatible',payload:stamp.payload,sha256:stamp.payload}}}})
    if(endpoint.startsWith('/chat/thread')) return route.fulfill({json:{agent_id:'support',kind:'api',conversation_id:'rail-fixture',messages:[],summaries:[]}})
    if(endpoint.startsWith('/v1/blueprints')) return route.fulfill({json:{object:'list',data:blueprints}})
    if(endpoint.startsWith('/v1/preferences')) return route.fulfill({json:{object:'user_preferences',principal:'session:fixture',guest:true,empty:true,favourites:[],hidden_agents:[]}})
    if(endpoint.startsWith('/v1/remotes')) return route.fulfill({json:{object:'list',kinds:[{id:'hermes',label:'Hermes'}],configured:[{id:'hermes',kind:'hermes',title:'Hermes fixture',source:'config',base_url:'http://127.0.0.1:19988',ui_url:'http://127.0.0.1:19988/ui',capabilities:{list:true,send:true,sessions:true}}],data:[]}})
    if(endpoint.startsWith('/health')) return route.fulfill({json:{status:'ok'}})
    return route.fulfill({json:{object:'list',data:[],configured:[],kinds:[]}})
  })
  await page.goto('/chat?blueprint=support&session=rail-fixture')
}

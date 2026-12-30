import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
const origin=new URL(process.env.BASE||'http://127.0.0.1:4173').origin
const browser=await chromium.launch({headless:true,args:CHROMIUM_ARGS,executablePath:process.env.CHROME_BIN||resolveChromium()})
const output=process.env.OUT_DIR
if(output)await mkdir(output,{recursive:true})
const members=['Architect','Engineer','Tester','Skeptic'].map((name,i)=>({id:'member-'+i,name,kind:'api',role:'default',source:'blueprint:member-'+i}))
const teams=[{id:'demo',name:'Pinned channel',members,wires:{handoff:false,as_tool:false},object:'team_roster',sequential:false},{id:'other',name:'Other channel',members,wires:{handoff:false,as_tool:false},object:'team_roster',sequential:false}]
const pins=[{id:'team:demo',name:'Pinned channel'}]
const blueprints=members.map(m=>({...m,id:m.id,object:'blueprint',description:'Fixture member',installed:true,compiled:true,rail:true,required_mcp_servers:[],tags:[]}))
try{
 for(const width of [320,70]){
  const page=await browser.newPage({viewport:{width:1440,height:900}})
  await page.addInitScript(({width,pins})=>{
   localStorage.setItem('swarm_pinned_agents',JSON.stringify(pins))
   localStorage.setItem('swarm_rail_width',String(width))
   localStorage.setItem('swarm_experimental_group_chats_in_rail','on')
  },{width,pins})
  await page.route('**/*',async r=>{
   const u=new URL(r.request().url())
   if(u.origin!==origin)return r.abort()
   if(u.pathname==='/team_rosters.json'||u.pathname==='/v1/team-rosters/'||u.pathname==='/v1/team-rosters')return r.fulfill({json:{object:'list',data:teams}})
   if(u.pathname.startsWith('/v1/team-rosters/')){
     const id=u.pathname.split('/')[3]
     return r.fulfill({json:teams.find(t=>t.id===id)||{object:'list',data:[]}})
   }
   if(u.pathname.includes('/v1/preferences'))return r.fulfill({json:{object:'user_preferences',empty:true,guest:true,favourites:[],hidden_agents:[]}})
   if(u.pathname.includes('/v1/blueprints'))return r.fulfill({json:{object:'list',data:blueprints}})
   if(u.pathname.startsWith('/v1/')||u.pathname.startsWith('/api/'))return r.fulfill({json:{object:'list',data:[]}})
   return r.continue()
  })
  await page.routeWebSocket('**/*',ws=>{ws.onMessage(()=>{})})
  await page.goto(origin+'/chat?team=other',{waitUntil:'networkidle'})
  const pin=page.locator('.os-fav-tile').filter({hasText:'Pinned channel'}).first()
  await pin.waitFor({timeout:20000})
  const result=await pin.evaluate(el=>{
   const composite=el.querySelector('[data-testid=os-group-avatar]')
   const hash=el.querySelector('.os-team-face__channel-hash')
   const rect=x=>{const r=x.getBoundingClientRect();return{x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom}}
   const faces=[...composite.querySelectorAll('[data-testid=os-group-avatar-face]')]
   return {tile:rect(el),composite:rect(composite),hash:rect(hash),count:faces.length,total:composite.dataset.memberCount,remainder:composite.dataset.remainder,hashText:hash.textContent,faceRects:faces.map(rect),renderedTeamRows:[...document.querySelectorAll('[data-testid=team-chat-face]')].map(e=>({c:e.dataset.stackCount,r:e.dataset.remainder,hash:e.querySelector('.os-team-face__channel-hash')?.textContent}))}
  })
  assert.equal(result.count,3);assert.equal(result.total,'4');assert.equal(result.remainder,'1');assert.equal(result.hashText,'#');assert.ok(result.composite.w>0);assert.ok(result.hash.right<result.tile.right+1&&result.hash.bottom<result.tile.bottom+1,JSON.stringify(result));assert.ok(result.composite.y>=result.tile.y-.5&&result.composite.bottom<=result.tile.bottom+.5,JSON.stringify(result))
  assert.ok(result.renderedTeamRows.some(r=>r.c==='3'&&r.r==='1'&&r.hash==='#'))
  if(output)await page.screenshot({path:join(output,'pinned-channel-'+width+'.png')})
  console.log(JSON.stringify({width,result}))
  await page.close()
 }
}finally{await browser.close()}

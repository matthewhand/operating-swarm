/** End-to-end UI projection. Fake all API and socket traffic, use the built production /chat entry. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve, extname, sep } from 'node:path'
import { once } from 'node:events'
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const build = resolve(process.argv[2] ?? 'dist')
const result = process.argv[3]
const modes = [
  ['combined',401,4401,true],
  ['401 without socket rejection',401,0,true],
  ['sign-in redirect',302,0,true],
  ['socket 4401 only',200,4401,true],
  ['403 and socket 1006',403,1006,false],
  ['server failure',503,0,false],
  ['network failure',-1,0,false],
  ['independent auth and server failure',503,4401,true],
  ['healthy',200,0,false],
  ['pending',null,null,false],
]
await readFile(resolve(build,'index.html'))
const types = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2'}
const app = createServer(async (req,res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname
  if (pathname === '/accounts/login/') {
    res.writeHead(200, {'content-type':'text/html'}).end('<!doctype html><title>Offline fixture login</title>')
    return
  }
  const path = resolve(build, '.'+pathname)
  if (path !== build && !path.startsWith(build+sep)) return res.writeHead(400).end()
  try {
    const target = extname(pathname) ? path : resolve(build,'index.html')
    const body = await readFile(target)
    res.writeHead(200, {'content-type':types[extname(target)] || 'application/octet-stream'}).end(body)
  } catch { res.writeHead(404).end() }
})
app.listen(0,'127.0.0.1')
await once(app,'listening')
const origin = 'http://127.0.0.1:'+app.address().port
const browser = await chromium.launch({executablePath:resolveChromium(),args:CHROMIUM_ARGS})
const checks = []
const mutationAttempts = []
const mockedAuxiliary = []
try {
  for (const [name,http,ws,signIn] of modes) {
    const page = await browser.newPage({viewport:{width:390,height:844},hasTouch:true})
    const errors = []
    let requests = 0
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*',async route=>{
      const req = route.request(), url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname === '/chat/thread/') {
        requests++
        if (http === null) return
        if (http === -1) return route.abort('failed')
        if (http === 302) return route.fulfill({status:302,headers:{location:'/accounts/login/'}})
        const details = {401:'Fixture authentication required.',403:'Fixture permission denied.',503:'Fixture server unavailable.'}
        return route.fulfill({status:http,json:http===200?{messages:name==='healthy'?[{role:'assistant',content:'Fixture history is visible.'}]:[],summaries:[]}:{detail:details[http]}})
      }
      if (/^\/(?:api|v1|ws|health)(?:\/|$)|^\/team_rosters\.json$/.test(url.pathname)) {
        const call = req.method()+' '+url.pathname
        if (['POST /v1/seats/health','PATCH /v1/preferences/','POST /v1/chat/autocomplete'].includes(call)) {
          mockedAuxiliary.push(call)
        } else if (!['GET','HEAD'].includes(req.method())) {
          mutationAttempts.push(call)
          return route.abort()
        }
        return route.fulfill({status:200,json:{object:'list',data:[]}})
      }
      return route.continue()
    })
    await page.addInitScript(code=>{
      window.__fixtureChatFrames=[]
      class FixtureSocket extends EventTarget {
        static CONNECTING=0; static OPEN=1; static CLOSING=2; static CLOSED=3
        readyState=0
        constructor() {
          super()
          setTimeout(()=>{
            if(code===null) return
            this.readyState=code===0?1:3
            if(code===0) this.onopen?.(new Event('open'))
            else this.onclose?.(new CloseEvent('close',{code}))
          },100)
        }
        send(frame){window.__fixtureChatFrames.push(JSON.parse(frame).kind)}
        close(){this.readyState=3}
      }
      window.WebSocket=FixtureSocket
    },ws)
    await page.goto(origin+'/chat?blueprint=os-bot')
    const composer = page.getByRole('textbox',{name:'Chat message'})
    await composer.waitFor({state:'visible',timeout:6500})
    await composer.fill('Offline draft')
    await page.waitForFunction(()=>document.querySelector('[data-testid=chat-bottom-dock]'))
    if (http === null) await page.getByTestId('chat-thread-loading').waitFor({state:'visible',timeout:5000})
    else if (![200,401,302].includes(http)) {
      await page.getByTestId('chat-hydrate-error').waitFor({state:'visible',timeout:5000})
    } else await page.waitForFunction(()=>!document.querySelector('[data-testid=chat-thread-loading]'),null,{timeout:5000})
    if (ws === 1006) await page.getByText('Chat websocket unreachable',{exact:true}).first().waitFor({state:'visible',timeout:5000})
    // Let the socket listener and passive toast decision settle; no login is clicked.
    await page.waitForTimeout(180)
    const links = page.getByRole('link',{name:'Sign in',exact:true})
    const count=await links.count()
    const href=count===1 ? await links.getAttribute('href') : null
    const ctaVisible=count===1 && await links.isVisible()
    const ctaBox=ctaVisible ? await links.boundingBox() : null
    const ctaInViewport=ctaBox!=null && ctaBox.x>=0 && ctaBox.y>=0 &&
      ctaBox.x+ctaBox.width<=390 && ctaBox.y+ctaBox.height<=844
    const raw=await page.locator('body').innerText()
    const hydrate=await page.getByTestId('chat-hydrate-error').count()
    const authBanner=await page.getByTestId('chat-auth-required').count()
    const genericToast=await page.getByText('Could not load chat',{exact:true}).count()
    const disconnect=await page.getByText(/Live chat needs a Django session cookie|Chat unavailable.*sign in required/).count()
    const genericOffline=await page.getByText(/Chat is offline/).count()
    const pending=await page.getByTestId('chat-thread-loading').count()
    const genericReconnect=await page.getByRole('button',{name:'Reconnect',exact:true}).count()
    const hasHealthyHistory=await page.getByText('Fixture history is visible.',{exact:true}).count()>0
    const draft=await composer.inputValue()
    const capturedSends=await page.evaluate(()=>window.__fixtureChatFrames)
    checks.push({name,requests,count,href,ctaInViewport,hydrate,authBanner,genericToast,disconnect,genericOffline,genericReconnect,pending,hasHealthyHistory,draft,
      hasExpectedError:http===-1?raw.includes('Failed to fetch'):http===403?raw.includes('Fixture permission denied.'):
        http===503?raw.includes('Fixture server unavailable.'):true,signIn,errors,capturedSends})
    await page.close()
  }
} finally {
  await browser.close()
  await new Promise(r=>app.close(r))
}
const receipt={browser:browser.version(),checks,mutationAttempts,mockedAuxiliary}
if(result) await writeFile(result,JSON.stringify(receipt,null,2)+'\n')
for (const row of checks) console.log(JSON.stringify(row))
assert.deepEqual(mutationAttempts,[])
for (const row of checks) {
  assert.equal(row.draft,'Offline draft',row.name)
  assert.ok(row.requests>0,row.name)
  assert.deepEqual(row.errors,[],row.name)
  assert.ok(row.capturedSends.every(kind=>['subscribe','unsubscribe'].includes(kind)),row.name)
  assert.equal(row.count,row.signIn?1:0,row.name)
  assert.equal(row.authBanner,row.signIn?1:0,row.name)
  assert.equal(row.disconnect,0,row.name)
  assert.ok(row.hasExpectedError,row.name)
  assert.equal(row.hydrate,/403|server failure|network failure/.test(row.name)?1:0,row.name)
  if (row.signIn) {
    assert.ok(row.ctaInViewport,row.name)
    assert.equal(row.href,'/accounts/login/?next=%2Fchat%3Fblueprint%3Dos-bot',row.name)
    assert.equal(row.genericOffline,0,row.name)
    if (!row.name.includes('server failure')) assert.equal(row.genericToast,0,row.name)
  }
  if (row.name==='403 and socket 1006') assert.ok(row.genericReconnect>0,row.name)
  if (row.name==='healthy') {
    assert.ok(row.hasHealthyHistory,row.name)
    assert.equal(row.genericOffline,0,row.name)
  }
  if (row.name==='pending') assert.equal(row.pending,1,row.name)
}

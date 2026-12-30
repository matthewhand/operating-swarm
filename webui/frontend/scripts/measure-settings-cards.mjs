// Production-build probe: no live backend, network, or accounts.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { resolve, extname, sep } from 'node:path'
import { once } from 'node:events'
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const build = resolve(process.argv[2])
const out = resolve(process.argv[3])
await mkdir(out, {recursive: true})
const types = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2'}
const writes = [], mockedHealthProbes = []
const app = createServer(async (req,res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname
  if (/^\/(?:api|v1|ws)(?:\/|$)|^\/health(?:\/|$)|^\/chat\/|^\/team_rosters\.json$/.test(path)) {
    if (req.method === 'POST' && path === '/v1/seats/health') mockedHealthProbes.push(path)
    else if (!['GET','HEAD'].includes(req.method)) writes.push(req.method+' '+path)
    const body = path.includes('preferences') ? {
      object:'user_preferences', principal:'fixture', values:{settings_surface:'operator'}, hostname_override:'',
    } : {object:'list', data:[], status:'ok'}
    res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(body))
    return
  }
  const f = resolve(build, '.'+path)
  if (f !== build && !f.startsWith(build+sep)) { res.writeHead(400).end(); return }
  try {
    const target = extname(path) ? f : resolve(build,'index.html')
    const body = await readFile(target)
    res.writeHead(200, {'content-type':types[extname(target)] || 'application/octet-stream'}).end(body)
  } catch { res.writeHead(404).end() }
})
app.listen(0,'127.0.0.1')
await once(app,'listening')
const origin='http://127.0.0.1:'+app.address().port
const browser=await chromium.launch({executablePath:resolveChromium(),args:CHROMIUM_ARGS})
const rows=[]
try {
  for (const [name,width,height] of [['desktop',1280,800],['mobile',390,844]]) {
    const page=await browser.newPage({viewport:{width,height},hasTouch:name==='mobile',reducedMotion:'reduce'})
    const errors=[], external=[]
    page.on('pageerror',e=>errors.push(e.message))
    await page.route('**/*',route=>{
      const url=new URL(route.request().url())
      if (url.origin!==origin) { external.push(url.origin); return route.abort() }
      return route.continue()
    })
    await page.addInitScript(() => {
      class FixtureSocket extends EventTarget {
        static OPEN=1; static CONNECTING=0; static CLOSING=2; static CLOSED=3
        readyState=1
        constructor(){ super(); queueMicrotask(() => { const e=new Event('open'); this.dispatchEvent(e); this.onopen?.(e) }) }
        send(){}
        close(){}
      }
      window.WebSocket=FixtureSocket
    })
    await page.goto(origin+'/chat?blueprint=os-bot')
    const rail=page.getByTestId('os-agent-rail')
    await rail.waitFor({state:'attached'})
    if (await rail.getAttribute('data-rail-open') !== 'true') {
      const open=page.getByRole('button',{name:/Open agent list|Open agents sidebar/i})
      if (await open.first().isVisible()) await open.first().click()
      else {
        // Exercise the production edge-swipe listener with actual Chromium touch input.
        const cdp=await page.context().newCDPSession(page)
        for(const [type,x] of [['touchStart',8],['touchMove',38],['touchMove',74],['touchEnd',0]]) {
          await cdp.send('Input.dispatchTouchEvent',{type,touchPoints:x ? [{x,y:235}] : []})
        }
        await cdp.detach()
      }
    }
    await page.waitForFunction(()=>document.querySelector('[data-testid=os-agent-rail]')?.getAttribute('data-rail-open')==='true')
    for (const id of ['os-plugins-button','os-calendar-button','os-teams-button']) assert.equal(await rail.getByTestId(id).count(),0,id)
    const more=rail.getByTestId('os-rail-footer-more')
    if (await more.isVisible() && await more.getAttribute('aria-expanded')==='false') await more.click()
    assert.ok(await rail.getByTestId('os-rail-feedback-button').isVisible())
    assert.equal(await rail.getByTestId('os-rail-fleet-link').getAttribute('href'),'/fleet')
    assert.equal(await rail.locator('input#os-rail-hostname').count(),0)
    await rail.getByTestId('os-rail-settings-button').click()
    const dialog=page.getByRole('dialog',{name:'Settings',exact:true})
    await dialog.waitFor()
    const grid=dialog.getByRole('button',{name:'Grid view'}), list=dialog.getByRole('button',{name:'List view'})
    const workspace=dialog.getByRole('button',{name:'Workspace controls',exact:true})
    await workspace.waitFor()
    assert.equal(await grid.getAttribute('aria-pressed'),'true')
    const nav=dialog.getByRole('navigation',{name:'Settings sections'})
    const cards=nav.locator('.os-settings-nav__list')
    const geometry=await cards.evaluate(el=>({
      client:el.clientWidth, content:el.scrollWidth,
      columns:getComputedStyle(el).gridTemplateColumns.split(' ').length,
      categoryIcons:el.querySelectorAll('.os-settings-nav__category-icon').length,
      captions:el.querySelectorAll('.os-settings-nav__tab small').length,
    }))
    assert.ok(geometry.content<=geometry.client+1,JSON.stringify(geometry))
    assert.ok(geometry.categoryIcons===4 && geometry.captions>=25,JSON.stringify(geometry))
    assert.ok((await list.boundingBox()).height>=44)
    await page.screenshot({path:resolve(out,name+'-grid.png')})
    await list.focus()
    await page.keyboard.press('Enter')
    assert.equal(await list.getAttribute('aria-pressed'),'true')
    assert.equal(await list.evaluate(e=>document.activeElement===e),true)
    assert.equal(await workspace.getAttribute('aria-current'),'page')
    await page.screenshot({path:resolve(out,name+'-list.png')})
    await workspace.focus()
    await page.keyboard.press('Enter')
    const title=dialog.locator('.os-settings-pane__title')
    await title.waitFor({state:'visible'})
    await page.waitForFunction(()=>document.activeElement?.classList.contains('os-settings-pane__title'))
    assert.equal(await title.textContent(),'Workspace controls')
    for(const x of ['Plugins','Routines','Groups','Remote endpoints','Hostname override']) {
      assert.ok(await dialog.locator('.os-settings-pane').getByRole('button',{name:x,exact:true}).isVisible(),x)
    }
    await dialog.getByRole('button',{name:'Hostname override',exact:true}).click()
    await page.waitForFunction(()=>new URLSearchParams(location.search).get('settings-section')==='hostname')
    assert.ok(await dialog.getByRole('textbox',{name:'Hostname override'}).isVisible())
    await page.reload()
    await dialog.getByRole('textbox',{name:'Hostname override'}).waitFor()
    assert.equal(await list.getAttribute('aria-pressed'),'true')
    await dialog.getByTestId('settings-breadcrumb-back').click()
    await workspace.waitFor({state:'visible'})
    assert.equal(await title.isVisible(),false)
    await dialog.getByRole('button',{name:'Close settings',exact:true}).click()
    await dialog.waitFor({state:'hidden'})
    assert.equal(new URL(page.url()).searchParams.has('settings-section'),false)
    assert.deepEqual(errors,[])
    rows.push({name,width,height,geometry,errors,blockedExternal:external})
    await page.close()
  }
  assert.deepEqual(writes,[])
  await writeFile(resolve(out,'settings-cards-receipt.json'),JSON.stringify({version:browser.version(),rows,writes,mockedHealthProbes},null,2)+'\n')
  console.log(JSON.stringify({version:browser.version(),rows,writes,mockedHealthProbes}))
} finally { await browser.close(); await new Promise(r=>app.close(r)) }

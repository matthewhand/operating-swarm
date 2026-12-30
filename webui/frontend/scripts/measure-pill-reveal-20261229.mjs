import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'
// Serve the built candidate on a disposable loopback port; no real backend.
const origin = new URL(process.env.BASE || 'http://127.0.0.1:4173').origin
const base = origin + '/__proof__/folder-pill-1704?theme=dark&folder=unset'
const browser = await chromium.launch({ headless:true, args: CHROMIUM_ARGS, executablePath:process.env.CHROME_BIN || resolveChromium() })
const output = process.env.OUT_DIR
if (output) await mkdir(output, { recursive:true })
async function capture(page, filename) {
  if (output) await page.screenshot({path:join(output, filename)})
}
const side = async (page) => page.evaluate(() => {
  const p=document.querySelector('[data-testid=selected-agent-header]')
  if (!p) throw new Error('The folder-pill fixture did not render its selected agent header.')
  const a=p.querySelector('.os-agent-pill__actions')
  const e=p.querySelector('[data-testid=os-agent-pill-edit]')
  const input=p.querySelector('[data-testid=os-identity-name-input]')
  if (!a || !e) {
    throw new Error('The identity pill fixture must expose its action strip and edit button.')
  }
  const rect=x=>{const r=x.getBoundingClientRect();return{x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,cx:r.x+r.width/2,cy:r.y+r.height/2}}
  const s=x=>({o:getComputedStyle(x).opacity,p:getComputedStyle(x).pointerEvents})
  return {pill:rect(p),actions:rect(a),transition:getComputedStyle(a).transition,pencil:{...rect(e),...s(e)},input:input?rect(input):null,vw:innerWidth}
})
async function open(config) {
  const page=await browser.newPage(config)
  await page.route('**/*', r => r.request().url().startsWith(origin + '/') ? r.continue() : r.abort())
  await page.goto(base,{waitUntil:'networkidle'})
  await page.waitForSelector('[data-testid=selected-agent-header]')
  await page.evaluate(()=>document.fonts?.ready)
  await page.mouse.move(3,3)
  await page.waitForTimeout(300)
  return page
}
try{
 const page=await open({viewport:{width:1440,height:900}})
 const idle=await side(page)
 await capture(page,'pill-idle-1440.png')
 assert.ok(idle.actions.w<1,JSON.stringify(idle));assert.equal(idle.pencil.o,'0');assert.equal(idle.pencil.p,'none')
 await page.locator('[data-testid=selected-agent-header]').hover()
 await page.waitForTimeout(65)
 const middle=await side(page)
 await page.waitForTimeout(350)
 const hover=await side(page)
 await capture(page,'pill-hover-1440.png')
 assert.ok(hover.actions.w>=hover.pencil.w,JSON.stringify(hover));assert.ok(middle.actions.w>0&&middle.actions.w<hover.actions.w,JSON.stringify({middle,hover}));assert.equal(hover.pencil.o,'1')
 assert.ok(Math.abs(hover.pill.h-idle.pill.h)<1,JSON.stringify({idle,hover}));assert.ok(hover.pencil.right<=hover.pill.right+1)
 const hit=await page.evaluate(()=>{const f=document.querySelector('[data-testid=os-agent-pill-edit]');const b=f.getBoundingClientRect();return f.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))})
 assert.equal(hit,true)
 await page.locator('[data-testid=os-identity-name]').click()
 await page.waitForTimeout(300)
 const edit=await side(page)
 const input=page.locator('[data-testid=os-identity-name-input]')
 const current=await input.inputValue()
 assert.equal(current,'Codey')
 assert.ok(Math.abs(edit.pill.w-hover.pill.w)<8,JSON.stringify({edit,hover})); assert.ok(Math.abs(edit.pill.h-hover.pill.h)<1)
 await input.fill('iiiiiiii')
 const narrow=await side(page)
 await input.fill('WWWWWWWW')
 const wide=await side(page)
 assert.ok(wide.input.w>narrow.input.w+20,JSON.stringify({narrow,wide}))
 await capture(page,'pill-rename-1440.png')
 await input.press('Escape')
 await page.mouse.move(3,3)
 await page.locator('[data-testid=os-agent-pill-edit]').focus()
 await page.waitForTimeout(350)
 const focused=await side(page);assert.ok(focused.actions.w>=focused.pencil.w);assert.equal(focused.pencil.o,'1')
 console.log(JSON.stringify({idle,middle,hover,edit,narrow,wide,focused}))
 await page.close()
 const mobile=await open({viewport:{width:390,height:844},hasTouch:true,isMobile:true,deviceScaleFactor:1})
 const touch=await side(mobile)
 // At phone width the inline name is the touch rename target.
 assert.equal(touch.pencil.w, 0)
 await mobile.getByTestId('os-identity-name').tap()
 const touchInput = mobile.getByTestId('os-identity-name-input')
 await touchInput.waitFor()
 assert.equal(await touchInput.inputValue(), 'Codey')
 assert.ok(touch.pill.x>=-1&&touch.pill.right<=390+1,JSON.stringify(touch))
 await capture(mobile,'pill-touch-390.png')
 console.log('touch',JSON.stringify(touch))
 await mobile.close()
 const reduced=await open({viewport:{width:1280,height:820},reducedMotion:'reduce'})
 const reduce=await side(reduced);assert.ok(reduce.transition.startsWith('none'))
 await reduced.close()
 console.log('PASS hover geometry; equal-height strip; actual ink-size rename; keyboard; touch; reduced motion')
} finally { await browser.close() }

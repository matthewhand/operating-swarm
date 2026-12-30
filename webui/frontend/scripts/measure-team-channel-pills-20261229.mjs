import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
const origin = new URL(process.env.BASE || 'http://127.0.0.1:4173').origin
const browser = await chromium.launch({headless:true,args:CHROMIUM_ARGS,executablePath:process.env.CHROME_BIN||resolveChromium()})
const output=process.env.OUT_DIR
if(output)await mkdir(output,{recursive:true})
const receipts=[]
try {
 for(const size of [{width:1440,height:900},{width:390,height:844}]){
 const touch=size.width===390
 const page=await browser.newPage({viewport:size,hasTouch:touch,isMobile:touch})
 await page.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort())
 await page.goto(origin+'/__proof__/pill-chrome?seat=team&members=10&theme=dark',{waitUntil:'networkidle'})
 const strip=page.getByTestId('header-team-avatar')
 await strip.waitFor()
 await page.evaluate(()=>document.fonts?.ready)
 const state=async()=>page.evaluate(()=>{
 const p=document.querySelector('[data-testid=selected-agent-header]')
 const s=document.querySelector('[data-testid=header-team-avatar]')
 const channel=p.querySelector('.os-team-pill-strip__channel button')
 const rect=x=>{const r=x.getBoundingClientRect();return{x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom}}
 const members=[...s.querySelectorAll('[data-testid=header-team-member-pill]')]
 return {pill:rect(p),strip:rect(s),channel:{width:channel.clientWidth,full:channel.scrollWidth,title:channel.title},w:s.clientWidth,full:s.scrollWidth,left:s.scrollLeft,
 count:members.length,composite:!!p.querySelector('[data-testid=os-group-avatar]'),selected:members.filter(x=>x.dataset.selected==='true').length,
 first:rect(members[0]),last:rect(members.at(-1)),overflow:getComputedStyle(s).overflowX,viewer:innerWidth}
 })
 const before=await state()
 assert.equal(before.count,10);assert.equal(before.composite,false);assert.equal(before.selected,1)
 assert.equal(before.channel.title,'Edit channel: Demo Team')
 assert.ok(touch ? before.channel.width>=65 : before.channel.width>=before.channel.full-1,JSON.stringify(before.channel))
 assert.ok(before.w>0&&before.full>before.w,JSON.stringify(before))
 assert.ok(before.strip.x>=before.pill.x-.5&&before.strip.right<=before.pill.right+.5,JSON.stringify(before))
 if(output)await page.screenshot({path:join(output,'team-pills-'+size.width+'.png')})
 if(touch){
 const cdp=await page.context().newCDPSession(page)
 const b=before.strip,x=Math.round(b.x+b.w*.8), end=Math.round(b.x+b.w*.15), y=Math.round(b.y+b.h/2)
 await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]})
 for(let i=1;i<=8;i++){await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:Math.round(x+(end-x)*i/8),y}]});await page.waitForTimeout(35)}
 await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
 }else{await strip.focus();await page.keyboard.press('ArrowRight');await page.keyboard.press('ArrowRight')}
 await page.waitForTimeout(500)
 const after=await state()
 assert.ok(after.left>0,JSON.stringify({before,after}))
 if(output)await page.screenshot({path:join(output,'team-pills-scrolled-'+size.width+'.png')})
 receipts.push({size,before,after})
 await page.close()
 }
 console.log(JSON.stringify(receipts,null,2))
}finally{await browser.close()}

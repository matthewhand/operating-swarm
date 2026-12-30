import { test, expect } from '@playwright/test'
import path from 'node:path'
if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) test.use({launchOptions:{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,args:['--no-sandbox','--disable-gpu']}})
for (const [width, scale, withModel] of [[1440,1,0],[805,1,0],[390,1,0],[320,1.5,0],[390,1,1],[805,1,1]]) {
  test(`API toolbar ${width}px scale ${scale} model ${withModel}`, async ({page}) => {
    await page.setViewportSize({width,height:900})
    await page.addInitScript(({theme,withModel})=>{
      localStorage.setItem('swarm_theme',theme)
      localStorage.setItem('os.composerSendButtonTiers',JSON.stringify({mobile:true,tablet:true,desktop:true}))
      if(withModel) localStorage.setItem('swarm_composer_show_provider_tiers',JSON.stringify({mobile:true,tablet:true,desktop:true}))
    }, {theme:process.env.API_TOOLBAR_THEME || 'dark', withModel})
    await page.route('**/v1/**', route => {
      const url=route.request().url()
      let body:unknown={object:'list',data:[]}
      if (url.includes('/preferences')) body={guest:false,rail_cache_scope:'a'.repeat(64)}
      else if (url.includes('/cli-agents')) body={clis:[],known:[],installed:[],configured:[],discovered:[],catalog:{},rail:[{id:'api_agent',object:'cli.agent',name:'API agent',kind:'api',cli:'',installed:true}]}
      else if (url.includes('/blueprints')) body={object:'list',data:[{id:'api_agent',object:'blueprint',name:'API agent',description:'API',required_mcp_servers:[],tags:['api'],installed:true,compiled:true,rail:true}]}
      else if (url.includes('/llm-profiles')) body=withModel?{profiles:[{id:'orchestration',connection_id:'orchestration',enabled:true,base_url:'http://example.invalid',model:'orchestration',model_type:'chat',object:'llm_profile',source:'config',owned_by:'test',name:'orchestration'}],default_llm_profile:'orchestration'}:{profiles:[]}
      return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)})
    })
    await page.route(/^http:\/\/[^/]+\/chat\/thread(?:[/?]|$)/, route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({agent_id:'api_agent',conversation_id:new URL(route.request().url()).searchParams.get('conversation_id'),messages:[],summaries:[],rail_cache_scope:'a'.repeat(64)})}))
    await page.route(/^http:\/\/[^/]+\/chat\/context-usage(?:[/?]|$)/, route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({type:'context_usage',conversation_id:new URL(route.request().url()).searchParams.get('conversation_id'),agent_id:'api_agent',tokens:6,window:null,estimate:true})}))
    await page.routeWebSocket('**/ws/**', ws=>ws.onMessage(()=>{}))
    await page.goto('/chat?blueprint=api_agent'+(withModel?'&model=orchestration':''))
    if (scale!==1) await page.addStyleTag({content:`html{font-size:${scale*100}% !important}`})
    const composer=page.locator('.os-composer--api')
    const usage=composer.getByTestId('context-usage-badge')
    const bg=composer.getByTestId('background-work-toggle')
    const memory=composer.getByRole('button',{name:'Memories: insert an agent memory'})
    await expect(usage).toBeVisible()
    await expect(bg).toBeVisible()
    await expect(memory).toBeVisible()
    const suffix=(process.env.API_TOOLBAR_BEFORE?'before':'after')+(withModel?'-model':'')+(process.env.API_TOOLBAR_THEME==='light'?'-light':'')
    await page.screenshot({path:path.join(process.cwd(),`../../api-toolbar-${suffix}-${width}.png`)})
    const b=await bg.boundingBox(), m=await memory.boundingBox(), u=await usage.boundingBox(), c=await composer.boundingBox()
    expect(Math.abs(b!.y-m!.y)).toBeLessThanOrEqual(7)
    expect(b!.x>=m!.x+m!.width-2).toBe(true)
    expect(Math.abs((u!.y+u!.height/2)-(b!.y+b!.height/2))).toBeLessThanOrEqual(7)
    expect(u!.x>=b!.x+b!.width-2).toBe(true)
    expect(u!.x+u!.width<=c!.x+c!.width+1).toBe(true)
    const rightInset = await composer.evaluate(el=>parseFloat(getComputedStyle(el).paddingRight)+parseFloat(getComputedStyle(el).borderRightWidth))
    if (!withModel) expect(u!.x+u!.width>=c!.x+c!.width-rightInset-2).toBe(true)
    else {
      const model=composer.getByRole('combobox',{name:'Model',exact:true})
      await expect(model).toBeVisible()
      const mr=await model.boundingBox()
      expect(mr!.x+mr!.width<=c!.x+c!.width+1).toBe(true)
    }
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
    const draft=composer.getByRole('textbox',{name:'Chat message'})
    const empty=(await draft.boundingBox())!.height
    const line=await draft.evaluate(el=>parseFloat(getComputedStyle(el).lineHeight))
    const n=width<640?2:width<1024?3:4
    await draft.fill(Array.from({length:n},(_,i)=>'Line '+(i+1)).join('\n'))
    await expect.poll(async()=> (await draft.boundingBox())!.height).toBeGreaterThanOrEqual(empty+(n-1)*line-2)
    expect(await draft.evaluate(el=>el.scrollHeight<=el.clientHeight+2)).toBe(true)
    await page.screenshot({path:path.join(process.cwd(),`../../api-toolbar-${suffix}-multiline-${width}.png`)})
    const draftBox=await draft.boundingBox()
    const micBox=await composer.getByTestId('composer-mic').boundingBox()
    const sendBox=await composer.getByRole('button',{name:'Send',exact:true}).boundingBox()
    console.log('top alignment', {width,scale,draft:draftBox!.y,mic:micBox!.y,send:sendBox!.y})
    expect(Math.abs(micBox!.y-draftBox!.y)).toBeLessThanOrEqual(6)
    expect(Math.abs(sendBox!.y-draftBox!.y)).toBeLessThanOrEqual(6)
    await draft.fill(Array.from({length:40},()=> 'Long multiline draft').join('\n'))
    expect(await draft.evaluate(el=>el.scrollHeight>el.clientHeight && el.clientHeight<=innerHeight*.4+2)).toBe(true)
    await draft.fill('')
    await expect.poll(async()=> (await draft.boundingBox())!.height).toBeLessThanOrEqual(empty+2)
  })
}

for (const [width, scale] of [[1440,1],[805,1],[390,1],[320,1.5]]) {
  test(`simple CLI draft grows and shrinks at ${width}px scale ${scale}`, async({page})=>{
    await page.setViewportSize({width,height:900})
    await page.addInitScript(()=>{localStorage.setItem('swarm_theme','dark');localStorage.setItem('os.composerSendButtonTiers',JSON.stringify({mobile:true,tablet:true,desktop:true}))})
    await page.route('**/v1/**',route=>{
      const url=route.request().url()
      let body:unknown={object:'list',data:[]}
      if (url.includes('/preferences')) body={guest:false,rail_cache_scope:'a'.repeat(64)}
      else if (url.includes('/cli-agents')&&url.includes('/models')) body={cli:'codex',models:[]}
      else if (url.includes('/cli-agents')) body={clis:['codex'],known:['codex'],installed:['codex'],configured:['codex'],discovered:['codex'],default_cli:'codex',rail:[],catalog:{}}
      else if (url.includes('/blueprints')) body={object:'list',data:[{id:'cli_agent',object:'blueprint',name:'Codex',description:'Native CLI',required_mcp_servers:[],tags:['cli'],installed:true,compiled:true,rail:false}]}
      return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)})
    })
    await page.route(/^http:\/\/[^/]+\/chat\/thread(?:[/?]|$)/,route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({agent_id:'cli_agent',conversation_id:new URL(route.request().url()).searchParams.get('conversation_id'),messages:[],summaries:[],rail_cache_scope:'a'.repeat(64)})}))
    await page.routeWebSocket('**/ws/**',ws=>ws.onMessage(()=>{}))
    await page.goto('/chat?blueprint=cli_agent&mode=cli&cli=codex')
    if(scale!==1) await page.addStyleTag({content:`html{font-size:${scale*100}% !important}`})
    const draft=page.getByRole('textbox',{name:'Chat message'})
    await expect(draft).toBeVisible()
    const empty=(await draft.boundingBox())!.height
    const line=await draft.evaluate(el=>parseFloat(getComputedStyle(el).lineHeight))
    const n=width<640?2:width<1024?3:4
    await draft.fill(Array.from({length:n},(_,i)=>'Line '+(i+1)).join('\n'))
    await expect.poll(async()=>(await draft.boundingBox())!.height).toBeGreaterThanOrEqual(empty+(n-1)*line-2)
    expect(await draft.evaluate(el=>el.scrollHeight<=el.clientHeight+2)).toBe(true)
    const draftBox=await draft.boundingBox()
    const micBox=await page.getByTestId('composer-mic').boundingBox()
    const sendBox=await page.getByRole('button',{name:'Send',exact:true}).boundingBox()
    expect(Math.abs(micBox!.y-draftBox!.y)).toBeLessThanOrEqual(6)
    expect(Math.abs(sendBox!.y-draftBox!.y)).toBeLessThanOrEqual(6)
    await page.screenshot({path:path.join(process.cwd(),`../../simple-autosize-${width}.png`)})
    await draft.fill('')
    await expect.poll(async()=>(await draft.boundingBox())!.height).toBeLessThanOrEqual(empty+2)
  })
}

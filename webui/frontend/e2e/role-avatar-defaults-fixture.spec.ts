import {readFileSync} from 'node:fs'
import {expect,test} from '@playwright/test'
test.use({serviceWorkers:'block',launchOptions:{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,args:['--no-sandbox','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']}})
test('actual Roles settings preview uses the original role renderer and honors reduced motion',async({page,baseURL},info)=>{
  await page.setViewportSize({width:1440,height:900})
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'no-preference'})
  const origin=new URL(baseURL!).origin
  const stamp=JSON.parse(readFileSync('dist/oswarm-build.json','utf8'))
  const assets=[...readFileSync('dist/index.html','utf8').matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)].map(m=>m[1])
  const roles=['primary','admin','gate','skeptic','advisor','engineer','suggestions','filter_in','filter_out','default','chief_of_staff','support'].map(name=>({name,label:name==='primary'?'Primary':name,mechanism:'none'}))
  await page.addInitScript(()=>{
    localStorage.setItem('swarm_avatar_themes_enabled',JSON.stringify(['robot3d','robots','rover','bee','blobs','vela','prism','torque','inky','vampire-squid']))
    localStorage.setItem('swarm_role_avatar_defaults_v1',JSON.stringify({enabled:true,initialized:true,protectedIds:[],byRole:{}}))
    localStorage.setItem('os.avatarMotion','system')
  })
  await page.context().routeWebSocket('**/*',socket=>socket.onMessage(()=>{}))
  await page.context().route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname
    if(url.origin!==origin)return route.abort()
    if(req.isNavigationRequest())return route.fulfill({response:await route.fetch({url:origin+'/'})})
    if(path.startsWith('/assets/'))return route.continue()
    if(path==='/v1/system/build/')return route.fulfill({json:{frontend:{assets},manifest:{source_revision_full:stamp.revision,dist:{status:'compatible',payload:stamp.payload,sha256:stamp.payload}}}})
    if(path==='/v1/roles/')return route.fulfill({json:{data:roles}})
    if(path==='/v1/blueprints/')return route.fulfill({json:{data:[{id:'support',name:'OS Bot',role:'primary',kind:'api',rail:true}]}})
    if(/prefs|preferences/.test(path))return route.fulfill({json:{settings_surface:'operator'}})
    return route.fulfill({json:{data:[],configured:[],kinds:[],status:'ok'}})
  })
  await page.goto('/chat?settings-section=roles')
  const primary=page.getByTestId('role-row-primary')
  const robot=primary.locator('[data-robot3d-mode]')
  await expect(robot).toHaveAttribute('data-robot3d-mode','gl')
  for(const [role,theme] of [['primary','robot3d'],['admin','chassis'],['gate','cube'],['skeptic','vampire-squid'],['advisor','vela'],['engineer','torque'],['suggestions','bee'],['filter_in','prism'],['filter_out','inky'],['default','blobs']]){
    await expect(page.getByTestId('role-avatar-default-'+role).locator('[data-avatar-theme="'+theme+'"]').first()).toBeVisible()
  }
  await primary.scrollIntoViewIfNeeded()
  await page.screenshot({path:info.outputPath('role-defaults-dark-idle.png')})
  await primary.getByRole('button',{name:'Preview dance'}).click()
  await expect(robot).toHaveAttribute('data-robot3d-status','happy')
  await page.waitForTimeout(300)
  await page.screenshot({path:info.outputPath('role-defaults-dark-dance.png')})
  await expect(robot).toHaveAttribute('data-robot3d-status','idle',{timeout:4000})
  await page.emulateMedia({reducedMotion:'reduce'})
  await expect(robot).toHaveAttribute('data-robot3d-motion','disabled')
  await expect(robot).toHaveAttribute('data-robot3d-mode','fallback')
  expect(await robot.locator('animate,animateTransform').count()).toBe(0)
})

import { railFixture } from './helpers/railFixture'
import { test, expect, type Page, type Locator } from '@playwright/test'

test.use({ serviceWorkers: 'block' })

async function hitTarget(control: Locator) {
  await expect(control).toBeVisible()
  await expect.poll(()=>control.evaluate(el => {
    const r=el.getBoundingClientRect(), hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)
    return hit!==null && el.contains(hit)
  })).toBe(true)
}

async function bounded(control: Locator, viewport: {width:number,height:number}) {
  await expect.poll(async()=>{const b=await control.boundingBox(); return !!b && b.x>=-0.5 && b.y>=-0.5 && b.x+b.width<=viewport.width+.5 && b.y+b.height<=viewport.height+.5}).toBe(true)
  const b=(await control.boundingBox())!
  expect(b.x).toBeGreaterThanOrEqual(-0.5)
  expect(b.y).toBeGreaterThanOrEqual(-0.5)
  expect(b.x+b.width).toBeLessThanOrEqual(viewport.width+0.5)
  expect(b.y+b.height).toBeLessThanOrEqual(viewport.height+0.5)
  return b
}

async function swipeOpen(page: Page, side: 'left'|'right', width: number) {
  const cdp=await page.context().newCDPSession(page)
  const x=side==='left'?8:width-8, d=side==='left'?1:-1
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y:240}]})
  await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+d*72,y:244}]})
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
  await cdp.detach()
}

const MATRIX = [
  {width:1440,height:900,rail:260}, {width:1280,height:800,rail:260},
  {width:1440,height:900,rail:70}, {width:390,height:844,rail:260},
] as const

for(const {width,height,rail:railWidth} of MATRIX) for(const side of ['left','right'] as const) {
  test(`rail geometry ${width}x${height}, ${side}, width ${railWidth}`, async ({page,baseURL}, info) => {
    await page.setViewportSize({width,height})
    await railFixture(page,baseURL!,side,railWidth)
    const rail=page.getByTestId('os-agent-rail')
    const viewport={width,height}
    if(width===390) {
      if(await rail.getAttribute('data-rail-open')!=='true') await swipeOpen(page,side,width)
      await expect(rail).toHaveAttribute('data-rail-open','true')
      await expect(page.getByTestId('rail-drawer-close')).toBeVisible()
      await expect(page.getByTestId('rail-tablet-dock-toggle')).toBeHidden()
    }
    await expect(rail).toBeVisible()
    await expect(page.getByTestId('build-identity-banner')).toHaveCount(0)
    const more=page.getByTestId('os-rail-footer-more')
    const gear=page.getByTestId('os-rail-settings-button')
    const host=page.getByTestId('os-instance-picker')
    const remoteLauncher=page.getByTestId('rail-server-icon')
    await expect(more).toHaveAccessibleName('More rail actions')
    await expect(gear).toHaveAccessibleName('Open settings')
    await expect(host).toHaveAccessibleName(/^Operating Swarm instance: .+/)
    await expect(remoteLauncher).toHaveAccessibleName(/^Remote sessions/)
    await expect(page.getByTestId('os-rail-stats')).toHaveCount(0)
    const m=await bounded(more,viewport), g=await bounded(gear,viewport), h=await bounded(host,viewport)
    const launcherBounds=await bounded(remoteLauncher,viewport)
    const glyph=await remoteLauncher.locator('svg').boundingBox()
    const rootSize=await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))
    expect(glyph!.width).toBeCloseTo(rootSize, 1)
    expect(glyph!.height).toBeCloseTo(rootSize, 1)
    for(const b of [m,g,launcherBounds]) {
      expect(b.width,'footer hit target width').toBeGreaterThanOrEqual(43.95)
      expect(b.height,'footer hit target height').toBeGreaterThanOrEqual(43.95)
    }
    if(await rail.getAttribute('data-avatar-only')==='true') {
      expect(Math.abs((g.x+g.width/2)-(m.x+m.width/2)),'compact footer centreline').toBeLessThan(2)
      const expand=page.getByTestId('sidebar-expand')
      const search=page.getByRole('button',{name:'Search',exact:true})
      const add=page.getByRole('button',{name:'Add agent',exact:true})
      const [e,s,a]=await Promise.all([expand.boundingBox(),search.boundingBox(),add.boundingBox()])
      expect(e!.height,'compact expander hit target height').toBeGreaterThanOrEqual(35.95)
      expect(e!.width,'compact expander hit target width').toBeGreaterThanOrEqual(35.95)
      for(const target of [s!,a!]) {
        expect(Math.abs(target.height-e!.height),'compact control height rhythm').toBeLessThan(1)
        expect(Math.abs((target.x+target.width/2)-(e!.x+e!.width/2)),'compact control centreline').toBeLessThan(2)
      }
      const band=(await page.getByTestId('rail-top-toggle').boundingBox())!
      expect(Math.abs((e!.y+e!.height/2)-(band.y+band.height/2)),'compact expander vertical centering').toBeLessThan(2)
    } else {
      expect(Math.abs((g.y+g.height/2)-(m.y+m.height/2)),'footer centreline').toBeLessThan(2)
      expect(Math.abs((h.y+h.height/2)-(m.y+m.height/2)),'instance/footer centreline').toBeLessThan(2)
      const name=page.getByTestId('rail-agent-name').filter({hasText:'A very long assistant display name'}).first()
      await expect(name).toBeVisible()
      const geometry=await name.evaluate(el=>({width:el.clientWidth,overflow:getComputedStyle(el).textOverflow,scroll:el.scrollWidth}))
      expect(geometry.width,'long name readable run').toBeGreaterThanOrEqual(36)
      if(geometry.scroll>geometry.width) expect(geometry.overflow).toBe('ellipsis')
    }
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await hitTarget(remoteLauncher)
    await remoteLauncher.click()
    const launcher=page.getByRole('menu',{name:'Remote sessions'})
    await expect(launcher.getByRole('group',{name:'Operating Swarm instances'})).toBeVisible()
    await expect(launcher.getByRole('group',{name:'Configured remotes'})).toBeVisible()
    await bounded(launcher,viewport)
    await page.keyboard.press('Escape')
    await expect(launcher).toBeHidden()
    await expect(remoteLauncher).toBeFocused()
    await hitTarget(more)
    await more.click()
    const menu=page.getByRole('group',{name:'Rail actions'})
    await expect(menu).toBeVisible()
    await bounded(menu,viewport)
    const stats=menu.getByRole('button',{name:'Stats'})
    await hitTarget(stats)
    for(const label of ['Plugins','Routines','Groups']) await expect(menu.getByRole('button',{name:new RegExp(label)})).toBeVisible()
    // The phone disclosure formerly centered each differently-sized label.
    // Menu containment alone missed the visibly staggered icon column.
    const menuRows=await menu.locator('button.os-rail-footer-btn, a.os-rail-footer-btn').evaluateAll(rows => rows
      .filter(row => row.getBoundingClientRect().height > 0)
      .map(row => ({
        iconX: row.querySelector('svg')?.getBoundingClientRect().x ?? -1,
        height: row.getBoundingClientRect().height,
      })))
    expect(menuRows.length).toBeGreaterThanOrEqual(4)
    await expect(menu.getByRole("button", { name: /Remote sessions|Fleet/ })).toHaveCount(0)
    expect(menuRows.every(row => row.height >= 43.95 && row.iconX >= 0)).toBe(true)
    const iconXs=menuRows.map(row=>row.iconX)
    expect(Math.max(...iconXs)-Math.min(...iconXs),'menu has one aligned icon column').toBeLessThan(1)
    await page.screenshot({path:info.outputPath('menu.png')})
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await expect(more).toBeFocused()
    await more.click()
    await stats.click()
    await expect(page.getByTestId('settings-usage-quotas-pane')).toBeVisible()
    await expect(page).toHaveURL(/blueprint=support/)
    const dialog=page.getByRole('dialog').last()
    await dialog.getByRole('button',{name:'Close',exact:true}).click()
    await expect(page.getByTestId('settings-usage-quotas-pane')).toBeHidden()
    if(width===390) {
      if(await rail.getAttribute('data-rail-open')!=='true') await swipeOpen(page,side,width)
      await expect(rail).toHaveAttribute('data-rail-open','true')
      const dismiss=page.getByTestId('rail-drawer-close')
      await hitTarget(dismiss)
      await dismiss.click()
      await expect(rail).toHaveAttribute('data-rail-open','false')
    } else {
      if(await rail.getAttribute('data-avatar-only')!=='true') {
        const resizer=page.getByRole('separator',{name:'Resize agent sidebar'})
        await resizer.focus()
        await resizer.press('Home')
        await expect(rail).toHaveAttribute('data-collapsed','true')
        const expand=page.getByTestId('sidebar-expand')
        await hitTarget(expand)
        await bounded(expand,viewport)
        await expand.click()
        await expect(rail).toHaveAttribute('data-collapsed','false')
      } else {
        const expand=page.getByTestId('sidebar-expand')
        await hitTarget(expand)
        await expand.click()
        await expect(rail).toHaveAttribute('data-avatar-only','false')
      }
    }
  })
}

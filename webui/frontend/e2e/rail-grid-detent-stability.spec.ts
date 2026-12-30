/** Browser proof of the current two-column labelled floor and left-anchored
 * pinned tracks. Pointer drag at and beyond a pin-count detent must not drift
 * the tiles relative to the rail: the grid reflows only at the next detent. */
import { test, expect, type Page } from '@playwright/test'
import { railFixture } from './helpers/railFixture'

test.use({ serviceWorkers: 'block' })

function gridSnapshot(page: Page) {
  return page.evaluate(() => {
    const grid=document.querySelector('.os-fav-grid') as HTMLElement
    const rail=document.querySelector('[data-testid="os-agent-rail"]') as HTMLElement
    const rect=rail.getBoundingClientRect()
    const cs=getComputedStyle(grid)
    return {
      railWidth: +rect.width.toFixed(1),
      justifyContent: cs.justifyContent,
      justifyItems: cs.justifyItems,
      columns: cs.gridTemplateColumns.split(' ').filter(n=>parseFloat(n)>0).length,
      tileLefts: Array.from(grid.querySelectorAll('.os-fav-tile')).map(t=>+(t.getBoundingClientRect().left-rect.left).toFixed(2)),
    }
  })
}

for(const side of ['left','right'] as const) test(`pinned grid detents and free tracking, ${side}`,async({page,baseURL})=>{
  await page.setViewportSize({width:1440,height:900})
  await railFixture(page,baseURL!,side,204)
  const rail=page.getByTestId('os-agent-rail')
  await expect(rail).toBeVisible()
  await expect(page.locator('.os-fav-grid .os-fav-tile')).toHaveCount(3)
  const initial=await gridSnapshot(page)
  expect(initial.justifyContent,'grid block is anchored to the start').toBe('start')
  expect(initial.justifyItems,'tiles are centred in each track').toBe('center')
  expect(initial.columns,'labelled rail starts at two columns').toBe(2)
  const handle=page.getByRole('separator',{name:'Resize agent sidebar'})
  const direction=side==='right'?-1:1
  const drag=async(offset:number)=>{
    const box=(await handle.boundingBox())!
    const x=box.x+box.width/2, y=box.y+box.height/2
    await page.mouse.move(x,y)
    await page.mouse.down()
    await page.mouse.move(x+direction*offset,y,{steps:5})
    await page.mouse.up()
    return gridSnapshot(page)
  }
  const a=await drag(18), b=await drag(38)
  expect(a.railWidth,'first move stays at detent').toBe(initial.railWidth)
  expect(b.railWidth,'second move stays at detent').toBe(initial.railWidth)
  expect(b.tileLefts,'tiles do not drift within a detent').toEqual(a.tileLefts)
  const c=await drag(60)
  expect(c.railWidth,'crossing midpoint increases rail width').toBeGreaterThan(initial.railWidth)
  expect(c.columns,'crossing midpoint fits three tracks').toBe(3)
  const d=await drag(16)
  expect(d.railWidth,'free tracking above three pins').toBeGreaterThan(c.railWidth)
  expect(d.tileLefts,'start anchor preserves tile offsets when free tracking').toEqual(c.tileLefts)
})

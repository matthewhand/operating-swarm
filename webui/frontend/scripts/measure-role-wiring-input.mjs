/** Actual picker + nested native dialogs, built CSS, fixture candidates, no API. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const frontend = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = resolve(frontend, '.role-wiring-capture/input')
const output = resolve(scratch, 'build')
mkdirSync(scratch, { recursive: true })
writeFileSync(resolve(scratch, 'index.html'), '<!doctype html><html data-theme="light"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="./probe.tsx"></script></body></html>')
writeFileSync(resolve(scratch, 'probe.tsx'), `
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../src/index.css'
import { Modal } from '../../src/components/DaisyUI'
import RoleWiringSearchPicker from '../../src/components/RoleWiringSearchPicker'
const options = Array.from({length: 60}, (_, i) => ({id: 'worker-' + i, label: 'Worker ' + i}))
function Probe() {
  const [open, setOpen] = useState(false)
  return <Modal isOpen onClose={() => undefined} title="Edit agent">
    <button onClick={() => setOpen(true)}>Add</button>
    <RoleWiringSearchPicker isOpen={open} options={options}
      onClose={() => setOpen(false)} onPick={(id) => { window.__picked = id }}/>
  </Modal>
}
createRoot(document.getElementById('root')).render(<Probe />)
`)
await build({
  root: frontend,
  configFile: resolve(frontend, 'vite.config.ts'),
  base: './',
  logLevel: 'error',
  build: { outDir: output, emptyOutDir: true, rollupOptions: { input: resolve(scratch, 'index.html') } },
})
const server = createServer((req, res) => {
  const path = resolve(output, `.${new URL(req.url, 'http://localhost').pathname}`)
  if (!path.startsWith(`${output}/`)) { res.writeHead(403).end(); return }
  try {
    const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' }
    res.setHeader('Content-Type', mime[extname(path)] || 'application/octet-stream')
    res.end(readFileSync(path))
  } catch { res.writeHead(404).end() }
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
const rows = []
const cases = [
  { width: 320, height: 568 }, { width: 390, height: 844 },
  { width: 844, height: 390 }, { width: 820, height: 1180 },
  { width: 1440, height: 900 },
].flatMap(viewport => ['light', 'dark'].flatMap(theme =>
  [1, 1.5].map(textScale => ({ viewport, theme, textScale }))))
try {
  for (const { viewport, theme, textScale } of cases) {
      const context = await browser.newContext({ viewport })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', (error) => errors.push(String(error)))
      try {
        await page.goto(`http://127.0.0.1:${server.address().port}/.role-wiring-capture/input/index.html`)
        await page.evaluate((value) => document.documentElement.dataset.theme = value, theme)
        await page.evaluate((scale) => document.documentElement.style.fontSize = `${16 * scale}px`, textScale)
        await page.getByRole('button', { name: 'Add', exact: true }).click()
        const input = page.getByRole('combobox')
        await input.waitFor()
        await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'combobox')
        await input.evaluate((element) => {
          element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))
        })
        assert.equal(await page.evaluate(() => window.__picked), undefined, 'composition Enter wired a seat')
        await page.keyboard.press('End')
        await page.waitForFunction(() => document.querySelector('[role="combobox"]')?.getAttribute('aria-activedescendant')?.endsWith('-worker-59'))
        const geometry = await page.evaluate(() => {
          const field = document.querySelector('[role="combobox"]')
          const option = document.getElementById(field.getAttribute('aria-activedescendant'))
          const list = document.querySelector('[role="listbox"]')
          const box = option.getBoundingClientRect()
          const inputBox = field.getBoundingClientRect()
          const clip = list.getBoundingClientRect()
          const pixel = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
          const inputPixel = document.elementFromPoint(inputBox.left + inputBox.width / 2, inputBox.top + inputBox.height / 2)
          return {
            optionVisible: box.top >= Math.max(0, clip.top) - 1 && box.bottom <= Math.min(innerHeight, clip.bottom) + 1,
            optionHit: pixel === option || option.contains(pixel),
            inputVisible: inputBox.top >= 0 && inputBox.bottom <= innerHeight,
            inputHit: inputPixel === field,
            inputFocused: document.activeElement === field,
            dialogs: document.querySelectorAll('dialog[open]').length,
          }
        })
        assert.equal(geometry.optionVisible, true, 'keyboard-selected last row is clipped')
        assert.equal(geometry.optionHit, true, 'keyboard-selected last row fails hit testing')
        assert.equal(geometry.inputVisible, true, 'revealing the last row hid the search input')
        assert.equal(geometry.inputHit, true, 'the search input is covered or clipped')
        assert.equal(geometry.inputFocused, true)
        assert.equal(geometry.dialogs, 2)
        if (viewport.width === 320 && textScale === 1) {
          await page.screenshot({ path: resolve(scratch, `last-row-${theme}.png`) })
        }
        await page.keyboard.press('Home')
        await page.waitForFunction(() => document.querySelector('[role="combobox"]')?.getAttribute('aria-activedescendant')?.endsWith('-worker-0'))
        await page.keyboard.press('Enter')
        await page.waitForFunction(() => window.__picked === 'worker-0')
        await page.waitForFunction(() => document.querySelectorAll('dialog[open]').length === 1)
        assert.equal(await page.getByRole('button', { name: 'Add', exact: true }).evaluate((element) => document.activeElement === element), true)
        assert.deepEqual(errors, [])
        rows.push({ viewport, theme, textScale, ...geometry })
      } finally { await context.close() }
  }
  writeFileSync(resolve(scratch, 'result.json'), JSON.stringify(rows, null, 2))
  assert.equal(rows.length, 20, 'the viewport/theme/text-scale sweep did not finish')
  console.log(`role-wiring-input: PASS — ${rows.length}/20 built-browser cases; composition, visible last row, focus return`)
} finally {
  await browser.close()
  await new Promise((done) => server.close(done))
}

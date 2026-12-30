/**
 * Built-stylesheet proof for the agent editor's blueprint recipe chooser.
 *
 * jsdom has no layout engine. This probe compiles `src/index.css` the way
 * `npm run build` does, then drives Chromium: option text, hit target,
 * keyboard commit, Escape, and an empty filter.
 *
 *   node scripts/measure-blueprint-chooser-2325.mjs
 *
 * `break=1` renders the same names with no disambiguation. Those two rows
 * must come back identical. If they do not, the control can no longer see
 * the collision and the run fails.
 */
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const FRONTEND = resolve(HERE, '..')
const TMP = join(FRONTEND, '.blueprint-chooser-probe')
const OUT = join(TMP, 'build')

const PROBE_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /></head>
  <body><div id="root"></div><script type="module" src="./probe.jsx"></script></body>
</html>
`

const PROBE_JSX = `import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../src/index.css'
import { BlueprintRecipeChooser } from '../src/components/BlueprintRecipeChooser'
import RoleWiringSearchPicker from '../src/components/RoleWiringSearchPicker'

const params = new URLSearchParams(location.search)
const broken = params.get('break') === '1'
const recipes = [
  { id: 'orchard-cli', name: 'Orchard', kind: 'cli', source: 'discovery', description: 'tends trees' },
  { id: 'orchard-api', name: 'Orchard', kind: 'api', source: 'user', description: 'sells fruit' },
  { id: 'greenhouse', name: 'Greenhouse', kind: 'cli', source: 'discovery', description: 'glass house' },
]
for (let i = 0; i < 40; i += 1) {
  recipes.push({ id: 'seat-' + i, name: 'Seat ' + i, kind: 'cli', source: 'discovery', description: 'row ' + i })
}

function Probe() {
  const [value, setValue] = useState('greenhouse')
  const [alive, setAlive] = useState(true)
  if (broken) {
    return (
      <RoleWiringSearchPicker
        isOpen
        label="Broken labels"
        options={recipes.slice(0, 2).map((item) => ({ id: item.id, label: item.name }))}
        onPick={() => undefined}
        onClose={() => undefined}
      />
    )
  }
  return (
    <div data-testid="picked" data-picked={value}>
      <button type="button" data-testid="unmount" onClick={() => setAlive(false)}>unmount</button>
      {alive ? (
        <BlueprintRecipeChooser catalog={recipes} value={value} onChange={setValue} />
      ) : (
        <p data-testid="gone">gone</p>
      )}
    </div>
  )
}

createRoot(document.getElementById('root')).render(<Probe />)
`

function contentType(path) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json',
  }
  return types[extname(path)] || 'application/octet-stream'
}

function serve(root) {
  return new Promise((done) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      let path = normalize(join(root, decodeURIComponent(url.pathname)))
      if (!path.startsWith(root)) {
        res.writeHead(403)
        res.end()
        return
      }
      if (existsSync(path) && statSync(path).isDirectory()) path = join(path, 'index.html')
      if (!existsSync(path)) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': contentType(path) })
      res.end(readFileSync(path))
    })
    server.listen(0, '127.0.0.1', () => done(server))
  })
}

function findHtml(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) {
      const nested = findHtml(path)
      if (nested) return nested
    } else if (name.endsWith('.html')) return path
  }
  return ''
}

async function openChooser(page) {
  await page.waitForSelector('[data-testid="blueprint-recipe-trigger"]')
  await page.click('[data-testid="blueprint-recipe-trigger"]')
  await page.waitForSelector('[data-testid="blueprint-recipe-option-orchard-api"]')
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(join(TMP, 'probe.jsx'), PROBE_JSX)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)
  await build({
    root: FRONTEND,
    configFile: resolve(FRONTEND, 'vite.config.ts'),
    base: './',
    logLevel: 'warn',
    plugins: [react(), tailwindcss()],
    build: {
      outDir: OUT,
      emptyOutDir: true,
      cssCodeSplit: false,
      rollupOptions: { input: join(TMP, 'index.html') },
    },
  })
  const html = findHtml(OUT)
  if (!html) {
    console.log('NO MEASUREMENT')
    throw new Error('probe build produced no index.html')
  }
  const server = await serve(OUT)
  const port = server.address().port
  const rel = html.slice(OUT.length)
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const problems = []
  try {
    for (const spec of [
      { name: 'desktop', width: 1440, height: 1000 },
      { name: 'phone', width: 390, height: 844 },
    ]) {
      const page = await browser.newPage({ viewport: { width: spec.width, height: spec.height } })
      await page.goto(`http://127.0.0.1:${port}${rel}`)
      await openChooser(page)
      const measured = await page.evaluate(() => {
        const cli = document.querySelector('[data-testid="blueprint-recipe-option-orchard-cli"]')
        const api = document.querySelector('[data-testid="blueprint-recipe-option-orchard-api"]')
        const dialog = api?.closest('dialog')
        const box = dialog?.getBoundingClientRect()
        const row = api?.getBoundingClientRect()
        const cx = row ? row.left + row.width / 2 : 0
        const cy = row ? row.top + row.height / 2 : 0
        const hit = document.elementFromPoint(cx, cy)
        return {
          cli: cli?.textContent || '',
          api: api?.textContent || '',
          apiId: api?.getAttribute('data-agent-id') || '',
          inside: Boolean(box && box.left >= -1 && box.top >= -1 && box.right <= window.innerWidth + 1 && box.bottom <= window.innerHeight + 1),
          right: box ? box.right : -1,
          bottom: box ? box.bottom : -1,
          vw: window.innerWidth,
          vh: window.innerHeight,
          hit: Boolean(hit && api && (hit === api || api.contains(hit))),
        }
      })
      if (measured.cli === measured.api) problems.push(`${spec.name}: duplicate labels stayed identical`)
      if (!measured.cli.includes('cli') || !measured.api.includes('api')) {
        problems.push(`${spec.name}: missing kind text ${measured.cli} / ${measured.api}`)
      }
      if (measured.apiId !== 'orchard-api') problems.push(`${spec.name}: option id ${measured.apiId}`)
      if (!measured.inside) problems.push(`${spec.name}: dialog outside viewport ${JSON.stringify(measured)}`)
      if (!measured.hit) problems.push(`${spec.name}: elementFromPoint missed the api row`)
      else console.log(`PASS ${spec.name} right=${measured.right.toFixed(1)} bottom=${measured.bottom.toFixed(1)} vw=${measured.vw}`)

      const search = page.getByRole('combobox', { name: /Search Blueprint recipes/i })
      await search.fill('sells fruit')
      await page.keyboard.press('Enter')
      const picked = await page.locator('[data-testid="picked"]').getAttribute('data-picked')
      if (picked !== 'orchard-api') problems.push(`${spec.name}: Enter committed ${picked}`)
      else console.log(`PASS ${spec.name}-enter`)

      await openChooser(page)
      await page.keyboard.press('Escape')
      const afterEscape = await page.evaluate(() => ({
        picked: document.querySelector('[data-testid="picked"]')?.getAttribute('data-picked'),
        focus: document.activeElement?.getAttribute('data-testid'),
        open: document.querySelector('[data-testid="blueprint-recipe-picker"]')?.closest('dialog')?.open === true,
      }))
      if (afterEscape.picked !== 'orchard-api') problems.push(`${spec.name}: Escape changed id to ${afterEscape.picked}`)
      if (afterEscape.open) problems.push(`${spec.name}: Escape left the dialog open`)
      if (afterEscape.focus !== 'blueprint-recipe-trigger') problems.push(`${spec.name}: Escape focus ${afterEscape.focus}`)
      else console.log(`PASS ${spec.name}-escape`)

      await openChooser(page)
      await search.fill('zzz-no-match')
      const empty = await page.locator('[data-testid="blueprint-recipe-nomatch"]').innerText()
      if (!empty.includes('No matching recipes')) problems.push(`${spec.name}: empty copy ${empty}`)
      else console.log(`PASS ${spec.name}-empty`)
      await page.keyboard.press('Escape')
      const cleared = await search.inputValue()
      if (cleared !== '') problems.push(`${spec.name}: first Escape left the query ${cleared}`)
      await page.keyboard.press('Escape')
      const closed = await page.evaluate(() => (
        document.querySelector('[data-testid="blueprint-recipe-picker"]')?.closest('dialog')?.open === true
      ))
      if (closed) problems.push(`${spec.name}: second Escape left the dialog open after a miss`)
      await page.locator('[data-testid="unmount"]').evaluate((el) => el.click())
      const gone = await page.locator('[data-testid="gone"]').count()
      const still = await page.locator('[data-testid="picked"]').getAttribute('data-picked')
      if (gone !== 1) problems.push(`${spec.name}: unmount left the chooser`)
      else if (still !== 'orchard-api') problems.push(`${spec.name}: unmount changed id to ${still}`)
      else console.log(`PASS ${spec.name}-unmount`)
      await page.close()
    }

    const broken = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
    await broken.goto(`http://127.0.0.1:${port}${rel}?break=1`)
    await broken.waitForSelector('[data-testid="role-wiring-option-orchard-cli"]')
    const same = await broken.evaluate(() => {
      const cli = document.querySelector('[data-testid="role-wiring-option-orchard-cli"]')?.textContent
      const api = document.querySelector('[data-testid="role-wiring-option-orchard-api"]')?.textContent
      return { cli, api }
    })
    if (same.cli !== same.api || !same.cli) {
      problems.push(`label falsifier stayed green: ${same.cli} vs ${same.api}`)
    } else console.log('FALSIFIER RED identical friendly names: ' + same.cli)
    await broken.close()
  } finally {
    await browser.close()
    server.close()
  }

  if (problems.length) {
    console.log('BLUEPRINT CHOOSER MEASURE FAIL')
    for (const problem of problems) console.log('  ' + problem)
    process.exit(1)
  }
  console.log('BLUEPRINT CHOOSER MEASURE PASS')
}

main().catch((error) => {
  console.log('NO MEASUREMENT')
  console.error(error)
  process.exit(1)
})

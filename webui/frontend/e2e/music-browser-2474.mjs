import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'

const ROOT = process.cwd()
const js = fs.readFileSync(path.resolve(ROOT, 'e2e/fixtures/music2474-out/music2474.iife.js'))
const cssName = fs.readdirSync(path.resolve(ROOT, 'dist/assets')).find(f => /^index-.*\.css$/.test(f))
assert.ok(cssName, 'built CSS missing')
const css = fs.readFileSync(path.resolve(ROOT, 'dist/assets', cssName))
const JOB_ID = 'a'.repeat(32)
const types = ['queued', 'generating', 'ready']

function wav() {
  const count = 16000
  const buffer = Buffer.alloc(44 + count * 2)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(buffer.length - 8, 4)
  buffer.write('WAVEfmt ', 8)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(16000, 24)
  buffer.writeUInt32LE(32000, 28)
  buffer.writeUInt16LE(2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(count * 2, 40)
  for (let n = 0; n < count; n++) {
    const gain = Math.min(1, n / 400, (count - n) / 600)
    buffer.writeInt16LE(Math.trunc(3000 * Math.max(0, gain) * Math.sin(2 * Math.PI * 220 * n / 16000)), 44 + 2 * n)
  }
  return buffer
}
const fixture = wav()
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-gpu'] })
const summaries = []
try {
  for (const width of [1280, 768, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 840 }, baseURL: 'http://oswarm.invalid/' })
    const page = await context.newPage()
    const errors = [], unknown = [], requests = []
    const settings = { providers: [], genres: [
      { id: 'rnb', name: 'R&B / Soul', tags: 'warm chords' },
      { id: 'glitch', name: 'Electro-glitch', tags: 'stutters' },
    ], version: 0, transport: 'mock-only' }
    let job = null
    let tick = 0
    page.on('pageerror', e => errors.push(e.message))
    await page.addInitScript(() => {
      localStorage.setItem('swarm_api_token', 'fictional-token')
      document.cookie = 'csrftoken=fictional-csrf; path=/'
    })
    await page.route('**/*', async route => {
      const req = route.request()
      const url = new URL(req.url())
      const loc = url.pathname
      const respond = (status, body, type = 'application/json') =>
        route.fulfill({ status, headers: { 'content-type': type, 'cache-control': 'no-store' },
          body: type === 'application/json' ? JSON.stringify(body) : body })
      if (loc === '/') {
        return respond(200, '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/theme.css"></head><body><div id="root"></div><script>window.process={env:{NODE_ENV:"production"}};</script><script src="/bundle.js"></script></body></html>', 'text/html')
      }
      if (loc === '/bundle.js') return respond(200, js, 'application/javascript')
      if (loc === '/theme.css') return respond(200, css, 'text/css')
      if (loc === '/favicon.ico') return respond(404, '', 'text/plain')
      if (loc.startsWith('/v1/music/')) {
        requests.push({ method: req.method(), path: loc, headers: req.headers() })
        if (req.headers()['authorization']) return respond(401, { error: 'saved bearer must not own music settings' })
        if (!['GET', 'HEAD'].includes(req.method()) && req.headers()['x-csrftoken'] !== 'fictional-csrf') {
          return respond(403, { error: 'missing csrf' })
        }
        if (loc === '/v1/music/settings/') {
          if (req.method() === 'PATCH') {
            const next = req.postDataJSON()
            assert.deepEqual(Object.keys(next).sort(), ['genres', 'providers', 'version'])
            assert.equal(next.version, settings.version)
            for (const item of [...next.providers, ...next.genres]) {
              assert.match(item.id, /^[A-Za-z0-9_-]{1,40}$/)
            }
            Object.assign(settings, next, { version: settings.version + 1 })
            job = null
          }
          return respond(200, settings)
        }
        if (loc === '/v1/music/jobs/' && req.method() === 'POST') {
          const input = req.postDataJSON()
          assert.ok(settings.providers.some(p => p.id === input.provider_id))
          assert.ok(settings.genres.some(g => g.id === input.genre_id))
          job = { id: JOB_ID, provider_id: input.provider_id, genre_id: input.genre_id,
            mock: true, status: 'queued', audio_url: null }
          tick = 0
          return respond(202, job)
        }
        if (loc === '/v1/music/jobs/' + JOB_ID + '/') {
          if (!job) return respond(404, { error: 'missing' })
          if (req.method() === 'DELETE') job.status = 'cancelled'
          else {
            tick++
            job.status = types[Math.min(tick, 2)]
          }
          job.audio_url = job.status === 'ready' ? '/v1/music/jobs/' + JOB_ID + '/audio/' : null
          return respond(200, job)
        }
        if (loc === '/v1/music/jobs/' + JOB_ID + '/audio/') {
          if (job?.status !== 'ready') return respond(409, { error: 'not ready' })
          return respond(200, fixture, 'audio/wav')
        }
      }
      unknown.push(req.url())
      return respond(404, { error: 'unexpected route' })
    })
    await page.goto('http://oswarm.invalid/', { waitUntil: 'load' })
    await page.getByRole('button', { name: 'Mix Track' }).click()
    await page.getByRole('button', { name: 'Edit music providers and genres' }).click()
    await page.getByRole('button', { name: /Add provider/ }).click()
    await page.getByRole('textbox', { name: 'Provider name' }).fill('My HeartMuLa')
    await page.getByRole('textbox', { name: 'Server-side base URL' }).fill('http://127.0.0.1:54321')
    await page.getByRole('button', { name: 'Save provider' }).click()
    await page.getByRole('button', { name: /Edit My HeartMuLa/ }).waitFor()
    await page.getByRole('button', { name: /Edit My HeartMuLa/ }).click()
    await page.getByRole('textbox', { name: 'Provider name' }).fill('HeartMuLa renamed')
    await page.getByRole('button', { name: 'Save provider' }).click()
    await page.getByRole('button', { name: /Edit HeartMuLa renamed/ }).waitFor()
    await page.getByRole('button', { name: /Add genre/ }).click()
    await page.getByRole('textbox', { name: 'Genre name' }).fill('Synth soul')
    await page.getByRole('textbox', { name: 'Music style tags' }).fill('analog keys, bouncing bass')
    await page.getByRole('button', { name: 'Save genre' }).click()
    await page.getByRole('button', { name: /Edit Synth soul/ }).waitFor()
    await page.getByRole('button', { name: /Edit Synth soul/ }).click()
    await page.getByRole('textbox', { name: 'Music style tags' }).fill('glossy analog keys and bouncing bass')
    await page.getByRole('button', { name: 'Save genre' }).click()
    await page.getByRole('button', { name: /Edit Synth soul/ }).waitFor()
    await page.getByRole('button', { name: 'Hide music settings' }).click()
    await page.getByRole('combobox', { name: 'Genre preset' }).selectOption({ label: 'Synth soul' })
    await page.getByRole('button', { name: 'Generate mock track' }).click()
    await page.getByText('Track status: ready').waitFor({ timeout: 6000 })
    const audio = page.locator('audio[controls]')
    await audio.waitFor()
    assert.equal(await audio.getAttribute('src').then(x => x?.startsWith('blob:')), true)
    assert.equal(await audio.evaluate(e => e.paused), true, 'audio must never autoplay')
    await page.getByRole('button', { name: 'Generate mock track' }).click()
    await page.getByRole('button', { name: 'Cancel job' }).click()
    await page.getByText('Track status: cancelled').waitFor()
    await page.getByRole('button', { name: 'Edit music providers and genres' }).click()
    await page.getByRole('button', { name: /Edit HeartMuLa renamed/ }).click()
    await page.getByRole('button', { name: 'Remove provider' }).click()
    await page.getByRole('button', { name: /Edit HeartMuLa renamed/ }).waitFor({ state: 'detached' })
    await page.getByRole('button', { name: /Edit Synth soul/ }).click()
    await page.getByRole('button', { name: 'Remove genre' }).click()
    await page.getByRole('button', { name: /Edit Synth soul/ }).waitFor({ state: 'detached' })
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'mix-track')
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    assert.ok(overflow <= 1, 'horizontal overflow at ' + width + ': ' + overflow)
    const minHeight = await page.getByTestId('mix-track').evaluate(e => e.getBoundingClientRect().height)
    assert.ok(minHeight >= 43.9, 'Mix Track touch height ' + minHeight)
    assert.equal(await page.getByRole('button', { name: 'Read aloud' }).count(), 1)
    assert.deepEqual(errors, [], 'uncaught browser errors')
    assert.deepEqual(unknown, [], 'unexpected external requests')
    assert.ok(requests.some(r => r.path.endsWith('/audio/')), 'audio endpoint not requested')
    summaries.push({ width, minHeight, overflow, settings: settings.version, musicRequests: requests.length, pass: true })
    await context.close()
  }
} finally {
  await browser.close()
}
console.log('PASS real Chromium standalone mock UI ' + JSON.stringify(summaries))

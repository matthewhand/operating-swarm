#!/usr/bin/env node
/**
 * Viewport shots + typed recording for #2559.
 * Serves the built SPA. Proof-page phases are deterministic; the recording
 * types "fan out …" into the composer.
 *
 *   npm run build && node scripts/capture-subagent-fanout-2559.mjs
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
const OUT_DIR = process.env.CAPTURE_OUT || '/opt/cursor/artifacts/screenshots'
const VIDEO_DIR = process.env.CAPTURE_VIDEO || '/opt/cursor/artifacts/videos'
const PATH = '/__proof__/subagent-fanout-2559'

const SHOTS = [
  { name: 'fanout-320x537-dark-mid', width: 320, height: 537, theme: 'dark', phase: 'mid' },
  { name: 'fanout-320x537-dark-done', width: 320, height: 537, theme: 'dark', phase: 'done' },
  { name: 'fanout-320x537-dark-list', width: 320, height: 537, theme: 'dark', phase: 'list' },
  { name: 'fanout-320x537-dark-run', width: 320, height: 537, theme: 'dark', phase: 'run' },
  { name: 'fanout-390x844-dark-mid', width: 390, height: 844, theme: 'dark', phase: 'mid' },
  { name: 'fanout-390x844-dark-done', width: 390, height: 844, theme: 'dark', phase: 'done' },
  { name: 'fanout-390x844-dark-list', width: 390, height: 844, theme: 'dark', phase: 'list' },
  { name: 'fanout-390x844-dark-run', width: 390, height: 844, theme: 'dark', phase: 'run' },
  { name: 'fanout-1280x720-dark-mid', width: 1280, height: 720, theme: 'dark', phase: 'mid' },
  { name: 'fanout-1280x720-dark-done', width: 1280, height: 720, theme: 'dark', phase: 'done' },
  { name: 'fanout-1280x720-dark-list', width: 1280, height: 720, theme: 'dark', phase: 'list' },
  { name: 'fanout-1280x720-dark-run', width: 1280, height: 720, theme: 'dark', phase: 'run' },
  { name: 'fanout-1280x720-light-mid', width: 1280, height: 720, theme: 'light', phase: 'mid' },
  { name: 'fanout-1280x720-light-done', width: 1280, height: 720, theme: 'light', phase: 'done' },
  { name: 'fanout-1280x720-light-list', width: 1280, height: 720, theme: 'light', phase: 'list' },
  { name: 'fanout-1280x720-light-run', width: 1280, height: 720, theme: 'light', phase: 'run' },
]

function startPreview(port) {
  return new Promise((resolveStart, reject) => {
    const child = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
      cwd: FRONTEND,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const fail = (err) => {
      child.kill()
      reject(err)
    }
    const onData = (buf) => {
      const text = String(buf)
      if (text.includes('Local:') || text.includes('http://')) {
        child.stdout.off('data', onData)
        child.stderr.off('data', onData)
        resolveStart(child)
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('error', fail)
    child.on('exit', (code) => {
      if (code) fail(new Error(`vite preview exited ${code}`))
    })
    setTimeout(() => fail(new Error('vite preview timed out')), 20_000)
  })
}

const notes = []
mkdirSync(OUT_DIR, { recursive: true })
mkdirSync(VIDEO_DIR, { recursive: true })
const port = Number(process.env.PREVIEW_PORT || 4181)
const preview = await startPreview(port)
const base = `http://127.0.0.1:${port}`
const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })

try {
  for (const shot of SHOTS) {
    const page = await browser.newPage({
      viewport: { width: shot.width, height: shot.height },
      colorScheme: shot.theme,
    })
    const errors = []
    page.on('pageerror', (err) => errors.push(String(err)))
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !/favicon|404 \(Not Found\)/.test(msg.text())) {
        errors.push(msg.text())
      }
    })
    const url = `${base}${PATH}?theme=${shot.theme}&phase=${shot.phase}`
    await page.goto(url, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid="subagent-fanout-proof"]')
    if (shot.phase === 'mid' || shot.phase === 'one' || shot.phase === 'done') {
      await page.waitForSelector('[data-testid="subagent-lifecycle-line"]')
    }
    if (shot.phase === 'list') {
      await page.waitForSelector('[data-testid="os-agent-editor"]')
      await page.waitForSelector('[data-testid="subagent-history"]')
    }
    if (shot.phase === 'run') {
      await page.waitForSelector('[data-testid="os-agent-editor"]')
      await page.waitForSelector('[data-testid="subagent-run-view"]')
    }
    await page.evaluate(() => document.fonts?.ready)
    await page.waitForTimeout(120)
    const path = resolve(OUT_DIR, `${shot.name}.png`)
    await page.screenshot({ path, fullPage: true })
    notes.push({
      name: shot.name,
      path,
      errors,
      navbarSubagents: await page.locator('[data-testid="os-navbar-subagents-btn"]').count(),
    })
    await page.close()
  }

  const rec = await browser.newPage({
    viewport: { width: 1280, height: 720 },
    colorScheme: 'dark',
    recordVideo: { dir: VIDEO_DIR, size: { width: 1280, height: 720 } },
  })
  await rec.goto(`${base}${PATH}?theme=dark&phase=composer`, { waitUntil: 'networkidle' })
  await rec.waitForSelector('[data-testid="fanout-proof-input"]')
  await rec.fill('[data-testid="fanout-proof-input"]', 'fan out research, critique and summarize this plan')
  await rec.click('[data-testid="fanout-proof-send"]')
  await rec.waitForSelector('text=Research, Critique and Summary started working')
  await rec.waitForSelector('text=Research, Critique and Summary finished')
  await rec.waitForSelector('[data-testid="fanout-proof-follow-up"]')
  await rec.click('[data-testid="subagent-lifecycle-glyph"]')
  await rec.waitForSelector('[data-testid="os-agent-editor"]')
  await rec.waitForSelector('[data-testid="subagent-run-view"]')
  await rec.waitForTimeout(400)
  const video = rec.video()
  await rec.close()
  const videoPath = video ? await video.path() : ''
  notes.push({ name: 'recording', path: videoPath })
} finally {
  await browser.close()
  preview.kill()
}

writeFileSync(resolve(OUT_DIR, 'capture-2559.json'), JSON.stringify(notes, null, 2))
const bad = notes.filter((row) => row.errors && row.errors.length)
console.log(JSON.stringify({ out: OUT_DIR, shots: notes.length, bad, notes }, null, 2))
if (bad.length) process.exit(1)

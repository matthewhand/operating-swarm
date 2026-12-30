#!/usr/bin/env node
/**
 * Viewport shots for #2558. Serves the built SPA and captures Edit Agent
 * → Subagents (list + read-only run) at the requested viewports.
 *
 *   npm run build && node scripts/capture-subagent-history-2558.mjs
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
const PATH = '/__proof__/subagent-history-2558'

const SHOTS = [
  { name: 'subagent-editor-list-320x537-dark', width: 320, height: 537, theme: 'dark', view: 'list' },
  { name: 'subagent-editor-run-320x537-dark', width: 320, height: 537, theme: 'dark', view: 'run' },
  { name: 'subagent-editor-list-390x844-dark', width: 390, height: 844, theme: 'dark', view: 'list' },
  { name: 'subagent-editor-run-390x844-dark', width: 390, height: 844, theme: 'dark', view: 'run' },
  { name: 'subagent-editor-list-1280x720-dark', width: 1280, height: 720, theme: 'dark', view: 'list' },
  { name: 'subagent-editor-run-1280x720-dark', width: 1280, height: 720, theme: 'dark', view: 'run' },
  { name: 'subagent-editor-list-1280x720-light', width: 1280, height: 720, theme: 'light', view: 'list' },
  { name: 'subagent-editor-run-1280x720-light', width: 1280, height: 720, theme: 'light', view: 'run' },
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
const port = Number(process.env.PREVIEW_PORT || 4179)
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
    const url = `${base}${PATH}?theme=${shot.theme}&view=${shot.view}`
    await page.goto(url, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid="os-agent-editor"]')
    if (shot.view === 'run') {
      await page.waitForSelector('[data-testid="subagent-run-view"]')
    } else {
      await page.waitForSelector('[data-testid="subagent-history"]')
    }
    await page.evaluate(() => document.fonts?.ready)
    await page.waitForTimeout(150)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)
    const path = resolve(OUT_DIR, `${shot.name}.png`)
    await page.screenshot({ path, fullPage: true })
    notes.push({
      name: shot.name,
      path,
      overflow,
      errors,
      navbarSubagents: await page.locator('[data-testid="os-navbar-subagents-btn"]').count(),
    })
    await page.close()
  }
} finally {
  await browser.close()
  preview.kill()
}

writeFileSync(resolve(OUT_DIR, 'capture-2558.json'), JSON.stringify(notes, null, 2))
const bad = notes.filter((row) => row.overflow || row.errors.length || row.navbarSubagents > 0)
console.log(JSON.stringify({ out: OUT_DIR, shots: notes.length, bad }, null, 2))
if (bad.length) process.exit(1)

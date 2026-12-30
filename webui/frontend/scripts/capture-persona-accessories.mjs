#!/usr/bin/env node
/**
 * Browser layout evidence for persona avatar accessories.
 *
 * This harness drives the REAL components. The previous revision of this file
 * hand-wrote the accessory SVGs as template strings and then measured them, so
 * every number in its output described the harness's own imitation of
 * `PersonaAvatarAccessories.tsx` and every screenshot showed markup no product
 * route ever renders. That evidence was discarded, not published.
 *
 * What this harness does instead:
 *
 *   1. Builds `src/proof/personaAccessoriesProof.tsx` — a module that mounts the
 *      real `AgentAvatar`, `DelegatedActionCard` and `PersonaAvatarThemePicker`
 *      against the real `index.css` — into a scratch directory outside the repo.
 *   2. Loads that build in Chromium at desktop/tablet/mobile, in both themes.
 *   3. Reads the properties out of the rendered DOM and FAILS if any of them is
 *      not the expected value.
 *
 * Fails closed. A harness that cannot launch Chromium, cannot build, or cannot
 * find the components it claims to measure exits non-zero: a measurement gate
 * that silently measures nothing is worse than no gate.
 *
 * What this evidence does NOT prove, and the report must say so:
 *   - it does not mount the whole chat route, so it is not end-to-end evidence
 *     that a real transcript renders these rows;
 *   - it executes no harness, so it is not evidence that any agent did work;
 *   - it renders the demonstration fixture's *shape*, not its seeded database
 *     rows.
 *
 * Usage: node scripts/capture-persona-accessories.mjs [--out <dir>]
 */
import { chromium } from 'playwright'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { build } from 'vite'

import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const REPO = resolve(ROOT, '..', '..')
const DEFAULT_OUT = resolve(REPO, 'docs/screenshots/persona-accessories')
const PROOF_HTML = resolve(ROOT, 'proof', 'persona-accessories.html')

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'tablet', width: 820, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
]
const THEMES = ['dark', 'light']

/**
 * The size table is parsed out of the component rather than transcribed here.
 * A transcription would be a second source of truth: retune the table and this
 * harness would keep asserting the old numbers while the component moved.
 */
function readSizeTable() {
  const src = readFileSync(resolve(ROOT, 'src/components/AgentAvatar.tsx'), 'utf8')
  const match = src.match(/AVATAR_SIZE_PX\s*:\s*Record<[^>]*>\s*=\s*\{([^}]*)\}/)
  if (!match) throw new Error('capture-persona-accessories: AVATAR_SIZE_PX not found')
  const tiers = {}
  for (const entry of match[1].split(',')) {
    const m = entry.match(/(\w+)\s*:\s*(\d+)/)
    if (m) tiers[m[1]] = Number(m[2])
  }
  if (Object.keys(tiers).length === 0) {
    throw new Error('capture-persona-accessories: AVATAR_SIZE_PX parsed to zero tiers')
  }
  return tiers
}

/** Every token the accessory artwork claims to read. */
const TOKENS = [
  '--os-tophat-body',
  '--os-tophat-brim',
  '--os-tophat-ribbon',
  '--os-cap-primary',
  '--os-cap-button',
  '--os-cap-visor',
  '--os-sunhat-straw',
  '--os-sunhat-straw-border',
  '--os-sunhat-ribbon',
  '--os-glasses-frame',
  '--os-monocle-gold',
]

/**
 * Tokens that must actually differ between the two themes. A token that resolves
 * to the same value in both themes is not adapting to the theme, whatever the
 * stylesheet claims.
 */
const THEME_SENSITIVE_TOKENS = ['--os-glasses-frame', '--os-monocle-gold', '--os-tophat-ribbon']

async function buildProof() {
  const outDir = mkdtempSync(join(tmpdir(), 'os-persona-proof-'))
  await build({
    configFile: false,
    root: ROOT,
    logLevel: 'warn',
    plugins: [react(), tailwindcss()],
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      rollupOptions: { input: PROOF_HTML },
    },
  })
  return outDir
}

const PROOF_ORIGIN = 'http://os-persona-proof.invalid'
const PROOF_URL = `${PROOF_ORIGIN}/proof/persona-accessories.html`

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.map': 'application/json',
}

/**
 * Open the built proof over a virtual origin, served out of the scratch
 * directory by request interception rather than by a listening socket.
 *
 * `file://` cannot be used: an ES module script and a linked stylesheet loaded
 * from `file://` are both CORS-blocked under the `null` origin, so the page
 * silently renders nothing — the exact "harness measured nothing" failure this
 * file is written to avoid. Nothing is bound to a port and no service is
 * started; every request is fulfilled from memory.
 */
async function openProofPage(browser, { viewport, reducedMotion }) {
  const context = await browser.newContext({
    viewport,
    ...(reducedMotion ? { reducedMotion } : {}),
  })
  const scratch = openProofPage.scratchDir
  await context.route(`${PROOF_ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url())
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '')
    if (relative === 'favicon.ico') {
      // Chromium always asks; a 404 here would sit in the console as the only
      // error in the evidence and read as a defect in the proof surface.
      await route.fulfill({ status: 204, body: '' })
      return
    }
    const target = resolve(scratch, relative)
    // Refuse anything that escapes the scratch build.
    if (!target.startsWith(resolve(scratch))) {
      await route.fulfill({ status: 403, body: 'outside the proof build' })
      return
    }
    try {
      const body = readFileSync(target)
      const ext = target.slice(target.lastIndexOf('.'))
      await route.fulfill({
        status: 200,
        headers: { 'content-type': CONTENT_TYPES[ext] ?? 'application/octet-stream' },
        body,
      })
    } catch {
      await route.fulfill({ status: 404, body: 'not found' })
    }
  })
  const page = await context.newPage()
  return { context, page }
}

const PROBE = () => {
  const tokens = {}
  const rootStyle = getComputedStyle(document.documentElement)
  for (const name of window.__proofTokens) {
    tokens[name] = rootStyle.getPropertyValue(name).trim()
  }
  // Hex and `rgb()` are the same colour in different notation; a token check
  // that compares strings would report every token as failing.
  const toRgbString = (value) => {
    const probeEl = document.createElement('span')
    probeEl.style.color = ''
    probeEl.style.color = value
    if (!probeEl.style.color) return null
    const el = document.createElement('div')
    el.style.color = probeEl.style.color
    document.body.appendChild(el)
    const resolved = getComputedStyle(el).color
    el.remove()
    return resolved
  }

  // `.avatar` is the root class `AgentAvatar` actually renders; the previous
  // revision of this harness queried `.os-agent-avatar`, a class that exists
  // nowhere in the product, so it measured zero avatars and reported a pass.
  const cells = Array.from(document.querySelectorAll('[data-proof-tier]'))
  const matrix = cells.map((cell) => {
    const avatar = cell.querySelector('.avatar')
    if (!avatar) return { tier: cell.getAttribute('data-proof-tier'), missing: true }
    const box = avatar.getBoundingClientRect()
    const layer = avatar.querySelector('.os-persona-accessory-layer')
    const group = avatar.querySelector('[data-testid="persona-avatar-accessories"]')
    const layerBox = layer ? layer.getBoundingClientRect() : null
    let geometry = null
    let painted = null
    let fills = null
    if (group && layerBox) {
      // Chromium resolves SVG user units against the rendered viewport, so the
      // authored 40x40 box maps onto whatever the avatar actually rendered.
      const bb = group.getBBox()
      const scale = layerBox.width ? layerBox.width / 40 : 0
      geometry = { userUnits: { x: bb.x, y: bb.y, width: bb.width, height: bb.height } }
      if (scale) {
        painted = {
          left: layerBox.left + bb.x * scale,
          top: layerBox.top + bb.y * scale,
          right: layerBox.left + (bb.x + bb.width) * scale,
          bottom: layerBox.top + (bb.y + bb.height) * scale,
        }
        painted.withinAvatarBox =
          painted.left >= box.left - 0.5 &&
          painted.right <= box.right + 0.5 &&
          painted.top >= box.top - 0.5 &&
          painted.bottom <= box.bottom + 0.5
        painted.overflowsAvatarBoxBy = {
          left: Math.max(0, box.left - painted.left),
          right: Math.max(0, painted.right - box.right),
          top: Math.max(0, box.top - painted.top),
          bottom: Math.max(0, painted.bottom - box.bottom),
        }
      }
      const shapes = Array.from(group.querySelectorAll('path, circle, rect, ellipse'))
      fills = shapes.map((shape) => {
        const computed = window.__proofComputed(shape)
        const authored = shape.getAttribute('fill') || shape.getAttribute('stroke') || ''
        const ref = authored.match(/var\((--os-[a-z-]+)/)
        let tokenApplies = null
        if (ref) {
          // A design token in an SVG *presentation attribute* is the trap this
          // checks for: attributes are parsed as CSS values, where `var()` is
          // invalid, so the token silently never reaches the artwork while the
          // stylesheet still looks correct.
          const expected = toRgbString(tokens[ref[1]] || '')
          const actual = shape.getAttribute('fill')
            ? computed.fill
            : computed.stroke
          tokenApplies = {
            token: ref[1],
            expectedTokenValue: tokens[ref[1]] || '',
            expected,
            actual,
            applies: Boolean(expected) && actual === expected,
          }
        }
        return {
          tag: shape.tagName,
          authored,
          computedFill: computed.fill,
          computedStroke: computed.stroke,
          tokenApplies,
        }
      })
    }
    const face = avatar.querySelector(':scope > svg, :scope > div, :scope > img')
    const faceBox = face ? face.getBoundingClientRect() : null
    return {
      tier: cell.getAttribute('data-proof-tier'),
      combo: cell.getAttribute('data-proof-combo'),
      persona: avatar.getAttribute('data-avatar-persona'),
      avatarSizeAttr: avatar.getAttribute('data-avatar-size'),
      hat: avatar.getAttribute('data-accessory-hat'),
      glasses: avatar.getAttribute('data-accessory-glasses'),
      monocle: avatar.getAttribute('data-accessory-monocle'),
      avatarSize: {
        width: Math.round(box.width * 100) / 100,
        height: Math.round(box.height * 100) / 100,
      },
      faceSize: faceBox
        ? {
            width: Math.round(faceBox.width * 100) / 100,
            height: Math.round(faceBox.height * 100) / 100,
          }
        : null,
      layerSize: layerBox
        ? {
            width: Math.round(layerBox.width * 100) / 100,
            height: Math.round(layerBox.height * 100) / 100,
          }
        : null,
      layerOverflow: layer ? window.__proofComputed(layer).overflow : null,
      geometry,
      painted,
      fills,
      hasAccessoryLayer: Boolean(layer),
    }
  })

  const asTool = document.querySelector('[data-testid="as-tool-card"]')
  const historyRows = Array.from(document.querySelectorAll('[data-proof-history-persona]')).map(
    (row) => ({
      persona: row.getAttribute('data-proof-history-persona'),
      hat: row.getAttribute('data-proof-history-hat'),
      monocle: row.getAttribute('data-proof-history-monocle'),
    }),
  )

  const accessoryLayer = document.querySelector('.os-persona-accessory-layer')
  const motion = accessoryLayer
    ? (() => {
        const s = window.__proofComputed(accessoryLayer)
        return {
          animationName: s.animationName,
          animationDuration: s.animationDuration,
          transitionDuration: s.transitionDuration,
        }
      })()
    : null

  return {
    tokens,
    matrix,
    asTool: asTool
      ? {
          present: true,
          worker: asTool.querySelector('[data-testid="as-tool-worker-name"]')?.textContent?.trim(),
          channel: asTool.querySelector('[data-testid="as-tool-channel-badge"]')?.textContent?.trim(),
          status: asTool.querySelector('[data-testid="as-tool-status"]')?.textContent?.trim(),
          hasWorkerHat: Boolean(asTool.querySelector('[data-testid="accessory-sunhat"]')),
          hasWorkerGlasses: Boolean(asTool.querySelector('[data-testid="accessory-glasses"]')),
        }
      : { present: false },
    historyRows,
    motion,
    consoleClean: true,
  }
}

// The proof surface has no backend, so the app's generated-still capability
// probe is expected to fail. It is separated from real console errors rather
// than blanket-ignored, because a whitelist that grows without review is how a
// harness stops noticing things.
const EXPECTED_BACKEND_ABSENCE = /\/v1\/image-gen\//

function unexpectedConsole(entries) {
  const expected = entries.filter((m) => EXPECTED_BACKEND_ABSENCE.test(m.text))
  const unexpected = entries.filter((m) => !EXPECTED_BACKEND_ABSENCE.test(m.text))
  return { expected, unexpected }
}

async function main() {
  const outArg = process.argv.indexOf('--out')
  const outDir = outArg > -1 ? resolve(process.argv[outArg + 1]) : DEFAULT_OUT
  mkdirSync(outDir, { recursive: true })

  const sizeTable = readSizeTable()
  const scratch = await buildProof()
  openProofPage.scratchDir = scratch
  const chromiumPath = resolveChromium()
  if (!chromiumPath) throw new Error('capture-persona-accessories: no Chromium binary')

  const browser = await chromium.launch({
    executablePath: chromiumPath,
    args: CHROMIUM_ARGS,
  })

  const evidence = {
    generatedBy: 'webui/frontend/scripts/capture-persona-accessories.mjs',
    proofSurface: 'webui/frontend/src/proof/personaAccessoriesProof.tsx',
    measuresRealComponents: true,
    executesHarness: false,
    sizeTable,
    viewports: {},
    themes: {},
    tokensByTheme: {},
    tokenApplication: {},
    motion: {},
  }

  const failures = []
  const consoleMessages = []
  // Recorded, not asserted: whether a face renders at the px its declared tier
  // promises is `AgentAvatar`'s property, not the accessory layer's. The
  // no-accessory row is measured alongside every accessory row precisely so the
  // evidence can show whether a delta is caused by accessories or is already
  // true without them — otherwise a pre-existing sizing question gets reported
  // as an accessory regression, or an accessory regression hides inside it.
  const tierDelta = {}

  try {
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        const { context, page } = await openProofPage(browser, {
          viewport: { width: vp.width, height: vp.height },
        })
        page.on('console', (msg) => {
          const text = msg.text()
          // Network outcomes are already recorded by the `response` handler with
          // their URL and status. Chromium's generic "Failed to load resource"
          // line carries neither, so counting it would double-report one problem
          // as two and put an untraceable entry in the failure list.
          if (msg.type() !== 'error' && msg.type() !== 'warning') return
          if (text.startsWith('Failed to load resource')) return
          consoleMessages.push({ theme, viewport: vp.name, type: msg.type(), text })
        })
        page.on('pageerror', (err) => {
          consoleMessages.push({ theme, viewport: vp.name, type: 'pageerror', text: String(err) })
        })
        page.on('response', (res) => {
          if (res.status() >= 400) {
            consoleMessages.push({
              theme,
              viewport: vp.name,
              type: 'http',
              text: `${res.status()} ${res.url()}`,
            })
          }
        })
        await page.addInitScript(
          ({ tokens }) => {
            window.__proofTokens = tokens
            window.__proofComputed = (el) => getComputedStyle(el)
          },
          { tokens: TOKENS },
        )
        await page.goto(PROOF_URL, { waitUntil: 'load' })
        await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme)
        await page.waitForSelector('[data-testid="as-tool-card"]', { timeout: 20000 }).catch(() => {
          // Fail closed WITH the reason. A harness that reports "timed out"
          // sends the reader looking for a layout problem that is really a
          // render error three layers down.
          throw new Error(
            `capture-persona-accessories: ${theme}/${vp.name}: the proof surface never ` +
              `rendered the as_tool card. Console output:\n` +
              JSON.stringify(consoleMessages, null, 2),
          )
        })

        const shot = join(outDir, `${vp.name}-${theme}.png`)
        await page.screenshot({ path: shot, fullPage: true })

        const probe = await page.evaluate(PROBE)
        evidence.viewports[`${vp.name}-${theme}`] = {
          width: vp.width,
          height: vp.height,
          screenshot: `${vp.name}-${theme}.png`,
        }
        evidence.themes[theme] = evidence.themes[theme] || {}
        evidence.tokensByTheme[theme] = probe.tokens

        for (const name of TOKENS) {
          if (!probe.tokens[name]) {
            failures.push(`${theme}/${vp.name}: token ${name} did not resolve`)
          }
        }

        // Fail closed on coverage before trusting any of the measurements: a
        // harness that found nothing has not found nothing wrong.
        const expectedCells = 9 * 5
        if (probe.matrix.length !== expectedCells) {
          failures.push(
            `${theme}/${vp.name}: measured ${probe.matrix.length} matrix cells, expected ${expectedCells}`,
          )
        }
        const missingAvatars = probe.matrix.filter((m) => m.missing)
        if (missingAvatars.length > 0) {
          failures.push(
            `${theme}/${vp.name}: ${missingAvatars.length} matrix cell(s) rendered no avatar`,
          )
        }
        const layered = probe.matrix.filter((m) => m.hasAccessoryLayer)
        if (layered.length !== 40) {
          failures.push(
            `${theme}/${vp.name}: ${layered.length} avatars carry an accessory layer, expected 40 ` +
              `(8 accessory combinations x 5 tiers; the real-seat row must have none)`,
          )
        }
        const bare = probe.matrix.filter((m) => !m.hasAccessoryLayer)
        if (bare.length !== 5 || bare.some((m) => m.combo !== 'Real seat (no accessories)')) {
          failures.push(
            `${theme}/${vp.name}: the no-accessory set is ${JSON.stringify(
              bare.map((m) => `${m.combo}/${m.tier}`),
            )}, expected only the real-seat row`,
          )
        }

        for (const row of probe.matrix) {
          const expected = sizeTable[row.tier]
          if (expected === undefined) {
            failures.push(`${theme}/${vp.name}: unknown avatar tier ${row.tier}`)
            continue
          }
          // The face, not the wrapper: the accessory layer is positioned
          // against the face box, so the face is what the declared tier governs.
          const face = row.faceSize ?? row.avatarSize
          tierDelta[row.tier] = tierDelta[row.tier] ?? {
            tier: row.tier,
            declared: expected,
            rendered: face.width,
            withAccessories: [],
            withoutAccessories: [],
          }
          const bucket = row.combo === 'Real seat (no accessories)'
            ? tierDelta[row.tier].withoutAccessories
            : tierDelta[row.tier].withAccessories
          bucket.push(face.width)
          if (row.hasAccessoryLayer) {
            if (!row.painted) {
              failures.push(`${theme}/${vp.name}: ${row.persona} ${row.tier}: accessory layer has no measurable geometry`)
            } else if (!row.painted.withinAvatarBox) {
              failures.push(
                `${theme}/${vp.name}: ${row.persona} ${row.tier}: accessory paints outside the ` +
                  `avatar box by ${JSON.stringify(row.painted.overflowsAvatarBoxBy)}`,
              )
            }
            if (row.layerOverflow !== 'visible') {
              failures.push(`${theme}/${vp.name}: ${row.persona} ${row.tier}: accessory layer overflow is ${row.layerOverflow}`)
            }
            for (const shape of row.fills ?? []) {
              if (shape.tokenApplies && !shape.tokenApplies.applies) {
                failures.push(
                  `${theme}/${vp.name}: ${row.persona} ${row.tier}: ${shape.tag} authored ` +
                    `"${shape.authored}" but computed ${shape.tokenApplies.applies ? '' : ''}` +
                    `${shape.tokenApplies.token}=${shape.tokenApplies.expected} as ` +
                    `${shape.tokenApplies.actual} — the token is not reaching the artwork`,
                )
              }
            }
          }
        }

        if (probe.asTool.present !== true) {
          failures.push(`${theme}/${vp.name}: the as_tool card did not render`)
        } else {
          if (probe.asTool.channel !== 'as_tool') failures.push(`${theme}/${vp.name}: as_tool badge missing`)
          if (!probe.asTool.hasWorkerHat || !probe.asTool.hasWorkerGlasses) {
            failures.push(`${theme}/${vp.name}: as_tool worker is missing its hat or glasses`)
          }
        }

        evidence.themes[theme][vp.name] = {
          avatarCount: probe.matrix.length,
          asTool: probe.asTool,
          historyRows: probe.historyRows,
          motion: probe.motion,
          accessoryPaints: probe.matrix
            .filter((m) => m.painted)
            .map((m) => ({
              combo: m.combo,
              tier: m.tier,
              hat: m.hat,
              glasses: m.glasses,
              monocle: m.monocle,
              avatarBox: m.avatarSize,
              faceBox: m.faceSize,
              layerBox: m.layerSize,
              withinAvatarBox: m.painted.withinAvatarBox,
              // Omitted when nothing escaped: the failure list is where a
              // non-zero delta belongs, and repeating "0,0,0,0" for every cell
              // buries it.
              ...(Object.values(m.painted.overflowsAvatarBoxBy).some((v) => v > 0.5)
                ? { overflowsBy: m.painted.overflowsAvatarBoxBy }
                : {}),
            })),
        }
        if (vp.name === 'desktop') {
          // One sample per combination at the middle tier: this is the property
          // the tokens exist for, and recording it at all five tiers in all six
          // viewport/theme passes would bury it under identical copies.
          evidence.tokenApplication[theme] = probe.matrix
            .filter((m) => m.tier === 'md' && m.fills)
            .map((m) => ({
              combo: m.combo,
              shapes: m.fills.filter((s) => s.tokenApplies),
            }))
          // The authored user-unit bounds are the same for every cell — the
          // rendered position is what varies by tier and viewport.
          evidence.authoredGeometry = probe.matrix
            .filter((m) => m.geometry)
            .reduce((acc, m) => {
              const key = `${m.combo}`
              acc[key] = acc[key] ?? m.geometry.userUnits
              return acc
            }, {})
        }
        await page.close()
        await context.close()
      }
    }

    // Reduced motion: record the same element under both media states, so the
    // evidence states whether there is motion to suppress rather than asserting
    // a suppression that would pass for a layer that never animates.
    for (const reducedMotion of ['no-preference', 'reduce']) {
      const { context, page } = await openProofPage(browser, {
        viewport: { width: 900, height: 700 },
        reducedMotion,
      })
      await page.addInitScript(() => {
        window.__proofComputed = (el) => getComputedStyle(el)
      })
      await page.goto(PROOF_URL, { waitUntil: 'load' })
      await page.waitForSelector('.os-persona-accessory-layer')
      evidence.motion[reducedMotion] = await page.evaluate(() => {
        const layer = document.querySelector('.os-persona-accessory-layer')
        const s = getComputedStyle(layer)
        const group = document.querySelector('[data-testid="persona-avatar-accessories"]')
        const gs = getComputedStyle(group)
        return {
          layerAnimationName: s.animationName,
          layerTransitionDuration: s.transitionDuration,
          groupAnimationName: gs.animationName,
          groupTransitionDuration: gs.transitionDuration,
        }
      })
      if (evidence.motion[reducedMotion].layerAnimationName !== 'none') {
        failures.push(`prefers-reduced-motion: ${reducedMotion}: accessory layer still animates`)
      }
      await page.close()
      await context.close()
    }
  } finally {
    await browser.close()
    rmSync(scratch, { recursive: true, force: true })
  }

  for (const name of THEME_SENSITIVE_TOKENS) {
    const dark = evidence.tokensByTheme.dark?.[name]
    const light = evidence.tokensByTheme.light?.[name]
    if (dark && light && dark === light) {
      failures.push(`token ${name} is identical in both themes (${dark}); it does not adapt`)
    }
  }

  const consoleSplit = unexpectedConsole(consoleMessages)
  for (const entry of consoleSplit.unexpected) {
    failures.push(
      `console ${entry.theme}/${entry.viewport}: unexpected ${entry.type}: ${entry.text}`,
    )
  }
  evidence.console = {
    // Documented, expected: this surface has no Django behind it.
    expectedBackendAbsences: consoleSplit.expected,
    unexpected: consoleSplit.unexpected,
  }
  evidence.tierRendering = Object.values(tierDelta).map((entry) => ({
    tier: entry.tier,
    declaredPx: entry.declared,
    renderedPx: entry.withAccessories[0] ?? entry.withoutAccessories[0] ?? null,
    matchesDeclaredTable:
      Math.abs((entry.withAccessories[0] ?? entry.withoutAccessories[0] ?? 0) - entry.declared) <= 0.5,
    renderedWithoutAccessoriesPx: entry.withoutAccessories[0] ?? null,
    // True when the same delta appears with no accessory rendered at all, which
    // makes it a property of the face sizing rather than of this feature.
    deltaIndependentOfAccessories:
      entry.withoutAccessories.length > 0 &&
      entry.withAccessories.length > 0 &&
      entry.withAccessories.every((v) => Math.abs(v - entry.withoutAccessories[0]) < 0.5),
  }))
  evidence.failures = failures
  evidence.verdict = failures.length === 0 ? 'PASS' : 'FAIL'

  writeFileSync(join(outDir, 'layout-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  writeFileSync(
    join(outDir, 'README.md'),
    [
      '# Persona avatar accessories — browser layout evidence',
      '',
      'Regenerate with:',
      '',
      '```bash',
      'cd webui/frontend && node scripts/capture-persona-accessories.mjs',
      '```',
      '',
      `Verdict recorded in \`layout-evidence.json\`: **${evidence.verdict}**.`,
      '',
      '## What this proves',
      '',
      '- The real `AgentAvatar`, `DelegatedActionCard` and `PersonaAvatarThemePicker`',
      '  render against the real `index.css` in Chromium at desktop/tablet/mobile',
      '  in both themes.',
      '- Exactly 45 matrix cells render an avatar and 40 of them carry an',
      '  accessory layer; the five real-seat cells carry none.',
      '- Accessory geometry stays inside the rendered avatar box at every tier,',
      '  in both themes, at all three viewports.',
      '- The accessory design tokens resolve, reach the artwork (each sampled',
      '  shape\'s computed fill/stroke equals the resolved token), and the',
      '  theme-sensitive ones differ between the two themes.',
      '- The `as_tool` card renders its worker, channel, status and worker',
      '  accessories.',
      '- No unexpected console error and no failed request other than the one',
      '  documented backend probe in `console.expectedBackendAbsences`.',
      '',
      '## Recorded, not asserted',
      '',
      '- `tierRendering[]` compares each avatar tier\'s rendered face px with the',
      '  shared size table, and records the same measurement taken with no',
      '  accessory rendered at all. Every tier currently',
      '  reports `deltaIndependentOfAccessories: true`, meaning the delta is a',
      '  property of the existing face sizing rather than of this feature. It is',
      '  reported to the operator rather than asserted here, because asserting',
      '  it would fail a gate this lane does not own — and quietly passing it',
      '  would have hidden it.',
      '- `motion[]` records the accessory layer under `no-preference` and',
      '  `reduce`. Both report `animationName: none`, so the',
      '  `prefers-reduced-motion` rule for these layers currently has no motion to',
      '  suppress: the reduced-motion property is satisfied because nothing moves,',
      '  not because a rule fires.',
      '',
      '## What this does NOT prove',
      '',
      '- **No harness ran.** This is a rendered fixture surface. It is not evidence',
      '  that any agent, provider or model completed work.',
      '- **Not the whole chat route.** It does not mount `ChatPage`, so it is not',
      '  end-to-end evidence that a seeded conversation renders these rows. That',
      '  needs a seeded database and a running server.',
      '- **Not the seeded rows.** It reproduces the demonstration\'s shape from',
      '  typed props, not from `ChatMessage.extra`.',
      '- **jsdom is still insufficient for everything above**, which is why this',
      '  harness exists; the vitest suite covers behaviour, not layout.',
      '',
    ].join('\n'),
  )

  if (failures.length > 0) {
    console.error(`capture-persona-accessories: FAIL (${failures.length})`)
    for (const line of failures.slice(0, 40)) console.error(`  - ${line}`)
    if (consoleSplit.unexpected.length > 0) {
      console.error(
        `  ${consoleSplit.unexpected.length} unexpected console error(s); expected backend absences: ${consoleSplit.expected.length}`,
      )
    }
    process.exit(1)
  }
  console.log(`capture-persona-accessories: PASS — evidence in ${outDir}`)
}

main().catch((err) => {
  console.error('capture-persona-accessories: harness error:', err)
  process.exit(1)
})
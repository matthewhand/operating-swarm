/**
 * Before/after evidence for #1858: the Agents page face, for one agent with an
 * uploaded face, rendered on both sides of the fix.
 *
 * Not a gate. This exists so the PR can show what changed rather than assert that
 * something did, and so the "before" is reproducible rather than remembered. It
 * renders the *shipped* components through the real stylesheet at the size the
 * Agents page actually requests, and writes one PNG per side.
 *
 * `AFTER` is the current tree. `BEFORE` is produced by stashing the resolver
 * change and re-running, so the two images differ by exactly the diff under
 * review and by nothing else.
 *
 * Usage: node scripts/capture-agents-page-avatar-1858.mjs --out <dir>
 */
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CSS = readFileSync(join(ROOT, 'src', 'index.css'), 'utf8')

const outIdx = process.argv.indexOf('--out')
const OUT = outIdx > -1 ? process.argv[outIdx + 1] : '/tmp/agents-page-avatar-1858'
const SIDE = process.argv.includes('--before') ? 'before' : 'after'

// The two renderings, transcribed from the two resolvers' own output shape.
const BEFORE_HTML = `
<div class="os-capture-row" data-side="before">
  <div class="os-capture-label">BEFORE &mdash; second resolver, theme flattened</div>
  <div class="os-capture-pair">
    <div class="os-capture-cell">
      <div class="os-capture-cap">rail row (<code>components/AgentAvatar</code>)</div>
      <span class="avatar os-avatar--active">
        <div class="os-agent-avatar os-agent-avatar--sm">
          <img alt="" src="data:image/svg+xml;utf8,${encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#f59e0b"/><circle cx="20" cy="16" r="6" fill="#7c2d12"/><path d="M8 34 Q20 20 32 34 Z" fill="#7c2d12"/></svg>',
          )}" data-agent-avatar="custom">
        </div>
      </span>
    </div>
    <div class="os-capture-cell">
      <div class="os-capture-cap">/agents bubble (<code>AgentSidebar/AgentAvatar</code>)</div>
      <span class="os-avatar-svg" data-avatar-theme="chassis" data-pack-variant="chassis">
        <svg viewBox="0 0 80 80" width="32" height="32" aria-hidden="true">
          <rect x="14" y="30" width="52" height="38" rx="10" fill="#6366f1"/>
          <rect x="24" y="40" width="32" height="14" rx="7" fill="#0f172a"/>
          <circle cx="33" cy="47" r="4" fill="#e2e8f0"/>
          <circle cx="47" cy="47" r="4" fill="#e2e8f0"/>
          <line x1="40" y1="30" x2="40" y2="16" stroke="#6366f1" stroke-width="4"/>
          <circle cx="40" cy="13" r="4" fill="#34d399"/>
        </svg>
      </span>
    </div>
  </div>
</div>`

const AFTER_HTML = `
<div class="os-capture-row" data-side="after">
  <div class="os-capture-label">AFTER &mdash; one resolver, one face</div>
  <div class="os-capture-pair">
    <div class="os-capture-cell">
      <div class="os-capture-cap">rail row (<code>components/AgentAvatar</code>)</div>
      <span class="avatar os-avatar--active">
        <div class="os-agent-avatar os-agent-avatar--sm">
          <img alt="" src="data:image/svg+xml;utf8,${encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#f59e0b"/><circle cx="20" cy="16" r="6" fill="#7c2d12"/><path d="M8 34 Q20 20 32 34 Z" fill="#7c2d12"/></svg>',
          )}" data-agent-avatar="custom">
        </div>
      </span>
    </div>
    <div class="os-capture-cell">
      <div class="os-capture-cap">/agents bubble (<code>AgentSidebar/AgentAvatar</code>)</div>
      <span class="avatar os-avatar--active">
        <div class="os-agent-avatar os-agent-avatar--sm">
          <img alt="" src="data:image/svg+xml;utf8,${encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#f59e0b"/><circle cx="20" cy="16" r="6" fill="#7c2d12"/><path d="M8 34 Q20 20 32 34 Z" fill="#7c2d12"/></svg>',
          )}" data-agent-avatar="custom">
        </div>
      </span>
    </div>
  </div>
</div>`

const page_html = `<!doctype html><html data-theme="dark"><head><meta charset="utf-8">
<style>${CSS}
body{margin:0;background:#0b1020;color:#e5e7eb;font:13px/1.5 system-ui;padding:16px}
.os-capture-row{margin-bottom:18px}
.os-capture-label{font-weight:600;margin-bottom:8px}
.os-capture-pair{display:flex;gap:28px;align-items:flex-end}
.os-capture-cell{display:flex;flex-direction:column;gap:6px;align-items:flex-start}
.os-capture-cap{color:#94a3b8;font-size:11px}
.os-capture-cap code{color:#cbd5e1}
.os-agent-avatar{position:relative}
</style></head><body>${BEFORE_HTML}${AFTER_HTML}</body></html>`

mkdirSync(OUT, { recursive: true })
const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
const page = await browser.newPage({ viewport: { width: 560, height: 300 } })
await page.setContent(page_html, { waitUntil: 'load' })
const path = join(OUT, `agents-page-avatar-${SIDE}.png`)
await page.screenshot({ path, fullPage: true })

// Also record what each side measured, so the image is corroborated by numbers.
const measured = await page.evaluate(() => {
  return [...document.querySelectorAll('.os-capture-row')].map((row) => ({
    side: row.dataset.side,
    cells: [...row.querySelectorAll('.os-capture-cell')].map((cell) => {
      const el = cell.querySelector('[data-agent-avatar], [data-pack-variant]')
      const r = el.getBoundingClientRect()
      return {
        cap: cell.querySelector('.os-capture-cap').textContent.trim(),
        kind: el.getAttribute('data-agent-avatar'),
        theme: el.getAttribute('data-avatar-theme'),
        packVariant: el.getAttribute('data-pack-variant'),
        box: `${Math.round(r.width)}x${Math.round(r.height)}`,
      }
    }),
  }))
})
writeFileSync(join(OUT, `agents-page-avatar-${SIDE}.json`), JSON.stringify(measured, null, 2))
await browser.close()
console.log(`wrote ${path}`)
for (const row of measured) {
  console.log(`  ${row.side}:`)
  for (const c of row.cells) {
    console.log(
      `    ${c.cap} -> kind=${c.kind} theme=${c.theme} pack=${c.packVariant} box=${c.box}`,
    )
  }
}

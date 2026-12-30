#!/usr/bin/env node
// Real-renderer geometry check for the ultra-compact (avatar-only) rail tier.
//
// jsdom has no layout engine, so it cannot answer "does the Add button still fit
// at 70px" or "is the avatar face clipped". This renders the tier's DOM — the
// hoisted expand control, the stacked search row, the one-column pinned grid,
// a section capsule of agent rows, and the footer cluster — against the BUILT
// stylesheet (dist/assets/*.css, the same bytes the browser serves) at each
// candidate width and reports the actual boxes plus what, if anything, leaves
// the pane.
//
// The DOM below is copied from AgentSidebar.tsx and sidebar/RailSections.tsx.
// Keep them in step: if the component's classNames change, update this file or
// the measurement is fiction.
//
// Run: `npm run build` first (this harness reads the BUILT stylesheet), then
//   `node scripts/measure-rail-tier.mjs`
//
// The Chromium binary is resolved rather than hardcoded — see
// `scripts/chromiumBinary.mjs` for why a gate that cannot launch is worse than
// no gate at all.
import { chromium } from 'playwright'
import { readFileSync, readdirSync } from 'node:fs'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

import {
  AVATAR_ONLY_THRESHOLD,
  COLLAPSE_SNAP_THRESHOLD,
  MIN_RAIL_WIDTH,
  ONE_COL_RAIL_WIDTH,
} from '../src/lib/railResize.ts'

// The declared tier, the floor, the collapse frontier, and the first width
// above the tier — the four numbers a measurement has to be read against.
const WIDTHS = [
  AVATAR_ONLY_THRESHOLD,
  MIN_RAIL_WIDTH,
  COLLAPSE_SNAP_THRESHOLD,
  COLLAPSE_SNAP_THRESHOLD - 4,
  ONE_COL_RAIL_WIDTH,
  AVATAR_ONLY_THRESHOLD + 8,
]

const builtCss = readdirSync('dist/assets')
  .filter((f) => f.endsWith('.css'))
  .map((f) => readFileSync(`dist/assets/${f}`, 'utf8'))
  .join('\n')

/** The rail's expand/add buttons are 2.25rem circles (h-9 w-9). */
const circleBtn = (label) =>
  `<button type="button" class="btn btn-ghost btn-sm btn-square min-h-9 min-w-9 h-9 w-9 text-base-content" aria-label="${label}"><svg class="h-4 w-4" viewBox="0 0 24 24"><path d="M4 4h16v16H4z" fill="none"/></svg></button>`

const face = (probe) =>
  `<span class="os-agent-avatar" data-probe="${probe}" style="border-radius:999px;background:var(--color-base-300)"></span>`

const rail = (width) => `
<div class="pane" style="width:${width}px">
  <aside class="os-agent-sidebar os-agent-sidebar--avatar-only" data-width="${width}"
         style="width:${width}px;height:900px;position:relative;display:flex;flex-direction:column">
    <div class="os-rail-top-toggle" data-rail-side="left" data-probe="top-toggle">
      ${circleBtn('Expand sidebar')}
    </div>
    <div class="os-rail-search-row flex items-center gap-1.5 px-3 pb-2 pt-3" data-probe="search-row">
      <button type="button" class="os-rail-search min-w-0 flex-1 cursor-pointer" data-probe="search">
        <span class="os-rail-search__input os-rail-search__placeholder">Search</span>
        <kbd class="os-rail-search__kbd kbd kbd-xs">/</kbd>
      </button>
      <button type="button" class="os-search-add-btn" data-probe="add" aria-label="Add agent">
        <svg class="h-4 w-4" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2"/></svg>
      </button>
    </div>
    <div class="relative min-h-0 flex-1 flex flex-col">
      <nav class="os-rail-scroller min-h-0 flex-1 overflow-y-auto px-2 pb-4" data-probe="scroller">
        <div class="os-agent-list" data-probe="list">
          <div class="os-fav-grid" data-probe="fav-grid">
            ${[0, 1, 2]
              .map(
                () =>
                  `<div class="os-fav-tile"><span class="os-fav-tile__face" data-probe="tile-face" style="width:2.25rem;height:2.25rem;border-radius:999px;background:var(--color-base-300)"></span></div>`,
              )
              .join('')}
          </div>
          <ul class="os-rail-sections space-y-1">
            <li class="os-rail-section os-rail-section--grouped" data-probe="section">
              <ul class="os-agent-list">
                ${[0, 1, 2]
                  .map(
                    () => `
                <li><div class="os-agent-row-wrap" data-role="skeptic">
                  <a href="#x" class="os-agent-row group/row" data-agent-id="x" title="Ana">
                    <span class="os-agent-row__avatar-slot relative inline-flex shrink-0 items-center justify-center" data-probe="row-avatar-slot">
                      ${face('row-face')}
                    </span>
                    <span class="os-agent-row__label-col min-w-0 flex-1">
                      <span class="flex min-w-0 flex-col gap-0.5">
                        <span class="os-rail-name-line text-sm font-semibold leading-5">
                          <span class="os-rail-row-name" title="Ana">Ana</span>
                        </span>
                      </span>
                    </span>
                  </a>
                </div></li>`,
                  )
                  .join('')}
              </ul>
            </li>
          </ul>
        </div>
      </nav>
    </div>
    <div data-testid="sidebar-footer-container" class="os-rail-footer" data-probe="footer">
      <div class="os-rail-hostname-row" data-probe="hostname-row">
        <button type="button" class="os-rail-hostname">host</button>
        <button type="button" class="os-rail-footer-btn btn btn-ghost btn-sm h-8 min-h-8" aria-label="Teams">T</button>
      </div>
      <button type="button" class="os-rail-icon-badge" data-probe="icon-badge" aria-label="Plugins">
        <span class="os-rail-icon-badge__count">3</span>
      </button>
    </div>
  </aside>
</div>`

const PROBE = () => {
  const out = {}
  const railEl = document.querySelector('.os-agent-sidebar')
  const railBox = railEl.getBoundingClientRect()
  out.rail = { w: +railBox.width.toFixed(2) }
  for (const sel of [
    '.os-rail-top-toggle',
    '.os-rail-search-row',
    '.os-rail-search',
    '.os-search-add-btn',
    '.os-rail-scroller',
    '.os-fav-grid',
    '.os-fav-tile',
    '.os-fav-tile__face',
    '.os-rail-section--grouped',
    '.os-agent-row',
    '.os-agent-row__avatar-slot',
    '[data-testid="sidebar-footer-container"]',
    '.os-rail-icon-badge',
  ]) {
    const el = document.querySelector(sel)
    if (!el) {
      out[sel] = { missing: true }
      continue
    }
    const r = el.getBoundingClientRect()
    out[sel] = {
      w: +r.width.toFixed(2),
      h: +r.height.toFixed(2),
      clippedLeft: +(railBox.left - r.left).toFixed(2),
      clippedRight: +(r.right - railBox.right).toFixed(2),
      scrollW: el.scrollWidth,
      clientW: el.clientWidth,
    }
  }
  // Every face must sit inside the pane: this is the "avatar face renders
  // unclipped at 2.25rem" acceptance line.
  out.facesOver = Array.from(document.querySelectorAll('[data-probe$="-face"]'))
    .map((f) => +(f.getBoundingClientRect().right - railBox.right).toFixed(2))
    .filter((over) => over > 0.01).length
  return out
}

const CONTAINERS = [
  '.os-rail-top-toggle',
  '.os-rail-search-row',
  '.os-rail-scroller',
  '.os-fav-grid',
  '.os-fav-tile',
  '.os-rail-section--grouped',
  '.os-agent-row',
  '[data-testid="sidebar-footer-container"]',
]

const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
for (const width of WIDTHS) {
  await page.setContent(
    `<!doctype html><html><head><style>${builtCss}</style>
      <style>.pane{display:inline-block}</style></head><body style="margin:0">${rail(width)}</body></html>`,
  )
  const p = await page.evaluate(PROBE)
  const row = p['.os-agent-row']
  const slot = p['.os-agent-row__avatar-slot']
  const tileFace = p['.os-fav-tile__face']
  const clipped = CONTAINERS.filter(
    (s) => (p[s]?.clippedRight ?? 0) > 0.01 || (p[s]?.clippedLeft ?? 0) > 0.01,
  )
  // The hit target's SMALLER dimension is what has to clear 24px.
  const hit = Math.min(row.w, row.h)
  console.log(
    `w=${String(width).padStart(3)}` +
      ` | row ${String(row.w).padStart(6)}x${String(row.h).padStart(5)}` +
      ` | rowSlot ${String(slot.w).padStart(5)}x${slot.h}` +
      ` | tileFace ${String(tileFace.w).padStart(5)}x${tileFace.h}` +
      ` | search ${String(p['.os-rail-search'].w).padStart(4)} add ${String(p['.os-search-add-btn'].w).padStart(4)}` +
      ` | scroller ${String(p['.os-rail-scroller'].w).padStart(4)} (${p['.os-rail-scroller'].scrollW}/${p['.os-rail-scroller'].clientW})` +
      ` | footer ${String(p['[data-testid="sidebar-footer-container"]'].w).padStart(4)}` +
      ` | hit>=24px ${hit >= 24 ? 'OK ' : 'FAIL'} (${hit.toFixed(2)})` +
      ` | facesOver=${p.facesOver}` +
      ` | clipped=${clipped.join(',') || 'none'}`,
  )
}
await browser.close()

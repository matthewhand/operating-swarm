/**
 * #1761 — real-Chromium falsifier for how the Add picker may be mounted.
 *
 * WHY THIS EXISTS
 * ---------------
 * `AgentEditor` renders through `DaisyUI/Modal`, a native `<dialog class="modal">`
 * opened with `showModal()`. That puts it on the TOP LAYER and makes every other
 * node inert. The obvious reuse of the search-palette treatment —
 * `createPortal(..., document.body)` with `.os-search-overlay`
 * (`position: fixed; inset: 0; z-index: 100`) — therefore produces an overlay
 * that renders and cannot be clicked or focused. The repository already hit this:
 * `SandboxChooser.tsx` stays in flow to avoid it and warns that "jsdom cannot see
 * that at all", so the whole vitest suite can be green while the control is dead
 * in a real browser.
 *
 * jsdom has no top layer, no inertness and no hit testing, so no `.test.tsx` can
 * decide this. The installed Chromium can. This script measures the three
 * mounting shapes and exits non-zero if the shipped one is the inert one.
 *
 * The three cases:
 *   A  body portal, editor dialog OPEN    -> the shape the naive reuse produces
 *   B  second `showModal()` dialog        -> the shape this component ships
 *   C  focus after `close()` vs `remove()`-> why the picker stays mounted
 *
 * Usage:  node scripts/role-wiring-modal-probe.mjs
 * Exits:  0 = the interactive shape is the interactive one; 1 = it is not.
 */
import { chromium } from 'playwright'

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { font: 14px system-ui; margin: 0; }
  /* The repo's real values, copied from src/index.css and daisyUI's modal.css. */
  .os-search-overlay { position: fixed; inset: 0; z-index: 100;
                       background: rgba(0,0,0,.4); display: flex;
                       align-items: center; justify-content: center; }
  .os-search-palette { position: relative; width: min(48rem, calc(100vw - 2rem));
                       height: min(38rem, calc(100vh - 4rem)); background: #fff;
                       border: 1px solid #ddd; }
  dialog.modal { border: 0; padding: 0; background: transparent; }
  .modal-box { background: #fff; border: 1px solid #ccc; padding: 12px;
               max-height: 90vh; overflow-y: auto; }
</style></head><body>
  <dialog id="editor" class="modal">
    <div class="modal-box">
      <p>agent editor</p>
      <button id="add">Add&hellip;</button>
    </div>
  </dialog>
  <div id="portalHost"></div>
  <div id="dialogHost"></div>
</body></html>`

const lines = []
const record = (name, value) => {
  lines.push(`${name} = ${JSON.stringify(value)}`)
  console.log(`${name} = ${JSON.stringify(value)}`)
}

/** Hit-test a node's centre and report what the pointer would actually reach. */
const hitTest = async (page, selector) =>
  page.evaluate((sel) => {
    const node = document.querySelector(sel)
    if (!node) return { found: false }
    const r = node.getBoundingClientRect()
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return {
      found: true,
      width: Math.round(r.width),
      height: Math.round(r.height),
      reached: !!top && (top === node || node.contains(top)),
      topElement: top ? top.id || top.tagName : null,
      topInsideEditor: !!top && document.getElementById('editor').contains(top),
    }
  }, selector)

/** A real trusted pointer click, which is what a synthetic `.click()` is not. */
const trustedClick = async (page, selector) => {
  await page.evaluate((sel) => {
    window.__clicked = false
    document.querySelector(sel).addEventListener('click', () => {
      window.__clicked = true
    })
  }, selector)
  const box = await page.locator(selector).boundingBox()
  if (!box) return null
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  return page.evaluate(() => window.__clicked === true)
}

const buildPortalOverlay = (page) =>
  page.evaluate(() => {
    document.getElementById('portalHost').innerHTML = ''
    const overlay = document.createElement('div')
    overlay.className = 'os-search-overlay'
    overlay.id = 'portalOverlay'
    overlay.innerHTML =
      '<div class="os-search-palette" role="dialog" aria-modal="true">' +
      '<input id="portalInput" aria-label="portal probe" />' +
      '<button id="portalHit">HIT</button></div>'
    document.getElementById('portalHost').appendChild(overlay)
  })

const buildStackedDialog = (page) =>
  page.evaluate(() => {
    document.getElementById('dialogHost').innerHTML = ''
    const dlg = document.createElement('dialog')
    dlg.id = 'picker'
    dlg.className = 'modal'
    dlg.innerHTML = `
      <div class="modal-box" role="dialog" aria-modal="true" aria-label="Wire an agent">
        <input id="pickerInput" aria-label="Search agents" />
        <ul role="listbox" aria-label="Wire an agent">
          <li><div id="pickerOpt" role="option" aria-selected="true">Erin</div></li>
        </ul>
      </div>`
    document.getElementById('dialogHost').appendChild(dlg)
  })

const browser = await chromium.launch()
const page = await browser.newPage()
await page.setContent(PAGE)

/* ---------------------------------------------------------------- case A ----
 * The naive reuse: a body portal, while the editor's own dialog is open.
 * Expected to be inert. If this ever measures INTERACTIVE, case B is no longer
 * necessary and the simpler shape should be preferred.
 */
await buildPortalOverlay(page)
await page.evaluate(() => document.getElementById('editor').showModal())
await page.evaluate(() => document.getElementById('add').focus())

const aHit = await hitTest(page, '#portalHit')
const aFocus = await page.evaluate(() => {
  document.getElementById('portalInput').focus()
  return {
    focusLanded: document.activeElement === document.getElementById('portalInput'),
    activeElement: document.activeElement ? document.activeElement.id || document.activeElement.tagName : null,
  }
})
const aClick = await trustedClick(page, '#portalHit')
record('A_portal_hit_test_reached_button', aHit.reached)
record('A_portal_hit_test_top_element', aHit.topElement)
record('A_portal_hit_test_landed_inside_editor_dialog', aHit.topInsideEditor)
record('A_portal_focus_landed_on_input', aFocus.focusLanded)
record('A_portal_active_element_after_focus', aFocus.activeElement)
record('A_portal_trusted_click_reached_button', aClick)

const caseAInteractive = aHit.reached && aFocus.focusLanded && aClick === true

// Sensitivity control: the very same overlay with the dialog closed must work.
// Without this, an all-false case A could just be a broken probe.
await page.evaluate(() => document.getElementById('editor').close())
const aControl = await hitTest(page, '#portalHit')
const aControlFocus = await page.evaluate(() => {
  document.getElementById('portalInput').focus()
  return document.activeElement === document.getElementById('portalInput')
})
record('A_control_dialog_closed_hit_test_reached_button', aControl.reached)
record('A_control_dialog_closed_focus_landed', aControlFocus)
const probeSensitive = aControl.reached && aControlFocus === true

/* ---------------------------------------------------------------- case B ----
 * The shipped shape: a second native dialog, portalled to <body>, so it enters
 * the top layer above the editor's dialog. Expected to be interactive.
 */
await buildStackedDialog(page)
await page.evaluate(() => {
  document.getElementById('editor').showModal()
  document.getElementById('add').focus()
})
await page.evaluate(() => document.getElementById('picker').showModal())

const bHit = await hitTest(page, '#pickerOpt')
const bFocus = await page.evaluate(() => {
  document.getElementById('pickerInput').focus()
  return {
    focusLanded: document.activeElement === document.getElementById('pickerInput'),
    activeElement: document.activeElement ? document.activeElement.id || document.activeElement.tagName : null,
  }
})
const bClick = await trustedClick(page, '#pickerOpt')
record('B_dialog_hit_test_reached_row', bHit.reached)
record('B_dialog_hit_test_top_element', bHit.topElement)
record('B_dialog_focus_landed_on_input', bFocus.focusLanded)
record('B_dialog_active_element_after_focus', bFocus.activeElement)
record('B_dialog_trusted_click_reached_row', bClick)

const caseBInteractive = bHit.reached && bFocus.focusLanded && bClick === true

/* ---------------------------------------------------------------- case C ----
 * Why the picker stays MOUNTED while closed: focus restoration differs between
 * `Modal`'s `isOpen=false` path (`dialog.close()`) and a React unmount
 * (`dialog.remove()`).
 */
await page.evaluate(() => {
  document.getElementById('editor').showModal()
  document.getElementById('add').focus()
  document.getElementById('picker').showModal()
})
await page.evaluate(() => document.getElementById('picker').close())
const cClose = await page.evaluate(() => ({
  activeElement: document.activeElement ? document.activeElement.id || document.activeElement.tagName : null,
}))
record('C_after_close_active_element', cClose.activeElement)
record('C_after_close_focus_returned_to_trigger', cClose.activeElement === 'add')

await page.evaluate(() => {
  document.getElementById('add').focus()
  const dlg = document.createElement('dialog')
  dlg.id = 'picker2'
  dlg.className = 'modal'
  dlg.innerHTML = '<div class="modal-box">x</div>'
  document.getElementById('dialogHost').appendChild(dlg)
  dlg.showModal()
})
await page.evaluate(() => document.getElementById('picker2').remove())
const cRemove = await page.evaluate(() => ({
  activeElement: document.activeElement ? document.activeElement.id || document.activeElement.tagName : null,
}))
record('C_after_unmount_active_element', cRemove.activeElement)
record('C_after_unmount_focus_returned_to_trigger', cRemove.activeElement === 'add')

const closeRestoresFocus = cClose.activeElement === 'add'
const unmountRestoresFocus = cRemove.activeElement === 'add'

await browser.close()

record('PROBE_SENSITIVE', probeSensitive)
record('CASE_A_BODY_PORTAL_INTERACTIVE', caseAInteractive)
record('CASE_B_STACKED_DIALOG_INTERACTIVE', caseBInteractive)
record('CLOSE_RESTORES_FOCUS', closeRestoresFocus)
record('UNMOUNT_RESTORES_FOCUS', unmountRestoresFocus)

console.log(`\n${lines.slice(-6).join('\n')}`)

// The shipped component uses case B. It must be interactive, and the probe that
// establishes this must itself be able to detect interaction.
if (!probeSensitive) {
  console.log('\nVERDICT = PROBE_NOT_SENSITIVE — cannot decide; treat as unmeasured.')
  process.exit(2)
}
if (!caseBInteractive) {
  console.log('\nVERDICT = SHIPPED_SHAPE_IS_NOT_INTERACTIVE')
  process.exit(1)
}
if (caseAInteractive) {
  console.log(
    '\nVERDICT = BOTH_SHAPES_INTERACTIVE — the simpler body portal also works; ' +
      'prefer it and simplify the component.',
  )
  process.exit(0)
}
if (!closeRestoresFocus || unmountRestoresFocus) {
  console.log(
    '\nVERDICT = FOCUS_MEASUREMENT_UNEXPECTED — ' +
      `close=${closeRestoresFocus} unmount=${unmountRestoresFocus}. ` +
      'Re-check the "stay mounted" argument in RoleWiringSearchPicker.tsx.',
  )
  process.exit(1)
}
console.log('\nVERDICT = OK — a stacked native dialog is interactive here and the body portal is not.')

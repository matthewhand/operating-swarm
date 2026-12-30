import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { commitCapturedChar, makeTypingFocusHandler, pageModalIsOpen } from '../typingFocus'

/**
 * Typing anywhere captures into the composer only from unowned page content.
 *
 * A focused button still needs its Space activation (which happens after
 * keydown, so preventDefault there cancels the click), a link its Enter
 * navigation, a switch/select-like ARIA widget its keyboard contract, and
 * dialog content its owner. Capturing those keys into the composer steals
 * the control's activation and types a character nobody asked for.
 */

function setup() {
  const composer = document.createElement('textarea')
  composer.setAttribute('aria-label', 'Chat message')
  document.body.appendChild(composer)
  const typed: string[] = []
  const handler = makeTypingFocusHandler(
    () => composer,
    (_el, ch) => {
      typed.push(ch)
    },
  )
  return { composer, typed, handler }
}

function keydownOn(target: Element, key: string, handler: (e: KeyboardEvent) => void) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  Object.defineProperty(event, 'target', { value: target })
  handler(event)
  return event
}

describe('typing focus ownership', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    ['a plain button', () => document.createElement('button')],
    ['a link', () => Object.assign(document.createElement('a'), { href: 'https://example.invalid/x' })],
    ['an ARIA switch', () => Object.assign(document.createElement('div'), { role: 'switch' })],
    ['an ARIA tab', () => Object.assign(document.createElement('div'), { role: 'tab' })],
    ['an ARIA combobox', () => Object.assign(document.createElement('div'), { role: 'combobox' })],
    ['content inside an open dialog', () => {
      const dialog = document.createElement('dialog')
      dialog.setAttribute('open', '')
      const span = document.createElement('span')
      dialog.appendChild(span)
      document.body.appendChild(dialog)
      return span
    }],
  ])('does not capture a printable key from %s', (_label, makeTarget) => {
    const { typed, handler } = setup()
    const target = makeTarget()
    if (!target.isConnected) document.body.appendChild(target)

    const event = keydownOn(target, ' ', handler)

    expect(typed).toEqual([])
    expect(event.defaultPrevented).toBe(false)
  })

  it('still captures a printable key from unowned page content', () => {
    const { typed, handler } = setup()
    const target = document.createElement('div')
    document.body.appendChild(target)

    const event = keydownOn(target, 'x', handler)

    expect(typed).toEqual(['x'])
    expect(event.defaultPrevented).toBe(true)
  })

  it('still leaves keys with editable fields, modifiers and IME composition', () => {
    const { typed, handler } = setup()
    const input = document.createElement('input')
    document.body.appendChild(input)
    keydownOn(input, 'y', handler)

    const plain = document.createElement('div')
    document.body.appendChild(plain)
    const ctrl = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true })
    Object.defineProperty(ctrl, 'target', { value: plain })
    handler(ctrl)

    const composing = new KeyboardEvent('keydown', { key: 'n', cancelable: true })
    Object.defineProperty(composing, 'target', { value: plain })
    Object.defineProperty(composing, 'isComposing', { value: true })
    handler(composing)

    expect(typed).toEqual([])
  })

  it('still captures a printable key while a non-modal dialog is open elsewhere', () => {
    const { typed, handler } = setup()
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    const target = document.createElement('div')
    document.body.appendChild(target)

    const event = keydownOn(target, 'x', handler)

    expect(typed).toEqual(['x'])
    expect(event.defaultPrevented).toBe(true)
    expect(pageModalIsOpen()).toBe(false)
  })

  it('does not capture a key while an aria-modal dialog or an alertdialog is open', () => {
    const { typed, handler } = setup()
    const modal = document.createElement('div')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    document.body.appendChild(modal)
    const target = document.createElement('div')
    document.body.appendChild(target)

    const blocked = keydownOn(target, 'x', handler)
    expect(typed).toEqual([])
    expect(blocked.defaultPrevented).toBe(false)
    expect(pageModalIsOpen()).toBe(true)

    modal.remove()
    const alert = document.createElement('div')
    alert.setAttribute('role', 'alertdialog')
    document.body.appendChild(alert)
    keydownOn(target, 'y', handler)
    expect(typed).toEqual([])
    expect(pageModalIsOpen()).toBe(true)
  })

  it('puts the caret after a captured character once the field value commits', () => {
    vi.useFakeTimers()
    const el = document.createElement('textarea')
    document.body.appendChild(el)
    commitCapturedChar(el, 'a', (update) => {
      el.value = update(el.value)
      el.setSelectionRange(0, 0)
    })
    expect(el.value).toBe('a')
    expect(el.selectionStart).toBe(1)
    el.setSelectionRange(0, 0)
    vi.runAllTimers()
    expect(el.selectionStart).toBe(1)
    expect(document.activeElement).toBe(el)
    vi.useRealTimers()
  })

  it('does not hijack typing from body while a modal dialog is open', () => {
    const { typed, handler } = setup()
    const dlg = document.createElement('dialog')
    dlg.setAttribute('open', '')
    document.body.appendChild(dlg)

    const event = keydownOn(document.body, 'a', handler)

    expect(typed).toEqual([])
    expect(event.defaultPrevented).toBe(false)
    dlg.remove()
  })
})

describe('mounted closed overlays', () => {
  afterEach(() => { document.body.innerHTML = '' })
  it.each([
    '<dialog role="dialog" aria-modal="true"></dialog>',
    '<div hidden><div role="alertdialog"></div></div>',
    '<div aria-hidden="true" role="dialog" aria-modal="true"></div>',
    '<div style="display:none"><div role="alertdialog"></div></div>',
  ])('does not suppress ordinary page typing for %s', (html) => {
    document.body.innerHTML = html
    const { typed, handler } = setup()
    keydownOn(document.body, 'x', handler)
    expect(typed).toEqual(['x'])
  })
})

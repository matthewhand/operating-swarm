import { copyTextToClipboard } from './clipboard'

/** Threshold in lines to determine whether a fenced block should collapse by default (REQ-117). */
export const CODE_LINE_THRESHOLD = 10

/**
 * Augment rendered markdown code fences with:
 * 1. Always-available Copy button
 * 2. If > CODE_LINE_THRESHOLD lines: collapsed by default with hover-revealed Expand button,
 *    sticky per-message expand, and re-collapse.
 */
export function setupCodeFenceControls(
  root: HTMLElement,
  expandedIndices: Set<number>,
  onToggle?: (index: number, expanded: boolean) => void,
  unwrappedIndices = new Set<number>(),
) {
  const pres = root.querySelectorAll('pre')
  pres.forEach((pre, index) => {
    pre.classList.add('os-code')
    const code = pre.querySelector('code')
    const fullText = code?.textContent ?? pre.textContent ?? ''
    const lines = fullText.split('\n')
    const effectiveLines =
      lines.length > 1 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
    const isLong = effectiveLines > CODE_LINE_THRESHOLD

    // Check or create the actions chrome
    let actions = pre.querySelector<HTMLDivElement>('.os-code-actions')
    if (!actions) {
      actions = document.createElement('div')
      actions.className = 'os-code-actions'
      pre.insertBefore(actions, pre.firstChild)
    }

    // Always-available Copy button (concealed until hover / focus-within per REQ-174)
    let copyBtn = actions.querySelector<HTMLButtonElement>('[data-testid="code-copy"]')
    if (!copyBtn) {
      copyBtn = document.createElement('button')
      copyBtn.type = 'button'
      copyBtn.className = 'btn btn-ghost btn-xs os-code-copy'
      copyBtn.dataset.testid = 'code-copy'
      copyBtn.setAttribute('aria-label', 'Copy code')
      copyBtn.textContent = 'Copy'
      copyBtn.addEventListener('click', async (event) => {
        event.preventDefault()
        event.stopPropagation()
        const result = await copyTextToClipboard(fullText)
        if (copyBtn) {
          copyBtn.textContent = result === 'copied' ? 'Copied!' : result === 'empty' ? 'Nothing to copy' : 'Copy failed'
          setTimeout(() => {
            if (copyBtn) copyBtn.textContent = 'Copy'
          }, 1500)
        }
      })
      actions.appendChild(copyBtn)
    }

    let wrap = actions.querySelector<HTMLButtonElement>('[data-testid="code-wrap"]')
    if (!wrap) {
      wrap = document.createElement('button')
      wrap.type = 'button'
      wrap.className = 'btn btn-ghost btn-xs os-code-expand'
      wrap.dataset.testid = 'code-wrap'
      wrap.setAttribute('aria-label', 'Wrap code')
      wrap.textContent = 'Wrap'
      actions.insertBefore(wrap, copyBtn)
    }
    const updateWrap = () => {
      const wrapped = !unwrappedIndices.has(index)
      pre.classList.toggle('os-code--nowrap', !wrapped)
      wrap.setAttribute('aria-pressed', String(wrapped))
    }
    updateWrap()
    wrap.onclick = event => {
      event.preventDefault()
      event.stopPropagation()
      if (unwrappedIndices.has(index)) unwrappedIndices.delete(index)
      else unwrappedIndices.add(index)
      updateWrap()
    }

    if (!isLong) {
      pre.classList.remove('os-code--collapsible', 'os-code--collapsed', 'os-code--expanded')
      pre.removeAttribute('data-collapsed')
      pre.removeAttribute('data-expanded')
      const expandBtn = actions.querySelector(
        '[data-testid="code-expand"], [data-testid="code-collapse"]',
      )
      if (expandBtn) expandBtn.remove()
      return
    }

    pre.classList.add('os-code--collapsible')
    const isExpanded = expandedIndices.has(index)

    let expandBtn = actions.querySelector<HTMLButtonElement>(
      '[data-testid="code-expand"], [data-testid="code-collapse"]',
    )
    if (!expandBtn) {
      expandBtn = document.createElement('button')
      expandBtn.type = 'button'
      expandBtn.className = 'btn btn-ghost btn-xs os-code-expand'
      actions.insertBefore(expandBtn, copyBtn)
    }

    if (isExpanded) {
      pre.classList.remove('os-code--collapsed')
      pre.classList.add('os-code--expanded')
      pre.dataset.expanded = 'true'
      delete pre.dataset.collapsed
      expandBtn.dataset.testid = 'code-collapse'
      expandBtn.setAttribute('aria-label', 'Collapse code')
      expandBtn.textContent = 'Collapse'
    } else {
      pre.classList.add('os-code--collapsed')
      pre.classList.remove('os-code--expanded')
      pre.dataset.collapsed = 'true'
      delete pre.dataset.expanded
      expandBtn.dataset.testid = 'code-expand'
      expandBtn.setAttribute('aria-label', 'Expand code')
      expandBtn.textContent = 'Expand'
    }

    expandBtn.onclick = (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (expandedIndices.has(index)) {
        expandedIndices.delete(index)
        onToggle?.(index, false)
        setupCodeFenceControls(root, expandedIndices, onToggle, unwrappedIndices)
      } else {
        expandedIndices.add(index)
        onToggle?.(index, true)
        setupCodeFenceControls(root, expandedIndices, onToggle, unwrappedIndices)
      }
    }
  })
}

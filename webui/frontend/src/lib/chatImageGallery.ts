/**
 * Compact multi-image stack + gallery helpers for chat transcript images.
 * Reuses img.os-msg-image nodes produced by the existing markdown sanitizer.
 */

export type ChatImageItem = { src: string; alt: string }

export type ChatImageGalleryState = {
  items: ChatImageItem[]
  index: number
}

/** Max offset/rotated layers behind the front image (keeps 10+ stacks readable). */
export const MAX_STACK_OFFSET_LAYERS = 3

const OPEN_HANDLER = Symbol.for('os.chatImageStack.onOpen')
const STACK_ITEMS = Symbol.for('os.chatImageStack.items')

/** Collect inline transcript images under a markdown root. */
export function collectOsMsgImages(root: ParentNode): ChatImageItem[] {
  const imgs = Array.from(root.querySelectorAll('img.os-msg-image')) as HTMLImageElement[]
  return imgs
    .map((img) => ({
      src: img.getAttribute('src') || img.src || '',
      alt: img.getAttribute('alt') || img.alt || '',
    }))
    .filter((item) => Boolean(item.src))
}

type StackButton = HTMLButtonElement & {
  [OPEN_HANDLER]?: EventListener
  [STACK_ITEMS]?: ChatImageItem[]
}

function bindStackOpen(
  stack: StackButton,
  items: ChatImageItem[],
  onOpen: (items: ChatImageItem[], index: number) => void,
) {
  const prev = stack[OPEN_HANDLER]
  if (prev) stack.removeEventListener('click', prev)
  const handler = (event: Event) => {
    event.preventDefault()
    event.stopPropagation()
    onOpen(items, 0)
  }
  stack[OPEN_HANDLER] = handler
  stack[STACK_ITEMS] = items
  stack.addEventListener('click', handler)
}

/**
 * When a message has 2+ images, collapse them into one stacked preview with a
 * count badge. Returns the gallery items (same order as DOM). Idempotent for
 * the stack DOM, but always re-binds onOpen so React Strict Mode remounts keep
 * a live setState callback.
 *
 * Only the front image plus up to MAX_STACK_OFFSET_LAYERS behind it get a
 * visible offset/rotation; the badge still shows the full count.
 */
export function mountImageStack(
  root: HTMLElement,
  onOpen: (items: ChatImageItem[], index: number) => void,
): ChatImageItem[] {
  const existing = root.querySelector('[data-testid="chat-image-stack"]') as StackButton | null
  if (existing) {
    const items = existing[STACK_ITEMS] ?? collectOsMsgImages(existing)
    bindStackOpen(existing, items, onOpen)
    return items
  }

  const imgs = Array.from(root.querySelectorAll('img.os-msg-image')) as HTMLImageElement[]
  if (imgs.length < 2) return []

  const items = imgs.map((img) => ({
    src: img.getAttribute('src') || img.src || '',
    alt: img.getAttribute('alt') || img.alt || '',
  }))

  const stack = document.createElement('button') as StackButton
  stack.type = 'button'
  stack.className = 'os-msg-image-stack'
  stack.setAttribute('data-testid', 'chat-image-stack')
  stack.setAttribute('aria-label', `View ${items.length} images`)

  // Visible layers: front (0) plus up to MAX_STACK_OFFSET_LAYERS behind it.
  const visibleCount = Math.min(items.length, MAX_STACK_OFFSET_LAYERS + 1)

  // Layer images back-to-front so index 0 is on top. Cap --stack-i so deep
  // stacks do not rotate/shift absurdly inside the fixed stack box.
  for (let i = visibleCount - 1; i >= 0; i -= 1) {
    const layer = document.createElement('span')
    layer.className = 'os-msg-image-stack__layer'
    layer.setAttribute('data-stack-index', String(i))
    layer.style.setProperty('--stack-i', String(i))
    const clone = imgs[i].cloneNode(true) as HTMLImageElement
    clone.removeAttribute('style')
    clone.classList.add('os-msg-image-stack__img')
    clone.setAttribute('draggable', 'false')
    layer.appendChild(clone)
    stack.appendChild(layer)
  }

  const badge = document.createElement('span')
  badge.className = 'os-msg-image-stack__badge'
  badge.setAttribute('data-testid', 'chat-image-stack-badge')
  badge.setAttribute('aria-hidden', 'true')
  badge.innerHTML =
    '<svg class="os-msg-image-stack__badge-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>' +
    `<span class="os-msg-image-stack__badge-count">${items.length}</span>`
  stack.appendChild(badge)

  bindStackOpen(stack, items, onOpen)

  // Insert stack before the first image's block, then remove originals.
  const first = imgs[0]
  const insertAt = first.closest('p') || first
  insertAt.parentNode?.insertBefore(stack, insertAt)

  for (const img of imgs) {
    const block = img.closest('p')
    if (block && block.querySelectorAll('img.os-msg-image').length === 1 && block.textContent?.trim() === (img.alt || '')) {
      block.remove()
    } else if (block && Array.from(block.childNodes).every((n) => n === img || (n.nodeType === Node.TEXT_NODE && !(n.textContent || '').trim()))) {
      block.remove()
    } else {
      img.remove()
    }
  }

  return items
}

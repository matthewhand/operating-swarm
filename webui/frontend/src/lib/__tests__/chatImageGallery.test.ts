import { describe, it, expect, vi } from 'vitest'
import { collectOsMsgImages, mountImageStack, MAX_STACK_OFFSET_LAYERS } from '../chatImageGallery'

function rootWithImages(alts: string[]) {
  const root = document.createElement('div')
  root.className = 'chat-md'
  for (const [i, alt] of alts.entries()) {
    const p = document.createElement('p')
    const img = document.createElement('img')
    img.className = 'os-msg-image'
    img.src = `https://example.test/${i}.png`
    img.alt = alt
    p.appendChild(img)
    root.appendChild(p)
  }
  document.body.appendChild(root)
  return root
}

describe('chatImageGallery helpers', () => {
  it('collectOsMsgImages reads src/alt', () => {
    const root = rootWithImages(['one'])
    expect(collectOsMsgImages(root)).toEqual([
      { src: 'https://example.test/0.png', alt: 'one' },
    ])
    root.remove()
  })

  it('does not stack a single image', () => {
    const root = rootWithImages(['only'])
    const onOpen = vi.fn()
    expect(mountImageStack(root, onOpen)).toEqual([])
    expect(root.querySelector('[data-testid="chat-image-stack"]')).toBeNull()
    expect(root.querySelectorAll('img.os-msg-image')).toHaveLength(1)
    root.remove()
  })

  it('stacks two-plus images and opens from click', () => {
    const root = rootWithImages(['a', 'b', 'c'])
    const onOpen = vi.fn()
    const items = mountImageStack(root, onOpen)
    expect(items).toHaveLength(3)
    const stack = root.querySelector('[data-testid="chat-image-stack"]') as HTMLButtonElement
    expect(stack).toBeTruthy()
    expect(stack.getAttribute('aria-label')).toBe('View 3 images')
    expect(root.querySelector('[data-testid="chat-image-stack-badge"]')?.textContent).toContain('3')
    stack.click()
    expect(onOpen).toHaveBeenCalledWith(items, 0)
    root.remove()
  })

  it('caps visible offset layers for a 10-image stack', () => {
    const root = rootWithImages(Array.from({ length: 10 }, (_, i) => `img-${i}`))
    const items = mountImageStack(root, vi.fn())
    expect(items).toHaveLength(10)
    const layers = root.querySelectorAll('.os-msg-image-stack__layer')
    expect(layers).toHaveLength(MAX_STACK_OFFSET_LAYERS + 1)
    expect(root.querySelector('[data-testid="chat-image-stack-badge"]')?.textContent).toContain('10')
    const maxI = Math.max(
      ...Array.from(layers).map((el) => Number((el as HTMLElement).style.getPropertyValue('--stack-i'))),
    )
    expect(maxI).toBe(MAX_STACK_OFFSET_LAYERS)
    root.remove()
  })
})

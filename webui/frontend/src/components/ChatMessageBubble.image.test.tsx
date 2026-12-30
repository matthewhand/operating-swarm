import { describe, it, expect } from 'vitest'
import { render, fireEvent, waitFor } from '@testing-library/react'
import { ChatMessageBubble } from './ChatMessageBubble'

function renderBubble(text: string) {
  return render(
    <ChatMessageBubble
      role="assistant"
      agentName="Vision"
      text={text}
      streaming={false}
      editing={false}
      onCancelEdit={() => {}}
      onSaveEdit={() => {}}
    />,
  )
}

const PNG1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const PNG3 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwAIM6z0XQAAAABJRU5ErkJggg=='

describe('REQ-1320: inline transcript images', () => {
  it('renders a markdown image as os-msg-image', () => {
    const { container } = renderBubble('![shot](/v1/chat/attachments/9/content)')
    const img = container.querySelector('img.os-msg-image')
    expect(img).toBeInTheDocument()
    expect(img).toHaveAttribute('src', '/v1/chat/attachments/9/content')
    expect(img).toHaveAttribute('alt', 'shot')
  })

  it('renders a bare raster data URL as an inline image', () => {
    const data = 'data:image/png;base64,iVBORw0KGgo='
    const { container } = renderBubble(`screenshot:\n\n${data}`)
    const img = container.querySelector('img.os-msg-image')
    expect(img).toBeInTheDocument()
    expect(img).toHaveAttribute('src', data)
  })

  it('keeps a single image unstacked and opens the gallery/lightbox', () => {
    const { container, getByTestId, queryByTestId } = renderBubble(
      '![shot](/v1/chat/attachments/9/content)',
    )
    expect(queryByTestId('chat-image-stack')).toBeNull()
    expect(container.querySelectorAll('img.os-msg-image')).toHaveLength(1)

    fireEvent.click(container.querySelector('img.os-msg-image') as HTMLImageElement)
    expect(getByTestId('chat-image-lightbox')).toBeInTheDocument()
    expect(getByTestId('chat-image-lightbox-img')).toHaveAttribute('alt', 'shot')
    expect(queryByTestId('chat-image-lightbox-prev')).toBeNull()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(queryByTestId('chat-image-lightbox')).toBeNull()
  })

  it('closes the lightbox from its close button', () => {
    const { container, getByTestId, queryByTestId } = renderBubble(
      '![shot](/v1/chat/attachments/9/content)',
    )
    fireEvent.click(container.querySelector('img.os-msg-image') as HTMLImageElement)
    fireEvent.click(getByTestId('chat-image-lightbox-close'))
    expect(queryByTestId('chat-image-lightbox')).toBeNull()
  })

  it('does not render javascript: image sources', () => {
    const { container } = renderBubble('![x](javascript:alert(1))')
    expect(container.querySelector('img.os-msg-image')).toBeNull()
    expect(container.innerHTML).not.toContain('javascript:')
  })

  it('stacks two images with a count badge', async () => {
    const { container, getByTestId, queryByTestId } = renderBubble(
      `![red](${PNG1})\n\n![blue](${PNG2})`,
    )
    await waitFor(() => {
      expect(getByTestId('chat-image-stack')).toBeInTheDocument()
    })
    expect(getByTestId('chat-image-stack-badge').textContent).toContain('2')
    expect(queryByTestId('chat-image-lightbox')).toBeNull()
    // Original column of full images collapsed into the stack.
    expect(container.querySelectorAll('img.os-msg-image:not(.os-msg-image-stack__img)')).toHaveLength(0)
  })

  it('stacks many images and opens a navigable gallery', async () => {
    const { getByTestId, queryByTestId } = renderBubble(
      `![a](${PNG1})\n\n![b](${PNG2})\n\n![c](${PNG3})`,
    )
    await waitFor(() => {
      expect(getByTestId('chat-image-stack')).toBeInTheDocument()
    })
    expect(getByTestId('chat-image-stack-badge').textContent).toContain('3')

    fireEvent.click(getByTestId('chat-image-stack'))
    expect(getByTestId('chat-image-lightbox')).toBeInTheDocument()
    expect(getByTestId('chat-image-lightbox-position').textContent?.replace(/\s+/g, ' ').trim()).toBe('1 / 3')
    expect(getByTestId('chat-image-lightbox-alt')).toHaveTextContent('a')

    fireEvent.click(getByTestId('chat-image-lightbox-next'))
    expect(getByTestId('chat-image-lightbox-position').textContent?.replace(/\s+/g, ' ').trim()).toBe('2 / 3')
    expect(getByTestId('chat-image-lightbox-alt')).toHaveTextContent('b')

    fireEvent.keyDown(document, { key: 'ArrowRight' })
    expect(getByTestId('chat-image-lightbox-position').textContent?.replace(/\s+/g, ' ').trim()).toBe('3 / 3')
    expect(getByTestId('chat-image-lightbox-alt')).toHaveTextContent('c')

    fireEvent.keyDown(document, { key: 'ArrowLeft' })
    expect(getByTestId('chat-image-lightbox-alt')).toHaveTextContent('b')

    fireEvent.click(getByTestId('chat-image-lightbox'))
    expect(queryByTestId('chat-image-lightbox')).toBeNull()
  })

  it('closes the multi-image gallery from the close button', async () => {
    const { getByTestId, queryByTestId } = renderBubble(
      `![a](${PNG1})\n\n![b](${PNG2})\n\n![c](${PNG3})`,
    )
    await waitFor(() => {
      expect(getByTestId('chat-image-stack')).toBeInTheDocument()
    })
    fireEvent.click(getByTestId('chat-image-stack'))
    expect(getByTestId('chat-image-lightbox')).toBeInTheDocument()
    fireEvent.click(getByTestId('chat-image-lightbox-close'))
    expect(queryByTestId('chat-image-lightbox')).toBeNull()
  })

  it('moves focus into the gallery on open and restores it on close', async () => {
    const { getByTestId, queryByTestId } = renderBubble(
      `![a](${PNG1})\n\n![b](${PNG2})`,
    )
    await waitFor(() => {
      expect(getByTestId('chat-image-stack')).toBeInTheDocument()
    })
    const stack = getByTestId('chat-image-stack')
    stack.focus()
    expect(document.activeElement).toBe(stack)

    fireEvent.click(stack)
    await waitFor(() => {
      expect(getByTestId('chat-image-lightbox')).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(document.activeElement).toBe(getByTestId('chat-image-lightbox-close'))
    })

    fireEvent.click(getByTestId('chat-image-lightbox-close'))
    await waitFor(() => {
      expect(queryByTestId('chat-image-lightbox')).toBeNull()
    })
    await waitFor(() => {
      expect(document.activeElement).toBe(stack)
    })
  })

  it('advances the gallery on a horizontal swipe', async () => {
    const { getByTestId } = renderBubble(
      `![a](${PNG1})\n\n![b](${PNG2})\n\n![c](${PNG3})`,
    )
    await waitFor(() => {
      expect(getByTestId('chat-image-stack')).toBeInTheDocument()
    })
    fireEvent.click(getByTestId('chat-image-stack'))
    const dialog = getByTestId('chat-image-lightbox')
    expect(getByTestId('chat-image-lightbox-alt')).toHaveTextContent('a')

    fireEvent.touchStart(dialog, { changedTouches: [{ clientX: 200 }] })
    fireEvent.touchEnd(dialog, { changedTouches: [{ clientX: 120 }] })
    expect(getByTestId('chat-image-lightbox-alt')).toHaveTextContent('b')

    fireEvent.touchStart(dialog, { changedTouches: [{ clientX: 100 }] })
    fireEvent.touchEnd(dialog, { changedTouches: [{ clientX: 180 }] })
    expect(getByTestId('chat-image-lightbox-alt')).toHaveTextContent('a')
  })
})

import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { ChatMessageBubble } from '../ChatMessageBubble'
import * as clipboard from '../../lib/clipboard'

describe('REQ-174: Codeblock copy control (top-right, reveal on hover/focus)', () => {
  const codeSnippet = '```javascript\nfunction hello() {\n  console.log("hello world");\n}\n```'

  it('renders top-right copy control on assistant code blocks', () => {
    render(
      <ChatMessageBubble
        role="assistant"
        agentName="Codey"
        text={codeSnippet}
        streaming={false}
        editing={false}
        onCancelEdit={() => {}}
        onSaveEdit={() => {}}
      />,
    )

    const pre = document.querySelector('pre')
    expect(pre).not.toBeNull()
    expect(pre).toHaveClass('os-code')

    const actions = pre?.querySelector('.os-code-actions')
    expect(actions).not.toBeNull()

    const copyBtn = actions?.querySelector<HTMLButtonElement>('[data-testid="code-copy"]')
    expect(copyBtn).not.toBeNull()
    expect(copyBtn).toHaveClass('os-code-copy')
    expect(copyBtn?.getAttribute('aria-label')).toBe('Copy code')
  })

  it('renders top-right copy control on user code blocks', () => {
    render(
      <ChatMessageBubble
        role="user"
        agentName="User"
        text={codeSnippet}
        streaming={false}
        editing={false}
        onCancelEdit={() => {}}
        onSaveEdit={() => {}}
      />,
    )

    const pre = document.querySelector('pre')
    expect(pre).not.toBeNull()
    expect(pre).toHaveClass('os-code')

    const copyBtn = pre?.querySelector<HTMLButtonElement>('[data-testid="code-copy"]')
    expect(copyBtn).not.toBeNull()
    expect(copyBtn).toHaveClass('os-code-copy')
  })

  it('copies full code text and provides Copied! visual feedback', async () => {
    vi.useFakeTimers()
    const copySpy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue('copied')

    render(
      <ChatMessageBubble
        role="assistant"
        agentName="Codey"
        text={codeSnippet}
        streaming={false}
        editing={false}
        onCancelEdit={() => {}}
        onSaveEdit={() => {}}
      />,
    )

    const copyBtn = screen.getByTestId('code-copy')
    expect(copyBtn.textContent).toBe('Copy')

    await act(async () => { fireEvent.click(copyBtn) })
    expect(copySpy).toHaveBeenCalledTimes(1)
    expect(copySpy.mock.calls[0][0]).toContain('function hello()')
    expect(copySpy.mock.calls[0][0]).toContain('\n')

    expect(copyBtn.textContent).toBe('Copied!')

    act(() => {
      vi.advanceTimersByTime(1600)
    })

    expect(copyBtn.textContent).toBe('Copy')
    vi.useRealTimers()
    copySpy.mockRestore()
  })
  it.each([
    ["copied", "Copied!"],
    ["empty", "Nothing to copy"],
    ["failed", "Copy failed"],
  ] as const)("waits for clipboard result %s before announcing %s", async (result, label) => {
    let settle!: (value: clipboard.CopyTextResult) => void
    const copySpy = vi.spyOn(clipboard, "copyTextToClipboard").mockImplementation(
      () => new Promise(resolve => { settle = resolve }),
    )
    try {
      render(
        <ChatMessageBubble
          role="assistant"
          agentName="Codey"
          text={codeSnippet}
          streaming={false}
          editing={false}
          onCancelEdit={() => {}}
          onSaveEdit={() => {}}
        />,
      )
      const copyBtn = screen.getByTestId("code-copy")
      fireEvent.click(copyBtn)
      expect(copySpy).toHaveBeenCalledTimes(1)
      expect(copyBtn.textContent).toBe("Copy")
      expect(copyBtn).not.toHaveTextContent("Copied!")
      await act(async () => { settle(result) })
      expect(copyBtn.textContent).toBe(label)
    } finally {
      copySpy.mockRestore()
    }
  })

})

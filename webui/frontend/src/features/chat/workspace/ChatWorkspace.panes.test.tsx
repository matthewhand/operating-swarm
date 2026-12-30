import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ChatWorkspace } from './ChatWorkspace'

const baseProps = {
  visible: true,
  narrow: false,
  seat: 'Studio',
  provider: 'local',
  folder: '/work/studio',
  conversation: 'conv-2763',
  scope: 'studio',
  workbench: {
    team: null,
    teams: [],
    target: '',
    ready: false,
    turns: [],
    onDraft: vi.fn(),
    onOpenTeam: vi.fn(),
    onSelectTarget: vi.fn(),
  } as never,
}

afterEach(() => {
  window.localStorage.clear()
  vi.restoreAllMocks()
})

describe('ChatWorkspace collapsible 3-pane layout (#2763)', () => {
  it('copies only the active conversation ID and keeps it out of the rendered details', async () => {
    const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      render(<ChatWorkspace {...baseProps}><div>Conversation</div></ChatWorkspace>)
      fireEvent.click(screen.getByRole('button', { name: 'Conversation details' }))
      const details = screen.getByRole('complementary', { name: 'Conversation details' })
      expect(details).not.toHaveTextContent('conv-2763')
      fireEvent.click(within(details).getByRole('button', { name: 'Copy conversation ID' }))
      await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith('conv-2763'))
    } finally {
      if (previous) Object.defineProperty(navigator, 'clipboard', previous)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('renders left, centered main, and right panes in order by default', () => {
    const { container } = render(
      <ChatWorkspace
        {...baseProps}
        leftPane={<div>Left rail</div>}
        rightPane={<div>Right inspector</div>}
      >
        <div>Main thread</div>
      </ChatWorkspace>,
    )

    const shell = container.querySelector('.os-pane-shell')
    expect(shell).toHaveAttribute('data-panes-active', 'true')
    expect(shell).toHaveAttribute('data-left-collapsed', 'false')
    expect(shell).toHaveAttribute('data-right-collapsed', 'false')

    const panes = Array.from(shell!.querySelectorAll('[data-pane]')).map((el) =>
      el.getAttribute('data-pane'),
    )
    expect(panes).toEqual(['left', 'main', 'right'])

    const main = shell!.querySelector('[data-pane="main"]')
    expect(main).toHaveAttribute('data-centered', 'true')
    expect(main).toBeVisible()
    expect(screen.getByText('Left rail')).toBeVisible()
    expect(screen.getByText('Right inspector')).toBeVisible()

    const leftToggle = screen.getByRole('button', { name: 'Collapse left pane' })
    const rightToggle = screen.getByRole('button', { name: 'Collapse right pane' })
    expect(leftToggle).toHaveAttribute('aria-expanded', 'true')
    expect(leftToggle).toHaveAttribute('title', 'Collapse left pane')
    expect(rightToggle).toHaveAttribute('aria-expanded', 'true')
    expect(rightToggle).toHaveAttribute('title', 'Collapse right pane')
  })

  it('toggles left and right panes while keeping the main pane centered and visible', () => {
    const { container } = render(
      <ChatWorkspace
        {...baseProps}
        leftPane={<div>Left rail</div>}
        rightPane={<div>Right inspector</div>}
      >
        <div>Main thread</div>
      </ChatWorkspace>,
    )

    const main = container.querySelector('[data-pane="main"]')!
    const leftPane = container.querySelector('[data-pane="left"]')!
    const rightPane = container.querySelector('[data-pane="right"]')!

    fireEvent.click(screen.getByRole('button', { name: 'Collapse left pane' }))
    expect(leftPane).toHaveAttribute('hidden')
    expect(rightPane).not.toHaveAttribute('hidden')
    expect(main).toBeVisible()
    expect(main).toHaveAttribute('data-centered', 'true')

    const expandLeft = screen.getByRole('button', { name: 'Expand left pane' })
    expect(expandLeft).toHaveAttribute('aria-expanded', 'false')
    expect(expandLeft).toHaveAttribute('title', 'Expand left pane')

    fireEvent.click(screen.getByRole('button', { name: 'Collapse right pane' }))
    expect(rightPane).toHaveAttribute('hidden')
    expect(main).toBeVisible()
    expect(main).toHaveAttribute('data-centered', 'true')

    const expandRight = screen.getByRole('button', { name: 'Expand right pane' })
    expect(expandRight).toHaveAttribute('aria-expanded', 'false')
    expect(expandRight).toHaveAttribute('title', 'Expand right pane')

    fireEvent.click(expandLeft)
    expect(leftPane).not.toHaveAttribute('hidden')
    expect(rightPane).toHaveAttribute('hidden')

    fireEvent.click(expandRight)
    expect(rightPane).not.toHaveAttribute('hidden')
  })

  it('persists collapsed pane state in localStorage across remounts', () => {
    const prefix = 'test.panes.persist'
    const { unmount } = render(
      <ChatWorkspace
        {...baseProps}
        storageKeyPrefix={prefix}
        leftPane={<div>Left rail</div>}
        rightPane={<div>Right inspector</div>}
      >
        <div>Main thread</div>
      </ChatWorkspace>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Collapse left pane' }))
    expect(window.localStorage.getItem(`${prefix}.leftCollapsed`)).toBe('true')
    expect(window.localStorage.getItem(`${prefix}.rightCollapsed`)).toBeNull()

    unmount()

    const { container } = render(
      <ChatWorkspace
        {...baseProps}
        storageKeyPrefix={prefix}
        leftPane={<div>Left rail</div>}
        rightPane={<div>Right inspector</div>}
      >
        <div>Main thread</div>
      </ChatWorkspace>,
    )

    expect(container.querySelector('[data-pane="left"]')).toHaveAttribute('hidden')
    expect(container.querySelector('[data-pane="right"]')).not.toHaveAttribute('hidden')
    expect(screen.getByRole('button', { name: 'Expand left pane' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    expect(screen.getByRole('button', { name: 'Collapse right pane' })).toHaveAttribute(
      'aria-expanded',
      'true',
    )
  })

  it('does not crash when localStorage throws errors', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('Storage denied')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Quota exceeded')
    })

    render(
      <ChatWorkspace
        {...baseProps}
        leftPane={<div>Left rail</div>}
        rightPane={<div>Right inspector</div>}
      >
        <div>Main thread</div>
      </ChatWorkspace>,
    )

    expect(screen.getByText('Main thread')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse left pane' }))
    expect(screen.getByRole('button', { name: 'Expand left pane' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
  })

  it('preserves capability-gated tabs and Clear chat alongside collapsible panes', () => {
    const onClearChat = vi.fn()
    render(
      <ChatWorkspace
        {...baseProps}
        showChat={true}

        showTeam={false}
        onClearChat={onClearChat}
        leftPane={<div>Left rail</div>}
        rightPane={<div>Right inspector</div>}
      >
        <div>Main thread</div>
      </ChatWorkspace>,
    )

    expect(screen.queryByRole('button', { name: 'Chat' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Inbox' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Team' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Collapse left pane' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Collapse right pane' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Conversation details' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Clear local chat' }))
    expect(onClearChat).toHaveBeenCalledTimes(1)
  })

  it('supports narrow mode cleanly', () => {
    const { container } = render(
      <ChatWorkspace
        {...baseProps}
        narrow={true}
        leftPane={<div>Left rail</div>}
        rightPane={<div>Right inspector</div>}
      >
        <div>Main thread</div>
      </ChatWorkspace>,
    )

    const shell = container.querySelector('.os-pane-shell')
    expect(shell).toHaveAttribute('data-narrow', 'true')
    expect(screen.getByText('Main thread')).toBeVisible()
  })
})

describe('conversation details within the workspace', () => {
  it.each([false, true])('shares the inspector and restores focus (narrow=%s)', narrow => {
    const { container } = render(
      <ChatWorkspace {...baseProps} narrow={narrow} showTeam>
        <textarea aria-label="Draft" defaultValue="draft" />
      </ChatWorkspace>,
    )
    const draft = screen.getByLabelText('Draft')
    fireEvent.click(screen.getByRole('button', { name: 'Team' }))
    const filter = screen.getByLabelText('Team workbench')
    const toggle = screen.getByRole('button', { name: 'Conversation details' })
    fireEvent.click(toggle)
    expect(container.querySelector('.os-pane-right')).toBeNull()
    const details = screen.getByRole('region', { name: 'Conversation details' })
    expect(details).not.toHaveTextContent('conv-2763')
    expect(within(details).getByRole('button', { name: 'Copy conversation ID' })).toBeVisible()
    if (narrow) {
      expect(filter).not.toBeVisible()
      expect(draft).not.toBeVisible()
    } else {
      expect(filter).toBeVisible()
      expect(draft).toBeVisible()
      expect(screen.getByLabelText('Team workbench')).toContainElement(details)
    }
    fireEvent.keyDown(details, { key: 'Escape' })
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByLabelText('Team workbench')).toBe(filter)
    expect(filter).toBeVisible()
    expect(draft).toHaveValue('draft')
  })
})

it('shares one context column with a supplied inspector until it collapses', () => {
  const { container } = render(
    <ChatWorkspace {...baseProps} leftPane="Rail" rightPane="Inspector" showTeam>
      <div>Thread</div>
    </ChatWorkspace>,
  )
  const shell = container.querySelector('.os-pane-shell')
  fireEvent.click(screen.getByRole('button', { name: 'Team' }))
  expect(shell).toHaveAttribute('data-stack-inspector', 'true')
  fireEvent.click(screen.getByRole('button', { name: 'Conversation details' }))
  expect(screen.getByLabelText('Team workbench')).toContainElement(screen.getByRole('region', {name: 'Conversation details'}))
  fireEvent.click(screen.getByRole('button', { name: 'Collapse right pane' }))
  expect(shell).toHaveAttribute('data-stack-inspector', 'false')
  expect(screen.getByText('Inspector')).not.toBeVisible()
})

it('can dismiss details beside a supplied inspector without stealing focus on rerender', () => {
  const workspace = (seat: string) => (
    <ChatWorkspace {...baseProps} seat={seat} rightPane="Inspector">
      <textarea aria-label="Composer" />
    </ChatWorkspace>
  )
  const { rerender } = render(workspace('Studio'))
  const toggle = screen.getByRole('button', { name: 'Conversation details' })
  fireEvent.click(toggle)
  const close = screen.getByRole('button', { name: 'Close conversation details' })
  expect(close).toHaveFocus()
  const composer = screen.getByLabelText('Composer')
  composer.focus()
  rerender(workspace('Studio updated'))
  expect(composer).toHaveFocus()
  expect(screen.getByText('Studio updated')).toBeVisible()
  fireEvent.keyDown(close, { key: 'Escape' })
  expect(toggle).toHaveFocus()
  expect(screen.getByText('Inspector')).toBeVisible()
  expect(close).not.toBeInTheDocument()
})

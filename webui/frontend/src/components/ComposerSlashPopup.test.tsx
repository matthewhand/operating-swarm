import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { ComposerSlashPopup } from './ComposerSlashPopup'
import { buildSlashCatalog, filterSlashItems } from '../lib/slashMenu'

describe('ComposerSlashPopup', () => {
  const catalog = buildSlashCatalog()

  it('renders nothing when open is false', () => {
    const { container } = render(
      <ComposerSlashPopup
        open={false}
        query=""
        items={catalog}
        selectedIndex={0}
        onSelectIndex={vi.fn()}
        onSelectItem={vi.fn()}
      />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('renders Actions and Skills sections when query is empty', () => {
    const items = filterSlashItems(catalog, '', [])
    render(
      <ComposerSlashPopup
        open={true}
        query=""
        items={items}
        selectedIndex={0}
        onSelectIndex={vi.fn()}
        onSelectItem={vi.fn()}
      />,
    )

    expect(screen.getByTestId('composer-slash-popup')).toBeInTheDocument()
    expect(screen.getByText('Actions')).toBeInTheDocument()
    expect(screen.getByText('Skills')).toBeInTheDocument()
    expect(screen.getByText('Compact')).toBeInTheDocument()
    expect(screen.getByText('/compact')).toBeInTheDocument()
    expect(screen.getByText('Conventional Commit')).toBeInTheDocument()
  })

  it('renders Recent section when recentIds are provided with empty query', () => {
    const recentIds = ['compact']
    const items = filterSlashItems(catalog, '', recentIds)
    render(
      <ComposerSlashPopup
        open={true}
        query=""
        items={items}
        selectedIndex={0}
        onSelectIndex={vi.fn()}
        onSelectItem={vi.fn()}
        recentIds={recentIds}
      />,
    )

    const recentElements = screen.getAllByText('Recent')
    // Section title + badge
    expect(recentElements.length).toBeGreaterThanOrEqual(1)
  })

  it('displays empty state when items list is empty', () => {
    render(
      <ComposerSlashPopup
        open={true}
        query="nonexistent"
        items={[]}
        selectedIndex={0}
        onSelectIndex={vi.fn()}
        onSelectItem={vi.fn()}
      />,
    )

    expect(screen.getByTestId('slash-empty')).toHaveTextContent(
      'No matching skills or actions',
    )
  })

  it('calls onSelectItem when an item is clicked', () => {
    const onSelectItem = vi.fn()
    const items = filterSlashItems(catalog, '', [])
    render(
      <ComposerSlashPopup
        open={true}
        query=""
        items={items}
        selectedIndex={0}
        onSelectIndex={vi.fn()}
        onSelectItem={onSelectItem}
      />,
    )

    const compactBtn = screen.getByTestId('slash-item-compact')
    fireEvent.click(compactBtn)
    expect(onSelectItem).toHaveBeenCalledTimes(1)
    expect(onSelectItem).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'compact', kind: 'action' }),
    )
  })

  it('visibly disables unsupported actions instead of submitting them', () => {
    const onSelectItem = vi.fn()
    render(
      <ComposerSlashPopup
        open={true}
        query=""
        items={filterSlashItems(catalog, '', [])}
        selectedIndex={0}
        onSelectIndex={vi.fn()}
        onSelectItem={onSelectItem}
      />,
    )

    for (const action of ['clear', 'approval', 'history']) {
      const button = screen.getByTestId(`slash-item-${action}`)
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute('aria-disabled', 'true')
      expect(button.getAttribute('title')).toMatch(/not implemented/i)
      expect(within(button).getByText('Unavailable')).toBeInTheDocument()
      fireEvent.click(button)
    }
    expect(onSelectItem).not.toHaveBeenCalled()
  })

  it('does not highlight a disabled slash entry on pointer hover', () => {
    const onSelectIndex = vi.fn()
    render(
      <ComposerSlashPopup
        open={true}
        query=""
        items={filterSlashItems(catalog, '', [])}
        selectedIndex={2}
        onSelectIndex={onSelectIndex}
        onSelectItem={vi.fn()}
      />,
    )
    fireEvent.mouseEnter(screen.getByTestId('slash-item-approval'))
    expect(onSelectIndex).not.toHaveBeenCalled()
    fireEvent.mouseEnter(screen.getByTestId('slash-item-compact'))
    expect(onSelectIndex).toHaveBeenCalledWith(2)
  })

  it('calls onSelectIndex on mouse enter and reflects selectedIndex', () => {
    const onSelectIndex = vi.fn()
    const items = filterSlashItems(catalog, '', [])
    render(
      <ComposerSlashPopup
        open={true}
        query=""
        items={items}
        selectedIndex={1}
        onSelectIndex={onSelectIndex}
        onSelectItem={vi.fn()}
      />,
    )

    const options = screen.getAllByRole('option')
    expect(options[1]).toHaveAttribute('aria-selected', 'true')

    // Unimplemented OS actions stay visible for discoverability but must not
    // capture hover selection, so the first option (approval) is a no-op and
    // the first usable entry is the enabled one further down the list.
    fireEvent.mouseEnter(options[0])
    expect(onSelectIndex).not.toHaveBeenCalled()
    fireEvent.mouseEnter(options[2])
    expect(onSelectIndex).toHaveBeenCalledWith(2)
  })
})

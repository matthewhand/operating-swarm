import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RoleWiringSearchPicker from '../RoleWiringSearchPicker'

describe('role-wiring search input', () => {
  beforeEach(() => {
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) {
      this.setAttribute('open', '')
    })
    vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function (this: HTMLDialogElement) {
      this.removeAttribute('open')
    })
  })

  afterEach(() => vi.restoreAllMocks())

  const options = Array.from({ length: 40 }, (_, index) => ({
    id: `worker-${index}`,
    label: `Worker ${index}`,
  }))

  it.each([
    { key: 'Enter', isComposing: true },
    { key: 'Enter', keyCode: 229 },
    { key: 'ArrowDown', isComposing: true },
  ])('keeps composition key $key in the text input', (event) => {
    const onPick = vi.fn()
    const onClose = vi.fn()
    render(<RoleWiringSearchPicker isOpen options={options} onPick={onPick} onClose={onClose} />)
    const input = screen.getByRole('combobox')
    const originalActive = input.getAttribute('aria-activedescendant')

    fireEvent.keyDown(input, event)

    expect(onPick).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(input).toHaveAttribute('aria-activedescendant', originalActive)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onPick).toHaveBeenCalledOnce()
    expect(onPick).toHaveBeenCalledWith('worker-0')
  })

  it('reveals the active option after keyboard navigation without moving input focus', () => {
    const scrolled: string[] = []
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement) {
      scrolled.push(this.id)
    })
    render(<RoleWiringSearchPicker isOpen options={options} onPick={vi.fn()} onClose={vi.fn()} />)
    const input = screen.getByRole('combobox')
    input.focus()
    scroll.mockClear()

    fireEvent.keyDown(input, { key: 'End' })

    expect(scrolled.at(-1)).toBe(input.getAttribute('aria-activedescendant'))
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
    expect(input).toHaveFocus()
    fireEvent.keyDown(input, { key: 'Home' })
    expect(scrolled.at(-1)).toBe(input.getAttribute('aria-activedescendant'))
  })

  it('does not scroll options after the picker closes or unmounts', () => {
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => undefined)
    const props = { options, onPick: vi.fn(), onClose: vi.fn() }
    const view = render(<RoleWiringSearchPicker isOpen {...props} />)
    view.rerender(<RoleWiringSearchPicker isOpen={false} {...props} />)
    scroll.mockClear()
    view.rerender(<RoleWiringSearchPicker isOpen={false} {...props} options={options.slice(0, 2)} />)
    view.unmount()
    expect(scroll).not.toHaveBeenCalled()
  })
})

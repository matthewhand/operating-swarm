/**
 * Edit Agent colour picker: avatar click opens it, Escape closes it,
 * pack and custom colours persist, and the pack follows the UI theme.
 */
import { useState } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import AgentAvatarBodyPicker, {
  pickerMaxHeightForClip,
  rectFullyInside,
} from '../AgentAvatarBodyPicker'
import { defaultBodyShape, isAvatarBodyShape, type AvatarBodyShape } from '../../lib/animatedAvatar/shapes'
import {
  peekAgentProfile,
  rememberProfile,
  resetAgentProfileCache,
} from '../../lib/agentProfile'
import {
  peekAvatarBodyShape,
  resetAvatarBodyLooks,
  saveAvatarBodyShape,
} from '../../lib/animatedAvatar/bodyLook'
import { themeColourPack } from '../../lib/animatedAvatar/themePack'

function persistLook(agentId: string, patch: { avatar_color?: string; avatar_body_shape?: string }) {
  const prev = peekAgentProfile(agentId) ?? {}
  rememberProfile(agentId, { ...prev, ...patch })
}

function Harness({ agentId = 'codey' }: { agentId?: string }) {
  const [color, setColor] = useState(() => peekAgentProfile(agentId)?.avatar_color ?? '')
  const [shape, setShape] = useState<AvatarBodyShape | null>(() => {
    const fromProfile = peekAgentProfile(agentId)?.avatar_body_shape
    if (isAvatarBodyShape(fromProfile)) return fromProfile
    return peekAvatarBodyShape(agentId)
  })
  return (
    <AgentAvatarBodyPicker
      agentId={agentId}
      color={color}
      onColorChange={(next) => {
        setColor(next)
        persistLook(agentId, { avatar_color: next })
      }}
      shape={shape}
      onShapeChange={(next) => {
        setShape(next)
        persistLook(agentId, { avatar_body_shape: next ?? '' })
      }}
      onResetLook={() => {
        setColor('')
        setShape(null)
        persistLook(agentId, { avatar_color: '', avatar_body_shape: '' })
      }}
    />
  )
}

function openPicker() {
  fireEvent.click(screen.getByTestId('agent-editor-avatar-trigger'))
  return screen.getByRole('dialog', { name: /avatar colour/i })
}

afterEach(() => {
  resetAgentProfileCache()
  resetAvatarBodyLooks()
  document.documentElement.removeAttribute('data-theme')
})

describe('AgentAvatarBodyPicker', () => {
  it('keeps the closed trigger still and lets the open preview animate', () => {
    render(<Harness />)
    const trigger = screen.getByTestId('agent-editor-avatar-trigger')
    const closedHost = trigger.querySelector('[data-animated-avatar-host]')
    const closedSvg = trigger.querySelector('svg')
    expect(closedSvg).toHaveAttribute('data-avatar-static', 'true')
    expect(closedHost).not.toHaveAttribute('data-avatar-loop')

    fireEvent.click(trigger)
    const liveHost = trigger.querySelector('[data-animated-avatar-host]')
    const liveSvg = trigger.querySelector('svg')
    expect(liveSvg).not.toHaveAttribute('data-avatar-static')
    expect(liveHost).toHaveAttribute('data-avatar-loop', 'true')
    expect(liveSvg).toHaveAttribute('data-avatar-motion-state', 'streaming')
  })

  it('opens from the avatar click, is keyboard-focusable, and closes on Escape', () => {
    render(<Harness />)
    const trigger = screen.getByTestId('agent-editor-avatar-trigger')
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
    expect(trigger.tagName).toBe('BUTTON')
    expect(screen.queryByRole('dialog', { name: /avatar colour/i })).toBeNull()

    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: /avatar colour/i })
    expect(dialog).toBeInTheDocument()
    expect(document.activeElement === dialog || dialog.contains(document.activeElement)).toBe(true)

    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: /avatar colour/i })).toBeNull()
  })

  it('persists a pack swatch across remount', () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    const { unmount } = render(<Harness />)
    const dialog = openPicker()
    const pack = themeColourPack('dark')
    const swatch = pack[2]
    fireEvent.click(within(dialog).getByRole('button', { name: swatch.name }))
    expect(peekAgentProfile('codey')?.avatar_color).toBe(swatch.hex)
    unmount()

    render(<Harness />)
    const again = openPicker()
    const selected = within(again).getByRole('button', { name: swatch.name })
    expect(selected).toHaveAttribute('aria-pressed', 'true')
    expect(peekAgentProfile('codey')?.avatar_color).toBe(swatch.hex)
  })

  it('persists a custom hex across remount', () => {
    const { unmount } = render(<Harness />)
    const dialog = openPicker()
    const hex = within(dialog).getByLabelText('Avatar color')
    fireEvent.change(hex, { target: { value: '#f59e0b' } })
    expect(peekAgentProfile('codey')?.avatar_color).toBe('#f59e0b')
    unmount()

    render(<Harness />)
    const again = openPicker()
    expect(within(again).getByLabelText('Avatar color')).toHaveValue('#f59e0b')
  })

  it('resets to the auto colour and the hashed default shape', () => {
    render(<Harness />)
    const dialog = openPicker()
    fireEvent.change(within(dialog).getByLabelText('Avatar color'), {
      target: { value: '#22c55e' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: /capsule/i }))
    fireEvent.click(within(dialog).getByRole('button', { name: /reset to default/i }))
    expect(peekAgentProfile('codey')?.avatar_color).toBe('')
    expect(peekAgentProfile('codey')?.avatar_body_shape).toBe('')
    expect(within(dialog).getByLabelText('Avatar color')).toHaveValue('')
    expect(peekAvatarBodyShape('codey')).toBeNull()
    const auto = defaultBodyShape('codey')
    expect(within(dialog).getByRole('button', { name: new RegExp(auto, 'i') })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  })

  it('refreshes the local shape when the agent or shape prop changes', () => {
    const { rerender } = render(
      <AgentAvatarBodyPicker
        agentId="codey"
        color="#22c55e"
        onColorChange={() => undefined}
        shape="cube"
      />,
    )
    fireEvent.click(screen.getByTestId('agent-editor-avatar-trigger'))
    expect(screen.getByRole('button', { name: /cube/i })).toHaveAttribute('aria-pressed', 'true')

    rerender(
      <AgentAvatarBodyPicker
        agentId="stewie"
        color=""
        onColorChange={() => undefined}
        shape={null}
      />,
    )
    fireEvent.click(screen.getByTestId('agent-editor-avatar-trigger'))
    const auto = defaultBodyShape('stewie')
    expect(screen.getByRole('button', { name: new RegExp(auto, 'i') })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: /cube/i })).toHaveAttribute('aria-pressed', 'false')
  })

  it('rebuilds the pack when the document theme changes', async () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    render(<Harness />)
    const dialog = openPicker()
    const darkHexes = themeColourPack('dark').map((swatch) => swatch.hex)
    const firstDark = within(dialog).getByRole('button', { name: themeColourPack('dark')[0].name })
    expect(firstDark).toHaveAttribute('data-swatch-hex', darkHexes[0])

    document.documentElement.setAttribute('data-theme', 'light')
    const lightHexes = themeColourPack('light').map((swatch) => swatch.hex)
    await waitFor(() => {
      const firstLight = within(dialog).getByRole('button', { name: themeColourPack('light')[0].name })
      expect(firstLight).toHaveAttribute('data-swatch-hex', lightHexes[0])
    })
    expect(lightHexes[0]).not.toBe(darkHexes[0])
  })

  it('selects a body shape next to colour with a live preview', () => {
    render(<Harness />)
    const dialog = openPicker()
    fireEvent.click(within(dialog).getByRole('button', { name: /capsule/i }))
    expect(peekAgentProfile('codey')?.avatar_body_shape).toBe('capsule')
    expect(within(dialog).getByRole('button', { name: /capsule/i })).toHaveAttribute('aria-pressed', 'true')
    expect(dialog.querySelector('[data-animated-avatar="capsule"]')).toBeTruthy()
  })

  it('keeps Shapes in the scrollport and pins Reset in a footer the clip cannot cover', () => {
    render(<Harness />)
    const dialog = openPicker()
    const scroll = within(dialog).getByTestId('agent-avatar-body-scroll')
    const footer = within(dialog).getByTestId('agent-avatar-body-footer')
    expect(scroll).toHaveAttribute('data-picker-scrollport', 'true')
    expect(scroll).not.toContainElement(within(dialog).getByTestId('agent-avatar-body-reset'))
    expect(footer).toContainElement(within(dialog).getByTestId('agent-avatar-body-reset'))
    expect(within(scroll).getByTestId('agent-avatar-body-shapes')).toBeInTheDocument()
    expect(pickerMaxHeightForClip(142, 464)).toBe(314)
    expect(
      rectFullyInside(
        { top: 430, right: 170, bottom: 454, left: 48 },
        { top: 142, right: 280, bottom: 464, left: 38 },
      ),
    ).toBe(true)
    expect(
      rectFullyInside(
        { top: 454, right: 138, bottom: 478, left: 48 },
        { top: 142, right: 280, bottom: 464, left: 38 },
      ),
    ).toBe(false)
  })

  it('wraps Tab inside the dialog', () => {
    render(<Harness />)
    const dialog = openPicker()
    const close = within(dialog).getByRole('button', { name: /close colour and shape/i })
    const reset = within(dialog).getByRole('button', { name: /reset to default/i })
    reset.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(close)
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(reset)
  })

  it('closes from Close, a second trigger click, and a pointer outside the picker', () => {
    render(
      <>
        <button type="button">Outside the picker</button>
        <Harness />
      </>,
    )
    const trigger = screen.getByTestId('agent-editor-avatar-trigger')
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: /close colour and shape/i }))
    expect(screen.queryByRole('dialog', { name: /avatar colour/i })).toBeNull()
    expect(document.activeElement).toBe(trigger)

    fireEvent.click(trigger)
    fireEvent.click(trigger)
    expect(screen.queryByRole('dialog', { name: /avatar colour/i })).toBeNull()

    fireEvent.click(trigger)
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside the picker' }))
    expect(screen.queryByRole('dialog', { name: /avatar colour/i })).toBeNull()
  })

  it('drops the previous seat shape when the editor switches agents', () => {
    saveAvatarBodyShape('codey', 'star')
    saveAvatarBodyShape('stewie', 'capsule')
    const { rerender } = render(
      <AgentAvatarBodyPicker agentId="codey" color="" onColorChange={() => {}} />,
    )
    fireEvent.click(screen.getByTestId('agent-editor-avatar-trigger'))
    expect(screen.getByRole('button', { name: 'Star' })).toHaveAttribute('aria-pressed', 'true')

    rerender(<AgentAvatarBodyPicker agentId="stewie" color="" onColorChange={() => {}} />)
    expect(screen.queryByRole('dialog', { name: /avatar colour/i })).toBeNull()
    fireEvent.click(screen.getByTestId('agent-editor-avatar-trigger'))
    expect(screen.getByRole('button', { name: 'Capsule' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Star' })).toHaveAttribute('aria-pressed', 'false')
  })
})

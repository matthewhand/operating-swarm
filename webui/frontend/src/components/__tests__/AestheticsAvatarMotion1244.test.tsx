/**
 * Settings → Aesthetics → Animate avatars. The toggle defaults on. Turning it
 * off persists `system` and clears the root attribute the CSS gate reads;
 * turning it back on persists `always` and mirrors that attribute.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ToastProvider } from '../DaisyUI'
import { AestheticsPane } from '../settings/panes/AestheticsPane'
import {
  AVATAR_MOTION_ATTRIBUTE,
  AVATAR_MOTION_STORAGE_KEY,
} from '../../lib/motionPreference'

function renderPane() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AestheticsPane />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ object: 'user_preferences', empty: false }),
    } as Response),
  )
}

describe('Aesthetics avatar-motion toggle', () => {
  afterEach(() => {
    localStorage.removeItem(AVATAR_MOTION_STORAGE_KEY)
    document.documentElement.removeAttribute(AVATAR_MOTION_ATTRIBUTE)
    vi.unstubAllGlobals()
  })

  it('defaults on, and turning it off persists system and clears the attribute', () => {
    stubFetch()
    renderPane()
    const toggle = screen.getByTestId('avatar-motion-toggle') as HTMLInputElement
    expect(toggle.checked).toBe(true)
    expect(document.documentElement).toHaveAttribute(AVATAR_MOTION_ATTRIBUTE, 'always')

    fireEvent.click(toggle)

    expect(localStorage.getItem(AVATAR_MOTION_STORAGE_KEY)).toBe('system')
    expect(document.documentElement).not.toHaveAttribute(AVATAR_MOTION_ATTRIBUTE)
    expect((screen.getByTestId('avatar-motion-toggle') as HTMLInputElement).checked).toBe(false)
  })

  it('an explicit system choice starts off and can be turned back on', () => {
    localStorage.setItem(AVATAR_MOTION_STORAGE_KEY, 'system')
    stubFetch()
    renderPane()
    const toggle = screen.getByTestId('avatar-motion-toggle') as HTMLInputElement
    expect(toggle.checked).toBe(false)

    fireEvent.click(toggle)

    expect(localStorage.getItem(AVATAR_MOTION_STORAGE_KEY)).toBe('always')
    expect(document.documentElement).toHaveAttribute(AVATAR_MOTION_ATTRIBUTE, 'always')
    expect((screen.getByTestId('avatar-motion-toggle') as HTMLInputElement).checked).toBe(true)
  })
})

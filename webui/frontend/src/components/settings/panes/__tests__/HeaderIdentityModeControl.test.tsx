import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import { ToastProvider } from '../../../DaisyUI'
import SettingsSheet from '../../../SettingsSheet'
import {
  HEADER_IDENTITY_STORAGE_KEY,
  loadHeaderIdentityMode,
} from '../../../../lib/headerIdentityPrefs'

describe('Settings → Aesthetics header identity override', () => {
  it('exposes a per-tier control in Responsive & Viewport', () => {
    localStorage.removeItem(HEADER_IDENTITY_STORAGE_KEY)
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <SettingsSheet isOpen initialSection="aesthetics" onClose={() => {}} />
        </ToastProvider>
      </QueryClientProvider>,
    )
    expect(screen.getByTestId('header-identity-mode-control')).toBeInTheDocument()
    expect(screen.getByTestId('header-identity-mode-mobile')).toHaveValue('auto')
    expect(screen.getByTestId('header-identity-mode-tablet')).toHaveValue('full')
    expect(screen.getByTestId('header-identity-mode-desktop')).toHaveValue('full')
  })

  it('persists a mobile override so the collapse is not a hardcoded breakpoint', () => {
    localStorage.removeItem(HEADER_IDENTITY_STORAGE_KEY)
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <SettingsSheet isOpen initialSection="aesthetics" onClose={() => {}} />
        </ToastProvider>
      </QueryClientProvider>,
    )
    fireEvent.change(screen.getByTestId('header-identity-mode-mobile'), {
      target: { value: 'avatar' },
    })
    expect(loadHeaderIdentityMode().mobile).toBe('avatar')
  })
})

import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import { ToastProvider } from '../../../DaisyUI'
import SettingsSheet from '../../../SettingsSheet'
import {
  NAVBAR_TOOLS_LAYOUT_STORAGE_KEY,
} from '../../../../lib/navbarToolsLayoutPrefs'

function renderAesthetics() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <SettingsSheet isOpen initialSection="aesthetics" onClose={() => {}} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('Permanent direct header controls', () => {
  it.each(['mobile','tablet','desktop'])('ignores the retired %s layout without deleting saved data', tier => {
    const old = JSON.stringify({[tier]: 'collapsed'})
    localStorage.setItem(NAVBAR_TOOLS_LAYOUT_STORAGE_KEY, old)
    renderAesthetics()
    expect(screen.queryByTestId('navbar-tools-layout-control')).toBeNull()
    expect(screen.queryByTestId('navbar-tools-layout-' + tier)).toBeNull()
    expect(localStorage.getItem(NAVBAR_TOOLS_LAYOUT_STORAGE_KEY)).toBe(old)
    localStorage.removeItem(NAVBAR_TOOLS_LAYOUT_STORAGE_KEY)
  })
})

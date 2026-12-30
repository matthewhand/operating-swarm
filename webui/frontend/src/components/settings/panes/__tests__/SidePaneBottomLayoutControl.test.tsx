import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import { ToastProvider } from '../../../DaisyUI'
import SettingsSheet from '../../../SettingsSheet'
import {
  SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY,
  loadSidePaneBottomLayout,
} from '../../../../lib/sidePaneBottomLayoutPrefs'

function renderAesthetics() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <SettingsSheet isOpen initialSection="aesthetics" onClose={() => {}} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('Settings → Aesthetics side pane bottom items override', () => {
  it('exposes a per-tier control in Responsive & Viewport', () => {
    localStorage.removeItem(SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY)
    renderAesthetics()
    expect(screen.getByTestId('side-pane-bottom-layout-control')).toBeInTheDocument()
    expect(screen.getByTestId('side-pane-bottom-layout-mobile')).toHaveValue('collapsed')
    expect(screen.getByTestId('side-pane-bottom-layout-tablet')).toHaveValue('collapsed')
    expect(screen.getByTestId('side-pane-bottom-layout-desktop')).toHaveValue('collapsed')
  })

  it('persists a tablet override so the collapse is not a hardcoded breakpoint', () => {
    localStorage.removeItem(SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY)
    renderAesthetics()
    fireEvent.change(screen.getByTestId('side-pane-bottom-layout-tablet'), {
      target: { value: 'expanded' },
    })
    expect(loadSidePaneBottomLayout().mobile).toBe('collapsed')
    expect(loadSidePaneBottomLayout().tablet).toBe('expanded')
    expect(loadSidePaneBottomLayout().desktop).toBe('collapsed')
    expect(JSON.parse(localStorage.getItem(SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY) ?? '{}')).toEqual({
      mobile: 'collapsed',
      tablet: 'expanded',
      desktop: 'collapsed',
    })
  })
})

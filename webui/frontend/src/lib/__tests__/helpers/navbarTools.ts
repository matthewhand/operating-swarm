import { fireEvent, screen } from '@testing-library/react'

/**
 * Open the navbar button row when this tier ships a hamburger.
 *
 * Phone starts collapsed, so tests that inspect the tools toolbar have to
 * open it. Tablet and desktop start expanded: there is no toggle, and the
 * row is already painted.
 */
export function revealNavbarTools(): HTMLElement | null {
  const toggle = screen.queryByTestId('os-navbar-tools-toggle')
  if (!toggle) return null
  if (toggle.getAttribute('aria-expanded') !== 'true') {
    fireEvent.click(toggle)
  }
  return toggle
}

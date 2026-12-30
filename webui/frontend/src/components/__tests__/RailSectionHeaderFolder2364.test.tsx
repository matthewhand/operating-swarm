/**
 * #2364 — the Section header's Folder indicator.
 *
 * The assertion is structural (`data-has-folder` plus the icon element), not a
 * substring of the source: a class name on a div with no styles, or a comment
 * naming the feature, would both pass a text assertion and neither renders a
 * folder.
 *
 * Unset must render *nothing* — not an empty or dashed placeholder — so a rail
 * whose sections carry no folders is indistinguishable from a build that
 * predates the feature.
 */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import RailSectionHeader from '../RailSectionHeader'

const handlers = {
  onToggle: () => {},
  onEditChange: () => {},
  onEditCommit: () => {},
  onEditCancel: () => {},
}

function renderHeader(folder?: string) {
  return render(
    <RailSectionHeader
      sectionId="sec-1"
      name="Build"
      count={2}
      collapsed={false}
      custom
      folder={folder}
      editing={false}
      editValue=""
      {...handlers}
    />,
  )
}

describe('RailSectionHeader folder indicator (#2364)', () => {
  afterEach(cleanup)

  it('renders no icon and claims no folder when unset', () => {
    renderHeader(undefined)
    const header = screen.getByTestId('rail-section-header')
    expect(header.getAttribute('data-has-folder')).toBe('false')
    expect(screen.queryByTestId('rail-section-folder')).toBeNull()
  })

  it('treats a whitespace-only folder as unset rather than as an icon', () => {
    renderHeader('   ')
    expect(screen.getByTestId('rail-section-header').getAttribute('data-has-folder')).toBe('false')
    expect(screen.queryByTestId('rail-section-folder')).toBeNull()
  })

  it('renders the icon only when a folder is assigned, and names it', () => {
    renderHeader('/srv/work/build')
    const header = screen.getByTestId('rail-section-header')
    expect(header.getAttribute('data-has-folder')).toBe('true')
    const icon = screen.getByTestId('rail-section-folder')
    expect(screen.getAllByTestId('rail-section-folder')).toHaveLength(1)
    expect(icon.getAttribute('data-folder')).toBe('/srv/work/build')
    expect(icon.getAttribute('title')).toBe('Working folder: /srv/work/build')
    expect(icon.getAttribute('aria-label')).toBe('Working folder /srv/work/build')
    expect(icon.classList.contains('text-base-content/50')).toBe(true)
    expect(icon.className).not.toContain('muted-foreground')
  })

  it('trims a padded path so the tooltip and the name agree', () => {
    renderHeader('  /srv/work/build  ')
    const icon = screen.getByTestId('rail-section-folder')
    expect(icon.getAttribute('data-folder')).toBe('/srv/work/build')
    expect(icon.getAttribute('title')).toBe('Working folder: /srv/work/build')
    expect(icon.getAttribute('aria-label')).toBe('Working folder /srv/work/build')
  })

  it('drops the icon again when the folder is cleared', () => {
    const { rerender } = renderHeader('/srv/work/build')
    expect(screen.getByTestId('rail-section-folder')).toBeTruthy()
    rerender(
      <RailSectionHeader
        sectionId="sec-1"
        name="Build"
        count={2}
        collapsed={false}
        custom
        folder=""
        editing={false}
        editValue=""
        {...handlers}
      />,
    )
    expect(screen.getByTestId('rail-section-header').getAttribute('data-has-folder')).toBe('false')
    expect(screen.queryByTestId('rail-section-folder')).toBeNull()
  })
})

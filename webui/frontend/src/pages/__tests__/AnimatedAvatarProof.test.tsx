import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import AnimatedAvatarProof from '../AnimatedAvatarProof'
import { ANIMATED_AVATAR_PROOF_PATH } from '../proofPaths'
import { AVATAR_BODY_SHAPES } from '../../lib/animatedAvatar/shapes'

describe('animated avatar proof route', () => {
  it('keeps the harness off the product nav', () => {
    expect(ANIMATED_AVATAR_PROOF_PATH).toBe('/__proof__/animated-avatar')
  })

  it('shows a grid of every shape across several colours plus bee and bang', () => {
    const { container } = render(<AnimatedAvatarProof />)
    const grid = container.querySelector('[data-testid="animated-avatar-shape-grid"]')
    expect(grid).toBeTruthy()
    expect(grid?.querySelectorAll('[data-avatar-proof-cell]').length).toBe(
      AVATAR_BODY_SHAPES.length * 4,
    )
    for (const shape of AVATAR_BODY_SHAPES) {
      expect(grid?.querySelector(`[data-animated-avatar="${shape}"]`)).toBeTruthy()
    }
    expect(container.querySelector('[data-testid="animated-avatar-shape-states"]')).toBeTruthy()
    expect(container.querySelector('[data-avatar-theme="bee"]')).toBeTruthy()
    expect(container.querySelector('[data-avatar-effect="bang"]')).toBeTruthy()
  })

  it('runs a live loop on pose=working so working motion is readable', () => {
    const href = `${window.location.pathname}${window.location.search}`
    window.history.replaceState({}, '', `${ANIMATED_AVATAR_PROOF_PATH}?pose=working`)
    const { container } = render(<AnimatedAvatarProof />)
    const tile = container.querySelector('[data-testid="animated-avatar-hover-tile"]')
    const host = tile?.querySelector('[data-animated-avatar-host]')
    const svg = tile?.querySelector('svg')
    expect(svg).toHaveAttribute('data-avatar-motion-state', 'working')
    expect(svg).not.toHaveAttribute('data-avatar-static')
    expect(host).toHaveAttribute('data-avatar-loop', 'true')
    window.history.replaceState({}, '', href)
  })
})

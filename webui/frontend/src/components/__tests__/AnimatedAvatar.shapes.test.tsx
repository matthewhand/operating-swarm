/**
 * Render one animated body per shape: silhouette, luminance-picked eye ink,
 * bee stripes clipped to the outline, and a state effect that still mounts.
 */
import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import AnimatedAvatar from '../AnimatedAvatar'
import { AVATAR_BODY_SHAPES } from '../../lib/animatedAvatar/shapes'
import { eyeInkForBody } from '../../lib/animatedAvatar/overlays'
import { BEE_SPHERE_STRIPE } from '../../lib/animatedAvatar/render'

describe.each(AVATAR_BODY_SHAPES)('AnimatedAvatar shape %s', (shape) => {
  it('renders the silhouette and luminance-picked eyes', () => {
    const color = '#f4efe4'
    const { container } = render(
      <AnimatedAvatar agentId="codey" color={color} size="lg" state="idle" shape={shape} frozen />,
    )
    const svg = container.querySelector(`svg[data-animated-avatar="${shape}"]`)
    expect(svg).toBeTruthy()
    expect(svg?.querySelector(`[data-avatar-shape-seam="${shape}"]`)).toBeTruthy()
    expect(svg?.querySelector('[data-avatar-outline]')).toBeTruthy()
    const left = svg?.querySelector('[data-eye="left"]')
    expect(left).toBeTruthy()
    expect(left).toHaveAttribute('fill', eyeInkForBody(color))
  })

  it('clips bee stripes to the silhouette', () => {
    const { container } = render(
      <AnimatedAvatar
        agentId="stewie"
        color="#4a6fa5"
        size="lg"
        state="idle"
        shape={shape}
        theme="bee"
        frozen
      />,
    )
    const svg = container.querySelector(`svg[data-animated-avatar="${shape}"]`)
    expect(svg?.querySelector('[data-avatar-theme-surface="bee"]')).toBeTruthy()
    expect(svg?.querySelectorAll('[data-theme-surface-patch]').length).toBeGreaterThan(0)
    const clip = svg?.querySelector('clipPath')
    expect(clip).toBeTruthy()
    const stripe = svg?.querySelector('[data-theme-surface-kind="latitude-band"]')
    expect(stripe).toHaveAttribute('fill', BEE_SPHERE_STRIPE)
  })

  it('still mounts a bang, orbit, and progress mark', () => {
    const bang = render(
      <AnimatedAvatar agentId="codey" color="#3b82f6" size="lg" state="failed" shape={shape} frozen />,
    )
    expect(bang.container.querySelector('[data-avatar-effect="bang"]')).toBeTruthy()
    bang.unmount()

    const orbit = render(
      <AnimatedAvatar agentId="codey" color="#3b82f6" size="lg" state="thinking" shape={shape} frozen />,
    )
    expect(orbit.container.querySelector('[data-avatar-effect="orbit"]')).toBeTruthy()
    orbit.unmount()

    const progress = render(
      <AnimatedAvatar
        agentId="codey"
        color="#3b82f6"
        size="lg"
        state="streaming"
        shape={shape}
        frozen
      />,
    )
    expect(progress.container.querySelector('[data-avatar-effect="progress"]')).toBeTruthy()
  })

  it('stays still at idle and may loop only while processing', () => {
    const idle = render(
      <AnimatedAvatar agentId="codey" color="#4f46e5" size="lg" state="idle" shape={shape} />,
    )
    const idleHost = idle.container.querySelector('[data-animated-avatar-host]')
    expect(idleHost).not.toHaveAttribute('data-avatar-loop')
    expect(idle.container.querySelector('svg')).toHaveAttribute('data-pose-yaw', '0.00')
    idle.unmount()

    const busy = render(
      <AnimatedAvatar agentId="codey" color="#4f46e5" size="lg" state="streaming" shape={shape} />,
    )
    expect(busy.container.querySelector('[data-animated-avatar-host]')).toHaveAttribute(
      'data-avatar-loop',
      'true',
    )
  })
})

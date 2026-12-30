/**
 * The working/waiting eye indicator, in the two shapes it has to take.
 *
 * Two renderings, one contract. Every face that swaps its eyes for the
 * three-dot indicator used to carry its own copy of the markup and its own
 * keyframes, which is how a bouncing row and an SVG trio ended up with
 * different dot sizes for the same agent. Both renderings read the same
 * placement table in `lib/avatarTheme`, so they cannot drift apart again.
 *
 * The style is a prop, never chosen here. The caller resolves it from the
 * agent's own id (`eyeAnimationStyleForAgent`) so one agent wears one face
 * across every surface and across reloads; a random choice made during render
 * would re-roll on every render.
 *
 * Motion is gated in JS, not only in CSS, and that is the point: jsdom runs no
 * keyframes, so a CSS-only reduced-motion rule is untestable and therefore
 * unverified. `useAvatarMotionEnabled` already carries the system
 * `prefers-reduced-motion` flag and the avatar-motion preference (unset
 * default `always`) together, so this reuses that single source of truth
 * instead of re-reading the media query.
 *
 * Decision: under reduced motion the dots stay and only the motion goes. The
 * indicator is `aria-hidden` decoration - the waiting state is announced
 * elsewhere - so suppressing it outright would leave a working seat with a
 * blank face, which reads as "broken" rather than "busy". `prefers-reduced-
 * motion` asks for no motion, not for no state. The dots remain in their
 * style's rest arrangement: a still ring for the spiral, a still row for the
 * bounce. The static fallback is the honest reading.
 *
 * One caveat that belongs to the HTML rendering and is easy to reintroduce:
 * `--os-eye-x`/`--os-eye-y` land on `left`/`top`, which position a dot's
 * top-left CORNER, while the same table numbers feed `cx`/`cy` in the SVG
 * rendering, which position its CENTRE. The reconciliation is a single
 * `transform: translate(-50%, -50%)` on the base dot rule in index.css. A
 * keyframe that animates `transform` replaces it wholesale and has to carry the
 * centring forward itself, so a style that animates the container instead of
 * the dots (the spiral) depends on the base rule staying put.
 * `components/__tests__/AvatarEyesGeometry1863.test.tsx` is the guard.
 */
import type { CSSProperties } from 'react'
import {
  EYE_ANIMATION_PLACEMENT,
  resolveEyeAnimationStyle,
  type EyeAnimationStyle,
} from '../lib/avatarTheme'
import { useAvatarMotionEnabled } from '../lib/motionPreference'

/** 100/40: a face-box coordinate as a percentage of the box. */
const UNIT_PCT = 100 / 40
/** 200/40: a face-box RADIUS as a percentage diameter of the box. */
const RADIUS_PCT = 200 / 40

export interface AgentAvatarEyesProps {
  /** Pin the style. Omit to let the caller derive it per agent. */
  style?: EyeAnimationStyle | null
  /** Seed for the derivation, when `style` is absent. */
  agentId?: string | null
  /** Extra class on the wrapper (the rail row and the pill pass their own). */
  className?: string
}

interface EyeState {
  anim: EyeAnimationStyle
  /** False under reduced motion: same dots, no animation class. */
  moving: boolean
  placement: readonly { cx: number; cy: number; r: number }[]
  motion: 'animated' | 'reduced'
}

/**
 * One resolver for both renderings, so `moving`, the placement and the style
 * attribute can never disagree between the HTML and the SVG face.
 */
function useEyeState(
  style: EyeAnimationStyle | null | undefined,
  agentId: string | null | undefined,
): EyeState {
  const moving = useAvatarMotionEnabled()
  const anim = resolveEyeAnimationStyle(style, agentId)
  return {
    anim,
    moving,
    placement: EYE_ANIMATION_PLACEMENT[anim],
    motion: moving ? 'animated' : 'reduced',
  }
}

/**
 * The animation class carries `animation:` in index.css and nothing else, so
 * its absence is the whole reduced-motion contract - assertable without a
 * layout engine, and belt-and-braces with the media query for the path where
 * CSS is what reacts first.
 */
function motionClass(moving: boolean, anim: EyeAnimationStyle): string {
  return moving ? `os-avatar-eyes--${anim}` : ''
}

/**
 * HTML overlay, for faces drawn as CSS gradients or as a platform glyph: the
 * aura, the remote themes, and any future non-SVG face.
 *
 * The wrapper is absolutely positioned over the face box, so the dot positions
 * from the placement table are percentages of that box.
 */
export function AgentAvatarEyes({
  style,
  agentId,
  className = '',
}: AgentAvatarEyesProps) {
  const eye = useEyeState(style, agentId)
  return (
    <span
      className={['os-avatar-eyes', 'os-avatar-eyes--html', motionClass(eye.moving, eye.anim), className]
        .filter(Boolean)
        .join(' ')}
      data-testid="avatar-waiting-dots"
      data-eye-anim={eye.anim}
      data-eye-motion={eye.motion}
      aria-hidden="true"
    >
      {eye.placement.map((dot, index) => (
        <span
          key={index}
          className="os-avatar-eyes__dot"
          style={
            {
              '--os-eye-x': `${dot.cx * UNIT_PCT}%`,
              '--os-eye-y': `${dot.cy * UNIT_PCT}%`,
              '--os-eye-size': `${dot.r * RADIUS_PCT}%`,
            } as CSSProperties
          }
        />
      ))}
    </span>
  )
}

/**
 * SVG rendering, for the blob face, where the indicator lives inside the same
 * viewBox as the body and has to rotate about the body's centre in user units.
 *
 * `transform-origin` is declared in CSS because that is where the other face
 * declares it, and because for an SVG group the origin has to be given in user
 * units - `transform-box: fill-box` on a group means different things in
 * different engines.
 */
export function AgentAvatarEyeGroup({
  style,
  agentId,
}: AgentAvatarEyesProps) {
  const eye = useEyeState(style, agentId)
  return (
    <g
      className={['os-avatar-eyes', 'os-avatar-eyes--svg', motionClass(eye.moving, eye.anim)]
        .filter(Boolean)
        .join(' ')}
      data-testid="avatar-waiting-dots"
      data-eye-anim={eye.anim}
      data-eye-motion={eye.motion}
      aria-hidden="true"
    >
      {eye.placement.map((dot, index) => (
        <circle
          key={index}
          className="os-avatar-eyes__dot os-blob-waiting-dot"
          cx={dot.cx}
          cy={dot.cy}
          r={dot.r}
          fill="currentColor"
        />
      ))}
    </g>
  )
}
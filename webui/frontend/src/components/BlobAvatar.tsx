import { useId, useMemo } from 'react'
import { blobSilhouettePath, blobSpecForAgent, type BlobShape } from '../lib/blobAvatar'
import type { EyeAnimationStyle } from '../lib/avatarTheme'
import { AgentAvatarEyeGroup } from './AgentAvatarEyes'
import PersonaAvatarAccessories from './PersonaAvatarAccessories'
import type { PersonaAccessories } from '../lib/personaAvatars'

export type BlobEyeState = 'idle' | 'active'

export interface BlobAvatarProps {
  agentId: string
  /** Selected conversation and/or streaming — eyes wander slowly. */
  active?: boolean
  /** #791: waiting/working swaps the eyes for the three-dot indicator. */
  waiting?: boolean
  /** Pin the indicator's animation style. Omit to derive it from `agentId`. */
  eyeAnimation?: EyeAnimationStyle | null
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl'
  className?: string
  style?: React.CSSProperties
  accessories?: PersonaAccessories | null
}

function BlobShapePath({
  shape,
  color,
  agentId,
}: {
  shape: BlobShape
  color: string
  agentId: string
}) {
  /* #1717: circle and pill are bendy closed loops instead of a <circle> and a
     stadium <rect> — one side reads flatter, the rest leans a little. The loop
     is fitted to the old primitive's bounding box, so the painted footprint is
     unchanged and nothing grows into a neighbouring box. */
  const organic = blobSilhouettePath(shape, agentId)
  if (organic) {
    return <path d={organic} fill={color} />
  }
  switch (shape) {
    case 'hexagon':
      return (
        <path
          d="M20 5.2 32.4 12.3v15.4L20 34.8 7.6 27.7V12.3Z"
          fill={color}
          stroke={color}
          strokeWidth="3.2"
          strokeLinejoin="round"
        />
      )
    case 'teardrop':
      return (
        <path
          d="M20 4.2C20 4.2 7.2 17.2 7.2 25.2c0 7 5.7 10.6 12.8 10.6s12.8-3.6 12.8-10.6C32.8 17.2 20 4.2 20 4.2Z"
          fill={color}
        />
      )
    case 'triangle':
      return (
        <path
          d="M20 6.4c1.1 0 2.1.6 2.6 1.6l10.4 20.2c.8 1.6-.3 3.6-2.2 3.6H9.2c-1.9 0-3-2-2.2-3.6L17.4 8c.5-1 1.5-1.6 2.6-1.6Z"
          fill={color}
        />
      )
    case 'cloud':
      return (
        <g fill={color}>
          <ellipse cx="13.6" cy="22.4" rx="10.4" ry="9.2" />
          <ellipse cx="26.4" cy="22.6" rx="10.2" ry="9" />
          <ellipse cx="20" cy="14.6" rx="9.4" ry="8.4" />
        </g>
      )
    case 'roundedRect':
      return <rect x="6.4" y="8.4" width="27.2" height="23.2" rx="6.4" fill={color} />
    case 'diamond':
      return (
        <path
          d="M20 5.4 34.2 20 20 34.6 5.8 20Z"
          fill={color}
          stroke={color}
          strokeWidth="4"
          strokeLinejoin="round"
        />
      )
    default:
      /* Unreachable for a typed `BlobShape`; kept as a runtime net so an
         out-of-band value still paints something circle-sized. */
      return <circle cx="20" cy="20" r="15.2" fill={color} />
  }
}

export default function BlobAvatar({
  agentId,
  active = false,
  waiting = false,
  eyeAnimation = null,
  size = 'sm',
  className = '',
  style,
  accessories,
}: BlobAvatarProps) {
  const spec = useMemo(() => blobSpecForAgent(agentId), [agentId])
  // Every row/pill instance needs its own gradient + clip ID; duplicate SVG ids
  // break rendering when the same agent appears on screen more than once.
  const uid = useId().replace(/:/g, '')
  const contourId = `sculpt-contour-${uid}`
  const depthId = `sculpt-depth-${uid}`
  const bloomId = `sculpt-bloom-${uid}`
  const eyeState: BlobEyeState = active ? 'active' : 'idle'
  const duration = 8.5 + spec.wanderPhase[0] * 0.6

  return (
    <svg
      className={`os-blob-avatar os-blob-avatar--${size} ${className}`.trim()}
      viewBox="0 0 40 40"
      role="img"
      aria-hidden="true"
      data-avatar-theme="blobs"
      data-blob-shape={spec.shape}
      data-eye-state={eyeState}
      data-agent-id={agentId}
      style={style}
    >
      <defs>
        <clipPath id={contourId}>
          <BlobShapePath shape={spec.shape} color="#fff" agentId={agentId} />
        </clipPath>
        <linearGradient id={depthId} x1="4" y1="2" x2="36" y2="40" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#fff" stopOpacity=".46" />
          <stop offset=".30" stopColor="#fff" stopOpacity=".08" />
          <stop offset=".55" stopColor={spec.color} stopOpacity="0" />
          <stop offset="1" stopColor="#080c1b" stopOpacity=".68" />
        </linearGradient>
        <radialGradient id={bloomId} cx="11" cy="8" r="31" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#fff" stopOpacity=".35" />
          <stop offset=".34" stopColor="#fff" stopOpacity=".09" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <g className="os-blob-body">
        {/* Original silhouette remains the identity layer. Shading is clipped
            inside that exact path, without increasing its 40×40 footprint. */}
        <BlobShapePath shape={spec.shape} color={spec.color} agentId={agentId} />
        <g clipPath={`url(#${contourId})`} className="os-blob-sculpt">
          <rect x="0" y="0" width="40" height="40" fill={`url(#${depthId})`} />
          <rect x="0" y="0" width="40" height="40" fill={`url(#${bloomId})`} />
          <ellipse className="os-blob-specular" cx="13" cy="9" rx="11" ry="4.2"
            transform="rotate(-26 13 9)" fill="#fff" opacity=".24" />
          <path d="M5 17 C7 7 17 4 25 6" fill="none" stroke="#fff"
            strokeWidth="1.15" strokeLinecap="round" opacity=".28" />
          <path d="M9 33 C18 39 32 33 35 25" fill="none" stroke="#070b17"
            strokeWidth="2.4" strokeLinecap="round" opacity=".26" />
        </g>
      </g>
      {waiting ? (
        /* The three-dot typing indicator replaces the eyes while a response is
           in flight. It is the SAME component the CSS-gradient and remote faces
           use, fed by the same placement table, so a seat cannot wear one dot
           size in the rail row and another in the header pill. */
        <g className="os-blob-waiting">
          <AgentAvatarEyeGroup style={eyeAnimation} agentId={agentId} />
        </g>
      ) : (
      <g
        className="os-blob-eyes"
        style={{
          ['--ex' as string]: `${spec.rest.x}px`,
          ['--ey' as string]: `${spec.rest.y}px`,
          ['--ea' as string]: `${spec.rest.angle}deg`,
          ['--ew' as string]: `${spec.wanderPhase[1].toFixed(2)}s`,
          ['--ed' as string]: `${duration.toFixed(2)}s`,
        }}
      >
        <rect x="-5.1" y="-4.1" width="2.7" height="7.4" rx="1.35" fill="#111111" />
        <rect x="2.4" y="-4.1" width="2.7" height="7.4" rx="1.35" fill="#111111" />
      </g>
      )}
      {accessories ? (
        <PersonaAvatarAccessories accessories={accessories} inline />
      ) : null}
    </svg>
  )
}

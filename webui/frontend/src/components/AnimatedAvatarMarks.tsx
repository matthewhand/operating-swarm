/**
 * Props and the meltdown spiral, drawn in the avatar viewBox.
 *
 * Marks are already projected into pose space. Callers paint the ones with a
 * negative depth before the sphere and the rest after it, so a turn carries
 * them behind the body and behind bee stripes that sit on the fill.
 */
import type { GagPropMark } from '../lib/animatedAvatar/gags'
import type { Vec2 } from '../lib/animatedAvatar/types'

export function AvatarPropMark({ mark }: { mark: GagPropMark }) {
  const transform = `translate(${mark.x.toFixed(2)} ${mark.y.toFixed(2)}) rotate(${mark.rotation.toFixed(2)}) scale(${mark.scale.toFixed(3)})`
  const common = {
    'data-gag-prop': mark.kind,
    'data-gag-prop-id': mark.id,
    'data-gag-depth': mark.depth.toFixed(3),
    opacity: mark.opacity,
    transform,
  }
  if (mark.kind === 'phone') {
    return (
      <g {...common}>
        <rect x={-3.2} y={-5} width={6.4} height={10} rx={1.1} fill="#1b1b1b" />
        <rect x={-2.3} y={-3.6} width={4.6} height={6.2} rx={0.4} fill="#b7e7ff" />
      </g>
    )
  }
  if (mark.kind === 'watch') {
    return (
      <g {...common}>
        <rect x={-1.1} y={-3.4} width={2.2} height={2.2} rx={0.6} fill="#3a2a22" />
        <circle cx={0} cy={0} r={2.3} fill="#f4efe4" stroke="#2a211c" strokeWidth={0.45} />
        <path d="M0 0 L0 -1.2" stroke="#2a211c" strokeWidth={0.4} />
      </g>
    )
  }
  if (mark.kind === 'foot') {
    return (
      <g {...common}>
        <ellipse cx={0} cy={0} rx={2.4} ry={1.15} fill="#2c241c" />
      </g>
    )
  }
  if (mark.kind === 'star' || mark.kind === 'spark') {
    const fill = mark.kind === 'spark' ? '#f6c445' : '#f7f3c4'
    return (
      <g {...common}>
        <path d="M0 -2.2 L0.55 -0.55 L2.2 0 L0.55 0.55 L0 2.2 L-0.55 0.55 L-2.2 0 L-0.55 -0.55 Z" fill={fill} />
      </g>
    )
  }
  if (mark.kind === 'zed') {
    return (
      <g {...common}>
        <text
          x={0}
          y={0}
          textAnchor="middle"
          fontSize={5}
          fontFamily="ui-monospace, monospace"
          fill="#d9d3c7"
        >
          z
        </text>
      </g>
    )
  }
  return (
    <g {...common}>
      <rect x={-1.3} y={-1.6} width={2.6} height={3.2} rx={0.3} fill="#39ff7a" />
    </g>
  )
}

export function SpiralEye({ center, phase }: { center: Vec2; phase: number }) {
  const turns = 1.65
  const samples = 36
  let d = ''
  for (let i = 0; i <= samples; i += 1) {
    const t = (i / samples) * turns * Math.PI * 2
    const radius = 0.35 + 2.5 * (i / samples)
    const x = center.x + Math.cos(t) * radius
    const y = center.y + Math.sin(t) * radius
    d += i === 0 ? `M ${x.toFixed(2)} ${y.toFixed(2)}` : ` L ${x.toFixed(2)} ${y.toFixed(2)}`
  }
  return (
    <g
      data-meltdown-spiral=""
      transform={`rotate(${(phase * 360).toFixed(2)} ${center.x.toFixed(2)} ${center.y.toFixed(2)})`}
    >
      <circle cx={center.x} cy={center.y} r={1.15} fill="none" stroke="#111111" strokeWidth={0.45} />
      <circle
        cx={center.x}
        cy={center.y}
        r={2.15}
        fill="none"
        stroke="#111111"
        strokeWidth={0.4}
        strokeDasharray="1.4 1.1"
      />
      <path d={d} fill="none" stroke="#111111" strokeWidth={0.55} strokeLinecap="round" />
    </g>
  )
}

import { rotateEuler } from './math'
import { projectSurfacePatchOn } from './render'
import { DEFAULT_AVATAR_BODY_SHAPE, type AvatarBodyShape } from './shapes'
import { REST_POSE, SPHERE_RADIUS, VIEWBOX, type Pose, type Vec2, type Vec3 } from './types'

export const PROGRESS_PERIOD_MS = 2500
export const RADAR_PERIOD_MS = 1300
export const RADAR_RING_COUNT = 3
export const RADAR_MAX_SCALE = 2
export const BANG_PERIOD_MS = 2200
/** The bang lives on the face. Growing this box shrinks the body in the clip. */
export const BANG_VIEWBOX = '0 0 40 40'
export const BANG_INK_DARK = '#111111'
export const BANG_INK_LIGHT = '#f8fafc'
/** Theme `--color-error`. The body tint shifts toward this, not the bang fill. */
export const BANG_ERROR_HEX = '#7a4040'
export const BANG_HEIGHT_MIN = 0.55
export const BANG_HEIGHT_MAX = 0.65
export const BANG_BAR_WIDTH_MIN = 0.18
export const BANG_BAR_WIDTH_MAX = 0.22
/** Local tangent height ≈ 60% of the unit-sphere diameter. */
const BANG_HEIGHT_LOCAL = 1.2
const BANG_BAR_WIDTH_LOCAL = 0.4
const BANG_GAP_LOCAL = 0.12
const BANG_DOT_DIAMETER_LOCAL = 0.4
const BANG_BAR_HEIGHT_LOCAL = BANG_HEIGHT_LOCAL - BANG_GAP_LOCAL - BANG_DOT_DIAMETER_LOCAL
/** Gold or light bodies get dark ink; everything else gets near-white. */
const BANG_LUMINANCE_CUTOFF = 0.28
/** Hold full opacity until the last 18% of the envelope. */
const BANG_FADE_START = 0.82
export const PACKET_DURATION_MS = 480

const CENTER = VIEWBOX / 2

export interface ProgressRing {
  cx: number
  cy: number
  radius: number
  sweepDeg: number
  arcPath: string
}

export interface RadarRing {
  index: number
  cx: number
  cy: number
  radius: number
  opacity: number
  stroke: number
}

export interface BangPatch {
  path: string
  centroidX: number
  centroidY: number
  points: Vec2[]
}

export interface BangMark {
  x: number
  y: number
  opacity: number
  lift: number
  pulse: number
  /** Mix amount of the body toward the error colour. */
  tint: number
  /** Total mark height in viewBox units (bar + gap + dot). */
  height: number
  /** Resting sphere diameter after squash/zoom, the “body height”. */
  bodyHeight: number
  /** Same as bodyHeight at rest; the bar width is a fraction of this. */
  bodyWidth: number
  fill: string
  strokeWidth: number
  bar: BangPatch | null
  dot: BangPatch | null
}

export interface PacketMark {
  x: number
  y: number
  opacity: number
  radius: number
  absorb: number
  squashX: number
  squashY: number
}

function positiveMod(value: number, modulus: number): number {
  if (!(modulus > 0) || !Number.isFinite(value)) return 0
  const wrapped = value % modulus
  return wrapped < 0 ? wrapped + modulus : wrapped
}

function sphereCenter(pose: Pose): { cx: number; cy: number; radius: number } {
  return {
    cx: CENTER + pose.offsetX * SPHERE_RADIUS,
    cy: CENTER - pose.offsetY * SPHERE_RADIUS,
    radius: SPHERE_RADIUS * pose.squashX * pose.zoom,
  }
}

function parseCssHex(color: string): { r: number; g: number; b: number } | null {
  const raw = color.trim()
  const short = /^#([0-9a-fA-F]{3})$/.exec(raw)
  if (short) {
    return {
      r: parseInt(short[1][0] + short[1][0], 16),
      g: parseInt(short[1][1] + short[1][1], 16),
      b: parseInt(short[1][2] + short[1][2], 16),
    }
  }
  const full = /^#([0-9a-fA-F]{6})$/.exec(raw)
  if (!full) return null
  return {
    r: parseInt(full[1].slice(0, 2), 16),
    g: parseInt(full[1].slice(2, 4), 16),
    b: parseInt(full[1].slice(4, 6), 16),
  }
}

function srgbToLin(channel: number): number {
  const s = channel / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

export function relativeLuminance(color: string): number {
  const rgb = parseCssHex(color)
  if (!rgb) return 0
  return 0.2126 * srgbToLin(rgb.r) + 0.7152 * srgbToLin(rgb.g) + 0.0722 * srgbToLin(rgb.b)
}

function isGoldBody(color: string): boolean {
  const rgb = parseCssHex(color)
  if (!rgb) return false
  const r = rgb.r / 255
  const g = rgb.g / 255
  const b = rgb.b / 255
  return r >= 0.4 && r >= g && g >= b * 1.35 && r + g > 2 * b
}

/** Near-black on light/gold bodies, near-white on dark bodies. */
export function bangInkForBody(bodyColor: string): string {
  if (isGoldBody(bodyColor) || relativeLuminance(bodyColor) >= BANG_LUMINANCE_CUTOFF) {
    return BANG_INK_DARK
  }
  return BANG_INK_LIGHT
}

/** Eyes use the same luminance pick as the bang so ink stays legible. */
export function eyeInkForBody(bodyColor: string): string {
  return bangInkForBody(bodyColor)
}

export function mixHexToward(from: string, toward: string, amount: number): string {
  const a = parseCssHex(from)
  const b = parseCssHex(toward)
  if (!a || !b) return from
  const t = Math.min(1, Math.max(0, amount))
  const mix = (x: number, y: number) => Math.round(x + (y - x) * t)
  const hex = (n: number) => n.toString(16).padStart(2, '0')
  return `#${hex(mix(a.r, b.r))}${hex(mix(a.g, b.g))}${hex(mix(a.b, b.b))}`
}

function localStadium(width: number, height: number, samples = 28): Vec2[] {
  const hw = width / 2
  const hh = height / 2
  const radius = Math.min(hw, hh)
  const points: Vec2[] = []
  for (let i = 0; i < samples; i += 1) {
    const t = (i / samples) * Math.PI * 2
    const c = Math.cos(t)
    const s = Math.sin(t)
    if (height >= width) {
      const straight = hh - radius
      points.push({
        x: c * radius,
        y: s * radius + Math.sign(s || 1) * straight * (Math.abs(s) > 0.15 ? 1 : Math.abs(s) / 0.15),
      })
    } else {
      points.push({ x: c * hw, y: s * hh })
    }
  }
  return points
}

function offsetLocal(points: Vec2[], u: number, v: number): Vec2[] {
  return points.map((point) => ({ x: point.x + u, y: point.y + v }))
}

/**
 * The bang takes the face slot. Paint it on the object-space pole that
 * currently faces the camera so the mark stays readable both at rest
 * (calm / badge, yaw 0) and after the 180° swish.
 */
function bangFaceAnchor(pose: Pose): Vec3 {
  const front: Vec3 = { x: 0, y: 0, z: 1 }
  const rotated = rotateEuler(front, pose)
  return rotated.z >= 0 ? front : { x: 0, y: 0, z: -1 }
}

function patchBounds(points: Vec2[]): { width: number; height: number; cx: number; cy: number } {
  if (points.length === 0) return { width: 0, height: 0, cx: CENTER, cy: CENTER }
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const point of points) {
    if (point.x < minX) minX = point.x
    if (point.x > maxX) maxX = point.x
    if (point.y < minY) minY = point.y
    if (point.y > maxY) maxY = point.y
  }
  return {
    width: maxX - minX,
    height: maxY - minY,
    cx: (minX + maxX) / 2,
    cy: (minY + maxY) / 2,
  }
}

function arcPath(cx: number, cy: number, radius: number, sweepDeg: number): string {
  const sweep = Math.min(359.999, Math.max(0, sweepDeg))
  if (sweep <= 0.001) return ''
  const start = { x: cx, y: cy - radius }
  const endAngle = -Math.PI / 2 + (sweep * Math.PI) / 180
  const end = { x: cx + radius * Math.cos(endAngle), y: cy + radius * Math.sin(endAngle) }
  const large = sweep > 180 ? 1 : 0
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${radius.toFixed(2)} ${radius.toFixed(2)} 0 ${large} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`
}

export function progressRingAt(
  elapsedMs: number,
  pose: Pose = REST_POSE,
  options: { slow?: boolean; staticSweep?: number } = {},
): ProgressRing {
  const { cx, cy, radius } = sphereCenter(pose)
  const ringR = radius * 1.28
  const period = options.slow ? PROGRESS_PERIOD_MS * 2 : PROGRESS_PERIOD_MS
  const sweep =
    options.staticSweep ??
    (period <= 0 ? 0 : (positiveMod(elapsedMs, period) / period) * 360)
  return {
    cx,
    cy,
    radius: ringR,
    sweepDeg: sweep,
    arcPath: arcPath(cx, cy, ringR, sweep),
  }
}

export function radarRingsAt(
  elapsedMs: number,
  pose: Pose = REST_POSE,
  options: { slow?: boolean } = {},
): RadarRing[] {
  const { cx, cy, radius } = sphereCenter(pose)
  const period = options.slow ? RADAR_PERIOD_MS * 2 : RADAR_PERIOD_MS
  const rings: RadarRing[] = []
  for (let index = 0; index < RADAR_RING_COUNT; index += 1) {
    const offset = (period * index) / RADAR_RING_COUNT
    const t = period <= 0 ? 0 : positiveMod(elapsedMs - offset, period) / period
    const scale = 1 + t * (RADAR_MAX_SCALE - 1)
    rings.push({
      index,
      cx,
      cy,
      radius: radius * scale,
      opacity: (1 - t) * 0.7,
      stroke: 1.6 * (1 - t * 0.75),
    })
  }
  return rings
}

export function bangAt(
  elapsedMs: number,
  pose: Pose = REST_POSE,
  options: { staticMark?: boolean; bodyColor?: string; shape?: AvatarBodyShape } = {},
): BangMark {
  const { radius } = sphereCenter(pose)
  const bodyHeight = radius * 2
  const bodyWidth = bodyHeight
  const t = BANG_PERIOD_MS <= 0 ? 0 : positiveMod(elapsedMs, BANG_PERIOD_MS) / BANG_PERIOD_MS
  const envelope = options.staticMark ? 0 : Math.pow(1 - t, 1.6)
  const shakeU = options.staticMark ? 0 : Math.sin(t * Math.PI * 14) * 0.08 * envelope
  const fade =
    options.staticMark || t <= BANG_FADE_START
      ? 1
      : Math.max(0, 1 - (t - BANG_FADE_START) / (1 - BANG_FADE_START))
  const tintPulse = 0.65 + 0.35 * (0.5 + 0.5 * Math.sin(t * Math.PI * 2))
  const tint = options.staticMark ? 0.16 : 0.28 * envelope * tintPulse
  const barCenterV = BANG_HEIGHT_LOCAL / 2 - BANG_BAR_HEIGHT_LOCAL / 2
  const dotCenterV = -(BANG_HEIGHT_LOCAL / 2 - BANG_DOT_DIAMETER_LOCAL / 2)
  const anchor = bangFaceAnchor(pose)
  const shape = options.shape ?? DEFAULT_AVATAR_BODY_SHAPE
  const bar = projectSurfacePatchOn(
    shape,
    anchor,
    pose,
    offsetLocal(localStadium(BANG_BAR_WIDTH_LOCAL, BANG_BAR_HEIGHT_LOCAL), shakeU, barCenterV),
  )
  const dot = projectSurfacePatchOn(
    shape,
    anchor,
    pose,
    offsetLocal(localStadium(BANG_DOT_DIAMETER_LOCAL, BANG_DOT_DIAMETER_LOCAL), shakeU, dotCenterV),
  )
  const points = [...(bar?.points ?? []), ...(dot?.points ?? [])]
  const bounds = patchBounds(points)
  return {
    x: bounds.cx,
    y: bounds.cy,
    opacity: fade,
    lift: options.staticMark ? 0 : 0.1 * envelope,
    pulse: options.staticMark ? 1 : 1 + 0.08 * envelope,
    tint,
    height: bounds.height || bodyHeight * 0.6,
    bodyHeight,
    bodyWidth,
    fill: bangInkForBody(options.bodyColor ?? '#6366f1'),
    strokeWidth: 0,
    bar: bar
      ? { path: bar.path, centroidX: bar.centroidX, centroidY: bar.centroidY, points: bar.points }
      : null,
    dot: dot
      ? { path: dot.path, centroidX: dot.centroidX, centroidY: dot.centroidY, points: dot.points }
      : null,
  }
}

export function sendPacketAt(
  elapsedMs: number,
  pose: Pose = REST_POSE,
): PacketMark | null {
  if (elapsedMs < 0 || elapsedMs > PACKET_DURATION_MS) return null
  const { cx, cy, radius } = sphereCenter(pose)
  const t = PACKET_DURATION_MS <= 0 ? 1 : elapsedMs / PACKET_DURATION_MS
  const ease = t * t
  return {
    x: cx + ease * (radius * 1.4),
    y: cy - ease * (radius * 1.15),
    opacity: 1 - t,
    radius: 2.1 * (1 - t * 0.35),
    absorb: 0,
    squashX: 1 + 0.12 * (1 - t),
    squashY: 1 - 0.1 * (1 - t),
  }
}

export function receivePacketAt(
  elapsedMs: number,
  pose: Pose = REST_POSE,
): PacketMark | null {
  if (elapsedMs < 0 || elapsedMs > PACKET_DURATION_MS) return null
  const { cx, cy, radius } = sphereCenter(pose)
  const t = PACKET_DURATION_MS <= 0 ? 1 : elapsedMs / PACKET_DURATION_MS
  const arrive = Math.min(1, t / 0.7)
  const absorb = Math.max(0, (t - 0.7) / 0.3)
  const curve = Math.sin(arrive * Math.PI) * radius * 0.35
  return {
    x: cx + (1 - arrive) * radius * 1.35 + curve,
    y: cy - (1 - arrive) * radius * 1.1,
    opacity: absorb > 0 ? 1 - absorb : 1,
    radius: 2.2 + absorb * radius * 0.55,
    absorb,
    squashX: 1 - 0.08 * (1 - t),
    squashY: 1 + 0.1 * (1 - t),
  }
}

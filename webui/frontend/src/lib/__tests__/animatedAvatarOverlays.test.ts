/**
 * Overlay clocks: progress fills from 12 o'clock in ~2.5 s, radar grows
 * three staggered rings to ~2× in ~1.3 s, bang shakes on a ~2.2 s envelope.
 * The bang is a face-slot effect: a projected bar+dot on the visible pole,
 * inked by body luminance, never grown outside the 40×40 viewBox.
 */
import { describe, expect, it } from 'vitest'
import {
  BANG_BAR_WIDTH_MAX,
  BANG_BAR_WIDTH_MIN,
  BANG_ERROR_HEX,
  BANG_HEIGHT_MAX,
  BANG_HEIGHT_MIN,
  BANG_INK_DARK,
  BANG_INK_LIGHT,
  BANG_PERIOD_MS,
  BANG_VIEWBOX,
  PACKET_DURATION_MS,
  PROGRESS_PERIOD_MS,
  RADAR_MAX_SCALE,
  RADAR_PERIOD_MS,
  RADAR_RING_COUNT,
  bangAt,
  bangInkForBody,
  mixHexToward,
  progressRingAt,
  radarRingsAt,
  receivePacketAt,
  sendPacketAt,
} from '../animatedAvatar/overlays'
import { POSE_PRESETS, projectSurfacePatch } from '../animatedAvatar/render'
import { AVATAR_BODY_SHAPES } from '../animatedAvatar/shapes'
import { REST_POSE, VIEWBOX, type Pose } from '../animatedAvatar/types'

const GOLD_BODY = '#EFAB22'
const DARK_BODY = '#1D2226'
const EFFECT_FACE: Pose = { ...REST_POSE, yaw: 180 }

function patchBox(points: Array<{ x: number; y: number }>) {
  const xs = points.map((point) => point.x)
  const ys = points.map((point) => point.y)
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: Math.min(...ys),
    maxY: Math.max(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
    cx: (Math.min(...xs) + Math.max(...xs)) / 2,
    cy: (Math.min(...ys) + Math.max(...ys)) / 2,
  }
}

function insideOutline(
  points: Array<{ x: number; y: number }>,
  pose: Pose = REST_POSE,
): boolean {
  const cx = VIEWBOX / 2 + pose.offsetX * 16
  const cy = VIEWBOX / 2 - pose.offsetY * 16
  const rx = 16 * pose.squashX * pose.zoom
  const ry = 16 * pose.squashY * pose.zoom
  return points.every((point) => {
    const nx = (point.x - cx) / rx
    const ny = (point.y - cy) / ry
    return nx * nx + ny * ny <= 1.02
  })
}

describe('progressRingAt', () => {
  it('fills clockwise from 12 o’clock over about 2.5 s', () => {
    expect(PROGRESS_PERIOD_MS).toBe(2500)
    const start = progressRingAt(0)
    expect(start.sweepDeg).toBeCloseTo(0, 5)
    expect(start.arcPath).toBe('')
    const quarter = progressRingAt(PROGRESS_PERIOD_MS / 4)
    expect(quarter.sweepDeg).toBeCloseTo(90, 5)
    expect(quarter.arcPath).toContain(`${(quarter.cx + quarter.radius).toFixed(2)}`)
    expect(quarter.arcPath).toContain(` 0 0 1 `)
    const half = progressRingAt(PROGRESS_PERIOD_MS / 2)
    expect(half.sweepDeg).toBeCloseTo(180, 5)
    expect(half.arcPath).toMatch(/^M /)
    expect(half.arcPath).toContain('A ')
    const end = progressRingAt(PROGRESS_PERIOD_MS - 1)
    expect(end.sweepDeg).toBeGreaterThan(350)
  })
})

describe('radarRingsAt', () => {
  it('grows three staggered rings out to about 2× the body', () => {
    expect(RADAR_RING_COUNT).toBe(3)
    expect(RADAR_PERIOD_MS).toBeCloseTo(1300, 5)
    expect(RADAR_MAX_SCALE).toBeCloseTo(2, 5)
    const rings = radarRingsAt(0)
    expect(rings).toHaveLength(3)
    const later = radarRingsAt(RADAR_PERIOD_MS / 2)
    expect(Math.max(...later.map((ring) => ring.radius))).toBeGreaterThan(
      Math.max(...rings.map((ring) => ring.radius)),
    )
    const born = radarRingsAt(0)[0]
    const grown = radarRingsAt(RADAR_PERIOD_MS * 0.99)[0]
    expect(grown.radius / born.radius).toBeGreaterThan(1.8)
    expect(grown.opacity).toBeLessThan(born.opacity)
    expect(grown.stroke).toBeLessThan(born.stroke)
  })
})

describe('bangAt', () => {
  it('shakes a mark that dies down about every 2.2 s and lifts the body', () => {
    expect(BANG_PERIOD_MS).toBeCloseTo(2200, 5)
    const start = bangAt(0, REST_POSE, { bodyColor: GOLD_BODY })
    const mid = bangAt(400, REST_POSE, { bodyColor: GOLD_BODY })
    const end = bangAt(BANG_PERIOD_MS - 10, REST_POSE, { bodyColor: GOLD_BODY })
    expect(start.opacity).toBeGreaterThan(end.opacity)
    expect(start.lift).toBeGreaterThan(end.lift)
    expect(Math.abs(mid.x - start.x)).toBeGreaterThan(0.2)
    const parked = bangAt(80, REST_POSE, { staticMark: true, bodyColor: GOLD_BODY })
    expect(parked.lift).toBe(0)
    expect(parked.x).toBeCloseTo(bangAt(0, REST_POSE, { staticMark: true, bodyColor: GOLD_BODY }).x, 5)
  })

  it('is a bar-plus-dot mark ~60% of body height, ~20% bar width, centred on the face', () => {
    const mark = bangAt(0, REST_POSE, { staticMark: true, bodyColor: GOLD_BODY })
    expect(mark.bar).not.toBeNull()
    expect(mark.dot).not.toBeNull()
    const all = [...mark.bar!.points, ...mark.dot!.points]
    const box = patchBox(all)
    const barBox = patchBox(mark.bar!.points)
    expect(mark.height / mark.bodyHeight).toBeGreaterThanOrEqual(BANG_HEIGHT_MIN)
    expect(mark.height / mark.bodyHeight).toBeLessThanOrEqual(BANG_HEIGHT_MAX)
    expect(box.height / mark.bodyHeight).toBeGreaterThanOrEqual(BANG_HEIGHT_MIN)
    expect(box.height / mark.bodyHeight).toBeLessThanOrEqual(BANG_HEIGHT_MAX)
    expect(barBox.width / mark.bodyWidth).toBeGreaterThanOrEqual(BANG_BAR_WIDTH_MIN)
    expect(barBox.width / mark.bodyWidth).toBeLessThanOrEqual(BANG_BAR_WIDTH_MAX)
    expect(barBox.height).toBeGreaterThan(barBox.width)
    expect(mark.bar!.centroidY).toBeLessThan(mark.dot!.centroidY)
    expect(box.cx).toBeCloseTo(VIEWBOX / 2, 0)
    expect(box.cy).toBeCloseTo(VIEWBOX / 2, 0)
    expect(mark.strokeWidth).toBe(0)
  })

  it('picks near-black ink on gold/light bodies and near-white on dark bodies', () => {
    expect(bangInkForBody(GOLD_BODY)).toBe(BANG_INK_DARK)
    expect(bangInkForBody('#F4C400')).toBe(BANG_INK_DARK)
    expect(bangInkForBody('#f5e6a3')).toBe(BANG_INK_DARK)
    expect(bangInkForBody(DARK_BODY)).toBe(BANG_INK_LIGHT)
    expect(bangInkForBody('#111111')).toBe(BANG_INK_LIGHT)
    expect(bangInkForBody('#6366f1')).toBe(BANG_INK_LIGHT)
    const gold = bangAt(0, REST_POSE, { bodyColor: GOLD_BODY })
    const dark = bangAt(0, REST_POSE, { bodyColor: DARK_BODY })
    expect(gold.fill).toBe(BANG_INK_DARK)
    expect(dark.fill).toBe(BANG_INK_LIGHT)
  })

  it('pulses a red body tint that decays with the envelope', () => {
    const start = bangAt(0, REST_POSE, { bodyColor: GOLD_BODY })
    const end = bangAt(BANG_PERIOD_MS - 10, REST_POSE, { bodyColor: GOLD_BODY })
    const parked = bangAt(0, REST_POSE, { staticMark: true, bodyColor: GOLD_BODY })
    expect(start.tint).toBeGreaterThan(0.12)
    expect(end.tint).toBeLessThan(start.tint)
    expect(parked.tint).toBeGreaterThan(0)
    const mixed = mixHexToward(GOLD_BODY, BANG_ERROR_HEX, start.tint)
    expect(mixed).not.toBe(GOLD_BODY)
    expect(mixed.startsWith('#')).toBe(true)
  })

  it('stays inside the circular outline and never grows the viewBox', () => {
    expect(BANG_VIEWBOX).toBe('0 0 40 40')
    const faces: Pose[] = [
      REST_POSE,
      EFFECT_FACE,
      POSE_PRESETS.failed,
      { ...POSE_PRESETS.failed, yaw: POSE_PRESETS.failed.yaw + 180 },
    ]
    for (const pose of faces) {
      const mark = bangAt(0, pose, { bodyColor: GOLD_BODY })
      expect(mark.bar).not.toBeNull()
      expect(mark.dot).not.toBeNull()
      const points = [...mark.bar!.points, ...mark.dot!.points]
      expect(insideOutline(points, pose)).toBe(true)
      expect(points.every((point) => point.x >= 0 && point.x <= VIEWBOX)).toBe(true)
      expect(points.every((point) => point.y >= 0 && point.y <= VIEWBOX)).toBe(true)
    }
  })

  it('hides a bang-sized patch around the back via projectSurfacePatch', () => {
    const disc = [
      { x: -0.08, y: -0.04 },
      { x: 0.08, y: -0.04 },
      { x: 0.08, y: 0.04 },
      { x: -0.08, y: 0.04 },
      { x: -0.08, y: -0.04 },
      { x: 0, y: 0 },
    ]
    expect(projectSurfacePatch({ x: 0, y: 0, z: 1 }, REST_POSE, disc)).not.toBeNull()
    expect(projectSurfacePatch({ x: 0, y: 0, z: -1 }, REST_POSE, disc)).toBeNull()
    const rest = bangAt(0, REST_POSE, { staticMark: true, bodyColor: GOLD_BODY })
    expect(rest.bar).not.toBeNull()
    expect(rest.bar!.path).toMatch(/^M /)
  })

  it('slides with yaw the way a surface patch does, and stays opaque until the last beat', () => {
    const rest = bangAt(0, REST_POSE, { staticMark: true, bodyColor: GOLD_BODY })
    const turned = bangAt(0, { ...REST_POSE, yaw: 55 }, { staticMark: true, bodyColor: GOLD_BODY })
    const held = bangAt(0, EFFECT_FACE, { staticMark: true, bodyColor: GOLD_BODY })
    expect(rest.bar).not.toBeNull()
    expect(turned.bar).not.toBeNull()
    expect(held.bar).not.toBeNull()
    expect(Math.abs(turned.bar!.centroidX - rest.bar!.centroidX)).toBeGreaterThan(1.5)
    expect(held.bar!.centroidX).toBeCloseTo(VIEWBOX / 2, 0)
    expect(bangAt(0, REST_POSE, { bodyColor: GOLD_BODY }).opacity).toBe(1)
    expect(bangAt(BANG_PERIOD_MS * 0.7, REST_POSE, { bodyColor: GOLD_BODY }).opacity).toBe(1)
    expect(bangAt(BANG_PERIOD_MS * 0.82, REST_POSE, { bodyColor: GOLD_BODY }).opacity).toBe(1)
    expect(bangAt(BANG_PERIOD_MS - 10, REST_POSE, { bodyColor: GOLD_BODY }).opacity).toBeLessThan(0.35)
  })

  it('projects a bar-plus-dot onto every body shape', () => {
    for (const shape of AVATAR_BODY_SHAPES) {
      const mark = bangAt(0, REST_POSE, { staticMark: true, bodyColor: GOLD_BODY, shape })
      expect(mark.bar).not.toBeNull()
      expect(mark.dot).not.toBeNull()
      expect(mark.bar!.path).toMatch(/^M /)
      expect(mark.dot!.path).toMatch(/^M /)
    }
  })
})

describe('send and receive packets', () => {
  it('are one-shots that leave or arrive within the packet window', () => {
    expect(sendPacketAt(-1)).toBeNull()
    expect(sendPacketAt(PACKET_DURATION_MS + 1)).toBeNull()
    const send = sendPacketAt(PACKET_DURATION_MS * 0.5)
    expect(send).not.toBeNull()
    expect(send!.x).toBeGreaterThan(20)
    expect(send!.y).toBeLessThan(20)

    expect(receivePacketAt(-1)).toBeNull()
    const receive = receivePacketAt(PACKET_DURATION_MS * 0.4)
    expect(receive).not.toBeNull()
    const absorbed = receivePacketAt(PACKET_DURATION_MS * 0.9)
    expect(absorbed!.absorb).toBeGreaterThan(0)
    expect(absorbed!.radius).toBeGreaterThan(receive!.radius)
  })
})

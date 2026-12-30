/**
 * Gag scheduler: idle is still, waiting-on-user rotates phone/watch,
 * the working-run meltdown, and the calm / off / reduced-motion ceilings.
 */
import { describe, expect, it } from 'vitest'
import { renderSphereFrame } from '../animatedAvatar/render'
import { REST_POSE } from '../animatedAvatar/types'
import {
  buildGagProps,
  chooseWaitingGag,
  describeGag,
  displayedGag,
  GAG_THRESHOLDS,
  gagPhase,
  gagPublication,
  initialGagRuntime,
  MELTDOWN_CROSS_EYED_MS,
  MELTDOWN_SPIN_MS,
  MELTDOWN_SPIRAL_MS,
  meltdownStage,
  squintBlink,
  stepGag,
  type GagWorld,
} from '../animatedAvatar/gags'

function world(overrides: Partial<GagWorld> = {}): GagWorld {
  return {
    nowMs: 30_000,
    motion: 'idle',
    mode: 'on',
    hovering: false,
    offScreen: false,
    awaitingUser: false,
    workingRunMs: 0,
    idleRunMs: 30_000,
    recentPokes: 0,
    dizzyUntilMs: 0,
    lastWaitingGag: null,
    cooldownUntilMs: {},
    roll: 0.9,
    pick: 0,
    propsReadable: true,
    ...overrides,
  }
}

function eyeHeight(points: { y: number }[]): number {
  let min = Infinity
  let max = -Infinity
  for (const point of points) {
    if (point.y < min) min = point.y
    if (point.y > max) max = point.y
  }
  return max - min
}

describe('meltdown stages', () => {
  it('uses two, four and six minutes unless a test overrides them', () => {
    expect(GAG_THRESHOLDS.crossEyedMs).toBe(2 * 60 * 1000)
    expect(GAG_THRESHOLDS.spinMs).toBe(4 * 60 * 1000)
    expect(GAG_THRESHOLDS.spiralMs).toBe(6 * 60 * 1000)
    expect(MELTDOWN_CROSS_EYED_MS).toBe(GAG_THRESHOLDS.crossEyedMs)
    expect(MELTDOWN_SPIN_MS).toBe(GAG_THRESHOLDS.spinMs)
    expect(MELTDOWN_SPIRAL_MS).toBe(GAG_THRESHOLDS.spiralMs)
  })

  it('squints immediately, then drifts, spins and spirals on one run', () => {
    const run = { runActive: true, mode: 'on' as const }
    expect(meltdownStage(0, run)).toBe('squint')
    expect(meltdownStage(MELTDOWN_CROSS_EYED_MS - 1, run)).toBe('squint')
    expect(meltdownStage(MELTDOWN_CROSS_EYED_MS, run)).toBe('cross')
    expect(meltdownStage(MELTDOWN_SPIN_MS - 1, run)).toBe('cross')
    expect(meltdownStage(MELTDOWN_SPIN_MS, run)).toBe('spin')
    expect(meltdownStage(MELTDOWN_SPIRAL_MS - 1, run)).toBe('spin')
    expect(meltdownStage(MELTDOWN_SPIRAL_MS, run)).toBe('spiral')
  })

  it('honours a shorter clock from the test', () => {
    const thresholds = { crossEyedMs: 1_000, spinMs: 2_000, spiralMs: 3_000 }
    expect(meltdownStage(1_000, { runActive: true, mode: 'on', thresholds })).toBe('cross')
    expect(meltdownStage(2_000, { runActive: true, mode: 'on', thresholds })).toBe('spin')
    expect(meltdownStage(3_000, { runActive: true, mode: 'on', thresholds })).toBe('spiral')
    expect(meltdownStage(999, { runActive: true, mode: 'on', thresholds })).toBe('squint')
  })

  it('returns to the squint when the pointer is over the face and clears when the run ends', () => {
    expect(
      meltdownStage(MELTDOWN_SPIRAL_MS, { runActive: true, hovering: true, mode: 'on' }),
    ).toBe('squint')
    expect(meltdownStage(MELTDOWN_SPIRAL_MS, { runActive: false, mode: 'on' })).toBe('none')
    expect(meltdownStage(0, { runActive: false, mode: 'on' })).toBe('none')
  })

  it('stops at the squint for calm, and shows nothing when motion is off or reduced', () => {
    expect(meltdownStage(MELTDOWN_SPIRAL_MS, { runActive: true, mode: 'calm' })).toBe('squint')
    expect(meltdownStage(MELTDOWN_SPIRAL_MS, { runActive: true, mode: 'off' })).toBe('none')
    expect(meltdownStage(MELTDOWN_SPIRAL_MS, { runActive: true, mode: 'static' })).toBe('none')
  })
})

describe('state to gag', () => {
  it('squints for a working run with or without a tool', () => {
    expect(describeGag(world({ motion: 'working', workingRunMs: 10 })).gag).toBe('squint')
    expect(describeGag(world({ motion: 'streaming', workingRunMs: 10 })).gag).toBe('squint')
    expect(describeGag(world({ motion: 'working', workingRunMs: MELTDOWN_CROSS_EYED_MS })).gag).toBe(
      'cross',
    )
  })

  it('taps when the user owes an answer, and flexes when the run is done', () => {
    expect(describeGag(world({ awaitingUser: true })).feet).toBe(true)
    expect(['phone', 'watch', 'foot-tap']).toContain(describeGag(world({ awaitingUser: true })).gag)
    expect(describeGag(world({ motion: 'done', awaitingUser: false })).gag).toBe('flex')
    expect(describeGag(world({ motion: 'working', workingRunMs: 10, awaitingUser: true })).feet).toBe(
      true,
    )
    expect(describeGag(world({ motion: 'working', workingRunMs: 10, awaitingUser: true })).gag).toBe(
      'squint',
    )
  })

  it('calm keeps the squint and the foot-tap and drops idle gags and the later meltdown', () => {
    expect(describeGag(world({ mode: 'calm' })).gag).toBe('none')
    expect(describeGag(world({ mode: 'calm', awaitingUser: true })).gag).toBe('foot-tap')
    expect(
      describeGag(world({ mode: 'calm', motion: 'working', workingRunMs: MELTDOWN_SPIRAL_MS })).gag,
    ).toBe('squint')
    expect(describeGag(world({ mode: 'calm', motion: 'done' })).gag).toBe('none')
  })

  it('off and reduced motion drop every gag, including a long run and a pending answer', () => {
    for (const mode of ['off', 'static'] as const) {
      expect(
        describeGag(
          world({ mode, motion: 'working', workingRunMs: MELTDOWN_SPIRAL_MS, awaitingUser: true }),
        ).gag,
      ).toBe('none')
    }
  })
})

describe('idle stays still', () => {
  it('plays no phone, watch, hack or yawn while idle', () => {
    expect(describeGag(world({ idleRunMs: 80_000, nowMs: 80_000, pick: 0, roll: 0.01 })).gag).toBe(
      'none',
    )
    expect(describeGag(world({ idleRunMs: GAG_THRESHOLDS.yawnAfterMs, pick: 0.99 })).gag).toBe(
      'none',
    )
    expect(
      chooseWaitingGag({
        lastWaitingGag: null,
        cooldownUntilMs: {},
        nowMs: 1_000,
        roll: 0.01,
        pick: 0,
        awaitingUser: false,
      }),
    ).toBeNull()
  })
})

describe('waiting gag rotation', () => {
  it('starts as soon as the user owes an answer and refuses an immediate repeat', () => {
    expect(describeGag(world({ awaitingUser: true, idleRunMs: 0, nowMs: 0 })).feet).toBe(true)
    let runtime = initialGagRuntime()
    const first = stepGag(
      runtime,
      world({ awaitingUser: true, idleRunMs: 0, nowMs: 0, pick: 0, roll: 0.9 }),
    )
    expect(first.snapshot.gag).toBe('phone')
    expect(first.snapshot.feet).toBe(true)
    runtime = first.runtime
    const held = stepGag(
      runtime,
      world({ awaitingUser: true, idleRunMs: 0, nowMs: 200, pick: 0, roll: 0.9 }),
    )
    expect(held.snapshot.gag).toBe('phone')
    const next = stepGag(
      runtime,
      world({
        awaitingUser: true,
        idleRunMs: 0,
        nowMs: runtime.untilMs + 1,
        pick: 0,
        roll: 0.9,
      }),
    )
    expect(next.snapshot.gag).not.toBe('phone')
    expect(next.snapshot.gag).toBe('watch')
    expect(next.snapshot.feet).toBe(true)
  })

  it('keeps a waiting gag on cooldown even when it is not the previous one', () => {
    expect(
      chooseWaitingGag({
        lastWaitingGag: null,
        cooldownUntilMs: { phone: 50_000 },
        nowMs: 1_000,
        roll: 0.9,
        pick: 0,
        awaitingUser: true,
      }),
    ).toBe('watch')
  })

  it('drops phone and watch while hovered or off screen, and keeps the feet', () => {
    const started = stepGag(initialGagRuntime(), world({ awaitingUser: true, pick: 0 }))
    expect(started.snapshot.gag).toBe('phone')
    expect(stepGag(started.runtime, world({ awaitingUser: true, hovering: true })).snapshot.gag).toBe(
      'foot-tap',
    )
    expect(stepGag(started.runtime, world({ awaitingUser: true, offScreen: true })).snapshot.gag).toBe(
      'foot-tap',
    )
    expect(stepGag(started.runtime, world({ awaitingUser: true, hovering: true })).snapshot.feet).toBe(
      true,
    )
  })

  it('never picks hack or yawn for a pending answer', () => {
    expect(
      chooseWaitingGag({
        lastWaitingGag: 'phone',
        cooldownUntilMs: { watch: 99_000 },
        nowMs: 1_000,
        roll: 0.01,
        pick: 0,
        awaitingUser: true,
      }),
    ).toBe('foot-tap')
  })

  it('lets a live state effect win over a waiting phone', () => {
    expect(describeGag(world({ effectActive: true, awaitingUser: true, pick: 0 })).gag).toBe(
      'foot-tap',
    )
    expect(
      describeGag(world({ effectActive: true, motion: 'working', workingRunMs: 20 })).gag,
    ).toBe('squint')
  })

  it('retracts every waiting gag when the pending set clears', () => {
    const phone = stepGag(initialGagRuntime(), world({ awaitingUser: true, pick: 0 }))
    expect(phone.snapshot.gag).toBe('phone')
    expect(stepGag(phone.runtime, world({ awaitingUser: false, nowMs: 100 })).snapshot.gag).toBe(
      'none',
    )
    expect(stepGag(phone.runtime, world({ awaitingUser: false, nowMs: 100 })).snapshot.feet).toBe(
      false,
    )
  })
})

describe('face gag clock', () => {
  it('keeps the phase clock while a squint or a foot-tap continues, and restarts it when the gag changes', () => {
    const squint = stepGag(
      initialGagRuntime(),
      world({ motion: 'working', workingRunMs: 10, nowMs: 5_000 }),
    )
    expect(squint.snapshot.gag).toBe('squint')
    expect(squint.runtime.startedMs).toBe(5_000)
    const held = stepGag(
      squint.runtime,
      world({ motion: 'working', workingRunMs: 400, nowMs: 5_400 }),
    )
    expect(held.snapshot.gag).toBe('squint')
    expect(held.runtime.startedMs).toBe(5_000)
    expect(gagPhase('squint', 5_400 - held.runtime.startedMs, null)).toBeCloseTo(400 / 3200)

    const tap = stepGag(
      initialGagRuntime(),
      world({ awaitingUser: true, mode: 'calm', idleRunMs: 0, nowMs: 1_000 }),
    )
    expect(tap.snapshot.gag).toBe('foot-tap')
    const tapped = stepGag(
      tap.runtime,
      world({ awaitingUser: true, mode: 'calm', idleRunMs: 0, nowMs: 1_260 }),
    )
    expect(tapped.runtime.startedMs).toBe(1_000)
    expect(gagPhase('foot-tap', 1_260 - tapped.runtime.startedMs, null)).toBeCloseTo(0.5)

    const spiral = stepGag(
      held.runtime,
      world({ motion: 'working', workingRunMs: MELTDOWN_SPIRAL_MS, nowMs: 9_000 }),
    )
    expect(spiral.snapshot.gag).toBe('spiral')
    expect(spiral.runtime.startedMs).toBe(9_000)
  })
})

describe('gag marks', () => {
  it('narrows a squint, drifts a cross, and replaces the eyes with spirals', () => {
    const neutral = renderSphereFrame(REST_POSE)
    const squint = renderSphereFrame(REST_POSE, { kind: 'squint', phase: 0.2 })
    expect(neutral.leftEye).toBeTruthy()
    expect(eyeHeight(squint.leftEye!.points)).toBeLessThan(eyeHeight(neutral.leftEye!.points) * 0.5)
    expect(squintBlink(0.2)).toBe(0)
    expect(squintBlink(0.86)).toBeGreaterThan(0.5)
    const blink = renderSphereFrame(REST_POSE, { kind: 'squint', phase: 0.86 })
    expect(eyeHeight(blink.leftEye!.points)).toBeLessThan(eyeHeight(squint.leftEye!.points))

    const cross = renderSphereFrame(REST_POSE, { kind: 'cross', phase: 0.4 })
    expect(cross.leftEye!.centroidX).toBeGreaterThan(neutral.leftEye!.centroidX + 0.3)
    expect(cross.rightEye!.centroidX).toBeLessThan(neutral.rightEye!.centroidX - 0.3)

    const spiral = renderSphereFrame(REST_POSE, { kind: 'spiral', phase: 0.2 })
    expect(spiral.leftEye).toBeNull()
    expect(spiral.rightEye).toBeNull()
    expect(spiral.eyeCenters.left).toBeTruthy()
    expect(spiral.eyeCenters.right).toBeTruthy()
  })

  it('puts the phone in front at rest and behind after a half turn', () => {
    const front = buildGagProps('phone', REST_POSE, 0.5)
    expect(front.map((mark) => mark.kind)).toContain('phone')
    expect(front.find((mark) => mark.kind === 'phone')!.depth).toBeGreaterThan(0)
    const turned = buildGagProps('phone', { ...REST_POSE, yaw: 180 }, 0.5)
    expect(turned.find((mark) => mark.kind === 'phone')!.depth).toBeLessThan(0)
  })

  it('orbits at least one dizzy star behind the head', () => {
    const stars = buildGagProps('dizzy', REST_POSE, 0.2)
    expect(stars.filter((mark) => mark.kind === 'star').length).toBe(3)
    expect(stars.some((mark) => mark.depth < 0)).toBe(true)
    expect(stars.some((mark) => mark.depth > 0)).toBe(true)
  })

  it('skips props when the face is too small to read them', () => {
    expect(buildGagProps('phone', REST_POSE, 0.5, { readable: false })).toEqual([])
  })
})

const spiralLive = {
  gag: 'spiral' as const,
  meltdown: 'spiral' as const,
  feet: false,
  screenGlow: false,
  hackWash: false,
  startedWaiting: null,
}

describe('painted gag', () => {
  it('drops a live gag when motion is off or reduced, and keeps a frozen proof frame', () => {
    expect(
      displayedGag({
        mode: 'static',
        frozenGag: null,
        awaitingUser: false,
        live: spiralLive,
        described: spiralLive,
        testMode: false,
      }).gag,
    ).toBe('none')
    expect(
      displayedGag({
        mode: 'off',
        frozenGag: null,
        awaitingUser: true,
        live: spiralLive,
        described: spiralLive,
        testMode: false,
      }).feet,
    ).toBe(false)
    expect(
      displayedGag({
        mode: 'on',
        frozenGag: null,
        awaitingUser: false,
        live: spiralLive,
        described: spiralLive,
        testMode: false,
      }).gag,
    ).toBe('spiral')
    expect(
      displayedGag({
        mode: 'static',
        frozenGag: 'phone',
        awaitingUser: false,
        live: spiralLive,
        described: spiralLive,
        testMode: false,
      }).gag,
    ).toBe('phone')
  })

  it('does not publish an unchanged idle frame', () => {
    const none = {
      gag: 'none' as const,
      meltdown: 'none' as const,
      feet: false,
      screenGlow: false,
      hackWash: false,
      startedWaiting: null,
    }
    expect(gagPublication({ snapshot: none, phase: 0.4 }, none, 0.4)).toEqual({
      snapshot: false,
      phase: false,
    })
    expect(gagPublication({ snapshot: spiralLive, phase: 0.2 }, spiralLive, 0.2)).toEqual({
      snapshot: false,
      phase: false,
    })
    expect(gagPublication({ snapshot: spiralLive, phase: 0.2 }, spiralLive, 0.5).phase).toBe(true)
    expect(gagPublication({ snapshot: spiralLive, phase: 0.2 }, spiralLive, 0.5).snapshot).toBe(
      false,
    )
    expect(gagPublication(null, spiralLive, 0.2)).toEqual({ snapshot: true, phase: true })
  })
})

/**
 * Zany seat-face gags on top of the pose engine.
 *
 * Idle is still. Waiting-on-user rotates phone, watch and the foot-tap.
 * A working run squints, then the eyes escalate on a single clock. The
 * thresholds are constants so a test can substitute milliseconds for
 * minutes. Calm keeps only the squint and the foot-tap. Off and reduced
 * motion keep none of it.
 */
import type { AnimatedAvatarMode, AvatarMotionState, Pose, Vec2, Vec3 } from './types'
import { rotateEuler } from './math'
import { SPHERE_RADIUS, VIEWBOX } from './types'

export const IDLE_GAG_AFTER_MS = 20_000
export const YAWN_AFTER_MS = 75_000
export const GAG_COOLDOWN_MS = 22_000
export const DIZZY_SETTLE_MS = 1_500
export const RAPID_POKE_COUNT = 3
export const POKE_WINDOW_MS = 900
export const HACK_CHANCE = 0.08
/** One continuous working run, not a session total. */
export const MELTDOWN_CROSS_EYED_MS = 2 * 60 * 1000
export const MELTDOWN_SPIN_MS = 4 * 60 * 1000
export const MELTDOWN_SPIRAL_MS = 6 * 60 * 1000
/** Props are bold shapes. Below a rail-xs face they are omitted. */
export const PROPS_MIN_PX = 24

export const IDLE_PLAY_MS = {
  phone: 2800,
  watch: 2400,
  hack: 1800,
  yawn: 3600,
} as const

export interface GagThresholds {
  idleAfterMs: number
  yawnAfterMs: number
  gagCooldownMs: number
  dizzySettleMs: number
  rapidPokeCount: number
  hackChance: number
  crossEyedMs: number
  spinMs: number
  spiralMs: number
}

export const GAG_THRESHOLDS: GagThresholds = {
  idleAfterMs: IDLE_GAG_AFTER_MS,
  yawnAfterMs: YAWN_AFTER_MS,
  gagCooldownMs: GAG_COOLDOWN_MS,
  dizzySettleMs: DIZZY_SETTLE_MS,
  rapidPokeCount: RAPID_POKE_COUNT,
  hackChance: HACK_CHANCE,
  crossEyedMs: MELTDOWN_CROSS_EYED_MS,
  spinMs: MELTDOWN_SPIN_MS,
  spiralMs: MELTDOWN_SPIRAL_MS,
}

export type IdleGag = keyof typeof IDLE_PLAY_MS
export type WaitingGag = 'phone' | 'watch' | 'foot-tap'

export type MeltdownEyes = 'none' | 'squint' | 'cross' | 'spin' | 'spiral'

export type ActiveGag =
  | 'none'
  | IdleGag
  | 'squint'
  | 'foot-tap'
  | 'dizzy'
  | 'flex'
  | 'cross'
  | 'spin'
  | 'spiral'

export interface GagLook {
  kind: 'none' | 'squint' | 'cross' | 'spin' | 'spiral' | 'yawn'
  phase: number
}

export interface GagWorld {
  nowMs: number
  motion: AvatarMotionState
  mode: AnimatedAvatarMode
  hovering: boolean
  offScreen: boolean
  awaitingUser: boolean
  /** Elapsed time of the current working or streaming run. Zero when it is not running. */
  workingRunMs: number
  idleRunMs: number
  recentPokes: number
  dizzyUntilMs: number
  lastWaitingGag: WaitingGag | null
  cooldownUntilMs: Partial<Record<WaitingGag, number>>
  /** 0–1. Below `hackChance` the rare terminal gag may enter the pool. */
  roll: number
  /** 0–1 index into the gags that are eligible right now. */
  pick: number
  /** A live state effect (orbit, radar, pulse) outranks an idle gag. */
  effectActive?: boolean
  propsReadable?: boolean
  thresholds?: Partial<GagThresholds>
}

export interface GagSnapshot {
  gag: ActiveGag
  meltdown: MeltdownEyes
  feet: boolean
  screenGlow: boolean
  hackWash: boolean
  startedWaiting: WaitingGag | null
}

export interface GagRuntime {
  gag: ActiveGag
  startedMs: number
  untilMs: number
  lastWaitingGag: WaitingGag | null
  cooldownUntilMs: Partial<Record<WaitingGag, number>>
  dizzyUntilMs: number
  feet: boolean
}

export interface GagPropMark {
  id: string
  kind: 'phone' | 'watch' | 'foot' | 'star' | 'spark' | 'zed' | 'glyph'
  x: number
  y: number
  depth: number
  rotation: number
  scale: number
  opacity: number
}

export function initialGagRuntime(): GagRuntime {
  return {
    gag: 'none',
    startedMs: 0,
    untilMs: 0,
    lastWaitingGag: null,
    cooldownUntilMs: {},
    dizzyUntilMs: 0,
    feet: false,
  }
}

export const EMPTY_GAG_SNAPSHOT: GagSnapshot = {
  gag: 'none',
  meltdown: 'none',
  feet: false,
  screenGlow: false,
  hackWash: false,
  startedWaiting: null,
}

/** A proof frame names the gag. The live clock and the motion preference do not. */
export function forcedGag(gag: ActiveGag, awaitingUser: boolean): GagSnapshot {
  const meltdown =
    gag === 'squint' || gag === 'cross' || gag === 'spin' || gag === 'spiral' ? gag : 'none'
  return {
    gag,
    meltdown,
    feet: gag === 'foot-tap' || (awaitingUser && (gag === 'squint' || gag === 'none')),
    screenGlow: gag === 'phone',
    hackWash: gag === 'hack',
    startedWaiting: null,
  }
}

/**
 * What the sphere paints.
 *
 * Reduced motion stops the frame loop, so a gag that was already published
 * would stay on the face. Off reaches the same paint on the next frame, and
 * must not show the old gag while it waits. A proof frame still holds the gag
 * it names. The test build describes a gag from props because it never enters
 * the frame loop.
 */
export function displayedGag(input: {
  mode: AnimatedAvatarMode
  frozenGag?: ActiveGag | null
  awaitingUser: boolean
  live: GagSnapshot
  described: GagSnapshot
  testMode: boolean
}): GagSnapshot {
  if (input.frozenGag) return forcedGag(input.frozenGag, input.awaitingUser)
  if (input.mode === 'off' || input.mode === 'static') return EMPTY_GAG_SNAPSHOT
  return input.testMode ? input.described : input.live
}

export function sameGagSnapshot(a: GagSnapshot, b: GagSnapshot): boolean {
  return (
    a.gag === b.gag &&
    a.meltdown === b.meltdown &&
    a.feet === b.feet &&
    a.screenGlow === b.screenGlow &&
    a.hackWash === b.hackWash
  )
}

/**
 * A fresh snapshot object every frame makes React render even when the gag
 * did not change, so a settled idle face never pauses. Phase still publishes
 * while a gag is playing, because the blink, spin and tap are the gag.
 */
export function gagPublication(
  previous: { snapshot: GagSnapshot; phase: number } | null,
  snapshot: GagSnapshot,
  phase: number,
): { snapshot: boolean; phase: boolean } {
  if (!previous || !sameGagSnapshot(previous.snapshot, snapshot)) {
    return { snapshot: true, phase: true }
  }
  if (snapshot.gag !== 'none' && Math.abs(previous.phase - phase) > 1e-4) {
    return { snapshot: false, phase: true }
  }
  return { snapshot: false, phase: false }
}

export function resolveGagThresholds(overrides?: Partial<GagThresholds>): GagThresholds {
  return { ...GAG_THRESHOLDS, ...overrides }
}

export function isIdleGag(gag: ActiveGag): gag is IdleGag {
  return gag === 'phone' || gag === 'watch' || gag === 'hack' || gag === 'yawn'
}

export function isWaitingGag(gag: ActiveGag): gag is WaitingGag {
  return gag === 'phone' || gag === 'watch' || gag === 'foot-tap'
}

export function isWaitingPropGag(gag: ActiveGag): gag is 'phone' | 'watch' {
  return gag === 'phone' || gag === 'watch'
}

export function propsReadableAt(sizePx: number): boolean {
  return sizePx >= PROPS_MIN_PX
}

function workingRun(motion: AvatarMotionState): boolean {
  return motion === 'working' || motion === 'streaming'
}

/**
 * Eyes during one working run.
 *
 * Hover and the end of the run both leave the escalation. Hover while the
 * run is still going keeps the squint, because that is the working face the
 * escalation grew out of. Calm never passes the squint. Off and a static
 * reduced-motion frame pass nothing.
 */
export function meltdownStage(
  workingRunMs: number,
  options: {
    hovering?: boolean
    runActive?: boolean
    mode?: AnimatedAvatarMode
    thresholds?: Partial<Pick<GagThresholds, 'crossEyedMs' | 'spinMs' | 'spiralMs'>>
  } = {},
): MeltdownEyes {
  const mode = options.mode ?? 'on'
  if (mode === 'off' || mode === 'static') return 'none'
  if (!options.runActive) return 'none'
  if (options.hovering) return 'squint'
  if (mode === 'calm') return 'squint'
  const thresholds = resolveGagThresholds(options.thresholds)
  const elapsed = Number.isFinite(workingRunMs) ? Math.max(0, workingRunMs) : 0
  if (elapsed >= thresholds.spiralMs) return 'spiral'
  if (elapsed >= thresholds.spinMs) return 'spin'
  if (elapsed >= thresholds.crossEyedMs) return 'cross'
  return 'squint'
}

export function chooseWaitingGag(input: {
  lastWaitingGag: WaitingGag | null
  cooldownUntilMs: Partial<Record<WaitingGag, number>>
  nowMs: number
  roll: number
  pick: number
  awaitingUser: boolean
  thresholds?: Partial<GagThresholds>
}): WaitingGag | null {
  if (!input.awaitingUser) return null
  const pool: WaitingGag[] = ['phone', 'watch', 'foot-tap']
  const ready = pool.filter((gag) => {
    if (gag === input.lastWaitingGag) return false
    return input.nowMs >= (input.cooldownUntilMs[gag] ?? 0)
  })
  if (ready.length === 0) return 'foot-tap'
  const pick = Math.min(0.999999, Math.max(0, input.pick))
  const index = Math.min(ready.length - 1, Math.floor(pick * ready.length))
  return ready[index]
}

export function describeGag(world: GagWorld): GagSnapshot {
  const thresholds = resolveGagThresholds(world.thresholds)
  const mode = world.mode
  const empty: GagSnapshot = {
    gag: 'none',
    meltdown: 'none',
    feet: false,
    screenGlow: false,
    hackWash: false,
    startedWaiting: null,
  }
  if (mode === 'off' || mode === 'static') return empty

  const meltdown = meltdownStage(world.workingRunMs, {
    hovering: world.hovering,
    runActive: workingRun(world.motion),
    mode,
    thresholds,
  })

  if (
    mode === 'on' &&
    (world.recentPokes >= thresholds.rapidPokeCount || world.nowMs < world.dizzyUntilMs)
  ) {
    return { ...empty, gag: 'dizzy', meltdown }
  }

  if (meltdown === 'cross' || meltdown === 'spin' || meltdown === 'spiral') {
    return { ...empty, gag: meltdown, meltdown }
  }

  const feet =
    world.awaitingUser &&
    (mode === 'on' || mode === 'calm') &&
    (meltdown === 'none' || meltdown === 'squint')

  if (meltdown === 'squint') {
    return { ...empty, gag: 'squint', meltdown, feet }
  }

  if (feet) {
    const suppressProps =
      mode === 'calm' ||
      world.hovering ||
      world.offScreen ||
      world.propsReadable === false ||
      world.effectActive === true
    if (suppressProps) {
      return { ...empty, gag: 'foot-tap', feet: true }
    }
    const waiting = chooseWaitingGag({
      lastWaitingGag: world.lastWaitingGag,
      cooldownUntilMs: world.cooldownUntilMs,
      nowMs: world.nowMs,
      roll: world.roll,
      pick: world.pick,
      awaitingUser: true,
      thresholds,
    })
    return {
      ...empty,
      gag: waiting ?? 'foot-tap',
      feet: true,
      screenGlow: waiting === 'phone',
      startedWaiting: waiting,
    }
  }

  if (world.motion === 'done' && mode === 'on') {
    return { ...empty, gag: 'flex' }
  }

  return empty
}

export function stepGag(
  prev: GagRuntime,
  world: GagWorld,
): { runtime: GagRuntime; snapshot: GagSnapshot } {
  const thresholds = resolveGagThresholds(world.thresholds)
  const worldWithMemory: GagWorld = {
    ...world,
    lastWaitingGag: prev.lastWaitingGag,
    cooldownUntilMs: prev.cooldownUntilMs,
    dizzyUntilMs: Math.max(world.dizzyUntilMs, prev.dizzyUntilMs),
  }
  const snapshot = describeGag(worldWithMemory)
  const suppressWaitingProps =
    world.hovering ||
    world.offScreen ||
    !world.awaitingUser ||
    world.mode !== 'on' ||
    world.propsReadable === false ||
    world.effectActive === true
  const waitingPlaying =
    isWaitingPropGag(prev.gag) && world.nowMs < prev.untilMs && !suppressWaitingProps

  if (waitingPlaying && (snapshot.gag === 'none' || isWaitingGag(snapshot.gag))) {
    return {
      runtime: prev,
      snapshot: {
        gag: prev.gag,
        meltdown: 'none',
        feet: true,
        screenGlow: prev.gag === 'phone',
        hackWash: false,
        startedWaiting: null,
      },
    }
  }

  if (snapshot.gag === 'dizzy') {
    const until = Math.max(prev.dizzyUntilMs, world.nowMs + thresholds.dizzySettleMs)
    return {
      runtime: {
        ...prev,
        gag: 'dizzy',
        startedMs: prev.gag === 'dizzy' ? prev.startedMs : world.nowMs,
        untilMs: until,
        dizzyUntilMs: until,
        feet: false,
      },
      snapshot,
    }
  }

  if (isWaitingGag(snapshot.gag)) {
    const play = isWaitingPropGag(snapshot.gag) ? IDLE_PLAY_MS[snapshot.gag] : 1_200
    return {
      runtime: {
        ...prev,
        gag: snapshot.gag,
        startedMs: snapshot.gag === prev.gag ? prev.startedMs : world.nowMs,
        untilMs: snapshot.gag === prev.gag ? prev.untilMs || world.nowMs + play : world.nowMs + play,
        lastWaitingGag: snapshot.gag,
        cooldownUntilMs: {
          ...prev.cooldownUntilMs,
          [snapshot.gag]: world.nowMs + play + thresholds.gagCooldownMs,
        },
        feet: true,
      },
      snapshot,
    }
  }

  // The blink, spin, spiral and tap read elapsed since startedMs. A fresh
  // stamp every frame freezes that motion on the opening frame. A different
  // gag starts its own clock.
  return {
    runtime: {
      ...prev,
      gag: snapshot.gag,
      startedMs: prev.gag === snapshot.gag ? prev.startedMs : world.nowMs,
      untilMs: world.nowMs,
      dizzyUntilMs: snapshot.gag === 'none' ? 0 : prev.dizzyUntilMs,
      feet: snapshot.feet,
    },
    snapshot,
  }
}

export function squintBlink(phase: number): number {
  const center = 0.86
  const half = 0.07
  const distance = Math.abs(phase - center)
  if (distance > half) return 0
  return Math.sin((1 - distance / half) * (Math.PI / 2)) * 0.92
}

export function lookForGag(gag: ActiveGag, phase: number): GagLook {
  if (gag === 'squint') return { kind: 'squint', phase }
  if (gag === 'cross') return { kind: 'cross', phase }
  if (gag === 'spin' || gag === 'dizzy') return { kind: 'spin', phase }
  if (gag === 'spiral') return { kind: 'spiral', phase }
  if (gag === 'yawn') return { kind: 'yawn', phase }
  return { kind: 'none', phase }
}

export function gagPoseDelta(gag: ActiveGag, phase: number): Partial<Pose> {
  const t = Math.min(1, Math.max(0, phase))
  const envelope = Math.sin(t * Math.PI)
  if (gag === 'phone') {
    return { pitch: -16 * envelope, expression: 'inspect' }
  }
  if (gag === 'watch') {
    return { yaw: -18 * envelope, pitch: -8 * envelope, expression: 'inspect' }
  }
  if (gag === 'yawn') {
    const stretch = t < 0.28 ? Math.sin((t / 0.28) * Math.PI) : 0
    const doze = t >= 0.28 ? 0.52 : 0
    return { lids: Math.max(stretch * 0.95, doze), pitch: -4 * Math.min(1, t / 0.28) }
  }
  if (gag === 'flex') return { expression: 'happy' }
  return {}
}

export function gagPhase(gag: ActiveGag, elapsedMs: number, frozen: number | null): number {
  if (frozen != null && Number.isFinite(frozen)) return frozen
  const elapsed = Math.max(0, elapsedMs)
  if (gag === 'spin') return (elapsed % 280) / 280
  if (gag === 'dizzy') return Math.min(1, elapsed / DIZZY_SETTLE_MS)
  if (gag === 'spiral') return (elapsed % 4200) / 4200
  if (gag === 'cross') return (elapsed % 2800) / 2800
  if (gag === 'squint') return (elapsed % 3200) / 3200
  if (gag === 'foot-tap') return (elapsed % 520) / 520
  if (isIdleGag(gag)) return Math.min(1, elapsed / IDLE_PLAY_MS[gag])
  if (gag === 'flex') return Math.min(1, elapsed / 900)
  return 0.4
}

const CENTER = VIEWBOX / 2

function projectLocal(local: Vec3, pose: Pose): { x: number; y: number; depth: number } {
  const rotated = rotateEuler(local, pose)
  return {
    x: CENTER + rotated.x * SPHERE_RADIUS * pose.zoom * pose.squashX + pose.offsetX * SPHERE_RADIUS,
    y: CENTER - rotated.y * SPHERE_RADIUS * pose.zoom * pose.squashY - pose.offsetY * SPHERE_RADIUS,
    depth: rotated.z,
  }
}

export function buildGagProps(
  gag: ActiveGag,
  pose: Pose,
  phase: number,
  options: { readable?: boolean; feet?: boolean } = {},
): GagPropMark[] {
  if (options.readable === false) return []
  const marks: Array<Omit<GagPropMark, 'x' | 'y' | 'depth'> & { local: Vec3 }> = []
  const t = Math.min(1, Math.max(0, phase))

  if (gag === 'phone') {
    marks.push({
      id: 'phone',
      kind: 'phone',
      local: { x: 0.98, y: -0.22, z: 0.46 },
      rotation: -8,
      scale: 0.55 + 0.45 * Math.sin(t * Math.PI),
      opacity: Math.sin(t * Math.PI),
    })
  }
  if (gag === 'watch') {
    marks.push({
      id: 'watch',
      kind: 'watch',
      local: { x: -1.08, y: -0.08, z: 0.28 },
      rotation: 16,
      scale: 0.5 + 0.5 * Math.sin(t * Math.PI),
      opacity: Math.sin(t * Math.PI),
    })
  }
  if (options.feet || gag === 'foot-tap') {
    const lift = Math.abs(Math.sin(t * Math.PI * 2)) * 0.22
    marks.push({
      id: 'foot-left',
      kind: 'foot',
      local: { x: -0.32, y: -1.28, z: 0.22 },
      rotation: 0,
      scale: 1,
      opacity: 1,
    })
    marks.push({
      id: 'foot-right',
      kind: 'foot',
      local: { x: 0.32, y: -1.28 + lift, z: 0.28 },
      rotation: lift > 0.12 ? -8 : 0,
      scale: 1,
      opacity: 1,
    })
  }
  if (gag === 'dizzy') {
    for (let index = 0; index < 3; index += 1) {
      const angle = t * Math.PI * 4 + (index * Math.PI * 2) / 3
      marks.push({
        id: `star-${index}`,
        kind: 'star',
        local: {
          x: Math.cos(angle) * 1.2,
          y: 0.62 + Math.sin(angle) * 0.38,
          z: Math.cos(angle + 0.6),
        },
        rotation: (angle * 180) / Math.PI,
        scale: 0.85,
        opacity: 0.95,
      })
    }
  }
  if (gag === 'flex') {
    marks.push({
      id: 'spark',
      kind: 'spark',
      local: { x: 0.2, y: 1.12, z: 0.7 },
      rotation: t * 40,
      scale: 0.4 + Math.sin(t * Math.PI) * 0.8,
      opacity: Math.sin(t * Math.PI),
    })
  }
  if (gag === 'yawn') {
    marks.push({
      id: 'zed',
      kind: 'zed',
      local: { x: 0.2, y: 1.05 + t * 0.35, z: 0.75 },
      rotation: -8,
      scale: t < 0.2 ? t / 0.2 : 1,
      opacity: t > 0.85 ? (1 - t) / 0.15 : 0.9,
    })
  }
  if (gag === 'hack') {
    const glitch = t > 0.82
    for (let index = 0; index < 3; index += 1) {
      marks.push({
        id: `glyph-${index}`,
        kind: 'glyph',
        local: {
          x: -0.28 + index * 0.28 + (glitch ? Math.sin(t * 90 + index) * 0.08 : 0),
          y: 0.34 - ((t * 1.4 + index * 0.22) % 0.7),
          z: 0.92,
        },
        rotation: 0,
        scale: 1,
        opacity: t > 0.94 ? 0 : glitch ? 0.45 : 0.9,
      })
    }
  }

  return marks.map(({ local, ...mark }) => {
    const projected = projectLocal(local, pose)
    return { ...mark, ...projected }
  })
}

export function crossEyeDrift(phase: number): { left: Vec2; right: Vec2 } {
  const drift = 0.1 + 0.07 * Math.sin(phase * Math.PI * 2)
  const bob = 0.035 * Math.sin(phase * Math.PI * 2 * 0.65)
  return {
    left: { x: drift, y: bob },
    right: { x: -drift, y: -bob * 0.6 },
  }
}

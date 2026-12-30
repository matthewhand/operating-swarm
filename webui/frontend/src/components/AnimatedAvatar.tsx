import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { DONE_HOP, POKE_BOUNCE, POKE_NOD, POKE_SPIN } from '../lib/animatedAvatar/clips'
import { shouldHandlePoke } from '../lib/animatedAvatar/eligibility'
import {
  AVATAR_EFFECT_DEBUG_EVENT,
  bindAvatarEffectDebug,
  readAvatarEffectDebug,
} from '../lib/animatedAvatar/debug'
import { addPoses, evaluateClip, settleClip } from '../lib/animatedAvatar/engine'
import {
  avatarFrameSnapshot,
  effectClockDrivesFrame,
  effectForMotionState,
  presentationFromMode,
  pulseForStateChange,
  type AvatarPulse,
} from '../lib/animatedAvatar/effects'
import {
  buildGagProps,
  describeGag,
  displayedGag,
  EMPTY_GAG_SNAPSHOT,
  gagPhase,
  gagPoseDelta,
  gagPublication,
  initialGagRuntime,
  isWaitingPropGag,
  lookForGag,
  POKE_WINDOW_MS,
  propsReadableAt,
  stepGag,
  type ActiveGag,
  type GagSnapshot,
  type GagThresholds,
} from '../lib/animatedAvatar/gags'
import { dampToward, pointerToGaze } from '../lib/animatedAvatar/gaze'
import { orbitDotsAt } from '../lib/animatedAvatar/orbit'
import {
  BANG_ERROR_HEX,
  BANG_VIEWBOX,
  PACKET_DURATION_MS,
  bangAt,
  eyeInkForBody,
  mixHexToward,
  progressRingAt,
  radarRingsAt,
  receivePacketAt,
  sendPacketAt,
} from '../lib/animatedAvatar/overlays'
import { useAnimatedAvatarMode } from '../lib/animatedAvatar/preference'
import { POSE_PRESETS, renderBodyFrame } from '../lib/animatedAvatar/render'
import { DEFAULT_AVATAR_BODY_SHAPE, type AvatarBodyShape } from '../lib/animatedAvatar/shapes'
import { sizeToPx, type AnimatedAvatarSize } from '../lib/animatedAvatar/sizes'
import {
  avatarNeedsAnimationLoop,
  pointerPaintsGaze,
  clipsForMotionState,
  framePoseAt,
  isCompactAvatar,
  pickClip,
  seedFromAgent,
} from '../lib/animatedAvatar/states'
import {
  effectHoldMs,
  sampleSwishTimeline,
  swishClockAtYaw,
  swishDurationMs,
} from '../lib/animatedAvatar/swish'
import type { AvatarMotionState, Pose } from '../lib/animatedAvatar/types'
import { REST_POSE } from '../lib/animatedAvatar/types'
import { beeSpecForAgent } from '../lib/beeAvatar'
import { AvatarPropMark, SpiralEye } from './AnimatedAvatarMarks'

const POKE_CYCLE = [POKE_SPIN, POKE_BOUNCE, POKE_NOD] as const
const GAZE_HOST_SELECTOR = '.os-agent-row, [data-animated-gaze-root], [data-animated-avatar-host]'
const EYE_FILL = '#111111'

export type PokeKind = 'spin' | 'bounce' | 'nod'

export interface AnimatedAvatarProps {
  agentId?: string | null
  color?: string
  size?: AnimatedAvatarSize
  state?: AvatarMotionState
  className?: string
  alt?: string
  style?: CSSProperties
  /** Skip the rAF loop and hold a named or explicit pose. */
  frozen?: boolean
  frozenPose?: Pose
  posePreset?: string
  /** Seat theme this sphere replaced, so identity readers still find it. */
  theme?: string
  /** Body silhouette. Sphere keeps the original projector. */
  shape?: AvatarBodyShape
  eyeState?: 'idle' | 'active'
  /** Deterministic overlay clock, including mid-swish evidence frames. */
  clockMs?: number
  pulse?: AvatarPulse | null
  /** Bee-style bands on the sphere. Props still depth-sort around them. */
  stripes?: boolean
  /** Approval pending or an unanswered question. */
  awaitingUser?: boolean
  /** Override the working-run clock. Tests substitute milliseconds for minutes. */
  workingRunMs?: number
  idleRunMs?: number
  hovering?: boolean
  offScreen?: boolean
  recentPokes?: number
  gagRoll?: number
  gagPick?: number
  gagThresholds?: Partial<GagThresholds>
  /** Hold one gag for a proof frame. The live scheduler is not consulted. */
  frozenGag?: ActiveGag
  frozenGagPhase?: number
}

function gagHash(seed: number, n: number): number {
  let x = (seed + Math.imul(n + 1, 0x9e3779b1)) >>> 0
  x ^= x << 13
  x ^= x >>> 17
  x ^= x << 5
  return (x >>> 0) / 4294967296
}

function gazeRootFor(node: HTMLElement | null): HTMLElement | null {
  if (!node) return null
  return node.closest(GAZE_HOST_SELECTOR) ?? node
}

function representativeClock(seed: number): number {
  return swishDurationMs(seed) + effectHoldMs(seed) * 0.45
}

bindAvatarEffectDebug()

export default function AnimatedAvatar({
  agentId = 'agent',
  color = '#6366f1',
  size = 'sm',
  state = 'idle',
  className = '',
  alt = '',
  style,
  frozen = false,
  frozenPose,
  posePreset,
  theme,
  shape = DEFAULT_AVATAR_BODY_SHAPE,
  eyeState,
  clockMs: clockProp,
  pulse: pulseProp,
  stripes = false,
  awaitingUser = false,
  workingRunMs,
  idleRunMs,
  hovering,
  offScreen,
  recentPokes,
  gagRoll,
  gagPick,
  gagThresholds,
  frozenGag,
  frozenGagPhase,
}: AnimatedAvatarProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const clipId = useId().replace(/:/g, '')
  const lastAttr = useRef<Record<string, string>>({})
  const pokeIndex = useRef(0)
  const pokeUntil = useRef(0)
  const pokeKind = useRef<PokeKind | null>(null)
  const pokeStarted = useRef(0)
  const gaze = useRef({ yaw: 0, pitch: 0, offsetX: 0, offsetY: 0, engage: 0 })
  const pointer = useRef({ nx: 0, ny: 0, active: false })
  const visible = useRef(true)

  // Gag refs
  const runtimeRef = useRef(initialGagRuntime())
  const publishedRef = useRef<{ snapshot: GagSnapshot; phase: number } | null>(null)
  const pokeTimesRef = useRef<number[]>([])
  const workingSince = useRef(0)
  const idleSince = useRef(0)
  const rollRef = useRef({ n: 1, roll: 0.42, pick: 0.17 })
  const awaitingRef = useRef(awaitingUser)
  const thresholdsRef = useRef(gagThresholds)
  awaitingRef.current = awaitingUser
  thresholdsRef.current = gagThresholds

  // State effects refs
  const lastSnapshot = useRef<string>('')
  const lastState = useRef<AvatarMotionState>(state)
  const effectElapsed = useRef(0)
  const pulseElapsed = useRef(0)
  const pulseKind = useRef<AvatarPulse | null>(pulseProp ?? null)
  const pinnedClockRef = useRef<number | null>(null)
  const needsLoopRef = useRef(false)

  const [hoveringState, setHoveringState] = useState(false)
  const [pokeTimes, setPokeTimes] = useState<number[]>([])
  const [liveGag, setLiveGag] = useState<GagSnapshot>(EMPTY_GAG_SNAPSHOT)
  const [livePhase, setLivePhase] = useState(0.4)
  const [poke, setPoke] = useState<PokeKind | null>(null)
  const [pokeable, setPokeable] = useState(false)
  const [hopActive, setHopActive] = useState(false)
  const [clockMs, setClockMs] = useState(0)
  const [livePulse, setLivePulse] = useState<AvatarPulse | null>(null)
  const [pulseMs, setPulseMs] = useState(0)
  const [debugTick, setDebugTick] = useState(0)
  const debug = readAvatarEffectDebug()

  const sizePx = sizeToPx(size)
  const compact = isCompactAvatar(sizePx)
  const mode = useAnimatedAvatarMode()
  const presentation = presentationFromMode(mode)
  const staticFrame = frozen || mode === 'static'
  const resolvedTheme = theme
  const seed = useMemo(() => seedFromAgent(agentId || 'agent'), [agentId])

  const motionState: AvatarMotionState = debug.state ?? state

  const [framePose, setFramePose] = useState<Pose>(() => {
    if (frozenPose) return frozenPose
    if (posePreset && POSE_PRESETS[posePreset]) return POSE_PRESETS[posePreset]
    if (motionState === 'failed') return POSE_PRESETS.failed
    if (motionState === 'thinking') return POSE_PRESETS.thinking
    return REST_POSE
  })

  const effectKind = effectForMotionState(motionState)
  const holdPose = motionState === 'done' || motionState === 'failed'

  const playlist = useMemo(
    () => clipsForMotionState(motionState, { compact, calm: mode === 'calm', shape }),
    [motionState, compact, mode, shape],
  )

  useEffect(() => {
    const onDebug = () => setDebugTick((value) => value + 1)
    window.addEventListener(AVATAR_EFFECT_DEBUG_EVENT, onDebug)
    return () => window.removeEventListener(AVATAR_EFFECT_DEBUG_EVENT, onDebug)
  }, [])

  useEffect(() => {
    if (pulseProp !== undefined) {
      pulseKind.current = pulseProp
      pulseElapsed.current = 0
      setLivePulse(pulseProp)
      setPulseMs(0)
    }
  }, [pulseProp])

  useEffect(() => {
    if (motionState === lastState.current) return
    const prev = lastState.current
    lastState.current = motionState
    effectElapsed.current = 0
    setClockMs(0)
    const triggered = pulseForStateChange(prev, motionState)
    if (triggered && pulseProp === undefined) {
      pulseKind.current = triggered
      pulseElapsed.current = 0
      setLivePulse(triggered)
      setPulseMs(0)
    }
  }, [motionState, pulseProp])

  const displayClock = (() => {
    if (debug.swishAt === 'start') return 0
    if (debug.swishAt === 'mid') return swishClockAtYaw(seed, 90)
    if (debug.swishAt === 'end') return swishDurationMs(seed)
    if (typeof debug.clockMs === 'number') return debug.clockMs
    if (typeof clockProp === 'number') return clockProp
    if (frozenGag) return 0
    if (staticFrame) {
      if (posePreset === 'mid-swish') return swishClockAtYaw(seed, 90)
      return representativeClock(seed)
    }
    return clockMs
  })()

  const displayPulse = debug.pulse === undefined ? (pulseProp ?? livePulse) : debug.pulse
  const pinnedClockVal =
    debug.swishAt === 'start'
      ? 0
      : debug.swishAt === 'mid'
        ? swishClockAtYaw(seed, 90)
        : debug.swishAt === 'end'
          ? swishDurationMs(seed)
          : typeof debug.clockMs === 'number'
            ? debug.clockMs
            : typeof clockProp === 'number'
              ? clockProp
              : null
  pinnedClockRef.current = pinnedClockVal
  const displayPulseMs = displayPulse ? (pinnedClockVal ?? pulseMs) : 0

  useEffect(() => {
    if (frozenPose) {
      setFramePose(frozenPose)
      return
    }
    if (posePreset && POSE_PRESETS[posePreset]) {
      setFramePose(POSE_PRESETS[posePreset])
      return
    }
    if (staticFrame || pinnedClockVal != null) {
      if (playlist.length === 0) {
        setFramePose(REST_POSE)
        return
      }
      const clip = pickClip(playlist, seed, 0)
      if (!clip) {
        setFramePose(REST_POSE)
        return
      }
      setFramePose(motionState === 'failed' ? POSE_PRESETS.failed : settleClip(clip))
    }
  }, [frozenPose, posePreset, playlist, seed, motionState, staticFrame, pinnedClockVal])

  useEffect(() => {
    if (motionState !== 'done') return undefined
    setHopActive(true)
    const timer = window.setTimeout(() => setHopActive(false), DONE_HOP.durationMs)
    return () => {
      window.clearTimeout(timer)
      setHopActive(false)
    }
  }, [motionState])

  const applyPointer = (clientX: number, clientY: number, host: HTMLElement) => {
    const box = host.getBoundingClientRect()
    const dx = clientX - (box.left + box.width / 2)
    const dy = clientY - (box.top + box.height / 2)
    const next = pointerToGaze(dx, dy, box.width || sizePx)
    pointer.current = { nx: next.nx, ny: next.ny, active: true }
    setHoveringState((current) => current || true)
    if (!pointerPaintsGaze(needsLoopRef.current, import.meta.env.MODE === 'test')) return
    gaze.current.engage = dampToward(gaze.current.engage, 1, 0.11)
    gaze.current.yaw = dampToward(gaze.current.yaw, next.yaw * gaze.current.engage, 0.11)
    gaze.current.pitch = dampToward(gaze.current.pitch, next.pitch * gaze.current.engage, 0.11)
    gaze.current.offsetX = dampToward(gaze.current.offsetX, next.offsetX * gaze.current.engage, 0.11)
    gaze.current.offsetY = dampToward(gaze.current.offsetY, next.offsetY * gaze.current.engage, 0.11)
    setFramePose((prev) =>
      addPoses(prev, {
        yaw: gaze.current.yaw - prev.yaw,
        pitch: gaze.current.pitch - prev.pitch,
        offsetX: gaze.current.offsetX - prev.offsetX,
        offsetY: gaze.current.offsetY - prev.offsetY,
        expression: 'inspect',
      }),
    )
  }

  const releasePointer = () => {
    pointer.current = { nx: 0, ny: 0, active: false }
    setHoveringState(false)
    workingSince.current = 0
    if (!pointerPaintsGaze(needsLoopRef.current, import.meta.env.MODE === 'test')) return
    gaze.current.engage = dampToward(gaze.current.engage, 0, 0.25)
    gaze.current.yaw = dampToward(gaze.current.yaw, 0, 0.25)
    gaze.current.pitch = dampToward(gaze.current.pitch, 0, 0.25)
    gaze.current.offsetX = dampToward(gaze.current.offsetX, 0, 0.25)
    gaze.current.offsetY = dampToward(gaze.current.offsetY, 0, 0.25)
    setFramePose((prev) => ({
      ...prev,
      yaw: gaze.current.yaw,
      pitch: gaze.current.pitch,
      offsetX: gaze.current.offsetX,
      offsetY: gaze.current.offsetY,
    }))
  }

  const leaveIfOutsideRoot = (event: PointerEvent, root: HTMLElement | null) => {
    const related = event.relatedTarget
    if (root && related instanceof Node && root.contains(related)) return
    releasePointer()
  }

  useLayoutEffect(() => {
    if (staticFrame) {
      setPokeable(false)
      return
    }
    setPokeable(shouldHandlePoke(hostRef.current))
  }, [staticFrame])

  const onPoke = () => {
    if (staticFrame || !shouldHandlePoke(hostRef.current)) return
    const kind = POKE_CYCLE[pokeIndex.current % POKE_CYCLE.length]
    pokeIndex.current += 1
    pokeKind.current = kind.id.replace('poke-', '') as PokeKind
    pokeStarted.current = performance.now()
    pokeUntil.current = pokeStarted.current + kind.durationMs
    const pokedAt = pokeStarted.current
    pokeTimesRef.current = [
      ...pokeTimesRef.current.filter((time) => pokedAt - time < POKE_WINDOW_MS),
      pokedAt,
    ]
    setPokeTimes(pokeTimesRef.current)
    setPoke(pokeKind.current)
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host || staticFrame) return undefined
    const root = gazeRootFor(host)
    const onMove = (event: PointerEvent) => applyPointer(event.clientX, event.clientY, host)
    const onLeave = (event: PointerEvent) => leaveIfOutsideRoot(event, root)
    root?.addEventListener('pointermove', onMove)
    root?.addEventListener('pointerleave', onLeave)
    return () => {
      root?.removeEventListener('pointermove', onMove)
      root?.removeEventListener('pointerleave', onLeave)
    }
  }, [sizePx, staticFrame])

  useEffect(() => {
    const node = hostRef.current
    if (!node || typeof IntersectionObserver !== 'function') return undefined
    const observer = new IntersectionObserver((entries) => {
      visible.current = entries.some((entry) => entry.isIntersecting)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const needsLoop = avatarNeedsAnimationLoop({
    state: motionState,
    awaitingUser,
    pokeActive: Boolean(poke) || liveGag.gag === 'dizzy',
    hopActive,
    staticFrame,
  })
  needsLoopRef.current = needsLoop
  const canPoke = pokeable && !staticFrame

  useEffect(() => {
    if (staticFrame || frozenPose || (posePreset && POSE_PRESETS[posePreset])) return
    if (motionState !== 'idle' || needsLoop) return
    // The loop is what used to unwind a working clip. Once it stops, the last
    // pose and gag would stay on the face. Tests read describeGag, not liveGag,
    // so the pose assertion is the one that fails when this reset is removed.
    gaze.current = { yaw: 0, pitch: 0, offsetX: 0, offsetY: 0, engage: 0 }
    runtimeRef.current = initialGagRuntime()
    publishedRef.current = { snapshot: EMPTY_GAG_SNAPSHOT, phase: 0.4 }
    setLiveGag(EMPTY_GAG_SNAPSHOT)
    setLivePhase(0.4)
    setFramePose(REST_POSE)
  }, [motionState, needsLoop, staticFrame, frozenPose, posePreset])

  useEffect(() => {
    if (staticFrame || !needsLoop || import.meta.env.MODE === 'test') return undefined
    let raf = 0
    let last = performance.now()
    const started = last
    const tick = (now: number) => {
      const hidden = typeof document !== 'undefined' && document.hidden
      if (!visible.current || hidden || pinnedClockRef.current != null) {
        if (isWaitingPropGag(runtimeRef.current.gag)) {
          runtimeRef.current = { ...runtimeRef.current, gag: 'none', untilMs: 0, feet: false }
          publishedRef.current = { snapshot: EMPTY_GAG_SNAPSHOT, phase: 0.4 }
          setLiveGag(EMPTY_GAG_SNAPSHOT)
        }
        last = now
        raf = requestAnimationFrame(tick)
        return
      }
      const dt = Math.min(0.05, Math.max(0, (now - last) / 1000))
      last = now
      effectElapsed.current += dt * 1000
      if (pulseKind.current) pulseElapsed.current += dt * 1000
      const hold = holdPose
      let pose = framePoseAt(playlist, seed, now - started, { hold })
      const target = pointer.current.active
        ? pointerToGaze(pointer.current.nx * (sizePx / 2), pointer.current.ny * (sizePx / 2), sizePx)
        : { yaw: 0, pitch: 0, offsetX: 0, offsetY: 0 }
      const engageTarget = pointer.current.active ? 1 : 0
      gaze.current.engage = dampToward(gaze.current.engage, engageTarget, dt)
      gaze.current.yaw = dampToward(gaze.current.yaw, target.yaw * gaze.current.engage, dt)
      gaze.current.pitch = dampToward(gaze.current.pitch, target.pitch * gaze.current.engage, dt)
      gaze.current.offsetX = dampToward(gaze.current.offsetX, target.offsetX * gaze.current.engage, dt)
      gaze.current.offsetY = dampToward(gaze.current.offsetY, target.offsetY * gaze.current.engage, dt)
      pose = addPoses(pose, {
        pitch: gaze.current.pitch,
        yaw: gaze.current.yaw,
        offsetX: gaze.current.offsetX,
        offsetY: gaze.current.offsetY,
        expression: gaze.current.engage > 0.45 ? 'inspect' : pose.expression,
      })
      if (pokeKind.current && now < pokeUntil.current) {
        const pokeClip = POKE_CYCLE.find((clip) => clip.id === `poke-${pokeKind.current}`)
        if (pokeClip) {
          const pokePose = evaluateClip(pokeClip, now - pokeStarted.current)
          pose = addPoses(pose, {
            pitch: pokePose.pitch,
            yaw: pokePose.yaw,
            offsetX: pokePose.offsetX,
            offsetY: pokePose.offsetY,
            squashX: pokePose.squashX,
            squashY: pokePose.squashY,
          })
        }
      } else if (pokeKind.current && now >= pokeUntil.current) {
        pokeKind.current = null
        setPoke(null)
      }

      // Gag stepping
      const working = motionState === 'working' || motionState === 'streaming'
      if (pointer.current.active || !working) workingSince.current = 0
      else if (!workingSince.current) workingSince.current = now
      if (motionState === 'idle') {
        if (!idleSince.current) idleSince.current = now
      } else {
        idleSince.current = 0
      }
      pokeTimesRef.current = pokeTimesRef.current.filter((time) => now - time < POKE_WINDOW_MS)
      if (runtimeRef.current.gag === 'none') {
        rollRef.current.n += 1
        rollRef.current.roll = gagHash(seed, rollRef.current.n)
        rollRef.current.pick = gagHash(seed, rollRef.current.n + 17)
      }
      const stepped = stepGag(runtimeRef.current, {
        nowMs: now,
        motion: motionState,
        mode,
        hovering: pointer.current.active,
        offScreen: !visible.current,
        awaitingUser: awaitingRef.current,
        workingRunMs: workingSince.current ? now - workingSince.current : 0,
        idleRunMs: idleSince.current ? now - idleSince.current : 0,
        recentPokes: pokeTimesRef.current.length,
        dizzyUntilMs: 0,
        lastWaitingGag: null,
        cooldownUntilMs: {},
        roll: rollRef.current.roll,
        pick: rollRef.current.pick,
        propsReadable: propsReadableAt(sizePx),
        effectActive: effectKind !== 'none',
        thresholds: thresholdsRef.current,
      })
      runtimeRef.current = stepped.runtime
      const nextPhase = gagPhase(stepped.snapshot.gag, now - stepped.runtime.startedMs, null)
      const publish = gagPublication(publishedRef.current, stepped.snapshot, nextPhase)
      if (publish.snapshot || publish.phase) {
        publishedRef.current = {
          snapshot: publish.snapshot ? stepped.snapshot : (publishedRef.current?.snapshot ?? stepped.snapshot),
          phase: nextPhase,
        }
      }
      if (publish.snapshot) setLiveGag(stepped.snapshot)
      if (publish.phase) setLivePhase(nextPhase)

      const swish = effectKind === 'none'
        ? null
        : sampleSwishTimeline(effectElapsed.current, { seed, presentation })
      if (pulseKind.current && pulseElapsed.current > PACKET_DURATION_MS) {
        pulseKind.current = null
      }

      const nextPulse = pulseKind.current
      const clockDrivesFrame = effectClockDrivesFrame({
        presentation,
        effect: effectKind,
        pulse: nextPulse,
      })
      const key = avatarFrameSnapshot({
        yaw: pose.yaw,
        pitch: pose.pitch,
        offsetX: pose.offsetX,
        offsetY: pose.offsetY,
        zoom: pose.zoom,
        squashX: pose.squashX,
        clock: effectElapsed.current,
        pulse: nextPulse,
        pulseMs: pulseElapsed.current,
        phase: swish?.phase ?? 'face',
        clockDrivesFrame,
      })
      const settled =
        !clockDrivesFrame &&
        !pokeKind.current &&
        gaze.current.engage < 0.02 &&
        hold
      if (key === lastSnapshot.current && settled) {
        raf = requestAnimationFrame(tick)
        return
      }
      lastSnapshot.current = key
      setFramePose(pose)
      setClockMs(effectElapsed.current)
      setLivePulse(nextPulse)
      setPulseMs(pulseElapsed.current)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [playlist, seed, sizePx, motionState, staticFrame, effectKind, presentation, holdPose, needsLoop, mode])

  useEffect(() => {
    if (mode !== 'off' && mode !== 'static') return
    runtimeRef.current = initialGagRuntime()
    publishedRef.current = { snapshot: EMPTY_GAG_SNAPSHOT, phase: 0.4 }
    setLiveGag(EMPTY_GAG_SNAPSHOT)
  }, [mode])

  const hoveringNow = hovering ?? hoveringState
  const testMode = import.meta.env.MODE === 'test'
  const described = testMode
    ? describeGag({
        nowMs: 0,
        motion: motionState,
        mode,
        hovering: hoveringNow,
        offScreen: offScreen ?? false,
        awaitingUser,
        workingRunMs: workingRunMs ?? 0,
        idleRunMs: idleRunMs ?? 0,
        recentPokes: recentPokes ?? pokeTimes.length,
        dizzyUntilMs: 0,
        lastWaitingGag: null,
        cooldownUntilMs: {},
        roll: gagRoll ?? 0.5,
        pick: gagPick ?? 0,
        propsReadable: propsReadableAt(sizePx),
        effectActive: effectKind !== 'none',
        thresholds: gagThresholds,
      })
    : liveGag
  const snapshot = displayedGag({
    mode,
    frozenGag,
    awaitingUser,
    live: liveGag,
    described,
    testMode,
  })
  const phase = frozenGagPhase ?? (import.meta.env.MODE === 'test' ? 0.42 : livePhase)
  const gagDelta = gagPoseDelta(snapshot.gag, phase)
  const look = lookForGag(snapshot.gag, phase)

  const holdAuthoredPose = Boolean(frozenPose || (posePreset && POSE_PRESETS[posePreset]))

  const swish =
    effectKind === 'none'
      ? null
      : sampleSwishTimeline(displayClock, { seed, presentation })

  let pose = framePose
  if (swish && !holdAuthoredPose && snapshot.gag === 'none') pose = addPoses(pose, { yaw: swish.yaw })
  if (snapshot.gag !== 'none' && !holdAuthoredPose) {
    pose = addPoses(pose, gagDelta)
  }
  if (effectKind === 'bang' && presentation === 'full' && !holdAuthoredPose) {
    const bangPose = bangAt(displayClock, pose, { shape })
    pose = addPoses(pose, { offsetY: bangPose.lift, zoom: bangPose.pulse })
  }
  const send = displayPulse === 'send' ? sendPacketAt(displayPulseMs, pose) : null
  const receive = displayPulse === 'receive' ? receivePacketAt(displayPulseMs, pose) : null
  if (!holdAuthoredPose && send) {
    pose = addPoses(pose, { squashX: send.squashX, squashY: send.squashY })
  } else if (!holdAuthoredPose && receive) {
    pose = addPoses(pose, { squashX: receive.squashX, squashY: receive.squashY })
  }

  const frame = renderBodyFrame(pose, resolvedTheme, shape, look)
  const marks = buildGagProps(snapshot.gag, pose, phase, {
    readable: propsReadableAt(sizePx),
    feet: snapshot.feet,
  })
  const behindMarks = marks.filter((mark) => mark.depth < 0).sort((a, b) => a.depth - b.depth)
  const frontMarks = marks.filter((mark) => mark.depth >= 0).sort((a, b) => a.depth - b.depth)

  const slow = presentation === 'calm'
  const faceOpacity =
    snapshot.gag !== 'none'
      ? 1
      : effectKind === 'none'
        ? 1
        : (swish?.faceOpacity ?? 1)
  const effectOpacity = effectKind === 'none' ? 0 : (swish?.effectOpacity ?? 0)
  const badge = presentation === 'badge' && effectKind !== 'none'
  const showEffect = badge || effectOpacity > 0.02
  const orbit =
    effectKind === 'orbit' && showEffect
      ? orbitDotsAt(badge ? 180 : displayClock, pose, { slow })
      : []
  const progress =
    effectKind === 'progress' && showEffect
      ? progressRingAt(displayClock, pose, {
          slow,
          staticSweep: badge ? 110 : undefined,
        })
      : null
  const radar =
    effectKind === 'radar' && showEffect
      ? radarRingsAt(badge ? 0 : displayClock, pose, { slow })
      : []
  const sphereColor = resolvedTheme === 'bee' ? beeSpecForAgent(agentId || 'agent').accent : color
  const bang =
    effectKind === 'bang' && showEffect
      ? bangAt(displayClock, pose, {
          staticMark: badge || presentation === 'calm',
          bodyColor: sphereColor,
          shape,
        })
      : null
  const bodyFill = bang ? mixHexToward(sphereColor, BANG_ERROR_HEX, bang.tint) : sphereColor
  const eyeFill = eyeInkForBody(bodyFill)
  const backOrbit = orbit.filter((dot) => dot.layer === 'back')
  const frontOrbit = orbit.filter((dot) => dot.layer === 'front')

  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const next: Record<string, string> = {
      'data-pose-yaw': pose.yaw.toFixed(2),
      'data-pose-pitch': pose.pitch.toFixed(2),
      'data-pose-roll': pose.roll.toFixed(2),
      'data-gaze-yaw': gaze.current.yaw.toFixed(2),
      'data-gaze-pitch': gaze.current.pitch.toFixed(2),
      'data-eye-left-cx': frame.leftEye ? frame.leftEye.centroidX.toFixed(2) : '',
      'data-eye-right-cx': frame.rightEye ? frame.rightEye.centroidX.toFixed(2) : '',
      'data-avatar-effect': effectKind,
      'data-avatar-effect-phase': swish?.phase || 'face',
      'data-swish-yaw': swish ? swish.yaw.toFixed(2) : '0',
      'data-gag': snapshot.gag === 'none' ? '' : snapshot.gag,
      'data-meltdown': snapshot.meltdown === 'none' ? '' : snapshot.meltdown,
    }
    for (const [name, value] of Object.entries(next)) {
      if (lastAttr.current[name] === value) continue
      if (!value) svg.removeAttribute(name)
      else svg.setAttribute(name, value)
      lastAttr.current[name] = value
    }
  }, [frame, pose, effectKind, swish?.phase, swish?.yaw, snapshot.gag, snapshot.meltdown, debugTick])

  const onPokeKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    onPoke()
  }

  return (
    <div
      ref={hostRef}
      className={`os-agent-avatar os-agent-avatar--${size} os-animated-avatar ${canPoke ? 'cursor-pointer' : ''} ${className}`.trim()}
      data-animated-avatar-host=""
      data-agent-id={agentId || undefined}
      data-avatar-loop={needsLoop ? 'true' : undefined}
      data-poke={poke || undefined}
      data-avatar-poke={canPoke ? 'on' : 'off'}
      data-animated-avatar-theme={resolvedTheme || undefined}
      role={canPoke ? 'button' : undefined}
      tabIndex={canPoke ? 0 : undefined}
      aria-label={canPoke ? alt || 'Poke avatar' : undefined}
      style={style}
      onPointerMove={
        staticFrame
          ? undefined
          : (event) => applyPointer(event.clientX, event.clientY, event.currentTarget)
      }
      onPointerLeave={
        staticFrame
          ? undefined
          : (event) => leaveIfOutsideRoot(event.nativeEvent, gazeRootFor(event.currentTarget))
      }
      onClick={canPoke ? onPoke : undefined}
      onKeyDown={canPoke ? onPokeKey : undefined}
    >
      <svg
        ref={svgRef}
        className="os-animated-avatar__svg"
        viewBox={BANG_VIEWBOX}
        role="img"
        aria-hidden={alt ? undefined : true}
        aria-label={alt || undefined}
        data-animated-avatar={shape}
        data-agent-id={agentId || undefined}
        data-avatar-theme={resolvedTheme || undefined}
        data-eye-state={eyeState}
        data-avatar-motion-state={motionState}
        data-compact={compact ? 'true' : 'false'}
        data-avatar-static={staticFrame ? 'true' : undefined}
        data-avatar-presentation={presentation}
        data-avatar-effect={effectKind}
        data-avatar-effect-phase={swish?.phase || 'face'}
        data-swish-yaw={swish ? swish.yaw.toFixed(2) : '0'}
        data-avatar-pulse={displayPulse || undefined}
        data-state-badge={badge ? effectKind : undefined}
        data-poke={poke || undefined}
        data-gag={snapshot.gag === 'none' ? undefined : snapshot.gag}
        data-meltdown={snapshot.meltdown === 'none' ? undefined : snapshot.meltdown}
        data-gag-feet={snapshot.feet ? 'true' : undefined}
        data-pose-yaw={pose.yaw.toFixed(2)}
        data-pose-pitch={pose.pitch.toFixed(2)}
        data-pose-roll={pose.roll.toFixed(2)}
        data-gaze-yaw={gaze.current.yaw.toFixed(2)}
        data-gaze-pitch={gaze.current.pitch.toFixed(2)}
        data-eye-left-cx={frame.leftEye ? frame.leftEye.centroidX.toFixed(2) : ''}
        data-eye-right-cx={frame.rightEye ? frame.rightEye.centroidX.toFixed(2) : ''}
      >
        <defs>
          <clipPath id={clipId}>
            {frame.outline.path ? (
              <path d={frame.outline.path} />
            ) : (
              <ellipse
                cx={frame.outline.cx}
                cy={frame.outline.cy}
                rx={frame.outline.rx}
                ry={frame.outline.ry}
              />
            )}
          </clipPath>
        </defs>

        {behindMarks.map((mark) => (
          <AvatarPropMark key={mark.id} mark={mark} />
        ))}

        <g data-avatar-effect-back style={{ opacity: badge ? 1 : effectOpacity }}>
          {backOrbit.map((dot) => (
            <circle
              key={`orbit-back-${dot.index}`}
              data-orbit-dot={dot.index}
              data-orbit-layer="back"
              cx={dot.x}
              cy={dot.y}
              r={dot.radius}
              fill={EYE_FILL}
              stroke="#f8fafc"
              strokeWidth={0.55}
              opacity={dot.opacity}
            />
          ))}
        </g>
        <g data-avatar-shape-seam={shape}>
          {frame.outline.path ? (
            <path data-avatar-outline d={frame.outline.path} fill={bodyFill} />
          ) : (
            <ellipse
              data-avatar-outline
              cx={frame.outline.cx}
              cy={frame.outline.cy}
              rx={frame.outline.rx}
              ry={frame.outline.ry}
              fill={bodyFill}
            />
          )}
          {stripes ? (
            <g
              data-avatar-stripes=""
              clipPath={`url(#${clipId})`}
              transform={`rotate(${pose.roll.toFixed(2)} ${frame.outline.cx.toFixed(2)} ${frame.outline.cy.toFixed(2)})`}
            >
              {[-0.46, 0, 0.46].map((band) => (
                <rect
                  key={band}
                  x={frame.outline.cx - frame.outline.rx}
                  y={frame.outline.cy + band * frame.outline.ry - 1.6}
                  width={frame.outline.rx * 2}
                  height={3.1}
                  fill={band === 0 ? '#f4c400' : '#1a1408'}
                  opacity={0.9}
                />
              ))}
            </g>
          ) : null}
          {snapshot.screenGlow ? (
            <ellipse
              data-screen-glow=""
              cx={frame.outline.cx + frame.outline.rx * 0.12}
              cy={frame.outline.cy + frame.outline.ry * 0.28}
              rx={frame.outline.rx * 0.42}
              ry={frame.outline.ry * 0.26}
              fill="#9ad7ff"
              opacity={0.38}
              clipPath={`url(#${clipId})`}
            />
          ) : null}
          {snapshot.hackWash ? (
            <ellipse
              data-hack-wash=""
              cx={frame.outline.cx}
              cy={frame.outline.cy}
              rx={frame.outline.rx * 0.94}
              ry={frame.outline.ry * 0.94}
              fill="#143d22"
              opacity={phase > 0.94 ? 0.05 : 0.62}
              clipPath={`url(#${clipId})`}
            />
          ) : null}
          <g data-avatar-theme-surface={resolvedTheme || 'none'} clipPath={`url(#${clipId})`}>
            {frame.themeSurface.map((patch, index) => (
              <path
                key={`theme-surface-${index}`}
                data-theme-surface-patch={index}
                data-theme-surface-kind={patch.kind || 'tangent'}
                d={patch.path}
                fill={patch.fill || 'none'}
              />
            ))}
          </g>
          <g data-avatar-eye-seat style={{ opacity: faceOpacity }}>
            {look.kind === 'spiral' && frame.eyeCenters.left ? (
              <SpiralEye center={frame.eyeCenters.left} phase={phase} />
            ) : frame.leftEye ? (
              <path data-eye="left" d={frame.leftEye.path} fill={eyeFill} />
            ) : null}
            {look.kind === 'spiral' && frame.eyeCenters.right ? (
              <SpiralEye center={frame.eyeCenters.right} phase={phase} />
            ) : frame.rightEye ? (
              <path data-eye="right" d={frame.rightEye.path} fill={eyeFill} />
            ) : null}
          </g>
        </g>

        {frontMarks.map((mark) => (
          <AvatarPropMark key={mark.id} mark={mark} />
        ))}

        <g data-avatar-effect-front style={{ opacity: badge ? 1 : effectOpacity }}>
          {frontOrbit.map((dot) => (
            <circle
              key={`orbit-front-${dot.index}`}
              data-orbit-dot={dot.index}
              data-orbit-layer="front"
              cx={dot.x}
              cy={dot.y}
              r={dot.radius}
              fill={EYE_FILL}
              stroke="#f8fafc"
              strokeWidth={0.55}
              opacity={dot.opacity}
            />
          ))}
          {progress ? (
            <>
              <circle
                data-progress-ring
                cx={progress.cx}
                cy={progress.cy}
                r={progress.radius}
                fill="none"
                stroke={color}
                strokeOpacity={0.35}
                strokeWidth={1.45}
              />
              {progress.arcPath ? (
                <path
                  data-progress-arc
                  d={progress.arcPath}
                  fill="none"
                  stroke={color}
                  strokeWidth={2.35}
                  strokeLinecap="round"
                />
              ) : null}
            </>
          ) : null}
          {radar.map((ring) => (
            <circle
              key={`radar-${ring.index}`}
              data-radar-ring={ring.index}
              cx={ring.cx}
              cy={ring.cy}
              r={ring.radius}
              fill="none"
              stroke={color}
              strokeOpacity={ring.opacity}
              strokeWidth={ring.stroke}
            />
          ))}
          {bang ? (
            <g data-bang-mark className="os-animated-avatar__bang" opacity={bang.opacity}>
              {bang.bar ? <path data-bang-bar d={bang.bar.path} fill={bang.fill} /> : null}
              {bang.dot ? <path data-bang-dot d={bang.dot.path} fill={bang.fill} /> : null}
            </g>
          ) : null}
        </g>
        <g data-avatar-packets>
          {send ? (
            <circle
              data-packet="send"
              cx={send.x}
              cy={send.y}
              r={send.radius}
              fill={color}
              opacity={send.opacity}
            />
          ) : null}
          {receive ? (
            <>
              <circle
                data-packet="receive"
                cx={receive.x}
                cy={receive.y}
                r={receive.radius}
                fill={color}
                opacity={receive.opacity}
              />
              {receive.absorb > 0 ? (
                <circle
                  data-packet-absorb
                  cx={frame.outline.cx}
                  cy={frame.outline.cy}
                  r={frame.outline.rx * (1 + receive.absorb * 0.45)}
                  fill="none"
                  stroke={color}
                  strokeOpacity={1 - receive.absorb}
                  strokeWidth={1.4}
                />
              ) : null}
            </>
          ) : null}
        </g>
      </svg>
    </div>
  )
}

export { AnimatedAvatar }

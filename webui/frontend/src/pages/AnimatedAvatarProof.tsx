/**
 * Isolated review harness for the animated avatar: named poses, a live hover
 * tile, a shape×colour grid, and a 30-face rail strip. Not a product surface.
 */
import { useEffect, useMemo } from 'react'
import AnimatedAvatar from '../components/AnimatedAvatar'
import type { ActiveGag } from '../lib/animatedAvatar/gags'
import { POSE_PRESETS } from '../lib/animatedAvatar/render'
import { AVATAR_BODY_SHAPES } from '../lib/animatedAvatar/shapes'
import { REST_POSE } from '../lib/animatedAvatar/types'
import { ANIMATED_AVATAR_PROOF_PATH } from './proofPaths'
import type { AvatarMotionState, Pose } from '../lib/animatedAvatar/types'

export { ANIMATED_AVATAR_PROOF_PATH } from './proofPaths'

const COLORS = ['#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#a855f7', '#ffffff']
const GRID_COLOURS = ['#4f46e5', '#d97706', '#059669', '#e11d48']

const GAG_FRAMES = [
  'phone',
  'watch',
  'squint',
  'foot-tap',
  'hack',
  'dizzy',
  'yawn',
  'flex',
  'cross',
  'spin',
  'spiral',
] as const

function readSearch(): { pose: string; theme: 'dark' | 'light'; gag: string; stripes: boolean } {
  if (typeof window === 'undefined') return { pose: 'idle', theme: 'dark', gag: '', stripes: false }
  const params = new URLSearchParams(window.location.search)
  const pose = params.get('pose') || 'idle'
  const theme = params.get('theme') === 'light' ? 'light' : 'dark'
  const gag = params.get('gag') || ''
  const stripes = params.get('stripes') === '1'
  return { pose, theme, gag, stripes }
}

function stateForGag(gag: string): AvatarMotionState {
  if (gag === 'squint' || gag === 'cross' || gag === 'spin' || gag === 'spiral') return 'working'
  if (gag === 'flex') return 'done'
  return 'idle'
}

function phaseForGag(gag: string): number {
  if (gag === 'foot-tap') return 0.25
  if (gag === 'spin' || gag === 'dizzy') return 0.2
  if (gag === 'spiral') return 0.33
  if (gag === 'cross') return 0.4
  if (gag === 'yawn') return 0.62
  return 0.48
}

function stateForPose(pose: string): AvatarMotionState {
  if (pose === 'thinking' || pose === 'orbit' || pose === 'mid-swish') return 'thinking'
  if (pose === 'failed' || pose === 'bang') return 'failed'
  if (pose === 'working' || pose === 'radar') return 'working'
  if (pose === 'streaming' || pose === 'progress') return 'streaming'
  return 'idle'
}

function GagFace({
  gag,
  size,
  stripes,
  stage = false,
}: {
  gag: ActiveGag
  size: 'xs' | 'sm' | 'xl'
  stripes: boolean
  stage?: boolean
}) {
  return (
    <AnimatedAvatar
      agentId={`gag-${gag}-${size}${stage ? '-stage' : ''}`}
      color="#ef4444"
      size={size}
      state={stateForGag(gag)}
      frozen
      frozenPose={REST_POSE}
      frozenGag={gag}
      frozenGagPhase={phaseForGag(gag)}
      stripes={stripes}
      awaitingUser={gag === 'foot-tap' || gag === 'phone' || gag === 'watch'}
      style={stage ? { width: 180, height: 180 } : undefined}
    />
  )
}

export default function AnimatedAvatarProof() {
  const { pose, theme, gag, stripes } = useMemo(readSearch, [])
  const frozenPose: Pose | undefined = POSE_PRESETS[pose]
  const liveHover = pose === 'idle' && !gag
  const liveWorking = (pose === 'working' || pose === 'radar') && !gag
  const liveLoop = liveHover || liveWorking
  const gagFrame = (GAG_FRAMES as readonly string[]).includes(gag) ? (gag as ActiveGag) : null

  useEffect(() => {
    const previous = document.documentElement.getAttribute('data-theme')
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.style.backgroundColor = theme === 'light' ? '#f4f4f5' : '#0c0c0c'
    return () => {
      if (previous) document.documentElement.setAttribute('data-theme', previous)
    }
  }, [theme])

  return (
    <div
      className="os-app-viewport-min bg-base-200 p-4 text-base-content"
      data-testid="animated-avatar-proof"
      data-theme={theme}
    >
      <p className="text-xs font-semibold uppercase tracking-wide text-base-content/60">
        Animated avatar proof
      </p>
      <p className="mt-1 font-mono text-xs" data-testid="animated-avatar-proof-url">
        {ANIMATED_AVATAR_PROOF_PATH}?pose={pose}&theme={theme}
        {gagFrame ? `&gag=${gagFrame}` : ''}
        {stripes ? '&stripes=1' : ''}
      </p>

      {gagFrame ? (
        <div className="mt-6 grid max-w-full gap-4" data-testid="gag-surfaces">
          <div
            data-surface="rail"
            className="flex min-w-0 max-w-full items-center gap-2 rounded-xl bg-base-100 p-2"
          >
            <GagFace gag={gagFrame} size="sm" stripes={stripes} />
            <span className="min-w-0 truncate text-sm">Rail row</span>
          </div>
          <div
            data-surface="header"
            className="flex min-w-0 max-w-full items-center gap-2 rounded-full bg-base-100 px-3 py-1"
          >
            <GagFace gag={gagFrame} size="sm" stripes={stripes} />
            <span className="min-w-0 truncate text-sm">Header pill</span>
          </div>
          <div data-surface="bubble" className="flex min-w-0 max-w-full items-start gap-2">
            <GagFace gag={gagFrame} size="xs" stripes={stripes} />
            <div className="min-w-0 rounded-2xl bg-base-100 px-3 py-2 text-sm">Chat bubble</div>
          </div>
          <div data-surface="stage" className="flex max-w-full justify-center py-4">
            <GagFace gag={gagFrame} size="xl" stripes={stripes} stage />
          </div>
        </div>
      ) : null}

      {gagFrame ? null : (
        <div className="mt-6 flex flex-wrap items-end gap-6">
          <div
            data-testid="animated-avatar-hover-tile"
            data-animated-gaze-root=""
            className="flex h-24 w-24 items-center justify-center rounded-2xl bg-base-100"
          >
            <AnimatedAvatar
              agentId="hover"
              color="#ef4444"
              size="xl"
              state={stateForPose(pose)}
              frozen={!liveLoop}
              frozenPose={liveLoop ? undefined : frozenPose}
              posePreset={liveLoop ? undefined : pose}
              clockMs={pose === 'mid-swish' ? 200 : undefined}
            />
          </div>
          {Object.keys(POSE_PRESETS).map((name, index) => (
            <div key={name} className="flex flex-col items-center gap-2">
              <AnimatedAvatar
                agentId={`preset-${name}`}
                color={COLORS[index % COLORS.length]}
                size="xl"
                state={stateForPose(name)}
                frozen
                posePreset={name}
              />
              <span className="text-xs text-base-content/70">{name}</span>
            </div>
          ))}
        </div>
      )}

      <h2 className="mt-10 text-sm font-semibold">Shape × colour</h2>
      <div
        className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4"
        data-testid="animated-avatar-shape-grid"
      >
        {AVATAR_BODY_SHAPES.map((shape) =>
          GRID_COLOURS.map((colour, index) => (
            <div
              key={`${shape}-${colour}`}
              className="flex flex-col items-center gap-2"
              data-avatar-proof-cell={`${shape}-${colour}`}
            >
              <AnimatedAvatar
                agentId={`grid-${shape}-${index}`}
                color={colour}
                shape={shape}
                size="xl"
                state="idle"
                frozen
              />
              <span className="text-xs text-base-content/70">
                {shape} {colour}
              </span>
            </div>
          )),
        )}
      </div>

      <h2 className="mt-10 text-sm font-semibold">Bee, idle, and bang</h2>
      <div className="mt-3 flex flex-wrap gap-4" data-testid="animated-avatar-shape-states">
        {AVATAR_BODY_SHAPES.map((shape) => (
          <div key={`${shape}-states`} className="flex items-end gap-3">
            <AnimatedAvatar
              agentId={`bee-${shape}`}
              color="#d97706"
              shape={shape}
              theme="bee"
              size="lg"
              state="idle"
              frozen
            />
            <AnimatedAvatar
              agentId={`idle-${shape}`}
              color="#4f46e5"
              shape={shape}
              size="lg"
              state="idle"
              frozen
            />
            <AnimatedAvatar
              agentId={`bang-${shape}`}
              color="#3b82f6"
              shape={shape}
              size="lg"
              state="failed"
              frozen
            />
          </div>
        ))}
      </div>

      <h2 className="mt-10 text-sm font-semibold">Thirty rail faces</h2>
      <div
        className="mt-3 flex flex-wrap gap-2"
        data-testid="animated-avatar-perf-rail"
      >
        {Array.from({ length: 30 }, (_, index) => (
          <AnimatedAvatar
            key={index}
            agentId={`rail-${index}`}
            color={COLORS[index % COLORS.length]}
            size="sm"
            state="idle"
          />
        ))}
      </div>
    </div>
  )
}

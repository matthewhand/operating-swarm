export type EyeExpression = 'neutral' | 'inspect' | 'sad' | 'happy' | 'surprised'

export type AvatarMotionState =
  | 'idle'
  | 'thinking'
  | 'streaming'
  | 'working'
  | 'done'
  | 'failed'

export type AnimatedAvatarsPreference = 'on' | 'calm' | 'off'

export type AnimatedAvatarMode = 'on' | 'calm' | 'off' | 'static'

export type AvatarMorph = 'dots' | null

export interface EulerPose {
  pitch: number
  yaw: number
  roll: number
}

export interface Pose {
  pitch: number
  yaw: number
  roll: number
  offsetX: number
  offsetY: number
  squashX: number
  squashY: number
  zoom: number
  lids: number
  expression: EyeExpression
  morph?: AvatarMorph
}

export interface Vec3 {
  x: number
  y: number
  z: number
}

export interface Vec2 {
  x: number
  y: number
}

export interface Keyframe<T> {
  at: number
  value: T
  ease?: [number, number, number, number]
}

export interface Clip {
  id: string
  durationMs: number
  morph?: AvatarMorph
  rotation: Keyframe<EulerPose>[]
  position: Keyframe<{ x: number; y: number }>[]
  squash: Keyframe<{ sx: number; sy: number }>[]
  zoom: Keyframe<number>[]
  lids: Keyframe<number>[]
  expression: Keyframe<EyeExpression>[]
}

export interface ProjectedEye {
  path: string
  centroidX: number
  centroidY: number
  points: Vec2[]
}

export interface ThemeSurfacePatch {
  path: string
  centroidX: number
  centroidY: number
  points: Vec2[]
  fill?: string
  kind?: ThemeSurfaceSpec['kind']
}

export type ThemeSurfaceSpec =
  | { kind: 'tangent'; anchor: Vec3; local: Vec2[]; fill?: string }
  | { kind: 'latitude-band'; y0: number; y1: number; fill?: string }

export interface SphereOutline {
  cx: number
  cy: number
  rx: number
  ry: number
  path?: string
  kind?: 'ellipse' | 'path'
}

export interface SphereFrame {
  outline: SphereOutline
  leftEye: ProjectedEye | null
  rightEye: ProjectedEye | null
  /** Per-theme bands/overlays. Bee paints latitude stripes; other themes stay empty. */
  themeSurface: ThemeSurfacePatch[]
  /** Anchor centres even when the eye shape itself is replaced. */
  eyeCenters: { left: Vec2 | null; right: Vec2 | null }
  pose: Pose
}

export const VIEWBOX = 40
export const SPHERE_RADIUS = 16
export const REST_POSE: Pose = {
  pitch: 0,
  yaw: 0,
  roll: 0,
  offsetX: 0,
  offsetY: 0,
  squashX: 1,
  squashY: 1,
  zoom: 1,
  lids: 0,
  expression: 'neutral',
}

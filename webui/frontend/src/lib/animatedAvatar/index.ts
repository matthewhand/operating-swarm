export type {
  AnimatedAvatarMode,
  AnimatedAvatarsPreference,
  AvatarMotionState,
  Pose,
} from './types'
export { pointerToGaze, dampToward } from './gaze'
export { shouldHandlePoke, shouldRenderAnimatedSphere } from './eligibility'
export {
  ANIMATED_AVATARS_STORAGE_KEY,
  loadAnimatedAvatarsPreference,
  resolveAnimatedAvatarMode,
  saveAnimatedAvatarsPreference,
  useAnimatedAvatarMode,
  useAnimatedAvatarsPreference,
} from './preference'
export {
  BEE_LATITUDE_BANDS,
  BEE_SPHERE_STRIPE,
  POSE_PRESETS,
  projectLatitudeBand,
  projectLatitudeBandOn,
  projectSurfacePatch,
  projectSurfacePatchOn,
  projectThemeSurface,
  renderBodyFrame,
  renderSphereFrame,
  themeSurfacePatches,
} from './render'
export {
  BODY_COLOUR_PALETTE,
  contrastRatio,
  defaultBodyColour,
  resolveBodyColour,
} from './palette'
export { themeColourPack } from './themePack'
export {
  AVATAR_BODY_SHAPES,
  DEFAULT_AVATAR_BODY_SHAPE,
  defaultBodyShape,
  resolveBodyShape,
  shapeSurfaceMotion,
} from './shapes'
export {
  markAvatarBodyShapeMigrated,
  migrateLocalBodyShapeToProfile,
  peekAvatarBodyShape,
  resetAvatarBodyLooks,
  saveAvatarBodyShape,
  useAvatarBodyShape,
} from './bodyLook'
export {
  UNMAPPED_SPEC_STATES,
  avatarNeedsAnimationLoop,
  pointerPaintsGaze,
  clipsForMotionState,
  isCompactAvatar,
  mapAvatarMotionState,
} from './states'
export { AVATAR_SIZE_PX, sizeToPx } from './sizes'
export {
  effectForMotionState,
  presentationFromMode,
  pulseForStateChange,
  resolveEffectPresentation,
} from './effects'
export type { AvatarEffectKind, AvatarPulse, EffectPresentation } from './effects'
export {
  FACE_HOLD_MS,
  SWISH_MAX_MS,
  SWISH_MIN_MS,
  effectHoldMs,
  sampleSwishTimeline,
  swishClockAtYaw,
  swishDirection,
  swishDurationMs,
} from './swish'
export { ORBIT_DOT_COUNT, ORBIT_PERIOD_MS, orbitDotsAt } from './orbit'
export {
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
  RADAR_PERIOD_MS,
  bangAt,
  bangInkForBody,
  eyeInkForBody,
  mixHexToward,
  progressRingAt,
  radarRingsAt,
  receivePacketAt,
  sendPacketAt,
} from './overlays'
export { setAvatarEffectDebug } from './debug'

/**
 * Avatar theme preference (REQ-155 / #801 / REQ-828).
 * Settings installs a set of themes; each agent picks from that set.
 * Persist is best-effort localStorage, same contract as the rail hostname override.
 */

import { GITHUB_REPO } from './githubRelease'
import { hashAgentId } from './blobAvatar'
import { SPRITE_AVATAR_THEME_IDS, isSpriteAvatarTheme } from './spriteAvatar'

export const AVATAR_THEME_STORAGE_KEY = 'swarm_avatar_theme'
export const AVATAR_THEME_SET_EVENT = 'swarm:set-avatar-theme'
export const AVATAR_THEMES_ENABLED_KEY = 'swarm_avatar_themes_enabled'
export const AVATAR_THEMES_ENABLED_EVENT = 'swarm:set-avatar-themes-enabled'

/** REQ-194 key. Active since Phase 1; kept exported for back-compat with the
 * pre-Phase-1 disabled picker stub. */
export const ROBOT3D_THEME_RESERVED = 'robot3d'
export const ROBOT3D_ADR_HREF =
  `https://github.com/${GITHUB_REPO}/blob/main/docs/adr/008-3d-robot-avatar-theme.md`

export const FACE_AVATAR_THEMES = ['blobs', 'bland', 'default', 'bee', 'robot3d', 'animated', ...SPRITE_AVATAR_THEME_IDS] as const
export const ROBOT_PACK_THEME_IDS = [
  'chassis',
  'pixel',
  'glyph',
  'orb',
  'antenna',
  'cube',
  'mask',
  'beetle',
  'ghost',
  'crystal',
] as const

export const AVATAR_THEMES = [...FACE_AVATAR_THEMES, ...ROBOT_PACK_THEME_IDS] as const
export type AvatarTheme = (typeof AVATAR_THEMES)[number]

const THEME_SET = new Set<string>(AVATAR_THEMES)

export const AVATAR_THEME_FAMILY_IDS = ['bee', 'blobs', 'bland', 'robot3d', 'robots', 'animated', ...SPRITE_AVATAR_THEME_IDS] as const
export type AvatarThemeFamily = (typeof AVATAR_THEME_FAMILY_IDS)[number]

const ROBOT_PACK_AVATARS: { id: AvatarTheme; label: string }[] = [
  { id: 'chassis', label: 'Chassis' },
  { id: 'pixel', label: 'Pixel' },
  { id: 'glyph', label: 'Glyph' },
  { id: 'orb', label: 'Orb' },
  { id: 'antenna', label: 'Antenna' },
  { id: 'cube', label: 'Cube' },
  { id: 'mask', label: 'Mask' },
  { id: 'beetle', label: 'Beetle' },
  { id: 'ghost', label: 'Ghost' },
  { id: 'crystal', label: 'Crystal' },
]

/** Installable themes. Robot bodies are avatars inside the Robots theme, not themes. */
export const AVATAR_THEME_FAMILIES: {
  id: AvatarThemeFamily
  label: string
  avatars: { id: AvatarTheme; label: string }[]
}[] = [
  { id: 'rover', label: 'Rover', avatars: [{ id: 'rover', label: 'Rover' }] },
  { id: 'vela', label: 'Vela', avatars: [{ id: 'vela', label: 'Vela' }] },
  { id: 'prism', label: 'Prism', avatars: [{ id: 'prism', label: 'Prism' }] },
  { id: 'torque', label: 'Torque', avatars: [{ id: 'torque', label: 'Torque' }] },
  { id: 'inky', label: 'Inky', avatars: [{ id: 'inky', label: 'Inky' }] },
  { id: 'vampire-squid', label: 'Vampire squid', avatars: [{ id: 'vampire-squid', label: 'Vampire squid' }] },
  { id: 'bobtail-squid', label: 'Bobtail squid', avatars: [{ id: 'bobtail-squid', label: 'Bobtail squid' }] },
  { id: 'bee', label: 'Bee', avatars: [{ id: 'bee', label: 'Bee' }] },
  { id: 'blobs', label: 'Blobs', avatars: [{ id: 'blobs', label: 'Blobs' }] },
  { id: 'bland', label: 'Default', avatars: [{ id: 'bland', label: 'Default' }] },
  { id: 'robot3d', label: '3D robot', avatars: [{ id: 'robot3d', label: '3D robot' }] },
  { id: 'animated', label: 'Animated sphere', avatars: [{ id: 'animated', label: 'Animated sphere' }] },
  { id: 'robots', label: 'Robots', avatars: ROBOT_PACK_AVATARS },
]

/** Curated everyday looks. Older families remain readable and selectable under
 * Legacy looks so stored assignments and installed packs never silently change. */
export const FEATURED_AVATAR_FAMILIES: readonly AvatarThemeFamily[] = [...SPRITE_AVATAR_THEME_IDS, 'blobs', 'bee']
export const LEGACY_AVATAR_FAMILIES: readonly AvatarThemeFamily[] =
  AVATAR_THEME_FAMILY_IDS.filter((id) => !FEATURED_AVATAR_FAMILIES.includes(id))

export const INSTALLABLE_AVATAR_THEMES = AVATAR_THEME_FAMILIES.flatMap((family) =>
  family.avatars.map((avatar) => ({ id: avatar.id, label: avatar.label })),
)

export function isAvatarTheme(value: unknown): value is AvatarTheme {
  return typeof value === 'string' && THEME_SET.has(value)
}

export function isRobotPackTheme(value: string): boolean {
  return (ROBOT_PACK_THEME_IDS as readonly string[]).includes(value)
}

export function isAvatarThemeFamily(value: unknown): value is AvatarThemeFamily {
  return typeof value === 'string' && (AVATAR_THEME_FAMILY_IDS as readonly string[]).includes(value)
}

export function familyForAvatarTheme(theme: AvatarTheme): AvatarThemeFamily {
  if (isRobotPackTheme(theme)) return 'robots'
  if (theme === 'default' || theme === 'bland') return 'bland'
  if (theme === 'blobs') return 'blobs'
  if (theme === 'bee') return 'bee'
  if (isSpriteAvatarTheme(theme)) return theme
  if (theme === 'robot3d') return 'robot3d'
  if (theme === 'animated') return 'animated'
  return 'robots'
}

export function avatarsForFamily(
  family: AvatarThemeFamily,
): { id: AvatarTheme; label: string }[] {
  return AVATAR_THEME_FAMILIES.find((item) => item.id === family)?.avatars ?? []
}

export function expandAvatarFamilies(families: AvatarThemeFamily[]): AvatarTheme[] {
  const out: AvatarTheme[] = []
  const seen = new Set<AvatarTheme>()
  for (const id of families) {
    const family = AVATAR_THEME_FAMILIES.find((item) => item.id === id)
    if (!family) continue
    for (const avatar of family.avatars) {
      if (seen.has(avatar.id)) continue
      seen.add(avatar.id)
      out.push(avatar.id)
    }
  }
  return out
}

export function uniqueAvatarFamilies(themes: AvatarTheme[]): AvatarThemeFamily[] {
  const seen = new Set<AvatarThemeFamily>()
  const out: AvatarThemeFamily[] = []
  for (const theme of themes) {
    const family = familyForAvatarTheme(theme)
    if (seen.has(family)) continue
    seen.add(family)
    out.push(family)
  }
  return out
}

export function normalizeAvatarFamily(value: unknown): AvatarThemeFamily | null {
  if (isAvatarThemeFamily(value)) return value
  const theme = normalizeAvatarTheme(value)
  return theme ? familyForAvatarTheme(theme) : null
}

/** Factory default stays Blobs (#820): existing users are not switched to Bee.
 * Bee and the other packs are optional installs — never auto-applied. */
export function defaultAvatarTheme(): AvatarTheme {
  return 'blobs'
}

export function normalizeAvatarTheme(value: unknown): AvatarTheme | null {
  if (value === 'default') return 'bland'
  return isAvatarTheme(value) ? value : null
}

export function loadAvatarTheme(): AvatarTheme {
  try {
    const stored = localStorage.getItem(AVATAR_THEME_STORAGE_KEY)
    const normalized = normalizeAvatarTheme(stored)
    if (normalized) return normalized
  } catch {
    /* storage unavailable */
  }
  return defaultAvatarTheme()
}

export function saveAvatarTheme(value: string): AvatarTheme {
  const next = normalizeAvatarTheme(value) ?? defaultAvatarTheme()
  try {
    if (next === defaultAvatarTheme()) {
      localStorage.removeItem(AVATAR_THEME_STORAGE_KEY)
    } else {
      localStorage.setItem(AVATAR_THEME_STORAGE_KEY, next)
    }
    ensureThemeEnabled(next)
  } catch {
    /* persistence is best-effort */
  }
  dispatchAvatarTheme(next)
  return next
}

export function dispatchAvatarTheme(theme: AvatarTheme): void {
  try {
    window.dispatchEvent(new CustomEvent<AvatarTheme>(AVATAR_THEME_SET_EVENT, { detail: theme }))
  } catch {
    /* window unavailable */
  }
}

function sanitizeFamilies(parsed: unknown): AvatarThemeFamily[] {
  if (!Array.isArray(parsed)) return []
  const seen = new Set<AvatarThemeFamily>()
  const out: AvatarThemeFamily[] = []
  for (const item of parsed) {
    const family = normalizeAvatarFamily(item)
    if (!family || seen.has(family)) continue
    seen.add(family)
    out.push(family)
  }
  return out
}

export function loadEnabledAvatarFamilies(): AvatarThemeFamily[] {
  try {
    const stored = localStorage.getItem(AVATAR_THEMES_ENABLED_KEY)
    if (stored) {
      const families = sanitizeFamilies(JSON.parse(stored))
      if (families.length) return families
    }
  } catch {
    /* storage unavailable or invalid JSON */
  }
  return uniqueAvatarFamilies([loadAvatarTheme()])
}

function dispatchEnabledAvatarThemes(themes: AvatarTheme[]): void {
  try {
    window.dispatchEvent(
      new CustomEvent<AvatarTheme[]>(AVATAR_THEMES_ENABLED_EVENT, { detail: themes }),
    )
  } catch {
    /* window unavailable */
  }
}

/** When the enabled key is unset, derive from the global theme so existing
 * single-theme users keep their look. Default / empty global → blobs. */
export function loadEnabledAvatarThemes(): AvatarTheme[] {
  return expandAvatarFamilies(loadEnabledAvatarFamilies())
}

export function saveEnabledAvatarThemes(values: unknown): AvatarTheme[] {
  const families = sanitizeFamilies(values)
  const enabledFamilies = families.length
    ? families
    : [familyForAvatarTheme(defaultAvatarTheme())]
  try {
    localStorage.setItem(AVATAR_THEMES_ENABLED_KEY, JSON.stringify(enabledFamilies))
  } catch {
    /* persistence is best-effort */
  }
  const enabled = expandAvatarFamilies(enabledFamilies)
  dispatchEnabledAvatarThemes(enabled)
  const global = loadAvatarTheme()
  if (enabled.length === 1 || !enabled.includes(global)) {
    saveAvatarTheme(enabled[0])
  }
  return enabled
}

function ensureThemeEnabled(theme: AvatarTheme): void {
  try {
    if (localStorage.getItem(AVATAR_THEMES_ENABLED_KEY) === null) return
    const families = loadEnabledAvatarFamilies()
    const family = familyForAvatarTheme(theme)
    if (families.includes(family)) return
    saveEnabledAvatarThemes([...families, family])
  } catch {
    /* persistence is best-effort */
  }
}

export function toggleEnabledAvatarTheme(id: string, on?: boolean): AvatarTheme[] {
  const families = loadEnabledAvatarFamilies()
  const family = normalizeAvatarFamily(id)
  if (!family) return expandAvatarFamilies(families)
  const has = families.includes(family)
  const enable = on ?? !has
  if (enable && !has) return saveEnabledAvatarThemes([...families, family])
  if (!enable && has) {
    if (families.length === 1) return expandAvatarFamilies(families)
    return saveEnabledAvatarThemes(families.filter((item) => item !== family))
  }
  return expandAvatarFamilies(families)
}

/**
 * #563: what an agent gets when it has no explicit look — a specific family,
 * or `mixed` (deal unique looks from the installed set, REQ-842). `mixed` is
 * the default so an upgrade keeps every existing distribution.
 */
export const AVATAR_DEFAULT_THEME_KEY = 'swarm_avatar_theme_default'
export type AvatarThemeChoice = AvatarThemeFamily | 'mixed'
export const DEFAULT_AVATAR_THEME_CHOICE: AvatarThemeChoice = 'mixed'

export function loadAvatarThemeChoice(): AvatarThemeChoice {
  try {
    const stored = localStorage.getItem(AVATAR_DEFAULT_THEME_KEY)
    if (stored === 'mixed') return 'mixed'
    const family = normalizeAvatarFamily(stored)
    if (family) return family
  } catch {
    /* storage unavailable */
  }
  return DEFAULT_AVATAR_THEME_CHOICE
}

export function saveAvatarThemeChoice(
  choice: AvatarThemeChoice,
): { choice: AvatarThemeChoice } {
  try {
    if (choice === DEFAULT_AVATAR_THEME_CHOICE) {
      localStorage.removeItem(AVATAR_DEFAULT_THEME_KEY)
    } else {
      localStorage.setItem(AVATAR_DEFAULT_THEME_KEY, choice)
    }
  } catch {
    /* persistence is best-effort */
  }
  return { choice: loadAvatarThemeChoice() }
}

/** Per-agent (if still installed) → the sole enabled theme → global if installed → first enabled. */
export function resolveAvatarTheme(
  perAgent?: string | null,
  enabled: AvatarTheme[] = loadEnabledAvatarThemes(),
  global: AvatarTheme = loadAvatarTheme(),
): AvatarTheme {
  const installed = enabled.length ? enabled : [defaultAvatarTheme()]
  const per = normalizeAvatarTheme(perAgent ?? null)
  if (per && installed.includes(per)) return per
  if (installed.length === 1) return installed[0]
  if (installed.includes(global)) return global
  return installed[0] ?? defaultAvatarTheme()
}

/** Sole remaining enabled theme, else brand default if still installed, else first enabled. */
export function fallbackEnabledAvatarTheme(enabled: AvatarTheme[]): AvatarTheme {
  const installed = enabled.length ? enabled : [defaultAvatarTheme()]
  if (installed.length === 1) return installed[0]
  const def = defaultAvatarTheme()
  return installed.includes(def) ? def : installed[0]
}

/** Rewrite per-agent packs that are no longer installed (REQ-841). Same object if unchanged. */
export function stripDisabledAvatarThemes(
  byAgent: Record<string, AvatarTheme>,
  enabled: AvatarTheme[],
): Record<string, AvatarTheme> {
  const installed = enabled.length ? enabled : [defaultAvatarTheme()]
  const fallback = fallbackEnabledAvatarTheme(installed)
  let changed = false
  const next: Record<string, AvatarTheme> = {}
  for (const [agentId, theme] of Object.entries(byAgent)) {
    if (installed.includes(theme)) {
      next[agentId] = theme
    } else {
      next[agentId] = fallback
      changed = true
    }
  }
  return changed ? next : byAgent
}

/*
 * Eye animation styles for the working/waiting indicator.
 *
 * Until now there was exactly one: a vertical bounce, shared as a stagger of
 * animation-delays over a single keyframe. Three dots that each run their own
 * timeline stay phase-locked only because the delays happen to be right - they
 * are three animations that happen to line up, not one gesture.
 *
 * `spiral` is the different mechanism, and the distinction is the design point.
 * The three dots are placed on a circle and ONE animation rotates the
 * CONTAINER, so they cannot drift apart. Animating each dot around the shared
 * centre would accumulate phase error across three independent timelines.
 * `pulse` also animates each dot independently, but it is a breathing scale
 * rather than a positional cycle, so the trio reads as one organism swelling
 * and settling instead of three things moving in sequence.
 *
 * Positions live here, as numbers in one table, because the indicator renders
 * twice: as HTML over the CSS-gradient and remote faces, and as SVG inside the
 * blob face. Two hand-written copies of the same coordinates is the defect this
 * table exists to prevent.
 */

/** The face box is a 40-unit square in every avatar's viewBox; centre (20,20). */
export const EYE_FACE_UNITS = 40

/**
 * One dot, in face-box user units. The same numbers drive `cx`/`cy`/`r` in SVG
 * and percentages of the box in HTML (x2.5 for a coordinate, x5 for a diameter,
 * since 100/40).
 */
export interface EyeDotPlacement {
  cx: number
  cy: number
  r: number
}

export const EYE_ANIMATION_STYLES = ['bounce', 'spiral', 'pulse'] as const
export type EyeAnimationStyle = (typeof EYE_ANIMATION_STYLES)[number]

export const EYE_ANIMATION_LABELS: Record<EyeAnimationStyle, string> = {
  bounce: 'Bouncing dots',
  spiral: 'Spiral orbit',
  pulse: 'Pulse',
}

/**
 * Orbit radius for `spiral`, in face-box units.
 *
 * The dots must clear the body outline at every point of the rotation, or they
 * clip at the extremes. The narrowest blob outline is `roundedRect`, whose
 * half-extent is 13.6 units; a 2.1-unit dot at an 8.4-unit orbit reaches 10.5,
 * leaving 3.1 units of clearance - about 2.5px at the 32px seat tier, and the
 * same ratio at every size because the box scales.
 */
const SPIRAL_ORBIT = 8.4

/** cos/sin of 120 degrees apart on the orbit, so the table below reads literal. */
const SPIRAL_COS = 0.866
const SPIRAL_SIN = 0.5

/**
 * The dot layout each style animates *from*. Every style needs a rest
 * arrangement, including under `prefers-reduced-motion`, where the arrangement
 * stays and only the motion goes.
 */
export const EYE_ANIMATION_PLACEMENT: Record<
  EyeAnimationStyle,
  readonly EyeDotPlacement[]
> = {
  /* The original bounce: a level row across the middle. Unchanged, because
     bouncing dots are the behaviour existing seats already have. */
  bounce: [
    { cx: 14.5, cy: 20, r: 2.1 },
    { cx: 20, cy: 20, r: 2.1 },
    { cx: 25.5, cy: 20, r: 2.1 },
  ],
  /* A triad on the orbit: one dot at the top, two at the lower corners. */
  spiral: [
    { cx: 20, cy: 20 - SPIRAL_ORBIT, r: 2.1 },
    { cx: 20 + SPIRAL_ORBIT * SPIRAL_COS, cy: 20 + SPIRAL_ORBIT * SPIRAL_SIN, r: 2.1 },
    { cx: 20 - SPIRAL_ORBIT * SPIRAL_COS, cy: 20 + SPIRAL_ORBIT * SPIRAL_SIN, r: 2.1 },
  ],
  /* A tighter row than bounce; the scale cycle does the work, not the spacing. */
  pulse: [
    { cx: 15.4, cy: 20, r: 2.1 },
    { cx: 20, cy: 20, r: 2.1 },
    { cx: 24.6, cy: 20, r: 2.1 },
  ],
}

export function isEyeAnimationStyle(value: unknown): value is EyeAnimationStyle {
  return (
    typeof value === 'string' &&
    (EYE_ANIMATION_STYLES as readonly string[]).includes(value)
  )
}

/**
 * The eye animation style a seat wears.
 *
 * Derived by hashing the seat's own id - not drawn at random, and not stored:
 *
 * - A random value computed during render is re-rolled on every render, and a
 *   face that changes under the user is the same class of churn-under-state-
 *   update defect as a render loop.
 * - Nothing is written to the store or to storage, so there is nothing to
 *   reconcile and no way for a re-render to disagree with the last one.
 * - The result is a pure function of the id string, so one agent wears the same
 *   style in the rail row and in the header pill, and the same again after a
 *   reload. An agent whose face changes on every refresh is worse than an agent
 *   with no variety at all.
 *
 * The seed is salted so the style does not correlate with the blob shape or the
 * blob rest pose, which hash the bare id.
 *
 * A caller may pin the style instead (preview tiles, and the seam a persisted
 * per-agent preference would slot into). Absent that, this is the answer.
 */
export function eyeAnimationStyleForAgent(
  seed: string | null | undefined,
): EyeAnimationStyle {
  const source = typeof seed === 'string' && seed.length > 0 ? seed : 'agent'
  const hash = hashAgentId(`${source}:eye-anim`)
  return EYE_ANIMATION_STYLES[hash % EYE_ANIMATION_STYLES.length]
}

/** Coerce a caller-supplied or stored style id, else fall back to the derived one. */
export function resolveEyeAnimationStyle(
  value: unknown,
  seed: string | null | undefined,
): EyeAnimationStyle {
  return isEyeAnimationStyle(value) ? value : eyeAnimationStyleForAgent(seed)
}

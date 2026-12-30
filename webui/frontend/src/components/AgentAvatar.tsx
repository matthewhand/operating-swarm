import { agentRole } from '../lib/agentRoles'
import { useRoleAvatarPolicy, resolveRoleAvatarTheme, roleTheme } from '../lib/roleAvatarDefaults'
import {
  Children,
  cloneElement,
  isValidElement,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import AnimatedAvatar from './AnimatedAvatar'
import SpriteAvatar from './SpriteAvatar'
import { isSpriteAvatarTheme } from '../lib/spriteAvatar'
import { SPRITE_AVATAR_PACKS } from '../lib/spriteAvatarPacks'
import { roverState } from '../lib/roverAvatar'
import { useAvatarAwaitingUser } from '../lib/animatedAvatar/attention'
import { useAvatarBodyShape } from '../lib/animatedAvatar/bodyLook'
import { shouldRenderAnimatedSphere } from '../lib/animatedAvatar/eligibility'
import { resolveBodyColour } from '../lib/animatedAvatar/palette'
import { useAnimatedAvatarMode } from '../lib/animatedAvatar/preference'
import { mapAvatarMotionState } from '../lib/animatedAvatar/states'
import { useActiveToolForAgent, useAgentTurnActive } from '../lib/agentTurns'
import { useGeneratedAvatar } from '../lib/agentAvatars'
// The seat identity size tier + WebGL decision are declared once.
import { SEAT_AVATAR_SIZE } from '../lib/seatAvatar'
import { avatarShapeClass, useAgentProfile } from '../lib/agentProfile'
import { beeSpecForAgent } from '../lib/beeAvatar'
import { hashAgentId } from '../lib/blobAvatar'
import { isGeneratedStillSrc } from '../lib/imageGenSettings'
import { auraPaletteForColor } from '../lib/auraPalette'
import { useAgentStore } from '../lib/agent-store'
import {
  isRobotPackTheme,
  resolveEyeAnimationStyle,
  type EyeAnimationStyle,
} from '../lib/avatarTheme'
import { useAvatarTheme, useEnabledAvatarThemes } from '../lib/useAvatarTheme'
import type { AgentStatus, AvatarEyes, AvatarTheme } from '../types/agent'
import BlobAvatar from './BlobAvatar'
import { AgentAvatarEyes } from './AgentAvatarEyes'
import BeeAvatar from './BeeAvatar'
import { Robot3DAvatar } from './Robot3DAvatar'
import { RobotAvatar } from './AgentSidebar/RobotAvatar'
import AgentThemePreviewDialog from './AgentThemePreviewDialog'
import { chooseThemeLabel } from './AgentThemeChooser'
import PersonaAvatarAccessories from './PersonaAvatarAccessories'
import {
  normalizePersonaAccessories,
  type PersonaAccessories,
} from '../lib/personaAvatars'

/**
 * Bland circular fallback — not the Bert-like default the seat theme owns.
 * Custom `src` wins; a broken image falls back here instead of a broken-icon.
 */
export const DEFAULT_AGENT_AVATAR_SRC =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" role="img" aria-hidden="true">
      <circle cx="20" cy="20" r="20" fill="#2a2a2a"/>
      <circle cx="20" cy="16" r="7" fill="#8a8a8a"/>
      <ellipse cx="20" cy="36" rx="12" ry="10" fill="#8a8a8a"/>
    </svg>`,
  )

export type AgentAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl'

const AVATAR_SIZE_PX: Record<AgentAvatarSize, number> = {
  xs: 24,
  sm: 32,
  md: 40,
  lg: 48,
  xl: 56,
}

export interface AgentAvatarProps {
  /** Custom face URL. Blank / missing / broken uses the themed default (or bland if selected in settings). */
  src?: string | null
  alt?: string
  size?: AgentAvatarSize
  className?: string
  agentId?: string | null
  role?: string | null
  active?: boolean
  /** When provided, only this conversation can animate the worker. */
  scopedActivity?: boolean
  /** Agent working/listen/error state — drives the 3D robot clips. */
  status?: AgentStatus
  /** ADR-008 §2: enable the WebGL pose-player (chat header only — one GL context). */
  gl?: boolean
  style?: CSSProperties
  /** Forced look (preview tiles). Skips per-agent / global resolve. */
  theme?: AvatarTheme
  /** Opt-in click-to-choose. Rail/pins stay false so left-click selects chat. */
  interactive?: boolean
  /**
   * Pin the working/waiting eye animation instead of deriving it from the
   * agent id. Omit it and the style is a pure function of `agentId`, so the
   * rail row and the header pill agree and a reload does not reshuffle the
   * fleet. A caller that rolls a value here would re-roll on every render,
   * which is the churn-under-state-update defect, not a look.
   */
  eyeAnimation?: EyeAnimationStyle | null
  /**
   * Persona avatar accessories (top hat, baseball cap, sunhat, glasses, monocle).
   * Scoped to internal API personas; preserves the base seat face identity.
   */
  accessories?: PersonaAccessories | null
  /**
   * Persona identity name when rendered for a blueprint internal persona.
   */
  persona?: string | null
}

export function resolveAgentAvatarSrc(src?: string | null): string {
  const trimmed = typeof src === 'string' ? src.trim() : ''
  return trimmed || DEFAULT_AGENT_AVATAR_SRC
}

export function agentAvatarKind(src?: string | null): 'custom' | 'default' {
  return resolveAgentAvatarSrc(src) === DEFAULT_AGENT_AVATAR_SRC ? 'default' : 'custom'
}

/**
 * Shared agent face for the rail tile, favourites large tiles, and the chat header.
 * Header may opt into click-to-choose. Rail and pins use the right-click
 * Choose theme item so left-click still selects and chats.
 * Unset or broken avatars resolve per-agent theme, then the sole enabled
 * theme, then the global default. Uploaded custom faces always win.
 * Generated stills apply on Bland/Default and stay unused while
 * Blobs or Bee is selected.
 */
export default function AgentAvatar({
  src,
  alt = '',
  // The default size tier is the shared seat contract, not a local
  // guess, so a call site that forgets `size` still renders the same face the
  // rail row does.
  size = SEAT_AVATAR_SIZE,
  className = '',
  agentId,
  role,
  active = false,
  status = 'idle',
  gl = false,
  style,
  theme: forcedTheme,
  interactive,
  scopedActivity,
  eyeAnimation,
  accessories,
  persona,
}: AgentAvatarProps) {
  const [broken, setBroken] = useState(false)
  const [open, setOpen] = useState(false)
  const globalTheme = useAvatarTheme()
  const enabled = useEnabledAvatarThemes()
  const perAgentTheme = useAgentStore((s) =>
    agentId ? s.avatarThemeByAgent[agentId] : undefined,
  )
  const packColor = useAgentStore((s) => {
    if (!agentId) return '#6366f1'
    return s.agents.find((agent) => agent.agent_id === agentId)?.color || '#6366f1'
  })
  const packEyes = useAgentStore(
    (s) => (agentId && s.avatarEyesByAgent[agentId]) || s.avatarEyes,
  )
  const policy = useRoleAvatarPolicy()
  const seat = useAgentStore(s=>s.agents.find(agent=>agent.agent_id===agentId))
  const mappedRole = role ?? agentRole({id:agentId,name:seat?.name,role:seat?.role})
  const theme = forcedTheme ?? resolveRoleAvatarTheme(agentId,mappedRole,perAgentTheme,enabled,globalTheme,policy)
  const generatedSrc = useGeneratedAvatar(agentId)
  const animatedMode = useAnimatedAvatarMode()
  const globalAttention = useAvatarAwaitingUser(agentId)
  const globalTool = useActiveToolForAgent(agentId)
  const globalTurn = useAgentTurnActive(agentId)
  const awaitingUser = scopedActivity === undefined && globalAttention
  const hasActiveTool = scopedActivity === undefined && Boolean(globalTool)
  const turnActive = scopedActivity ?? globalTurn
  const storefront = useAgentProfile(agentId)
  const avatarShape = storefront.avatar_shape
  const avatarColor = storefront.avatar_color
  const bodyShape = useAvatarBodyShape(agentId)
  const bodyColor = avatarColor
    ? resolveBodyColour(agentId || alt || 'agent', avatarColor)
    : theme === 'bee'
      ? beeSpecForAgent(agentId || alt || 'agent').accent
      : resolveBodyColour(agentId || alt || 'agent', '')
  const choosable = Boolean(agentId) && interactive === true
  const chooseLabel = chooseThemeLabel(alt || agentId)
  const motionHash = hashAgentId(agentId || alt || 'agent')
  const normAccessories = useMemo(() => normalizePersonaAccessories(accessories), [accessories])
  /* One seed for both the per-agent CSS custom properties below and the eye
     animation style, so the rail row and the header pill cannot disagree about
     which face this agent has. Derived, never rolled: see the resolver. */
  const eyeSeed = agentId || alt || 'agent'
  const eyeStyle = resolveEyeAnimationStyle(eyeAnimation, eyeSeed)
  const motionStyle: CSSProperties = {
    ['--ew' as string]: `${((motionHash % 23) / 10).toFixed(2)}s`,
    ['--ed' as string]: `${(6 + (motionHash % 50) / 10).toFixed(2)}s`,
    ['--wd' as string]: `${(((motionHash >>> 8) % 14) / 10).toFixed(2)}s`,
    ['--wt' as string]: `${(0.72 + ((motionHash >>> 4) % 10) / 10).toFixed(2)}s`,
    ...(avatarColor ? { ['--os-avatar-color' as string]: avatarColor } : {}),
  }

  useEffect(() => {
    setBroken(false)
  }, [src, generatedSrc])

  const customSrc = typeof src === 'string' ? src.trim() : ''
  const uploadedSrc =
    customSrc && !isGeneratedStillSrc(customSrc) ? customSrc : ''
  const stillSrc =
    uploadedSrc ||
    (customSrc && isGeneratedStillSrc(customSrc) ? customSrc : '') ||
    generatedSrc
  const showGeneratedStill = Boolean(
    stillSrc && !uploadedSrc && theme !== 'blobs' && theme !== 'bee' && !isSpriteAvatarTheme(theme),
  )
  const showUploaded = Boolean(uploadedSrc && !broken)
  const isCustom = showUploaded || (showGeneratedStill && !broken)
  // Honor the selected Organic identity even when the global sphere engine
  // is on (its default). BlobAvatar already animates idle/working/waiting via
  // CSS + eye state; forcing the generic sphere masks the approved design.
  const roleLook = role != null && Boolean(forcedTheme) || policy.enabled && Boolean(agentId) && !policy.protectedIds.includes(agentId!) && roleTheme(mappedRole,policy) === theme
  const showAnimated = !(roleLook && theme !== 'animated') && shouldRenderAnimatedSphere({
    mode: animatedMode,
    custom: isCustom,
    theme,
  })

  const effectiveStatus: AgentStatus =
    status && status !== 'idle' ? status : active ? 'working' : 'idle'
  const eyeState =
    active || effectiveStatus === 'working' || effectiveStatus === 'waiting'
      ? 'active'
      : 'idle'
  const motionState = mapAvatarMotionState({
    status: effectiveStatus,
    hasActiveTool,
    turnActive,
    active: eyeState === 'active',
  })

  const shell = (attrs: Record<string, unknown>, ...children: ReactNode[]) => (
    <>
      <AvatarRoot
        choosable={choosable}
        chooseLabel={chooseLabel}
        open={open}
        onOpen={() => setOpen(true)}
        className={`avatar ${!isSpriteAvatarTheme(theme) && eyeState === 'active' ? 'os-avatar--active' : ''} ${avatarShapeClass(avatarShape)} ${className}`.trim()}
        style={{ ...motionStyle, ...style }}
        aria-hidden={choosable || alt ? undefined : true}
        data-avatar-active={isSpriteAvatarTheme(theme)
          ? ['working', 'thinking', 'waiting'].includes(roverState({ status, turnActive, awaitingUser })) ? 'true' : undefined
          : eyeState === 'active' ? 'true' : undefined}
        data-avatar-shape={avatarShape}
        data-avatar-color={avatarColor || undefined}
        data-avatar-persona={persona || undefined}
        data-avatar-accessories={normAccessories ? 'true' : undefined}
        data-accessory-hat={normAccessories?.hat || undefined}
        data-accessory-glasses={normAccessories?.glasses ? 'true' : undefined}
        data-accessory-monocle={normAccessories?.monocle ? 'true' : undefined}
        {...attrs}
      >
        {/* D5: `shell` receives its children as a rest-array, so React treats
            them as a list and warns without keys. Key them here once instead
            of at every call site. */}
        {Children.map(children, (child, index) =>
          isValidElement(child) ? cloneElement(child, { key: child.key ?? index }) : child,
        )}
        {normAccessories ? (
          <PersonaAvatarAccessories
            accessories={normAccessories}
            personaName={persona || alt || agentId}
          />
        ) : null}
      </AvatarRoot>
      {choosable && open && agentId ? (
        <AgentThemePreviewDialog
          agentId={agentId}
          role={mappedRole}
          isOpen={open}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  )

  if (isCustom) {
    const faceSrc = uploadedSrc || stillSrc
    return shell(
      {
        'data-agent-avatar': 'custom',
        'data-avatar-size': size,
        'data-avatar-still': showGeneratedStill ? 'generated' : undefined,
        'data-eye-state': eyeState,
        // Bundled/custom image faces breathe while idle and pulse while
        // working — a static <img> must still read as a live seat.
        'data-avatar-motion': eyeState,
      },
      <div
        className={`os-agent-avatar os-agent-avatar--${size} rounded-full ${eyeState === 'active' ? 'os-agent-avatar--active' : 'os-agent-avatar--idle'}`}
      >
        <img
          src={faceSrc}
          alt={alt}
          draggable={false}
          data-agent-avatar="custom"
          onError={() => setBroken(true)}
        />
        {eyeState === 'active' ? (
          <span className="os-still-eyes" aria-hidden="true" data-testid="still-working-eyes">
            <span className="os-still-eye" />
            <span className="os-still-eye" />
          </span>
        ) : null}
      </div>,
    )
  }

  if (isSpriteAvatarTheme(theme)) {
    return shell(
      {
        'data-agent-avatar': 'default',
        'data-avatar-theme': theme,
        'data-avatar-size': size,
      },
      <SpriteAvatar
        pack={SPRITE_AVATAR_PACKS[theme]}
        state={roverState({ status, turnActive, awaitingUser })}
        size={AVATAR_SIZE_PX[size]}
        alt={alt}
      />,
    )
  }

  if (showAnimated) {
    return shell(
      {
        'data-agent-avatar': 'default',
        'data-avatar-theme': theme === 'default' ? 'bland' : theme,
        'data-avatar-size': size,
        'data-eye-state': eyeState,
      },
      <AnimatedAvatar
        frozen={scopedActivity === false}
        agentId={agentId || alt || 'agent'}
        color={bodyColor}
        shape={bodyShape}
        size={size}
        state={motionState}
        alt={alt}
        theme={theme === 'default' ? 'bland' : theme}
        awaitingUser={awaitingUser}
      />,
    )
  }

  /*
   * Seat faces are blob-theme, and nothing else decides that.
   *
   * This used to be a branch that matched a remote's *kind* against a registry
   * of platform marks and painted the agent's seat with the winner: a
   * document-and-spark glyph for AnythingLLM, a smiley for Open WebUI, a
   * monogram for anything unregistered. Naming an agent after the thing it
   * talks to is not a request for that thing's brand art, and a rail where
   * some rows are blobs and some rows are third-party logos reads as broken
   * rather than themed. Provider and brand marks belong to the composer
   * provider control — the one surface whose subject genuinely is the
   * provider — so the seat face below has no registry to consult and no
   * `remoteKind`-shaped prop to be handed one through.
   *
   * What decides a face, in order: a custom upload the user set, the robot
   * packs, then 3D robot / bee / blobs, then the bland aura.
   * `components/AgentAvatar.providerGlyphGate.test.tsx` holds the gate.
   */
  if (isRobotPackTheme(theme)) {
    return shell(
      {
        'data-agent-avatar': 'default',
        'data-avatar-theme': theme,
        'data-avatar-size': size,
        'data-eye-state': eyeState,
      },
      <RobotAvatar
        color={packColor}
        status={effectiveStatus}
        size={AVATAR_SIZE_PX[size]}
        theme={theme as AvatarTheme}
        eyes={packEyes as AvatarEyes}
        active={eyeState === 'active'}
        trackPointer={size === 'lg' || size === 'xl'}
        label={alt || undefined}
      />,
    )
  }

  if (theme === 'robot3d') {
    return shell(
      {
        'data-agent-avatar': 'default',
        'data-avatar-theme': 'robot3d',
        'data-avatar-size': size,
        'data-eye-state': eyeState,
      },
      <Robot3DAvatar
        agentId={agentId}
        status={effectiveStatus}
        size={size}
        gl={gl}
        active={eyeState === 'active'}
      />,
    )
  }

  if (theme === 'animated') {
    return shell(
      {
        'data-agent-avatar': 'default',
        'data-avatar-theme': 'animated',
        'data-avatar-size': size,
        'data-eye-state': eyeState,
      },
      <AnimatedAvatar
        frozen={scopedActivity === false}
        agentId={agentId}
        color={bodyColor}
        shape={bodyShape}
        size={size}
        state={motionState}
        alt={alt}
      />,
    )
  }

  if (theme === 'bee') {
    return shell(
      {
        'data-agent-avatar': 'default',
        'data-avatar-theme': 'bee',
        'data-avatar-size': size,
        'data-eye-state': eyeState,
      },
      <BeeAvatar
        agentId={agentId || 'agent'}
        active={eyeState === 'active'}
        size={size}
        className=""
      />,
    )
  }

  if (theme === 'blobs') {
    return shell(
      {
        'data-agent-avatar': 'default',
        'data-avatar-theme': 'blobs',
        'data-avatar-size': size,
        'data-eye-state': eyeState,
      },
      <BlobAvatar
        agentId={agentId || 'agent'}
        active={eyeState === 'active'}
        waiting={effectiveStatus === 'waiting' || effectiveStatus === 'working'}
        eyeAnimation={eyeStyle}
        size={size}
        className=""
      />,
    )
  }

  return shell(
    {
      'data-agent-avatar': 'default',
      'data-avatar-theme': 'bland',
      'data-avatar-size': size,
      'data-eye-state': eyeState,
    },
    <BlandAvatar size={size} active={eyeState === 'active'} alt={alt} agentId={agentId} />,
    // While waiting on a response the eyes swap for the animated three-dot
    // indicator, in whichever style this agent wears.
    eyeState === 'active' ? (
      <AgentAvatarEyes style={eyeStyle} agentId={agentId} />
    ) : null,
  )
}

function AvatarRoot({
  choosable,
  chooseLabel,
  open,
  onOpen,
  children,
  className,
  style,
  ...rest
}: {
  choosable: boolean
  chooseLabel: string
  open: boolean
  onOpen: () => void
  children: ReactNode
  className?: string
  style?: CSSProperties
  [key: string]: unknown
}) {
  if (choosable) {
    return (
      <span
        role="button"
        tabIndex={0}
        data-theme-chooser=""
        className={`${className || ''} inline-flex cursor-pointer border-0 bg-transparent p-0`.trim()}
        style={style}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={chooseLabel}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event: MouseEvent<HTMLElement>) => {
          event.preventDefault()
          event.stopPropagation()
          onOpen()
        }}
        onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          event.stopPropagation()
          onOpen()
        }}
        {...rest}
      >
        {children}
      </span>
    )
  }
  return (
    <div className={className} style={style} {...rest}>
      {children}
    </div>
  )
}

function BlandAvatar({
  size,
  active,
  alt,
  agentId,
}: {
  size: AgentAvatarSize
  active: boolean
  alt: string
  agentId?: string | null
}) {
  // The static gray bust becomes a fluid color aura — layered radial
  // hotspots with coprime periods (6.4/9.2/13.5s) for endless organic swirl.
  // The .os-bland-eyes two-dot group is retained (tests + a11y affordance);
  // CSS fades it into the aura's luminance.
  const color = useAgentStore((s) =>
    agentId ? s.agents.find((agent) => agent.agent_id === agentId)?.color ?? undefined : undefined,
  )
  const palette = useMemo(() => auraPaletteForColor(color), [color])
  return (
    <svg
      className={`os-bland-avatar os-bland-avatar--${size} os-agent-avatar os-agent-avatar--${size} ${active ? 'os-bland-avatar--active os-agent-avatar--active' : ''}`.trim()}
      viewBox="0 0 40 40"
      role="img"
      aria-hidden={alt ? undefined : true}
      aria-label={alt || undefined}
      data-agent-avatar="default"
      data-avatar-theme="bland"
      data-eye-state={active ? 'active' : 'idle'}
    >
      <defs>
        <radialGradient id="os-aura-base" cx="50%" cy="50%" r="65%">
          <stop offset="0%" stopColor={palette.blobs[0]} />
          <stop offset="100%" stopColor={palette.base} />
        </radialGradient>
        <clipPath id="os-aura-clip">
          <circle cx="20" cy="20" r="20" />
        </clipPath>
      </defs>
      <circle cx="20" cy="20" r="20" fill="url(#os-aura-base)" />
      <g clipPath="url(#os-aura-clip)">
        <circle className="os-aura-blob os-aura-blob--a" cx="14" cy="15" r="11" fill={palette.blobs[0]} />
        <circle className="os-aura-blob os-aura-blob--b" cx="27" cy="18" r="9" fill={palette.blobs[1]} />
        <circle className="os-aura-blob os-aura-blob--c" cx="19" cy="28" r="10" fill={palette.blobs[2]} />
        <circle className="os-aura-glow" cx="20" cy="20" r="19.4" fill="none" stroke={palette.glow} strokeWidth="0.8" opacity="0.5" />
      </g>
      <g className="os-bland-eyes">
        <circle cx="-3.15" cy="0" r="1.55" fill="#111111" />
        <circle cx="3.15" cy="0" r="1.55" fill="#111111" />
      </g>
    </svg>
  )
}

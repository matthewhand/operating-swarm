/**
 * The Agents page's avatar.
 *
 * ## Two resolvers, and why this one reads the turn registry itself
 *
 * This is the SECOND avatar resolver. `components/AgentAvatar.tsx` is the first,
 * and the rail row and the chat header both use it. This one takes a whole
 * `Agent` object, has no `src` prop, and every call site of it is on the Agents
 * page: the transcript bubbles and `AgentRouterPage`.
 *
 * That matters for busy state, which is what this component now resolves for
 * itself rather than being told:
 *
 * - The transcript bubble renders `<AgentAvatar agent={agent} size={32} />` and
 *   passes no status at all, so there was no prop for busy to arrive on. A seat
 *   that is mid-response showed the same resting face in every bubble it had
 *   ever spoken in.
 * - `AgentRouterPage`'s header avatar reads `agentStatus` from a zustand store
 *   that only this page's own mutation callbacks write. Nothing ever re-reads
 *   live state, so a seat that went busy while the operator was on another page
 *   came back idle.
 *
 * The fix is to read the live turn registry — the module global in
 * `lib/agentTurns` that the whole-SPA mux tap feeds, and which therefore
 * outlives every component. That is the same source the rail row and the chat
 * header already read, so a seat cannot be busy in the rail and idle here, and
 * `useAgentTurnActive` rehydrates from the registry on mount, so busy state
 * survives navigating away and back. The registry is also what keeps this honest
 * for a team member: `isAgentTurnActive` accepts every id spelling the wire uses,
 * so a turn keyed `team:<id>#<member>` lights the member and not the team.
 *
 * The live turn only ever ADDS busy. It never invents it for a resting seat, and
 * an explicit `status` prop still decides the face when no turn is live — the
 * error face for an errored seat is not swallowed by a registry that happens to
 * be empty.
 *
 * ## The flattening, and why it is gone
 *
 * This resolver used to end its theme resolution with
 * `isRobotPackTheme(resolvedTheme) ? resolvedTheme : 'chassis'` and had no `src`
 * prop at all. So on `/agents` a seat whose theme was Blobs, Bee, Default or
 * 3D Robot — or which had an uploaded face — rendered as the generic chassis
 * robot while the rail showed its real face. One agent, two faces, on the same
 * screen at the same moment, and for `robot3d` specifically it meant the theme
 * was selectable in Settings and unselectable in the one page you go to look at
 * a seat.
 *
 * The fix is not a second resolution order written here. It is a **delegation**:
 * every theme this component does not own is rendered by `components/
 * AgentAvatar`, which is the resolver the rail row and the chat header already
 * use. So the resolution order lives in one place by construction rather than
 * by agreement, and a theme added there appears here without a second edit.
 *
 * What stays here is what is genuinely this page's: the live-turn busy state
 * read from the turn registry, the chief-of-staff crown, and the `Agent` object
 * that every call site already has.
 */
import { memo } from 'react'
import { 
  Bot, 
  Search, 
  FileText, 
  BarChart3, 
  Code, 
  Target, 
  Crown,
} from 'lucide-react'
import type { Agent, AgentStatus, AvatarState, AvatarMotion, AvatarTheme, AvatarEyes } from '../../types/agent'
import { getInitials, getReadableTextColor } from '../../lib/agent-utils'
import { useAgentStore } from '../../lib/agent-store'
import { useAgentTurnActive } from '../../lib/agentTurns'
import { isRobotPackTheme, resolveAvatarTheme } from '../../lib/avatarTheme'
import { useAvatarTheme, useEnabledAvatarThemes } from '../../lib/useAvatarTheme'
import { seatAvatarSrc } from '../../lib/seatAvatar'
import { RobotAvatar } from './RobotAvatar'
import SharedAgentAvatar, { type AgentAvatarSize } from '../AgentAvatar'
import { useAnimatedAvatarMode } from '../../lib/animatedAvatar/preference'

export interface AgentAvatarProps {
  agent: Agent
  size?: 40 | 44 | 56 | 32 | 48
  /**
   * An uploaded face. Previously unreachable — this component had no `src` prop,
   * so a seat with a real face fell through to the generic robot. It resolves
   * from the four field spellings `seatAvatarSrc` owns, the same list the rail
   * row reads, so a caller that has no `src` to hand still gets the seat's real
   * face rather than a chassis robot.
   */
  src?: string | null
  status?: AgentStatus
  state?: AvatarState
  motion?: AvatarMotion
  animated?: boolean
  isChiefOfStaff?: boolean
  theme?: AvatarTheme
  eyes?: AvatarEyes
  className?: string
}

/**
 * The px tiers this page has always asked for, mapped onto the shared resolver's
 * named tiers. Declared once, here, because a per-call-site `size` guess is how
 * the two resolvers came to disagree about how big a face is.
 */
const SIZE_TIER: Record<NonNullable<AgentAvatarProps['size']>, AgentAvatarSize> = {
  32: 'sm',
  40: 'md',
  44: 'md',
  48: 'lg',
  56: 'xl',
}

const EMOJI_ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  '🔍': Search,
  '✍️': FileText,
  '📊': BarChart3,
  '💻': Code,
  '🎯': Target,
  '🤖': Bot
}

export const AgentAvatar = memo(function AgentAvatar({
  agent,
  size = 40,
  src,
  status = 'idle',
  state,
  motion: _motion,
  animated = true,
  isChiefOfStaff = false,
  theme,
  eyes,
  className = ''
}: AgentAvatarProps) {
  const effectiveState: AvatarState = state || status || 'idle'
  const isAnimated = animated !== false
  const perAgentTheme = useAgentStore((s) => s.avatarThemeByAgent[agent.agent_id])
  const storeEyes = useAgentStore((s) => s.avatarEyesByAgent[agent.agent_id] || s.avatarEyes)
  const enabled = useEnabledAvatarThemes()
  const globalAvatarTheme = useAvatarTheme()
  const resolvedTheme = theme || resolveAvatarTheme(perAgentTheme, enabled, globalAvatarTheme)
  const resolvedEyes = eyes || storeEyes
  const isBland = resolvedTheme === 'bland' || resolvedTheme === 'default'
  /* The live turn, read here rather than taken as a prop: see the module note.
     `useAgentTurnActive` rehydrates from the registry on mount, which is what
     makes busy survive navigating away and back. */
  const animatedMode = useAnimatedAvatarMode()
  const seatBusy = useAgentTurnActive(agent.agent_id)
  const eyesActive =
    seatBusy || effectiveState === 'working' || effectiveState === 'waiting'
  /* Busy wins over `error` only while a turn is genuinely running, which is the
     honest answer: a seat mid-turn is working, whatever the last request's
     outcome was. With no live turn, `error` still gets the error face. */
  const effectiveBusy: AvatarState = eyesActive ? 'working' : effectiveState
  const label = `${agent.customName || agent.name} (${agent.specialty})`
  const chief = isChiefOfStaff || agent.chiefOfStaff
  /* The seat's own face, over the same four field spellings the rail row reads.
     A caller that passes `src` explicitly still wins, so a surface that already
     resolved the URL does not re-derive it. */
  const faceSrc = (typeof src === 'string' && src.trim()) || seatAvatarSrc(agent)

  /* Everything that is not a robot-pack body is the shared resolver's job.
     Delegating rather than re-branching is the point: a second copy of this
     order is what produced one agent wearing two faces, and it would do it again
     the next time a theme is added. The robot pack stays here because this page
     is where the operator picks a pack body by hand, and that call site passes
     `theme` explicitly — which the shared resolver also honours, so the two
     agree even on that path. */
  if (animatedMode !== 'off') {
    return (
      <span
        className={`relative inline-flex flex-shrink-0 ${className}`}
        data-agents-page-avatar={agent.agent_id}
      >
        <SharedAgentAvatar
          agentId={agent.agent_id}
          src={faceSrc}
          theme={resolvedTheme}
          alt={label}
          size={SIZE_TIER[size]}
          className="os-agents-page-avatar"
          active={eyesActive}
          status={effectiveBusy as AgentStatus}
        />
        {chief ? (
          <span className="absolute -top-1.5 -right-1.5 bg-amber-400 text-amber-950 rounded-full p-0.5 shadow border border-amber-200 z-10">
            <Crown className="w-3.5 h-3.5 fill-amber-900" />
          </span>
        ) : null}
      </span>
    )
  }

  if (isAnimated && isRobotPackTheme(resolvedTheme)) {
    return (
      <span className={className}>
        <RobotAvatar
          color={agent.color || '#6366f1'}
          isChiefOfStaff={chief}
          status={effectiveBusy as AgentStatus}
          size={size}
          label={label}
          trackPointer={size >= 44}
          theme={resolvedTheme}
          eyes={resolvedEyes}
          active={eyesActive}
        />
      </span>
    )
  }

  if (isAnimated && !isBland) {
    return (
      <span
        className={`relative inline-flex flex-shrink-0 ${className}`}
        data-agents-page-avatar={agent.agent_id}
      >
        <SharedAgentAvatar
          agentId={agent.agent_id}
          src={faceSrc}
          theme={resolvedTheme}
          alt={label}
          size={SIZE_TIER[size]}
          className="os-agents-page-avatar"
          active={eyesActive}
          status={effectiveBusy as AgentStatus}
        />
        {chief ? (
          <span className="absolute -top-1.5 -right-1.5 bg-amber-400 text-amber-950 rounded-full p-0.5 shadow border border-amber-200 z-10">
            <Crown className="w-3.5 h-3.5 fill-amber-900" />
          </span>
        ) : null}
      </span>
    )
  }

  // Fallback: plain color circle with icon/initials
  const IconComponent = agent.icon ? EMOJI_ICON_MAP[agent.icon] : null
  const hasEmojiIcon = agent.icon && agent.icon.length <= 2 && !IconComponent
  const bgColor = agent.color || '#6366f1'
  const textColor = getReadableTextColor(bgColor)
  const sizeClass =
    size === 56 ? 'w-14 h-14 text-xl' :
    size === 44 ? 'w-11 h-11 text-base' :
    size === 48 ? 'w-12 h-12 text-lg' :
    size === 32 ? 'w-8 h-8 text-xs' :
    'w-10 h-10 text-sm'
  const iconSizeClass =
    size === 56 ? 'h-6 w-6' :
    size === 44 ? 'h-5 w-5' :
    size === 32 ? 'h-4 w-4' :
    'h-5 w-5'
  return (
    <div className={`relative inline-flex items-center justify-center flex-shrink-0 ${className}`}>
      <div className="relative inline-flex items-center justify-center flex-shrink-0">
      <div
        className={`${sizeClass} relative rounded-full flex items-center justify-center font-bold shadow-sm overflow-hidden select-none`}
        style={{ backgroundColor: bgColor, color: textColor }}
        title={`${agent.customName || agent.name}`}
        data-avatar-theme={isBland ? 'bland' : undefined}
        data-eye-state={eyesActive ? 'active' : 'idle'}
      >
        {IconComponent ? (
          <IconComponent className={iconSizeClass} />
        ) : hasEmojiIcon ? (
          <span>{agent.icon}</span>
        ) : (
          <span>{getInitials(agent.customName || agent.name)}</span>
        )}
        {isBland ? (
          <svg
            className="os-bland-avatar pointer-events-none absolute inset-0 h-full w-full"
            viewBox="0 0 40 40"
            aria-hidden="true"
            data-avatar-theme="bland"
            data-eye-state={eyesActive ? 'active' : 'idle'}
          >
            <g className="os-bland-eyes">
              <circle cx="-3.15" cy="0" r="1.55" fill={textColor} />
              <circle cx="3.15" cy="0" r="1.55" fill={textColor} />
            </g>
          </svg>
        ) : null}
      </div>
        {(isChiefOfStaff || agent.chiefOfStaff) && (
          <span className="absolute -top-1.5 -right-1.5 bg-amber-400 text-amber-950 rounded-full p-0.5 shadow border border-amber-200 z-10">
            <Crown className="w-3.5 h-3.5 fill-amber-900" />
          </span>
        )}
      </div>
    </div>
  )
})

// Re-export RobotAvatar for direct use
export { RobotAvatar } from './RobotAvatar'

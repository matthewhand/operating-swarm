import { memo } from 'react'
import {
  normalizePersonaAccessories,
  personaAccessoriesAriaLabel,
  type PersonaAccessories,
} from '../lib/personaAvatars'

export interface PersonaAvatarAccessoriesProps {
  accessories?: PersonaAccessories | null
  personaName?: string | null
  className?: string
  /** If true, renders only the <g> contents (for embedding inside an existing SVG) */
  inline?: boolean
}

function PersonaAvatarAccessoriesComponent({
  accessories,
  personaName,
  className = '',
  inline = false,
}: PersonaAvatarAccessoriesProps) {
  const norm = normalizePersonaAccessories(accessories)
  if (!norm) return null

  const label = personaAccessoriesAriaLabel(personaName, norm)

  const content = (
    <g
      className={`os-avatar-accessories ${className}`.trim()}
      data-testid="persona-avatar-accessories"
      data-hat={norm.hat || undefined}
      data-glasses={norm.glasses ? 'true' : undefined}
      data-monocle={norm.monocle ? 'true' : undefined}
      role="img"
      aria-label={label}
    >
      <title>{label}</title>

      {/* Eyewear Layer (rendered under hats so brim can naturally overlap brow) */}
      {norm.glasses ? (
        <g className="os-accessory-glasses" data-testid="accessory-glasses">
          {/* Left temple */}
          <path
            d="M 10.3 19.5 L 6.8 18.5"
            stroke="var(--os-glasses-frame, #1e293b)"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
          {/* Right temple */}
          <path
            d="M 29.7 19.5 L 33.2 18.5"
            stroke="var(--os-glasses-frame, #1e293b)"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
          {/* Bridge */}
          <path
            d="M 18.7 19.5 C 19.5 18.5 20.5 18.5 21.3 19.5"
            fill="none"
            stroke="var(--os-glasses-frame, #1e293b)"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
          {/* Left lens & frame */}
          <circle
            cx="14.5"
            cy="19.5"
            r="4.2"
            fill="rgba(255, 255, 255, 0.22)"
            stroke="var(--os-glasses-frame, #1e293b)"
            strokeWidth="1.2"
          />
          {/* Left lens glare */}
          <path
            d="M 12.8 17.5 L 14.5 17.5"
            stroke="rgba(255, 255, 255, 0.75)"
            strokeWidth="0.8"
            strokeLinecap="round"
          />
          {/* Right lens & frame */}
          <circle
            cx="25.5"
            cy="19.5"
            r="4.2"
            fill="rgba(255, 255, 255, 0.22)"
            stroke="var(--os-glasses-frame, #1e293b)"
            strokeWidth="1.2"
          />
          {/* Right lens glare */}
          <path
            d="M 23.8 17.5 L 25.5 17.5"
            stroke="rgba(255, 255, 255, 0.75)"
            strokeWidth="0.8"
            strokeLinecap="round"
          />
        </g>
      ) : null}

      {norm.monocle ? (
        <g className="os-accessory-monocle" data-testid="accessory-monocle">
          {/* Monocle chain */}
          <path
            d="M 25.5 24.5 C 26.5 28 29.5 32.5 28 38.5"
            fill="none"
            stroke="var(--os-monocle-gold, #d97706)"
            strokeWidth="0.8"
            strokeDasharray="1.2 0.8"
            strokeLinecap="round"
          />
          {/* Top gallery tab */}
          <rect
            x="24.8"
            y="14.2"
            width="1.4"
            height="1.2"
            rx="0.4"
            fill="var(--os-monocle-gold, #d97706)"
          />
          {/* Bottom gallery tab */}
          <rect
            x="24.8"
            y="23.6"
            width="1.4"
            height="1.2"
            rx="0.4"
            fill="var(--os-monocle-gold, #d97706)"
          />
          {/* Monocle lens & golden rim */}
          <circle
            cx="25.5"
            cy="19.5"
            r="4.6"
            fill="rgba(255, 255, 255, 0.28)"
            stroke="var(--os-monocle-gold, #d97706)"
            strokeWidth="1.3"
          />
          {/* Glass reflection */}
          <path
            d="M 23.5 17.2 L 26.2 17.2"
            stroke="rgba(255, 255, 255, 0.85)"
            strokeWidth="0.8"
            strokeLinecap="round"
          />
        </g>
      ) : null}

      {/* Hat Layer */}
      {norm.hat === 'top_hat' ? (
        <g className="os-accessory-hat os-accessory-top-hat" data-testid="accessory-top_hat">
          {/* Crown */}
          <rect
            x="12.5"
            y="2.5"
            width="15"
            height="11.5"
            rx="1"
            fill="var(--os-tophat-body, #18181b)"
          />
          {/* Highlight sheen on crown */}
          <rect
            x="14"
            y="3"
            width="2"
            height="10.5"
            fill="rgba(255, 255, 255, 0.12)"
          />
          {/* Crimson Ribbon Band */}
          <rect
            x="12.5"
            y="11.2"
            width="15"
            height="2.8"
            fill="var(--os-tophat-ribbon, #e11d48)"
          />
          {/* Small gold buckle */}
          <rect
            x="15"
            y="11.6"
            width="2.2"
            height="2"
            rx="0.4"
            fill="#fbbf24"
          />
          {/* Wide Brim */}
          <ellipse
            cx="20"
            cy="14.2"
            rx="13.5"
            ry="2.2"
            fill="var(--os-tophat-brim, #18181b)"
          />
        </g>
      ) : null}

      {norm.hat === 'baseball_cap' ? (
        <g className="os-accessory-hat os-accessory-baseball-cap" data-testid="accessory-baseball_cap">
          {/* Cap dome */}
          <path
            d="M 9.5 14.5 C 9.5 6.8 30.5 6.8 30.5 14.5 Z"
            fill="var(--os-cap-primary, #2563eb)"
          />
          {/* Center panel seam */}
          <path
            d="M 20 7.2 C 20 10.5 19.8 14.5 19.8 14.5"
            stroke="rgba(255, 255, 255, 0.28)"
            strokeWidth="0.8"
            fill="none"
          />
          {/* Top button */}
          <circle
            cx="20"
            cy="7"
            r="1.2"
            fill="var(--os-cap-button, #1d4ed8)"
          />
          {/* Visor / Brim projecting to the right */}
          <path
            d="M 17 14 C 23.5 13.8 33 14.5 35.5 16.2 C 33.5 17.5 22.5 16.8 15.5 15 Z"
            fill="var(--os-cap-visor, #1d4ed8)"
          />
          {/* Visor edge highlight */}
          <path
            d="M 18 14.2 C 24 14.2 32.5 14.8 34.8 16"
            stroke="rgba(255, 255, 255, 0.3)"
            strokeWidth="0.6"
            fill="none"
          />
        </g>
      ) : null}

      {norm.hat === 'sunhat' ? (
        <g className="os-accessory-hat os-accessory-sunhat" data-testid="accessory-sunhat">
          {/* Wide straw brim */}
          <ellipse
            cx="20"
            cy="13.8"
            rx="15.5"
            ry="3.8"
            fill="var(--os-sunhat-straw, #fef08a)"
            stroke="var(--os-sunhat-straw-border, #ca8a04)"
            strokeWidth="0.6"
          />
          {/* Rounded straw crown */}
          <path
            d="M 12.8 13.5 C 12.8 7.5 27.2 7.5 27.2 13.5 Z"
            fill="var(--os-sunhat-straw, #fef08a)"
          />
          {/* Magenta Silk Ribbon wrapped around crown base */}
          <path
            d="M 12.8 13.2 C 16 14.2 24 14.2 27.2 13.2"
            stroke="var(--os-sunhat-ribbon, #db2777)"
            strokeWidth="2.2"
            fill="none"
          />
          {/* Ribbon Bow on the side */}
          <circle
            cx="26.8"
            cy="13.2"
            r="1.3"
            fill="var(--os-sunhat-ribbon, #db2777)"
          />
          {/* Trailing ribbon tails */}
          <path
            d="M 26.8 13.8 C 29 16 28 19 29.5 22.5"
            fill="none"
            stroke="var(--os-sunhat-ribbon, #db2777)"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
          <path
            d="M 26.2 14.2 C 27.8 16.5 27 19.5 27.5 21"
            fill="none"
            stroke="var(--os-sunhat-ribbon, #db2777)"
            strokeWidth="1.1"
            strokeLinecap="round"
          />
        </g>
      ) : null}
    </g>
  )

  if (inline) {
    return content
  }

  return (
    <svg
      className={`os-persona-accessory-layer pointer-events-none absolute inset-0 h-full w-full overflow-visible ${className}`.trim()}
      viewBox="0 0 40 40"
      role="img"
      aria-label={label}
    >
      <title>{label}</title>
      {content}
    </svg>
  )
}

export const PersonaAvatarAccessories = memo(PersonaAvatarAccessoriesComponent)
export default PersonaAvatarAccessories

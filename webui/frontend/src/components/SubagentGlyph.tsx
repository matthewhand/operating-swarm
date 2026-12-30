import type { SubagentGlyphId } from '../lib/subagentGlyph'
import { resolveSubagentLook } from '../lib/subagentGlyph'
import { isSubagentActive } from '../lib/subagentHistory'
import './subagentHistory.css'

export interface SubagentGlyphProps {
  agentId: string
  status?: string
  className?: string
}

function GlyphPaths({ glyph }: { glyph: SubagentGlyphId }) {
  switch (glyph) {
    case 'flower':
      return (
        <>
          <circle cx="12" cy="5.2" r="2.4" />
          <circle cx="17.6" cy="8.4" r="2.4" />
          <circle cx="17.6" cy="15.6" r="2.4" />
          <circle cx="12" cy="18.8" r="2.4" />
          <circle cx="6.4" cy="15.6" r="2.4" />
          <circle cx="6.4" cy="8.4" r="2.4" />
          <circle cx="12" cy="12" r="2.1" />
        </>
      )
    case 'rosette':
      return (
        <>
          <circle cx="12" cy="12" r="3.2" />
          <ellipse cx="12" cy="5.6" rx="2.1" ry="3.4" />
          <ellipse cx="12" cy="18.4" rx="2.1" ry="3.4" />
          <ellipse cx="5.6" cy="12" rx="3.4" ry="2.1" />
          <ellipse cx="18.4" cy="12" rx="3.4" ry="2.1" />
          <ellipse cx="7.2" cy="7.2" rx="2.2" ry="2.8" transform="rotate(-45 7.2 7.2)" />
          <ellipse cx="16.8" cy="16.8" rx="2.2" ry="2.8" transform="rotate(-45 16.8 16.8)" />
          <ellipse cx="16.8" cy="7.2" rx="2.2" ry="2.8" transform="rotate(45 16.8 7.2)" />
          <ellipse cx="7.2" cy="16.8" rx="2.2" ry="2.8" transform="rotate(45 7.2 16.8)" />
        </>
      )
    case 'clover':
      return (
        <>
          <circle cx="12" cy="7.2" r="3.4" />
          <circle cx="7.4" cy="13.2" r="3.4" />
          <circle cx="16.6" cy="13.2" r="3.4" />
          <path d="M12 13.5 v6.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </>
      )
    case 'starburst':
      return (
        <path d="M12 1.6 L13.8 8.2 L20.8 4.8 L16.2 10.8 L22.4 12 L16.2 13.2 L20.8 19.2 L13.8 15.8 L12 22.4 L10.2 15.8 L3.2 19.2 L7.8 13.2 L1.6 12 L7.8 10.8 L3.2 4.8 L10.2 8.2 Z" />
      )
    case 'gem':
      return (
        <path d="M12 2.8 L20.2 9.2 L16.4 21.2 H7.6 L3.8 9.2 Z M3.8 9.2 H20.2 M7.6 21.2 L12 9.2 L16.4 21.2" fill="currentColor" fillOpacity="0.92" />
      )
    case 'petal-ring':
      return (
        <>
          <circle cx="12" cy="12" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.7" />
          <circle cx="12" cy="4.6" r="1.7" />
          <circle cx="17.4" cy="7.2" r="1.7" />
          <circle cx="19.4" cy="12" r="1.7" />
          <circle cx="17.4" cy="16.8" r="1.7" />
          <circle cx="12" cy="19.4" r="1.7" />
          <circle cx="6.6" cy="16.8" r="1.7" />
          <circle cx="4.6" cy="12" r="1.7" />
          <circle cx="6.6" cy="7.2" r="1.7" />
        </>
      )
    case 'cross-grid':
      return (
        <>
          <circle cx="12" cy="12" r="8.2" fill="none" stroke="currentColor" strokeWidth="1.7" />
          <path
            d="M12 4.6 V19.4 M4.6 12 H19.4 M7.4 7.4 L16.6 16.6 M16.6 7.4 L7.4 16.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </>
      )
    case 'blob-cluster':
      return (
        <>
          <circle cx="9.2" cy="13.4" r="5.1" />
          <circle cx="15.4" cy="12.2" r="4.4" />
          <circle cx="12.2" cy="8.4" r="3.6" />
        </>
      )
    case 'hex-bloom':
      return (
        <>
          <path d="M12 3.2 L19.2 7.4 V16.6 L12 20.8 L4.8 16.6 V7.4 Z" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path d="M12 7.2 L16.2 9.6 V14.4 L12 16.8 L7.8 14.4 V9.6 Z" />
        </>
      )
    case 'plus-burst':
      return (
        <>
          <path
            d="M10.6 4.4 H13.4 V10.6 H19.6 V13.4 H13.4 V19.6 H10.6 V13.4 H4.4 V10.6 H10.6 Z"
          />
          <circle cx="6.2" cy="6.2" r="1.35" />
          <circle cx="17.8" cy="6.2" r="1.35" />
          <circle cx="17.8" cy="17.8" r="1.35" />
          <circle cx="6.2" cy="17.8" r="1.35" />
        </>
      )
    default:
      return <circle cx="12" cy="12" r="6" />
  }
}

export default function SubagentGlyph({ agentId, status, className = '' }: SubagentGlyphProps) {
  const look = resolveSubagentLook(agentId)
  const active = isSubagentActive(status)
  const motion = active ? (look.glyph === 'starburst' || look.glyph === 'plus-burst' ? 'spin' : 'pulse') : 'still'
  return (
    <svg
      className={`os-subagent-glyph ${active ? 'os-subagent-glyph--active' : ''} ${className}`.trim()}
      viewBox="0 0 24 24"
      width="26"
      height="26"
      aria-hidden="true"
      data-testid="subagent-glyph"
      data-glyph={look.glyph}
      data-glyph-color={look.color}
      data-glyph-motion={motion}
      fill="currentColor"
      style={{ color: look.color }}
    >
      <GlyphPaths glyph={look.glyph} />
    </svg>
  )
}

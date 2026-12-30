import { useState, type KeyboardEvent } from 'react'
import { DisclosureChevron } from './DisclosureChevron'
import type { CollapsedToolCall } from '../lib/subagentLifecycle'
import './subagentHistory.css'

export interface CollapsedToolCallsProps {
  text: string
  details?: CollapsedToolCall[]
}

export default function CollapsedToolCalls({ text, details = [] }: CollapsedToolCallsProps) {
  const [open, setOpen] = useState(false)
  if (!text) return null
  const expandable = details.length > 0
  const toggle = () => {
    if (expandable) setOpen((prev) => !prev)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (!expandable) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      toggle()
    }
  }
  return (
    <div className="os-collapsed-tools" data-testid="collapsed-tool-calls">
      <button
        type="button"
        className="os-collapsed-tools__summary"
        aria-expanded={expandable ? open : undefined}
        onClick={toggle}
        onKeyDown={onKeyDown}
        disabled={!expandable}
      >
        <span>{text}</span>
        {expandable ? <DisclosureChevron expanded={open} className="w-3 h-3 opacity-70" /> : null}
      </button>
      {open && expandable ? (
        <ul className="os-collapsed-tools__details">
          {details.map((item, index) => (
            <li key={`${item.name}-${index}`} data-testid="collapsed-tool-detail">
              <span className="os-collapsed-tools__name">{item.label || item.name}</span>
              {item.output ? <span className="os-collapsed-tools__out">{item.output}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

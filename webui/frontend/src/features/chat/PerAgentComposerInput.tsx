/**
 * #1331 (per-agent drafts) + #1400 (keep the composer mounted).
 *
 * The draft lives in `usePerAgentDraft` (localStorage-backed, one slot per
 * agent) and is handed to this input as a controlled `value`, so switching
 * agent swaps the **contents** while the textarea instance itself is
 * preserved. The earlier implementation keyed the element on the agent id,
 * which remounted the composer on every pick: that dropped focus and IME
 * state mid-typing and broke REQ-54's "keeps chat mounted" invariant
 * (`src/App.rail.test.tsx`). Because `value` is controlled, React rewrites
 * the element's contents in the same commit as the switch — there is no
 * async repopulation to race the seat hydration that follows a pick, and no
 * switch ever writes into another agent's draft.
 *
 * Every standard textarea handler is forwarded verbatim
 * (onKeyDown/KeyUp/KeyPress/onChange/onInput/onFocus/onBlur/onPaste/
 * onCompositionStart/onCompositionEnd), so Enter-to-send, Esc-to-clear, the
 * slash menu, reply quotes, and attachment chips keep working unchanged.
 */
import type { ComponentType, RefObject, TextareaHTMLAttributes } from 'react'
import { useLayoutEffect } from 'react'
import { normalizeDraftAgentId } from './usePerAgentDraft'
import { useComposerTintStyle } from '../../lib/composerTargetTint'

export interface PerAgentComposerInputProps {
  /** Active agent id — its slot supplies `value`; the element never remounts. */
  agentId?: string
  /** Addressed seat target override (e.g. member in a team chat). */
  addressedAgentId?: string
  /** Active agent's draft, supplied by the wired `usePerAgentDraft` state. */
  value: string
  /** Push a draft to the active agent's state owner (setInput). */
  onValueChange: (next: string) => void
  isApiAgent: boolean
  /** Enhanced API composer (ghost text); omit for the plain textarea. */
  ChatMessageInput?: ComponentType<any>
  composerRef: RefObject<HTMLTextAreaElement | null>
  composerPlaceholder: string
  /** All standard textarea props/handlers, forwarded verbatim. */
  textareaProps: TextareaHTMLAttributes<HTMLTextAreaElement>
  selectedBlueprint?: string
  conversationId?: string
  suppressAutocomplete?: boolean
}

/** Size the existing controlled textarea; never remount or alter its draft.
 * Both simple and API ghost-input paths use the same element ref. */
function sizeComposerTextarea(element: HTMLTextAreaElement) {
  element.style.height = ''
  element.style.overflowY = ''
  if (!element.value) return
  const style = getComputedStyle(element)
  const border = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0)
  // Measure from the intrinsic one-line rows=1 height, so deleting text also shrinks.
  element.style.height = Math.ceil(element.scrollHeight + border) + 'px'
  element.style.overflowY = element.scrollHeight > element.clientHeight + 1 ? 'auto' : 'hidden'
}

export function PerAgentComposerInput({
  agentId,
  addressedAgentId,
  value,
  onValueChange,
  isApiAgent,
  ChatMessageInput,
  composerRef,
  composerPlaceholder,
  textareaProps,
  selectedBlueprint,
  conversationId,
  suppressAutocomplete,
}: PerAgentComposerInputProps) {
  // Stable fallback for the autocomplete scorer when no blueprint is selected.
  const activeAgentKey = normalizeDraftAgentId(agentId)
  // Preserve intentional empty target (e.g. team chat with all members addressed).
  const targetId =
    addressedAgentId !== undefined
      ? (addressedAgentId ?? '')
      : (selectedBlueprint || agentId)
  useLayoutEffect(() => {
    const element = composerRef.current
    if (!element) return
    const resize = () => sizeComposerTextarea(element)
    resize()
    // Width changes (rail/profile split, orientation, composer controls) can
    // wrap existing text even when the controlled value did not change.
    let width = element.getBoundingClientRect().width
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      const next = element.getBoundingClientRect().width
      if (next !== width) { width = next; resize() }
    })
    observer?.observe(element)
    window.addEventListener('resize', resize)
    window.visualViewport?.addEventListener('resize', resize)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', resize)
      window.visualViewport?.removeEventListener('resize', resize)
    }
  }, [composerRef, value, isApiAgent])
  const tintStyle = useComposerTintStyle(targetId, composerRef)
  const mergedStyle = tintStyle
    ? { ...textareaProps.style, ...tintStyle }
    : textareaProps.style

  if (isApiAgent && ChatMessageInput) {
    return (
      <ChatMessageInput
        textareaRef={composerRef}
        value={value}
        onApplyText={onValueChange}
        agentId={selectedBlueprint || activeAgentKey}
        conversationId={conversationId || undefined}
        suppressAutocomplete={suppressAutocomplete}
        textareaProps={{
          ...textareaProps,
          style: mergedStyle,
          rows: 1,
          className: 'os-composer__input',
          placeholder: composerPlaceholder,
          value,
        }}
      />
    )
  }

  return (
    <textarea
      {...textareaProps}
      style={mergedStyle}
      ref={composerRef as RefObject<HTMLTextAreaElement>}
      rows={1}
      className="os-composer__input"
      placeholder={composerPlaceholder}
      value={value}
    />
  )
}

export default PerAgentComposerInput

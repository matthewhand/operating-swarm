import {
  Children,
  Fragment,
  isValidElement,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { foregroundOnAvatarFill, parseComposerColour, useSeatAvatarColour } from '../lib/composerTargetTint'
import {
  loadComposerTargetTintEnabled,
  subscribeComposerTargetTint,
} from '../lib/composerTargetTintPrefs'
import { Textarea, LoadingDots } from './DaisyUI'
import { renderSafeMarkdown } from '../lib/markdown'
import { renderMarkdownSafe } from '../lib/markdownSafe'
import { setupCodeFenceControls } from '../lib/codeFences'
import { handleSettingsLinkClick } from '../lib/settingsLinks'
import { parseSupportNlBlueprintFence } from '../lib/supportNlBlueprint'
import { parseSupportNlRoutineFence } from '../lib/supportNlRoutine'
import { parseSupportNlSeatingFence } from '../lib/supportNlSeating'
import { parseProviderSetupFence } from '../lib/providerSetupCard'
import { SystemPreloadPill } from './SystemPreloadPill'
import { SkillChip } from './SkillChip'
import SupportCreatedBlueprintCard from './SupportCreatedBlueprintCard'
import SupportCreatedRoutineCard from './SupportCreatedRoutineCard'
import SupportCreatedSeatingCard from './SupportCreatedSeatingCard'
import ProviderSetupCard from './ProviderSetupCard'
import { splitSkillRefs, type SkillInfo } from '../lib/skills'
import { isFlagrantErrorText } from '../lib/flagrantErrors'
import {
  getBubbleTheme,
  loadBubbleTheme,
  renderStreamingAffordance,
  streamingAffordanceClass,
  type BubbleTheme,
} from '../lib/bubbleTheme'
import { AlertCircle, Brain, ChevronLeft, ChevronRight, RotateCcw } from 'lucide-react'
import { STREAM_REPLIES_CHANGED_EVENT, streamingPartialEnabled } from '../lib/streamReplies'
import { splitLeadingQuote } from '../lib/replyQuote'
import { parseMessageArtifacts } from '../lib/messageArtifactsMemo'
import { QuotedReply } from './QuotedReply'
import { SpecialStatusCard } from './SpecialCards'
import { stripVoiceNoteMarkdown, voiceNoteSources } from '../lib/voiceNotes'
import {
  collectOsMsgImages,
  mountImageStack,
  type ChatImageGalleryState,
  type ChatImageItem,
} from '../lib/chatImageGallery'
import { OverlayFocusTrap } from './OverlayFocusTrap'

export interface ChatMessageBubbleProps {
  role: 'user' | 'assistant' | 'system' | 'status'
  agentName: string
  text: string
  streaming: boolean
  edited?: boolean
  editing: boolean
  onCancelEdit: () => void
  onSaveEdit: (text: string) => void
  children?: ReactNode
  isSystemPreload?: boolean
  skillCatalog?: SkillInfo[]
  onOpenSkill?: (name: string) => void
  /** REQ-213: view-only hide for compacted system pills. */
  onRemoveCard?: () => void
  /** ISO timestamp for theme-owned chrome; omitted when unknown. */
  ts?: string
  /** Active bubble theme; defaults to speech so isolated renders stay pixel-parity. */
  theme?: BubbleTheme
  avatar?: ReactNode
  /** Seat id for the per-seat stream-replies override (#220). */
  seatId?: string
  /** Whether the collapsible thinking block is open (REQ-thinking-reaction). */
  thinkingOpen?: boolean
  /** Toggle thinking block callback (REQ-thinking-reaction). */
  onToggleThinking?: (open?: boolean) => void
  /** #850: Whether this message is from a Herdr agent. */
  isHerdr?: boolean
  /** #1168: server never confirmed this optimistic send — offer resend. */
  sendFailed?: boolean
  /** Distinguishes a client refusal from a socket that never confirmed. */
  sendFailure?: 'dropped' | 'refused'
  /** #1168: resend a lost send (same text, same row). */
  onResend?: () => void
  /** #1411: this turn is only an emoji reaction — no text body. */
  reactionOnly?: boolean
}

/**
 * One chat bubble. Inline edit is entered from MessageRowActions (REQ-869);
 * the bubble itself never starts edit on click (REQ-867).
 */
export const ChatBubbleBody = memo(
  function ChatBubbleBody({
    text,
    streaming,
    skillCatalog,
    onOpenSkill,
    theme,
    seatId,
    thinkingOpen,
    onToggleThinking,
    isHerdr,
    hasSupplementalContent = false,
  }: {
    text: string
    streaming: boolean
    skillCatalog?: SkillInfo[]
    onOpenSkill?: (name: string) => void
    theme?: BubbleTheme
    seatId?: string
    thinkingOpen?: boolean
    onToggleThinking?: (open?: boolean) => void
    isHerdr?: boolean
    hasSupplementalContent?: boolean
  }) {
    const mdRef = useRef<HTMLDivElement | null>(null)
    const expandedIndicesRef = useRef<Set<number>>(new Set())
    const unwrappedIndicesRef = useRef(new Set<number>())
    const [, setStreamEpoch] = useState(0)
    // Click-to-expand gallery for inline transcript images (stack when 2+).
    const [gallery, setGallery] = useState<ChatImageGalleryState | null>(null)
    const touchStartX = useRef<number | null>(null)
    const galleryCloseRef = useRef<HTMLButtonElement | null>(null)
    const stackFocusRef = useRef<HTMLElement | null>(null)
    useEffect(() => {
      const onChange = () => setStreamEpoch((n) => n + 1)
      window.addEventListener(STREAM_REPLIES_CHANGED_EVENT, onChange)
      return () => window.removeEventListener(STREAM_REPLIES_CHANGED_EVENT, onChange)
    }, [])
    const activeTheme = theme ?? loadBubbleTheme()
    const allowPartial = streamingPartialEnabled({ theme: activeTheme, seatId })
    const displayText =
      streaming && !allowPartial ? '' : streaming ? renderMarkdownSafe(text) : text
    const affordanceClass =
      streaming && allowPartial && renderStreamingAffordance(activeTheme) !== 'none'
        ? streamingAffordanceClass(activeTheme)
        : ''
    // #565: a reply is only markdown — the quote is the blockquote the send
    // path prepends. Split it off so it can be clamped/expanded on screen while
    // the bytes that went on the wire stay whole.
    // #1322: audio-attachment messages render a real <audio controls>, not an
    // image and not only a sanitized markdown string.
    const audioSrcs = voiceNoteSources(displayText)
    const transcriptText = stripVoiceNoteMarkdown(displayText)
    const quoted = splitLeadingQuote(transcriptText)
    const contentText = quoted ? quoted.body : transcriptText
    // Memoized on the text itself, and shared with the transcript row that asks
    // the same question of the same turn — so a re-render of a turn whose text
    // has not changed re-reads one record instead of re-parsing the message.
    const { body: cleanedText, thinking } = parseMessageArtifacts(contentText)
    const { prose, card } = parseSupportNlBlueprintFence(cleanedText)
    const { prose: proseAfterRoutine, card: routineCard } = parseSupportNlRoutineFence(prose)
    const { prose: proseAfterSeating, card: seatingCard } =
      parseSupportNlSeatingFence(proseAfterRoutine)
    // #894: the bootstrap seat may attach an in-chat provider setup card.
    const { prose: proseAfterSetup, card: setupCard } = parseProviderSetupFence(proseAfterSeating)
    const segments = splitSkillRefs(proseAfterSetup)

    useEffect(() => {
      const root = mdRef.current
      if (!root) return
      // Set up code-copy and collapsible code fence controls (REQ-127, REQ-117)
      setupCodeFenceControls(root, expandedIndicesRef.current, undefined, unwrappedIndicesRef.current)

      const openGallery = (items: ChatImageItem[], index: number) => {
        if (!items.length) return
        const stack = root.querySelector('[data-testid="chat-image-stack"]') as HTMLElement | null
        stackFocusRef.current = stack || (document.activeElement as HTMLElement | null)
        setGallery({ items, index: Math.max(0, Math.min(index, items.length - 1)) })
      }

      // 2+ images -> compact stack with count badge; click opens gallery.
      mountImageStack(root, openGallery)

      const onClick = (event: globalThis.MouseEvent) => {
        const target = event.target as HTMLElement | null
        if (target?.closest?.('[data-testid="chat-image-stack"]')) {
          return
        }
        const img =
          target && target.tagName === 'IMG'
            ? (target as HTMLImageElement)
            : (target?.closest?.('img.os-msg-image') as HTMLImageElement | null)
        if (img?.getAttribute('src') && !img.closest('.os-msg-image-stack')) {
          event.preventDefault()
          stackFocusRef.current = img
          const all = collectOsMsgImages(root)
          const src = img.getAttribute('src') || img.src
          const index = Math.max(0, all.findIndex((item) => item.src === src))
          openGallery(all.length ? all : [{ src, alt: img.alt || '' }], index === -1 ? 0 : index)
          return
        }
        handleSettingsLinkClick(event)
      }
      root.addEventListener('click', onClick)
      return () => root.removeEventListener('click', onClick)
    }, [displayText])

    useEffect(() => {
      if (!gallery) return undefined
      const focusClose = window.setTimeout(() => {
        galleryCloseRef.current?.focus()
      }, 0)
      return () => window.clearTimeout(focusClose)
    }, [gallery])

    useEffect(() => {
      if (!gallery) return undefined
      const onKeyDown = (event: globalThis.KeyboardEvent) => {
        if (event.key === 'Escape') {
          setGallery(null)
          return
        }
        if (event.key === 'ArrowRight') {
          event.preventDefault()
          setGallery((prev) =>
            prev && prev.items.length > 1
              ? { ...prev, index: (prev.index + 1) % prev.items.length }
              : prev,
          )
          return
        }
        if (event.key === 'ArrowLeft') {
          event.preventDefault()
          setGallery((prev) =>
            prev && prev.items.length > 1
              ? { ...prev, index: (prev.index - 1 + prev.items.length) % prev.items.length }
              : prev,
          )
        }
      }
      document.addEventListener('keydown', onKeyDown)
      return () => document.removeEventListener('keydown', onKeyDown)
    }, [gallery])

    if (
      audioSrcs.length === 0 &&
      (transcriptText.length === 0 || (prose.length === 0 && !thinking))
    ) {
      if (!streaming && hasSupplementalContent) return null
      return streaming ? (
        <span data-reply-dots=""><LoadingDots size="sm" /></span>
      ) : (
        <span className="opacity-60">(empty response)</span>
      )
    }

    const mdClass =
      'chat-md break-words [&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-base-300/40 [&_pre]:p-2 [&_code]:text-sm [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_a]:underline'

    const markdown =
      segments.every((segment) => segment.type === 'text') ? (
        <div
          ref={mdRef}
          data-testid="chat-md"
          data-streaming-partial={streaming && allowPartial ? 'true' : undefined}
          className={mdClass}
          dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(proseAfterSetup) }}
        />
      ) : (
        <div
          ref={mdRef}
          data-testid="chat-md"
          data-streaming-partial={streaming && allowPartial ? 'true' : undefined}
          className={mdClass}
        >
          {segments.map((segment, index) => {
            if (segment.type === 'text') {
              return (
                <span
                  key={`t-${index}`}
                  dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(segment.text) }}
                />
              )
            }
            const info = skillCatalog?.find((row) => row.name === segment.ref.name)
            const missing = Boolean(skillCatalog && !info)
            return (
              <SkillChip
                key={`s-${index}-${segment.ref.name}`}
                name={segment.ref.name}
                raw={segment.ref.raw}
                skill={info}
                missing={missing}
                onClick={() => onOpenSkill?.(segment.ref.name)}
              />
            )
          })}
        </div>
      )

    const thinkingEl = !isHerdr && thinking ? (
      <details
        className="group/thinking my-1.5 rounded border border-base-content/15 bg-base-300/30 text-xs transition-colors open:bg-base-300/50"
        open={thinkingOpen}
        onToggle={(e) => onToggleThinking?.((e.target as HTMLDetailsElement).open)}
        data-testid="chat-thinking-block"
      >
        <summary className="flex cursor-pointer select-none items-center gap-1.5 px-2.5 py-1.5 font-medium opacity-80 hover:opacity-100 focus:outline-none">
          <Brain className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>Thinking</span>
          <ChevronRight className="h-3.5 w-3.5 opacity-60 transition-transform group-open/thinking:rotate-90 ml-auto" />
        </summary>
        <div
          className="border-t border-base-content/10 px-3 py-2 text-xs leading-relaxed opacity-85 font-mono whitespace-pre-wrap select-text"
          data-testid="chat-thinking-content"
        >
          {thinking}
        </div>
      </details>
    ) : null

    const activeItem = gallery ? gallery.items[gallery.index] : null
    const galleryCount = gallery?.items.length ?? 0
    const showGalleryNav = galleryCount > 1

    const closeGallery = () => {
      setGallery(null)
      const restore = stackFocusRef.current
      if (restore && typeof restore.focus === 'function') {
        window.setTimeout(() => restore.focus(), 0)
      }
    }

    const stepGallery = (delta: number) => {
      setGallery((prev) => {
        if (!prev || prev.items.length < 2) return prev
        const next = (prev.index + delta + prev.items.length) % prev.items.length
        return { ...prev, index: next }
      })
    }

    const lightboxEl = gallery && activeItem ? (
      <OverlayFocusTrap initialFocus={() => galleryCloseRef.current}>
        <div
          className="os-msg-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={showGalleryNav ? "Image gallery" : "Image preview"}
          data-testid="chat-image-lightbox"
          onClick={closeGallery}
          onTouchStart={(event) => {
            touchStartX.current = event.changedTouches[0]?.clientX ?? null
          }}
          onTouchEnd={(event) => {
            const start = touchStartX.current
            touchStartX.current = null
            if (start == null || !showGalleryNav) return
            const end = event.changedTouches[0]?.clientX
            if (end == null) return
            const dx = end - start
            if (Math.abs(dx) < 40) return
            stepGallery(dx < 0 ? 1 : -1)
          }}
        >
          <button
            type="button"
            ref={galleryCloseRef}
            className="os-msg-lightbox__close"
            aria-label="Close image gallery"
            data-testid="chat-image-lightbox-close"
            onClick={(event) => {
              event.stopPropagation()
              closeGallery()
            }}
          >
            ×
          </button>
          {showGalleryNav ? (
            <button
              type="button"
              className="os-msg-lightbox__nav os-msg-lightbox__nav--prev"
              aria-label="Previous image"
              data-testid="chat-image-lightbox-prev"
              onClick={(event) => {
                event.stopPropagation()
                stepGallery(-1)
              }}
            >
              <ChevronLeft className="h-5 w-5" aria-hidden="true" />
            </button>
          ) : null}
          <div
            className="os-msg-lightbox__stage"
            onClick={(event) => event.stopPropagation()}
          >
            <img
              className="os-msg-lightbox__img"
              src={activeItem.src}
              alt={activeItem.alt}
              data-testid="chat-image-lightbox-img"
            />
            <div className="os-msg-lightbox__meta" data-testid="chat-image-lightbox-meta">
              {showGalleryNav ? (
                <span data-testid="chat-image-lightbox-position">
                  {gallery!.index + 1} / {galleryCount}
                </span>
              ) : null}
              {activeItem.alt ? (
                <span className="os-msg-lightbox__alt" data-testid="chat-image-lightbox-alt">
                  {activeItem.alt}
                </span>
              ) : null}
            </div>
          </div>
          {showGalleryNav ? (
            <button
              type="button"
              className="os-msg-lightbox__nav os-msg-lightbox__nav--next"
              aria-label="Next image"
              data-testid="chat-image-lightbox-next"
              onClick={(event) => {
                event.stopPropagation()
                stepGallery(1)
              }}
            >
              <ChevronRight className="h-5 w-5" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </OverlayFocusTrap>
    ) : null

    const audioEl =
      audioSrcs.length > 0 ? (
        <div className="os-msg-audio-stack" data-testid="voice-note-bubbles">
          {audioSrcs.map((src) => (
            <audio
              key={src}
              className="os-msg-audio"
              controls
              preload="metadata"
              playsInline
              src={src}
              data-testid="voice-note-player"
            />
          ))}
        </div>
      ) : null

    const body = (
      <>
        {quoted ? <QuotedReply quote={quoted.quote} /> : null}
        {thinkingEl}
        {audioEl}
        {prose.length > 0 ? markdown : null}
        {affordanceClass ? (
          <span
            className={affordanceClass}
            data-testid="stream-affordance"
            aria-hidden="true"
          />
        ) : null}
      </>
    )

    if (!card && !setupCard && !routineCard && !seatingCard) {
      return (
        <>
          {body}
          {lightboxEl}
        </>
      )
    }

    return (
      <div data-testid="chat-md-with-nl-card">
        {body}
        {card ? <SupportCreatedBlueprintCard card={card} /> : null}
        {routineCard ? <SupportCreatedRoutineCard card={routineCard} /> : null}
        {seatingCard ? <SupportCreatedSeatingCard card={seatingCard} /> : null}
        {setupCard ? <ProviderSetupCard spec={setupCard} /> : null}
        {lightboxEl}
      </div>
    )
  },
  (prev, next) =>
    prev.text === next.text &&
    prev.streaming === next.streaming &&
    prev.skillCatalog === next.skillCatalog &&
    prev.onOpenSkill === next.onOpenSkill &&
    prev.theme === next.theme &&
    prev.seatId === next.seatId &&
    prev.thinkingOpen === next.thinkingOpen &&
    prev.onToggleThinking === next.onToggleThinking &&
    prev.isHerdr === next.isHerdr &&
    prev.hasSupplementalContent === next.hasSupplementalContent,
)

function hasBubbleChildren(children: ReactNode): boolean {
  // Conditional nulls, empty arrays and empty fragments do not supply content.
  return Children.toArray(children).some((child) => {
    if (typeof child === 'string') return child.trim().length > 0
    if (isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment) {
      return hasBubbleChildren(child.props.children)
    }
    return true
  })
}

export function ChatMessageBubble({
  role,
  agentName,
  text,
  streaming,
  edited,
  editing,
  onCancelEdit,
  onSaveEdit,
  children,
  isSystemPreload,
  skillCatalog,
  onOpenSkill,
  onRemoveCard,
  ts,
  avatar,
  theme,
  seatId,
  thinkingOpen,
  onToggleThinking,
  isHerdr,
  sendFailed,
  sendFailure,
  onResend,
  reactionOnly = false,
}: ChatMessageBubbleProps) {
  const [draft, setDraft] = useState(text)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  /** #521: last measured height of the rendered bubble, in px. */
  const bubbleRef = useRef<HTMLDivElement | null>(null)
  const bubbleHeightRef = useRef<number>(0)
  const [tintEnabled, setTintEnabled] = useState(loadComposerTargetTintEnabled)
  useEffect(() => subscribeComposerTargetTint(setTintEnabled), [])
  const seatColour = useSeatAvatarColour(seatId)

  const userBubbleTint = useMemo(() => {
    if (role !== 'user' || !tintEnabled || !seatColour) return null
    const parsed = parseComposerColour(seatColour)
    if (!parsed || parsed.a <= 0) return null
    return {
      bg: seatColour,
      fg: foregroundOnAvatarFill(parsed),
    }
  }, [role, tintEnabled, seatColour])

  useEffect(() => {
    if (editing) {
      setDraft(text)
      const id = window.setTimeout(() => textareaRef.current?.focus(), 0)
      return () => window.clearTimeout(id)
    }
    return undefined
  }, [editing, text])

  // #521: record the bubble's height while it is on screen, so entering edit
  // mode starts from the size of the message being edited rather than from a
  // fixed `min-h-24`, which is what made long messages shrink.
  useLayoutEffect(() => {
    if (editing) return
    const height = bubbleRef.current?.getBoundingClientRect().height ?? 0
    if (height > 0) bubbleHeightRef.current = height
  })

  // #721 (supersedes the per-row #675/#774 presentation): the divider is ONE
  // transcript-level rail — rows only own the fixed-width gutter, so the
  // line cannot re-flow when messages append.
  if (role === 'system' || isSystemPreload) {
    return (
      <div className="flex justify-start w-full my-1" data-testid="chat-system-preload">
        <SystemPreloadPill text={text} onRemove={onRemoveCard} />
      </div>
    )
  }

  const handleEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onCancelEdit()
      return
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      onSaveEdit(draft)
    }
  }

  const speaker = role === 'user' ? 'You' : agentName
  const themeDef = getBubbleTheme(theme)
  /* The theme decides whether this row carries a clock at all, and it is the
     theme's own declaration rather than a check here: a renderer that tested
     `theme === 'irc'` would put a per-message time back on every theme the next
     time one is added, and nothing would say so. `showTimestamp` defaults to
     false, so an undeclared theme is silent. IRC and trajectory opt in. */
  const timeLabel = themeDef.showTimestamp ? themeDef.formatTimestamp(ts) : ''
  const timeEl = timeLabel ? (
    <time className="os-bubble-time" dateTime={ts} data-testid="bubble-time">
      {timeLabel}
    </time>
  ) : null
  const placement = themeDef.timestampPlacement

  return (
    <div
      className={`chat group ${role === 'user' ? 'chat-end' : 'chat-start'}`}
      data-message-role={role}
      data-speaker={speaker}
      data-ts={ts || undefined}
      data-message-theme={themeDef.id}
      data-message-layout={themeDef.messageLayout}
      data-timestamp-placement={placement}
      data-action-row-placement={themeDef.actionRowPlacement}
      aria-label={`${speaker} message`}
    >
      {avatar && themeDef.showAvatar ? (
        <div
          className="chat-image avatar shrink-0"
          data-testid="chat-avatar"
          data-avatar-anchor="bottom"
        >
          {avatar}
        </div>
      ) : null}
      {placement === 'inline' && timeEl ? (
        <span className="os-bubble-time-inline" data-testid="bubble-time-slot">
          {timeEl}
        </span>
      ) : null}
      <div
        className="chat-header os-bubble-meta text-xs opacity-60"
        data-speaker={speaker}
        data-testid={placement === 'above' ? 'bubble-time-slot' : undefined}
      >
        {placement === 'above' ? timeEl : null}
        {edited ? (
          <span className="font-normal opacity-70" data-testid="edited-hint">
            edited
          </span>
        ) : null}
      </div>
      {editing ? (
        // #521: the editor is the same bubble — same `chat-bubble` box, same
        // role colours, same width contract — so it cannot be narrower than
        // what it replaces. Height floors at the measured message height and
        // scrolls beyond it.
        <div
          className={`chat-bubble w-full max-w-xl select-text ${
            role === 'user' ? 'bg-neutral text-neutral-content' : 'bg-base-200 text-base-content'
          }`}
          data-testid="chat-bubble"
          data-editing="true"
        >
          <Textarea
            ref={textareaRef}
            aria-label="Edit message"
            size="sm"
            className="os-bubble-editor w-full"
            style={
              bubbleHeightRef.current > 0
                ? { minHeight: `${Math.round(bubbleHeightRef.current)}px` }
                : undefined
            }
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleEditorKeyDown}
          />
          <div className="mt-2 flex justify-end gap-1">
            <button type="button" className="btn btn-ghost btn-xs" onClick={onCancelEdit}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary btn-xs"
              title="Save the edit without sending a message"
              onClick={() => onSaveEdit(draft)}
            >
              Save
            </button>
          </div>
        </div>
      ) : (
        <div
          ref={bubbleRef}
          className={`chat-bubble select-text ${
            role === 'user'
              ? userBubbleTint
                ? ''
                : 'bg-neutral text-neutral-content'
              : 'bg-base-200 text-base-content'
          }${reactionOnly ? ' os-reaction-only-bubble' : ''}`}
          data-testid="chat-bubble"
          data-reaction-only={reactionOnly ? 'true' : undefined}
          data-tinted={userBubbleTint ? 'true' : undefined}
          style={
            userBubbleTint
              ? ({
                  backgroundColor: userBubbleTint.bg,
                  color: userBubbleTint.fg,
                  '--os-user-bubble-bg': userBubbleTint.bg,
                  '--os-user-bubble-fg': userBubbleTint.fg,
                } as CSSProperties &
                  Record<'--os-user-bubble-bg' | '--os-user-bubble-fg', string>)
              : undefined
          }
        >
          {reactionOnly ? (
            <div className="os-reaction-only" data-testid="reaction-only-bubble" aria-label="Reaction only">
              {children}
            </div>
          ) : role === 'status' && isFlagrantErrorText(text) ? (
            // #746: flagrant transport/runtime failures render out-of-band —
            // a dedicated error element, not a chat-card lookalike, so the
            // conversation history is never contaminated by a dead turn.
            <div
              className="os-flagrant-error"
              role="alert"
              data-testid="flagrant-error"
            >
              <span className="os-flagrant-error__label">Error</span>
              <span className="os-flagrant-error__text">{text}</span>
            </div>
          ) : role === 'status' ? (
            // #533: status notices (context culls, session restores, hop
            // chatter) collapse to a one-line card instead of raw text — one
            // implementation, carried by every bubble theme.
            <SpecialStatusCard summary={text} />
          ) : (
            <ChatBubbleBody
              text={text}
              streaming={streaming}
              skillCatalog={skillCatalog}
              onOpenSkill={onOpenSkill}
              theme={theme}
              seatId={seatId}
              thinkingOpen={thinkingOpen}
              onToggleThinking={onToggleThinking}
              isHerdr={isHerdr}
              hasSupplementalContent={hasBubbleChildren(children)}
            />
          )}
          {reactionOnly ? null : children}
          {sendFailed && role === 'user' ? (
            <div
              className="os-send-failed mt-2 flex items-center justify-between gap-2.5 rounded-lg bg-base-100/95 px-2.5 py-1.5 text-xs text-base-content shadow-sm border border-error/40"
              data-testid="send-failed"
            >
              <div className="flex items-center gap-1.5 text-error font-medium">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {sendFailure === 'refused'
                    ? 'Not sent — the route was not ready. The draft is still here.'
                    : 'Not sent — the connection dropped.'}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-xs btn-error text-error-content font-medium gap-1 shrink-0"
                onClick={onResend}
                data-testid="resend-button"
                aria-label="Retry sending message"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                Retry
              </button>
            </div>
          ) : null}
        </div>
      )}
      {placement === 'below' && timeEl ? (
        <div className="chat-footer os-bubble-time-below" data-testid="bubble-time-slot">
          {timeEl}
        </div>
      ) : null}
    </div>
  )
}

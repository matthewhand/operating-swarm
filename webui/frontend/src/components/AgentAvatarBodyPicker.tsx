import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import AnimatedAvatar from './AnimatedAvatar'
import {
  markAvatarBodyShapeMigrated,
  saveAvatarBodyShape,
  useAvatarBodyShape,
} from '../lib/animatedAvatar/bodyLook'
import { normalizeBodyHex, resolveBodyColour } from '../lib/animatedAvatar/palette'
import {
  AVATAR_BODY_SHAPE_LABELS,
  AVATAR_BODY_SHAPES,
  type AvatarBodyShape,
} from '../lib/animatedAvatar/shapes'
import { readDocumentTheme, subscribeDocumentTheme, themeColourPack } from '../lib/animatedAvatar/themePack'

function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href]'),
  ).filter((node) => !node.hasAttribute('disabled') && node.tabIndex >= 0)
}

export const PICKER_CLIP_SELECTOR = '.os-agent-editor-panels'
export const PICKER_CLIP_PAD_PX = 8

export function pickerMaxHeightForClip(
  dialogTop: number,
  clipBottom: number,
  pad = PICKER_CLIP_PAD_PX,
): number {
  return Math.max(120, Math.floor(clipBottom - dialogTop - pad))
}

export function rectFullyInside(
  inner: { top: number; right: number; bottom: number; left: number },
  outer: { top: number; right: number; bottom: number; left: number },
): boolean {
  return (
    inner.top >= outer.top &&
    inner.bottom <= outer.bottom &&
    inner.left >= outer.left &&
    inner.right <= outer.right
  )
}

export interface AgentAvatarBodyPickerProps {
  agentId: string
  color: string
  onColorChange: (next: string) => void
  shape?: AvatarBodyShape | null
  onShapeChange?: (next: AvatarBodyShape | null) => void
  onResetLook?: () => void
}

export default function AgentAvatarBodyPicker({
  agentId,
  color,
  onColorChange,
  shape,
  onShapeChange,
  onResetLook,
}: AgentAvatarBodyPickerProps) {
  const panelId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const theme = useSyncExternalStore(subscribeDocumentTheme, readDocumentTheme, readDocumentTheme)
  const storedShape = useAvatarBodyShape(agentId)
  const pack = themeColourPack(theme)
  const bodyShape = shape || storedShape
  const previewColor = resolveBodyColour(agentId, color)
  const selectedHex = normalizeBodyHex(color.trim())

  const dismiss = useCallback((restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  useEffect(() => {
    setOpen(false)
  }, [agentId])

  useEffect(() => {
    if (!open) return undefined
    const node = panelRef.current
    const root = rootRef.current
    node?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        dismiss(true)
        return
      }
      if (event.key !== 'Tab' || !node) return
      const items = focusableIn(node)
      if (items.length === 0) {
        event.preventDefault()
        return
      }
      const active = document.activeElement
      const first = items[0]
      const last = items[items.length - 1]
      const leavingBackward =
        event.shiftKey && (active === first || active === node || !node.contains(active))
      const leavingForward = !event.shiftKey && active === last
      if (!leavingBackward && !leavingForward) return
      event.preventDefault()
      event.stopPropagation()
      ;(leavingBackward ? last : first).focus()
    }
    const onPointer = (event: PointerEvent) => {
      if (!root || !(event.target instanceof Node) || root.contains(event.target)) return
      setOpen(false)
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', onPointer)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', onPointer)
    }
  }, [dismiss, open])

  useLayoutEffect(() => {
    if (!open) return undefined
    const dialog = panelRef.current
    if (!dialog) return undefined
    const clip = dialog.closest(PICKER_CLIP_SELECTOR)
    if (!(clip instanceof HTMLElement)) return undefined
    const apply = () => {
      const room = pickerMaxHeightForClip(
        dialog.getBoundingClientRect().top,
        clip.getBoundingClientRect().bottom,
      )
      dialog.style.maxHeight = `${room}px`
    }
    apply()
    const Observer = typeof ResizeObserver === 'function' ? ResizeObserver : null
    const observer = Observer ? new Observer(apply) : null
    observer?.observe(clip)
    clip.addEventListener('scroll', apply, { passive: true })
    window.addEventListener('resize', apply)
    return () => {
      observer?.disconnect()
      clip.removeEventListener('scroll', apply)
      window.removeEventListener('resize', apply)
      dialog.style.maxHeight = ''
    }
  }, [open])

  const pickShape = (next: AvatarBodyShape) => {
    markAvatarBodyShapeMigrated(agentId)
    onShapeChange?.(next)
  }

  const resetLook = () => {
    markAvatarBodyShapeMigrated(agentId)
    saveAvatarBodyShape(agentId, null)
    if (onResetLook) {
      onResetLook()
      return
    }
    onColorChange('')
    onShapeChange?.(null)
  }

  return (
    <div
      ref={rootRef}
      className="os-avatar-body-picker"
      data-testid="agent-avatar-body-picker"
    >
      <button
        ref={triggerRef}
        type="button"
        className="os-avatar-body-picker__trigger"
        data-testid="agent-editor-avatar-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((current) => !current)}
      >
        <AnimatedAvatar
          agentId={agentId}
          color={previewColor}
          shape={bodyShape}
          size="lg"
          state={open ? 'streaming' : 'idle'}
          frozen={!open}
          alt=""
        />
        <span className="os-avatar-body-picker__trigger-label">Edit colour and shape</span>
      </button>

      {open ? (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label="Avatar colour and shape"
          aria-modal="true"
          tabIndex={-1}
          className="os-avatar-body-picker__dialog"
          data-testid="agent-avatar-body-dialog"
        >
          <div
            className="os-avatar-body-picker__scroll"
            data-testid="agent-avatar-body-scroll"
            data-picker-scrollport="true"
          >
            <div className="os-avatar-body-picker__toolbar">
              <p className="os-avatar-body-picker__heading">Theme pack</p>
              <button
                type="button"
                className="os-avatar-body-picker__close"
                aria-label="Close colour and shape"
                onClick={() => dismiss(true)}
              >
                Close
              </button>
            </div>
            <div className="os-avatar-body-picker__swatches" role="list">
              {pack.map((swatch) => (
                <button
                  key={swatch.id}
                  type="button"
                  className="os-avatar-body-picker__swatch"
                  aria-label={swatch.name}
                  aria-pressed={selectedHex === swatch.hex}
                  data-swatch-id={swatch.id}
                  data-swatch-hex={swatch.hex}
                  style={{ backgroundColor: swatch.hex }}
                  onClick={() => onColorChange(swatch.hex)}
                />
              ))}
            </div>

            <p className="os-avatar-body-picker__heading">Custom colour</p>
            <div className="os-avatar-body-picker__custom">
              <input
                type="color"
                aria-label="Pick avatar color"
                data-testid="agent-avatar-color-picker"
                className="os-avatar-body-picker__native"
                value={/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(previewColor) ? previewColor : '#888888'}
                onChange={(event) => onColorChange(event.target.value)}
              />
              <label className="os-avatar-body-picker__hex">
                <span>Avatar color</span>
                <input
                  name="agent-avatar-color"
                  value={color}
                  placeholder={previewColor}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => onColorChange(event.target.value)}
                />
              </label>
            </div>

            <p className="os-avatar-body-picker__heading" id={`${panelId}-shapes`}>
              Shape
            </p>
            <div
              className="os-avatar-body-picker__shapes"
              data-testid="agent-avatar-body-shapes"
              role="group"
              aria-labelledby={`${panelId}-shapes`}
            >
              {AVATAR_BODY_SHAPES.map((item) => (
                <button
                  key={item}
                  type="button"
                  className="os-avatar-body-picker__shape"
                  aria-label={AVATAR_BODY_SHAPE_LABELS[item]}
                  aria-pressed={bodyShape === item}
                  onClick={() => pickShape(item)}
                >
                  <AnimatedAvatar
                    agentId={`${agentId}-${item}`}
                    color={previewColor}
                    shape={item}
                    size="sm"
                    state="idle"
                    frozen
                    alt=""
                  />
                  <span>{AVATAR_BODY_SHAPE_LABELS[item]}</span>
                </button>
              ))}
            </div>
          </div>

          <div
            className="os-avatar-body-picker__footer"
            data-testid="agent-avatar-body-footer"
            data-picker-footer="true"
          >
            <button
              type="button"
              className="os-avatar-body-picker__reset"
              data-testid="agent-avatar-body-reset"
              onClick={resetLook}
            >
              Reset to default
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

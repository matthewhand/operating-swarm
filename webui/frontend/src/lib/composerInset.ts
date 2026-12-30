/** Live bottom inset so the sticky composer never covers transcript content. */

export const COMPOSER_INSET_VAR = '--os-chat-composer-inset'

/**
 * Root-scoped counterpart of {@link COMPOSER_INSET_VAR}: how far the dock's TOP
 * edge sits above the viewport's bottom edge, in px.
 *
 * Why a second variable and not the first. `--os-chat-composer-inset` is written
 * as an inline style on the transcript scroll pane, so it is readable only by that
 * pane and its descendants. A toast stack is `position: fixed` under a
 * `display: contents` region at the app root, so it inherits nothing from the
 * transcript and cannot see it — which is why a bottom-anchored toast had to be
 * placed against a guessed 16px gutter while the composer sat under it.
 *
 * Why the dock's top edge rather than its height. The dock carries
 * `-mb-3`, so its border box ends 12px above the viewport bottom; height alone
 * would leave the overlay 12px short. Measuring top-to-bottom-edge sidesteps
 * negative margins, transforms and any future offset on the dock, because it
 * reads where the dock actually is rather than inferring it from how tall it is.
 */
export const DOCK_CLEARANCE_VAR = '--os-chat-dock-clearance'

/** Slack used when deciding whether the user is still pinned to the bottom. */
export const COMPOSER_PIN_SLACK_PX = 48

export function measureComposerDockInset(dock: Element | null): number {
  if (!dock) return 0
  const box = dock.getBoundingClientRect()
  const height = box.height || (dock instanceof HTMLElement ? dock.offsetHeight : 0)
  return Math.max(0, Math.ceil(height))
}

export function composerInsetCustomProperty(insetPx: number): {
  [COMPOSER_INSET_VAR]: string
} {
  return { [COMPOSER_INSET_VAR]: `${Math.max(0, insetPx)}px` }
}

/**
 * Distance from the viewport's bottom edge up to the dock's top edge, in px.
 *
 * 0 when there is no dock or it has not been laid out, which is the right answer
 * both ways: a page with no composer has no bottom band to clear, and an element
 * the renderer has not laid out has no position to read.
 */
export function measureDockClearanceFromViewportBottom(dock: Element | null): number {
  if (!dock) return 0
  const box = dock.getBoundingClientRect()
  if (!box.height) return 0
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight
  if (!viewportHeight) return 0
  return Math.max(0, Math.ceil(viewportHeight - box.top))
}

/**
 * Publish {@link DOCK_CLEARANCE_VAR} on the document root for as long as `dock`
 * is mounted. Returns the teardown.
 *
 * Measured, never assumed. The composer is not a fixed height — it grows with
 * attachments, with the send/stop swap, and with the text scale — so a constant
 * written here would be a guess that holds right up until the operator attaches a
 * file. Two things move the dock and both are observed: the dock's own box, via a
 * ResizeObserver, and the viewport, which slides the dock without resizing it.
 *
 * The property is removed on teardown rather than zeroed, so "no dock here" and
 * "the dock went away" both fall back to the CSS default instead of leaving a
 * stale measurement behind for the next page.
 */
export function publishDockClearance(dock: Element | null): () => void {
  const root = document.documentElement
  const apply = () => {
    root.style.setProperty(DOCK_CLEARANCE_VAR, `${measureDockClearanceFromViewportBottom(dock)}px`)
  }
  apply()

  const observer = dock && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(apply) : null
  if (observer && dock) observer.observe(dock)
  window.addEventListener('resize', apply)

  return () => {
    observer?.disconnect()
    window.removeEventListener('resize', apply)
    root.style.removeProperty(DOCK_CLEARANCE_VAR)
  }
}

export function isPinnedToTranscriptBottom(
  el: { scrollHeight: number; scrollTop: number; clientHeight: number },
  insetPx: number,
  slackPx = COMPOSER_PIN_SLACK_PX,
): boolean {
  const threshold = Math.max(slackPx, insetPx)
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold
}

export function scrollTranscriptToBottom(box: HTMLElement | null, listEnd?: HTMLElement | null) {
  if (box) {
    box.scrollTop = box.scrollHeight
    return
  }
  listEnd?.scrollIntoView({ block: 'end' })
}

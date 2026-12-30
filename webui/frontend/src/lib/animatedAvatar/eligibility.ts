import { isSpriteAvatarTheme } from '../spriteAvatar'

/**
 * Phase-1's sphere remains available for animated/legacy themes. Organic
 * Blobs now have their own animated identity and must not be replaced by a
 * generic sphere when Animated avatars is on (the default). Custom uploads
 * always win; Bee retains the existing sphere stripes until its own animation
 * path has an equivalent verified replacement.
 */
export function shouldRenderAnimatedSphere(input: {
  mode: string
  custom?: boolean
  theme?: string
}): boolean {
  return !input.custom && input.mode !== 'off' && input.theme !== 'blobs' && !isSpriteAvatarTheme(input.theme)
}

/**
 * Ancestors that already own the tap (header-pill config, rail row select,
 * theme chooser). The poke cycle must not share that hit target.
 */
const EXISTING_ACTION =
  'button, a[href], [role="button"], [data-theme-chooser], .os-agent-row'

/** True only when this host is the poke target, not a face inside another control. */
export function shouldHandlePoke(host: Element | null): boolean {
  if (!host) return false
  const action = host.closest(EXISTING_ACTION)
  return !action || action === host
}

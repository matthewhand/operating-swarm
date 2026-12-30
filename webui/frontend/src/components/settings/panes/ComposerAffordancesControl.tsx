/**
 * #1215 / #1219 / #1220 — the settings controls for the composer affordances.
 *
 * ViewportComposerAffordancesControl (#1219 + #1215): a #833-style tier
 * table for the composer's provider/model routing picker. Mobile ships
 * HIDDEN — on a phone the picker eats the composer (#1219); tablet and
 * desktop keep #878's visible default. Every cell is an explicit override
 * (#1215): the shipped default is only what shows before the user chooses.
 *
 * RewriteEnabledControl (#1220): a single toggle for the "Rewrite prompt
 * with AI" action. Default OFF — enabling it is a deliberate opt-in to
 * auxiliary LLM inference per rewrite. Not tiered: the cost concern is
 * viewport-independent.
 *
 * Lives next to the #833 action-row control in Aesthetics → Viewport so
 * all per-tier visibility rules share one documented home.
 */
import { useEffect, useState } from 'react'
import {
  COMPOSER_SHOW_PROVIDER_TIERS_EVENT,
  loadRewriteEnabled,
  loadShowProviderTiers,
  saveRewriteEnabled,
  saveShowProviderTiers,
  COMPOSER_SEND_BUTTON_TIERS_EVENT,
  loadSendButtonTiers,
  saveSendButtonTiers,
} from '../../../lib/composerAffordances'
import { saveEmacsBindings, useEmacsBindings } from '../../../lib/emacsBindings'
import {
  NOTIFICATION_MODES,
  NOTIFICATION_MODES_CHANGED_EVENT,
  loadNotificationModes,
  saveNotificationModes,
  type NotificationMode,
  type ResponsivePref,
  type ViewportTier,
} from '../../../lib/responsivePrefs'

const TIERS: ReadonlyArray<{ id: ViewportTier; icon: string; hint: string }> = [
  { id: 'mobile', icon: '📱', hint: 'Hidden by default — the picker eats a phone composer' },
  { id: 'tablet', icon: '📟', hint: 'Visible by default' },
  { id: 'desktop', icon: '🖥️', hint: 'Visible by default' },
]

const NOTIFICATION_MODE_LABELS: Record<NotificationMode, string> = {
  none: 'Off',
  inline: 'Inline row',
  popups: 'Toast popup',
}

function useNotificationModes() {
  const [pref, setPref] = useState(() => loadNotificationModes())
  useEffect(() => {
    const sync = () => setPref(loadNotificationModes())
    window.addEventListener(NOTIFICATION_MODES_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(NOTIFICATION_MODES_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  return [pref, setPref] as const
}

function useSendButtonTiers() {
  const [pref, setPref] = useState(() => loadSendButtonTiers())
  useEffect(() => {
    const sync = () => setPref(loadSendButtonTiers())
    window.addEventListener(COMPOSER_SEND_BUTTON_TIERS_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(COMPOSER_SEND_BUTTON_TIERS_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  return [pref, setPref] as const
}

function useShowProviderTiers() {
  const [pref, setPref] = useState(() => loadShowProviderTiers())
  useEffect(() => {
    const sync = () => setPref(loadShowProviderTiers())
    window.addEventListener(COMPOSER_SHOW_PROVIDER_TIERS_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(COMPOSER_SHOW_PROVIDER_TIERS_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  return [pref, setPref] as const
}

export function ViewportComposerAffordancesControl() {
  const [pref, setPref] = useShowProviderTiers()
  const [sendPref, setSendPref] = useSendButtonTiers()
  const [noticePref, setNoticePref] = useNotificationModes()

  return (
    <div className="space-y-2" data-testid="viewport-composer-control">
      <p className="text-sm font-medium">Composer provider dropdown per device</p>
      <div className="overflow-x-auto">
        <table className="table table-sm">
          <thead>
            <tr>
              <th className="w-1/2">Show provider/model picker in message input</th>
              {TIERS.map((tier) => (
                <th key={tier.id} className="text-center">
                  <span aria-hidden="true">{tier.icon}</span>{' '}
                  <span className="capitalize">{tier.id}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="text-xs text-base-content/60">
                Provider &amp; model routing picker
              </td>
              {TIERS.map((tier) => (
                <td key={tier.id} className="text-center">
                  <input
                    type="checkbox"
                    className="toggle toggle-sm"
                    checked={pref[tier.id]}
                    title={tier.hint}
                    aria-label={`Show provider dropdown in message input on ${tier.id}`}
                    data-testid={`composer-provider-${tier.id}`}
                    onChange={(e) => {
                      const next: ResponsivePref<boolean> = { ...pref, [tier.id]: e.target.checked }
                      setPref(saveShowProviderTiers(next))
                    }}
                  />
                </td>
              ))}
            </tr>
            {/* The send button, in the SAME table and against the same TIERS
                array, so the column headers cannot drift between the two rows.

                Labelled with its consequence because the row is not
                self-explanatory: Enter sends regardless of this, so a reader
                who hides the button must not conclude they have disabled
                sending. Note the axis is the OPPOSITE of the row above — that
                one is hidden on mobile because it eats a phone composer, this
                one is about reclaiming desktop width. */}
            <tr>
              <td className="text-xs text-base-content/60">
                Composer send button — Enter always sends regardless
                <span className="block text-base-content/40">
                  Ships hidden on desktop, visible on touch. Hiding it keeps the
                  send action itself, it only stops painting the arrow.
                </span>
              </td>
              {TIERS.map((tier) => (
                <td key={tier.id} className="text-center">
                  <input
                    type="checkbox"
                    className="toggle toggle-sm"
                    checked={sendPref[tier.id]}
                    title={`Send button on ${tier.id}`}
                    aria-label={`Show the composer send button on ${tier.id}`}
                    data-testid={`composer-send-button-${tier.id}`}
                    onChange={(e) => {
                      const next: ResponsivePref<boolean> = { ...sendPref, [tier.id]: e.target.checked }
                      setSendPref(saveSendButtonTiers(next))
                    }}
                  />
                </td>
              ))}
            </tr>
            {/* #1874: transcript progress notices, in the SAME table and against
                the same TIERS array again, so a third row cannot invent its own
                column order.

                Three options rather than a toggle because the two things it
                replaces are genuinely different surfaces: an inline row is
                permanent transcript content, a toast is transient chrome over
                the conversation. The copy below states the limit honestly —
                this chooses where an already-rendered notice appears, and
                choosing Off does not mean the seat cannot notify you. */}
            <tr>
              <td className="text-xs text-base-content/60">
                Transcript progress notices — session starts, CLI steps, dropdown changes
              </td>
              {TIERS.map((tier) => (
                <td key={tier.id} className="text-center">
                  <select
                    className="select select-sm"
                    value={noticePref[tier.id]}
                    aria-label={`Show transcript progress notices on ${tier.id}`}
                    data-testid={`notification-mode-${tier.id}`}
                    onChange={(e) => {
                      const next: ResponsivePref<NotificationMode> = {
                        ...noticePref,
                        [tier.id]: e.target.value as NotificationMode,
                      }
                      setNoticePref(saveNotificationModes(next))
                    }}
                  >
                    {NOTIFICATION_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {NOTIFICATION_MODE_LABELS[mode]}
                      </option>
                    ))}
                  </select>
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      <p className="text-xs text-base-content/60">
        Mobile ships hidden — flip it on deliberately if you want provider
        routing on a phone. Changes apply immediately, no reload.
      </p>
      <p className="text-xs text-base-content/60" data-testid="notification-mode-copy">
        Progress notices ship Off on every tier: nothing appears until you
        pick a tier here. Off hides the notice from the transcript — it is still
        recorded, so turning Inline row back on restores it exactly. This is a
        view setting, not delivery and not permissions: it does not create
        notices that were never sent, and Off does not mean this seat cannot
        notify you. Carried summaries and rate-limit warnings always stay in the
        transcript, because a toast cannot hold what they carry.
      </p>
    </div>
  )
}

export function RewriteEnabledControl() {
  const [enabled, setEnabled] = useState(() => loadRewriteEnabled())
  useEffect(() => {
    const sync = () => setEnabled(loadRewriteEnabled())
    window.addEventListener('swarm:set-composer-rewrite-enabled', sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener('swarm:set-composer-rewrite-enabled', sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  return (
    <div className="space-y-2" data-testid="rewrite-enabled-control">
      <div className="form-control">
        <label className="label cursor-pointer justify-start gap-4">
          <input
            type="checkbox"
            className="toggle toggle-sm"
            checked={enabled}
            aria-label="Enable AI prompt rewrite in the composer"
            data-testid="rewrite-enabled-toggle"
            onChange={(e) => setEnabled(saveRewriteEnabled(e.target.checked))}
          />
          <span className="label-text">Rewrite prompt with AI</span>
        </label>
        <p className="text-xs text-base-content/60">
          Off by default: each rewrite sends your draft to the configured
          LLM as auxiliary inference. Enabling adds the “Rewrite prompt with AI”
          button above the message field.
        </p>
      </div>
    </div>
  )
}

/**
 * The optional Emacs line motions, in the composer's own section.
 *
 * Off by default, and not a stylistic choice: in a `<textarea>` the browser
 * maps `Ctrl+A` to select-all, and `preventDefault()` on `keydown` genuinely
 * suppresses it. So switching this on knowingly removes select-all from the
 * composer. Somebody who wants that can have it; nobody should get it by
 * accident.
 *
 * The copy below is load-bearing rather than explanatory. Of the four bindings
 * originally requested, three do not survive contact with a real browser, and
 * the only honest thing to do with the rest is say what changes, what is
 * platform-blocked, and what to use instead:
 *
 *  - `Ctrl+W` is NOT bound, because it cannot be. There is no Electron shell,
 *    so the browser owns the accelerator: it closes the tab in Chrome and
 *    Firefox on Windows and Linux and no page can prevent that. The action it
 *    stands for ships on `Alt+W` instead, which this pref claims while it is
 *    on; `Ctrl+Backspace` is native delete-previous-word and needs no pref, so
 *    it works with this switched off too.
 *  - `Ctrl+E` works in Chrome and cannot be intercepted in Firefox, where it is
 *    the reserved "focus search bar" shortcut.
 *  - `Ctrl+U` (kill to line start) is bound, but we do not know whether it
 *    works. It is documented as view-source in Chrome and Firefox, which is the
 *    same class of reservation that makes `Ctrl+W` undeliverable, and that has
 *    never been checked in a real browser (jsdom has no accelerator layer and no
 *    browser was available to try). So it is stated as unverified rather than
 *    claimed working or claimed broken — see ADR-019. `Home`, then `Shift+Home`
 *    selection plus `Backspace`, reaches the same edit with no accelerator at
 *    all.
 *
 * Reads the pref through the shared hook so a mounted composer updates live —
 * the same event + `storage` subscription shape as the control above.
 */
export function EmacsBindingsControl() {
  const enabled = useEmacsBindings()
  return (
    <div className="space-y-2" data-testid="emacs-bindings-control">
      <div className="form-control">
        <label className="label cursor-pointer justify-start gap-4">
          <input
            type="checkbox"
            className="toggle toggle-sm"
            checked={enabled}
            aria-label="Emacs keybindings in the composer"
            data-testid="emacs-bindings-toggle"
            onChange={(e) => saveEmacsBindings(e.target.checked)}
          />
          <span className="label-text">Emacs keybindings in the composer</span>
        </label>
        <div className="text-xs text-base-content/60 space-y-1" data-testid="emacs-bindings-copy">
          <p>
            Off by default. When enabled, <code>Ctrl+A</code> moves to line start
            (replacing browser select-all in composer) and <code>Alt+W</code> deletes
            the previous word.
          </p>
          <details className="mt-1">
            <summary className="cursor-pointer font-medium text-base-content/75 hover:underline focus:outline-none focus:ring-1 focus:ring-primary rounded">
              Keyboard shortcuts and browser limitations
            </summary>
            <div className="mt-1 space-y-1 pl-2 border-l border-base-300">
              <p>
                While this is on, <code>Ctrl+A</code> moves to the beginning of the line
                and the browser&apos;s select-all no longer applies in the composer;{' '}
                <code>Ctrl+E</code> moves to the end, but cannot be intercepted in Firefox,
                where it is the reserved &quot;focus search bar&quot; shortcut.
              </p>
              <p>
                <code>Alt+W</code> deletes the previous word while this is on.{' '}
                <code>Ctrl+W</code> is not bound and cannot be: it closes the browser tab in Chrome
                and Firefox and a page cannot prevent that — use <code>Alt+W</code> or{' '}
                <code>Ctrl+Backspace</code> (native, and available with this switched off) instead.
              </p>
              <p>
                <code>Ctrl+U</code> (kill to line start) is bound, but we have not been able to
                verify it in a real browser: it is documented as view-source in Chrome and Firefox,
                which is the kind of reservation that stops <code>Ctrl+W</code> working. If your
                browser claims it, press <code>Home</code> then <code>Shift+Home</code> and{' '}
                <code>Backspace</code> instead — no accelerator involved. Every action stays
                reachable without it via <code>Home</code>, <code>End</code> and <code>Backspace</code>.
              </p>
            </div>
          </details>
        </div>
      </div>
    </div>
  )
}

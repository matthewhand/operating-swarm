/** #856 slice B — RailPane (moved verbatim from SettingsSheet.tsx). */
import { useEffect, useState } from 'react'
import { loadRailSide, saveRailSide, type RailSide } from '../../../lib/railSide'
import AvatarThemePicker from '../.././AvatarThemePicker'
import { Input } from '../../DaisyUI'
import {
  DEFAULT_HOP_MODE,
  DEFAULT_HOP_TOKEN_BUDGET,
  hopPrefsSyncState,
  hydrateHopPrefs,
  loadHopPrefs,
  saveHopPrefs,
  subscribeHopPrefs,
  type HopMode,
} from '../../../lib/sessionHopPrefs'
import {
  type BumpScope,
} from '../../../lib/settingsPrefs'
import { DemoSectionProfileControl } from './DemoSectionProfileControl'
import { settingControlGroupRendered } from '../controlAudience1882'
import type { SettingsSurface } from '../surfaceMode'

/** #1882 — the section id this pane's audience table is keyed by. */
const RAIL_SECTION = 'rail'

export function RailPane({
  bumpCompleted,
  onBumpCompleted,
  bumpScope,
  onBumpScope,
  demoRows,
  surface = 'operator',
}: {
  bumpCompleted: boolean
  onBumpCompleted: (next: boolean) => void
  bumpScope: BumpScope
  onBumpScope: (next: BumpScope) => void
  demoRows?: Array<{ id: string; kind?: string | null }>
  /**
   * #1882 — which surface is rendering this pane.
   *
   * `rail` is filed `every-user`, so it IS one of the four rows the simple surface
   * offers — which means without this prop the pane hands the demo section profile
   * to exactly the audience the simple surface exists for. Defaults to `operator`
   * for the same fail-safe reason as `GeneralPane`: this pane is exported from
   * `SettingsSheet.tsx` and rendered by callers outside this lane's ownership, and a
   * `simple` default would remove a control from all of them.
   */
  surface?: SettingsSurface
}) {
  // #816: sidepane dock edge — local state so the toggle repaints instantly;
  // the save announces via CustomEvent so the rail and App mirror live.
  const [currentSide, setCurrentSide] = useState<RailSide>(() => loadRailSide())
  // #1882 / A-132 — the hop reading preference, moved here from `cli-agents`.
  // Local state for the same reason as `currentSide` and for one more: `saveHopPrefs`
  // writes through and returns the stored value, so the radio repaints from what was
  // actually persisted rather than from what was asked for.
  const [hopPrefs, setHopPrefs] = useState(() => loadHopPrefs())
  const [hopSync, setHopSync] = useState(() => hopPrefsSyncState())
  // The value lives in the shared `UserPreference` row (A-132), so this pane's first
  // render can be the local mirror rather than the row, and two things follow.
  //
  // The subscription is what keeps a mounted control honest: `hydrateHopPrefs` adopts
  // the row's value when it differs, and without a listener the radios would keep
  // showing what *this* browser last wrote while the stored value says otherwise. It is
  // torn down on unmount — a listener that outlives its pane is how a closed settings
  // sheet goes on setting state, and the settings sheet is mounted and unmounted on
  // every section switch.
  //
  // The effect's own promise is deliberately not awaited into state: a hop hydration
  // that resolves after the pane is gone must not repaint a control nobody is looking
  // at, and the announcement path is what carries the value to whoever is still mounted.
  useEffect(() => {
    let live = true
    const unsubscribe = subscribeHopPrefs((next) => {
      if (live) setHopPrefs(next)
    })
    void hydrateHopPrefs()
      .catch(() => undefined)
      .then(() => {
        // Guarded rather than awaited into state: the settings sheet unmounts this pane
        // on every section switch, and a hydration that resolves afterwards must not
        // set state on a control that is no longer mounted.
        if (live) setHopSync(hopPrefsSyncState())
      })
    return () => {
      live = false
      unsubscribe()
    }
  }, [])
  return (
    <div className="space-y-4">
      <div>
        <h4 className="text-lg font-semibold">Rail</h4>
        <p className="mt-1 text-sm text-base-content/70">
          Drag conversation rows to reorder them. Hidden stays its own list.
          Favourite tiles keep their own order.
        </p>
      </div>
      {/* #1882 — `layout` is filed every-user, so this gate is a no-op today. It is
          written anyway, and deliberately: the rule the document guard enforces is
          that EVERY declared group is gated by its table, so a reclassification is a
          one-line edit to `controlAudience1882.ts` and not an edit to this pane. An
          ungated every-user group would render correctly until the day someone
          classified it operator and nothing happened. */}
      {settingControlGroupRendered(RAIL_SECTION, 'layout', surface) ? (
        <fieldset className="space-y-2" data-testid="rail-side-setting">
          <legend className="text-sm font-semibold">Sidepane position</legend>
          <p className="text-sm text-base-content/70">
            Dock the agent rail to the left or right edge. The settings sheet
            opens on the opposite side either way.
          </p>
          <div className="flex gap-2">
            {(['left', 'right'] as const).map((side) => (
              <button
                key={side}
                type="button"
                className={`btn btn-sm ${side === currentSide ? 'btn-primary' : 'btn-outline'}`}
                aria-pressed={side === currentSide}
                data-testid={`rail-side-${side}`}
                onClick={() => {
                  saveRailSide(side)
                  setCurrentSide(side)
                }}
              >
                {side === 'left' ? 'Left edge' : 'Right edge'}
              </button>
            ))}
          </div>
        </fieldset>
      ) : null}
      {/* #544 / REQ-922: the showcase control belongs beside the rail layout
          controls — a deep link like /?settings=rail lands here, and the
          toggle only living under General made it undiscoverable (#674 chase). */}
      {/* #1882 — the 'showcase' control group, gated by the section's audience
          table. `rail` is every-user, so this group is the one operator control a
          simple surface would otherwise hand to the person it is meant for. */}
      {settingControlGroupRendered(RAIL_SECTION, 'showcase', surface) ? (
        <section aria-labelledby="os-showcase-rail-heading" className="space-y-3">
          <h5
            id="os-showcase-rail-heading"
            className="text-base font-semibold border-b border-base-200 pb-1"
          >
            Showcase
          </h5>
          <DemoSectionProfileControl rows={demoRows ?? []} />
        </section>
      ) : null}
      {/* #736: the 'Manage surfaces' product-modes fieldset is retired —
          surfaces are always-on-if-configured; the gating contract is
          archived in docs/archive/product-modes.md. */}
      {/* #1882 — `ordering` is every-user, gated for the same reason as `layout`. */}
      {settingControlGroupRendered(RAIL_SECTION, 'ordering', surface) ? (
        <>
          <label className="label cursor-pointer justify-start gap-4">
            <input
              type="checkbox"
              className="toggle"
              checked={bumpCompleted}
              onChange={(event) => onBumpCompleted(event.target.checked)}
              aria-label="Bump completed agents to top"
            />
            <span className="label-text">Bump completed agents to top</span>
          </label>
          <p className="text-sm text-base-content/60">
            On: when a generation finishes, that agent moves to the top of the
            visible list. Off: order changes only by drag.
          </p>
          {/* #552: a scope on the preference above, not a second switch — it is only
              meaningful while the bump is on, so it is hidden otherwise. */}
          {bumpCompleted ? (
            <fieldset
              className="mt-2 ml-2 flex flex-col gap-1 border-l border-base-300 pl-3"
              data-testid="bump-completed-scope"
            >
              <legend className="sr-only">Bump scope</legend>
              {(
                [
                  { value: 'unassigned', label: 'Only Unassigned', hint: 'Agents you placed in a section keep their position.' },
                  { value: 'all', label: 'All sections', hint: 'Any finished agent moves to the top of its section.' },
                ] as const
              ).map((option) => (
                <label key={option.value} className="label cursor-pointer justify-start gap-3">
                  <input
                    type="radio"
                    className="radio radio-sm"
                    name="bump-completed-scope"
                    value={option.value}
                    checked={bumpScope === option.value}
                    onChange={() => onBumpScope(option.value)}
                    aria-label={option.label}
                  />
                  <span>
                    <span className="label-text">{option.label}</span>
                    <p className="mt-0.5 text-xs text-base-content/60">{option.hint}</p>
                  </span>
                </label>
              ))}
            </fieldset>
          ) : null}
        </>
      ) : null}
      {/* #1882 — `avatars`, every-user, gated for the same reason as `layout`. */}
      {settingControlGroupRendered(RAIL_SECTION, 'avatars', surface) ? (
        <div className="pt-2 border-t border-base-200">
          <AvatarThemePicker />
        </div>
      ) : null}
      {/* #1882 / **A-132** — `hop-context`, moved here from `cli-agents`.
          This is the pane that makes the row mean something. What a simple surface
          filters is the **section**, so the disclosure used to render inside
          `cli-agents` — correctly filed `every-user`, and unreachable from any simple
          surface, because that section is filed `operator`. It lives here because it
          is one of this person's own *reading* preferences, next to how their rail is
          docked and what their avatars look like. The gate is a no-op while the row is
          `every-user`, written anyway for the same reason as `layout`'s. */}
      {settingControlGroupRendered(RAIL_SECTION, 'hop-context', surface) ? (
        <details
          className="os-cli-hop-prefs collapse collapse-arrow rounded-box border border-base-300"
          data-testid="rail-hop-context"
        >
          <summary className="collapse-title text-sm font-semibold">When switching CLI</summary>
          <div className="collapse-content space-y-2">
            <p className="text-sm text-base-content/70">
              Quota hop starts a <strong>new</strong> session on the target CLI and seeds it with
              prior swarm context. Switching back is also a new session. Secrets and tool noise are
              omitted. Manual switch only — no automatic failover.
            </p>
            <div className="flex flex-wrap gap-3" role="radiogroup" aria-label="Hop context mode">
              {(['summary', 'full'] as HopMode[]).map((mode) => (
                <label key={mode} className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="session-hop-mode"
                    className="radio radio-sm"
                    checked={hopPrefs.mode === mode}
                    onChange={() => {
                      setHopPrefs(saveHopPrefs({ mode }))
                      setHopSync(hopPrefsSyncState())
                    }}
                  />
                  {mode === DEFAULT_HOP_MODE ? 'Summary (default)' : 'Full'}
                </label>
              ))}
            </div>
            <label className="form-control w-full max-w-xs">
              <span className="label-text text-sm">Token budget for injected context</span>
              <Input
                name="hop-token-budget"
                type="number"
                min={64}
                max={128000}
                value={String(hopPrefs.tokenBudget || DEFAULT_HOP_TOKEN_BUDGET)}
                onChange={(event) => {
                  setHopPrefs(saveHopPrefs({ tokenBudget: Number(event.target.value) }))
                  setHopSync(hopPrefsSyncState())
                }}
              />
            </label>
            {/* A-132 — the honest half of "saved". The write to the shared row is
                asynchronous and can fail (offline, throttled, a token-only browser whose
                PATCH is not its own bag); when it does, the value is in *this* browser
                only, and saying so is the difference between a preference that follows
                the person and one that quietly does not. */}
            {hopSync === 'failed' ? (
              <p className="text-sm text-warning" role="status" data-testid="hop-sync-failed">
                Saved in this browser only — the account could not be reached, so this will
                not follow you to your other machine.
              </p>
            ) : null}
          </div>
        </details>
      ) : null}
    </div>
  )
}

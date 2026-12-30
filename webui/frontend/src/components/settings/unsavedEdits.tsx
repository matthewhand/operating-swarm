/**
 * #2194 — the settings sheet's unsaved-edit registry.
 *
 * ## What is actually lost on a section switch (the audit #2194 asked for)
 *
 * The ticket names `autoCompressPct` and "others in `SettingsSheet.tsx`" as the
 * state at risk. Reading the sheet rather than the ticket, that is not where the
 * loss is, and saying so is the point of this file:
 *
 *  - **Sheet-scope state survives.** `SettingsSheet` stays mounted across a
 *    section switch — `section` is its own `useState` — so `hostname`,
 *    `autoCompressPct`, `contextStrategy`, `cullTriggerPct`,
 *    `cullFractionPct`, `selectedBlueprintId`, `bumpScope` and `searchQuery` are
 *    all still there when the operator comes back. The four context knobs are
 *    additionally persisted on every change (`saveUserPrefs` in the pane's
 *    `onChange`), so they are not "unsaved" in the first place. **Nothing about
 *    them is lost, and this file does not pretend otherwise.**
 *  - **Pane-scope state does not survive.** `renderPane[section]()` swaps the
 *    element tree, so the outgoing pane's local `useState` is unmounted with it.
 *    That is where a typed draft dies: the MCP server add form
 *    (`name`/`command`/`argsText`/`envName`), the remote add form
 *    (`remoteId`/`baseUrl`/`apiKeyEnv`/`sshTarget`/…), the plugin server form,
 *    the LLM-profile add form, the CLI-agent add form, the General pane's
 *    "about me" textarea, and — the three an earlier reading of this list missed
 *    — the three panes whose *own* value is only persisted by their own Save:
 *
 *    | section | lost | persisted by |
 *    | --- | --- | --- |
 *    | `about-me` | display name / timezone / notes | `saveUserPrefs` on submit |
 *    | `blueprint` | the typed recipe | `PUT /v1/blueprints/<id>/source` |
 *    | `llm-profiles` | Default + the per-task map | `PATCH /v1/llm-profiles/` |
 *
 *    The list missed them because they are older than the add forms and read as
 *    "just another settings form". They are not: each is a form whose value lives
 *    nowhere until its button is pressed, which is precisely the case this file
 *    exists for. `settingsUnsavedDrafts2194.test.tsx` drives all three through the
 *    real sheet — the real nav click and the real dialog — because a test that
 *    asserted "the pane registers a draft" would have passed before this leaf just
 *    as happily as after it.
 *
 * So the guard is registered by the pane that owns the draft, and the sheet is
 * the only thing that acts on it. No new settings store: the drafts already live
 * in the pane that has them, and this only records *that* they are unsaved.
 *
 * ## Why a registry and not "keep every pane mounted"
 *
 * Hiding inactive panes with CSS would preserve drafts for free, but it would
 * mount all 24 at once — every query, every poll, every add-form — to solve a
 * problem that only exists while someone is mid-draft. #2194's rubric allows
 * "warns **or** preserves"; warning is the cheaper half and the one that also
 * covers the case preservation cannot: an operator who switches away from a
 * half-typed API key and comes back minutes later should be *told*, not handed
 * a stale draft they forgot about.
 *
 * ## The rule the sheet enforces
 *
 * On any section change — a nav click, the debounced search auto-select, or the
 * breadcrumb's back affordance — if the *outgoing* section has a registered
 * draft, the change does not happen. `SettingsSheet` opens the shared
 * `ConfirmDialog` and only switches on an explicit confirm. Cancelling leaves
 * the pane, its draft and its focus exactly where they were; that recovery path
 * is the one worth testing, because a guard that cannot be backed out of is
 * worse than no guard.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'

import type { SettingsSection } from './kernel'

/**
 * Re-exported so a SHARED form component can name the section it is rendered in
 * without importing the whole nav registry to get one union member.
 */
export type { SettingsSection }

/** What one pane reports: the section it belongs to, and what is unsaved in it. */
export interface SettingsUnsavedDraft {
  readonly section: SettingsSection
  /** One operator-readable line. Never a secret, never a field-by-field dump. */
  readonly summary: string
}

interface SettingsUnsavedApi {
  readonly drafts: readonly SettingsUnsavedDraft[]
  register: (section: SettingsSection, summary: string | null) => void
  /** The draft that would be lost by leaving `section`, or `null`. */
  pendingFor: (section: SettingsSection) => SettingsUnsavedDraft | null
}

const SettingsUnsavedContext = createContext<SettingsUnsavedApi | null>(null)

/**
 * Holds the registry for one mounted sheet.
 *
 * Keyed by section rather than a single slot because the map is also the honest
 * answer to "what is unsaved right now": a pane that unmounts for a reason other
 * than a section switch (the whole sheet closing) unregisters on cleanup, so a
 * closed sheet cannot leave a phantom draft behind to block the next open.
 */
function SettingsUnsavedOwner({ children }: { children: ReactNode }) {
  const [drafts, setDrafts] = useState<readonly SettingsUnsavedDraft[]>([])

  const register = useCallback((section: SettingsSection, summary: string | null) => {
    setDrafts((prev) => {
      // Re-registering the same line must not append a second row, or the sheet
      // would warn about one draft twice and `pendingFor` would be ambiguous.
      const existing = prev.find((draft) => draft.section === section)
      if (summary == null) {
        return existing ? prev.filter((draft) => draft.section !== section) : prev
      }
      if (existing?.summary === summary) return prev
      return [...prev.filter((draft) => draft.section !== section), { section, summary }]
    })
  }, [])

  const value = useMemo<SettingsUnsavedApi>(
    () => ({
      drafts,
      register,
      pendingFor: (section) => drafts.find((draft) => draft.section === section) ?? null,
    }),
    [drafts, register],
  )

  return <SettingsUnsavedContext.Provider value={value}>{children}</SettingsUnsavedContext.Provider>
}

/**
 * The boundary a host mounts around a settings sheet.
 *
 * It **reuses an outer registry when there is one** rather than nesting a second
 * stateful copy. That is not tidiness: a nested boundary would silently swallow
 * every draft registered by a pane the host renders itself, and the sheet would
 * see no drafts and never warn — a guard that silently does nothing is the exact
 * failure this ticket is about. Reusing the outer registry makes the sheet's
 * guard cover panes mounted by the host as well as panes the sheet renders, and
 * it makes the seam testable without a private prop.
 */
export function SettingsUnsavedBoundary({ children }: { children: ReactNode }) {
  const outer = useContext(SettingsUnsavedContext)
  if (outer) return <>{children}</>
  return <SettingsUnsavedOwner>{children}</SettingsUnsavedOwner>
}

function useSettingsUnsavedApi(): SettingsUnsavedApi | null {
  return useContext(SettingsUnsavedContext)
}

/**
 * Report this pane's unsaved draft to the sheet, or `null` when there is none.
 *
 * Pass `null` for a pane that holds no unsubmitted input, and the guard simply
 * never fires for that section — which is the honest outcome for the many panes
 * whose controls save on change. The hook is a no-op when rendered outside a
 * boundary, so a pane can be unit-tested on its own without a sheet around it.
 *
 * `section` may also be `null`/`undefined`, for a **shared** form component that
 * is mounted from more than one host and only one of those hosts is a settings
 * section. `LlmProfileAddForm` is the case that exists: the settings pane passes
 * `'llm-profiles'` and the chat-side agent editor passes nothing. Registering
 * unconditionally would file the chat's form state under a section the sheet is
 * not showing, and the sheet would warn about a draft in a pane that is not on
 * screen.
 *
 * `summary` is a dependency on purpose: it is derived from the draft's own
 * fields, so it changes exactly when the draft becomes (or stops being) worth
 * warning about. A pane that wants "unsaved once any field is non-default"
 * computes that itself; this file deliberately does not know what "default"
 * means for a provider form or an env-var name.
 */
export function useSettingsUnsavedDraft(
  section: SettingsSection | null | undefined,
  summary: string | null | undefined,
): void {
  const api = useSettingsUnsavedApi()
  const register = api?.register
  const line = summary == null || summary === '' ? null : summary
  useEffect(() => {
    if (!register || !section) return
    register(section, line)
    return () => register(section, null)
  }, [register, section, line])
}

/** The sheet's read side. `null` outside a boundary, so tests need no wrapper. */
export function usePendingSettingsDrafts(): readonly SettingsUnsavedDraft[] {
  return useSettingsUnsavedApi()?.drafts ?? []
}

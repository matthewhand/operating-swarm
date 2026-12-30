/**
 * #856 slice B — LlmProfilesPane (moved verbatim from SettingsSheet.tsx).
 *
 * #1829 — the model-provider pane. Four things this file changed and why:
 *
 * 1. **Vendor grouping.** The list was flat, so six connections to two vendors
 *    read as six unrelated things. Groups come from
 *    `groupLlmProfilesByVendor`, which keys off the **profile's own `provider`**
 *    and the shared registry — never a model-id prefix and never a label list
 *    written here. Namespace is read *first*: a `cli`- or `remote`-namespace row
 *    is grouped as a CLI/remote row, because filing `claude-sonnet` under an
 *    Anthropic vendor heading would be the namespace firewall drawn as a heading.
 * 2. **A row states what it is for.** Endpoint, the derived request URL the
 *    operator would actually call, credential presence and the server's last
 *    check are all on the row. They used to require opening a form, which is the
 *    "honest status where it is set" rule: a state you can only read by opening
 *    something is a state you will not read.
 * 3. **One entry point.** `Edit` on a row opens the *same* `LlmProfileAddForm`
 *    and writes through the *same* `upsertLlmProfile` call as `Add`. Before this
 *    a stored profile had no edit control at all — editing meant retyping the
 *    record into a form whose heading said "Add".
 * 4. **Progressive disclosure.** Model defaults and task bindings sit above
 *    the catalogues. Native
 *    `<details>` rather than a JS toggle so it is on the Tab path with no key
 *    handler of ours, and so its children stay **mounted** — a closed
 *    disclosure that unmounts drops the form state every time it is toggled.
 *
 * Nothing here weakens the existing contracts: System1 gates stay out of every
 * chat surface, `credential presence` stays write-only, the health pill still
 * renders only the server's stored verdict on the connection's own row, and the
 * remove confirmation is still the shared dialog.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertCircle, ChevronDown, Pencil, Server, X } from 'lucide-react'
import { Alert, Button, Input, Select, useToast } from '../.././DaisyUI'
import LlmProfileAddForm from '../.././LlmProfileAddForm'
import { formatSetAt } from '../.././settings/SecretField'
import EnvOverrideBadge from '../.././EnvOverrideBadge'
import { useSettingsUnsavedDraft } from '../unsavedEdits'
import ProviderRateLimitFields from '../.././ProviderRateLimitFields'
import {
  fetchLlmProfiles,
  patchLlmProfiles,
  deleteLlmProfile,
  testLlmProfile,
  ApiError,
  type LlmProfile,
  type LlmProfileDependent,
  type LlmTaskClass,
} from '../../../lib/api'
import {
  MODEL_TYPE_LABELS,
  TASK_CLASS_LABELS,
  categorizerProfiles,
  chatProfiles,
  filterLlmProfiles,
  groupLlmProfilesByVendor,
  missingProfileWarning,
  profileHealthLabel,
  profileInventoryKind,
  profileModelType,
  uiStatusWarnings,
  unavailableReason,
  type LlmProviderGroup,
} from '../../../lib/llmProfiles'
import { useVendorCatalog } from '../../../lib/providerVendors'
import { declaredCompactionCacheWarning } from '../../../lib/idleCompaction'
import { getProviderIcon } from '../../../lib/providerIcons'
import { OVERLAY_CHROME_CLASSES } from '../../../lib/chromeOverlay'
import { ConfirmDialog, type ConfirmOutcome } from '../ConfirmDialog'

/** #1830 — one line per stored reference that would dangle on a delete. */
function dependentLines(dependents: LlmProfileDependent[] | undefined): string[] {
  return (dependents ?? []).map((row) =>
    row.kind === 'task_class' && TASK_CLASS_LABELS[row.ref as LlmTaskClass]
      ? `${TASK_CLASS_LABELS[row.ref as LlmTaskClass]} (task class)`
      : `${row.label || row.ref} (${row.kind})`,
  )
}

const HEALTH_TONE_CLASSES = {
  ok: 'text-success',
  warn: 'text-warning',
  error: 'text-error',
  neutral: 'text-base-content/60',
} as const

/**
 * #1831 — the honest answer about a stored connection's last check.
 *
 * Rendered from `profile.health`, which the server resolved: five states, never
 * a present-tense claim, and the relative stamp always present on a state that
 * came from a real measurement. One component for both row lists (the pickable
 * one and "Switched off"), because two copies is how a disabled connection ends
 * up described differently from an enabled one.
 *
 * The call sites gate on `profile.id === profile.connection_id`, which is the row
 * that *is* the connection rather than one of the model rows the backend
 * publishes underneath it. That is the same rule the server applies when it
 * decides which row carries `health`, and it is why a model row never grows a
 * pill claiming a state nobody measured.
 *
 * `role="status"` so the re-check is announced rather than silently swapping the
 * text under a reader, and the state is exposed as `data-state` rather than only
 * as a colour.
 */
function ConnectionHealthPill({
  profile,
  checking,
  nowMs,
}: {
  profile: LlmProfile
  checking: boolean
  nowMs: number
}) {
  const label = profileHealthLabel(profile.health, nowMs, checking)
  return (
    <span
      role="status"
      aria-live="polite"
      data-testid={`llm-profile-verdict-${profile.connection_id ?? profile.id}`}
      data-state={label.state}
      data-tone={label.tone}
      className={`ml-2 text-xs ${HEALTH_TONE_CLASSES[label.tone]}`}
    >
      {label.text}
    </span>
  )
}

/**
 * #1829 — a stable testid stem for a group, whichever axis filed it.
 *
 * A vendor group is keyed by its registry key; a namespace group is keyed by
 * `namespace-<kind>`; a row whose provider nobody declares is `other`. One stem
 * so a test — and the CSS — never has to know which axis produced a heading.
 */
function groupTestId(group: LlmProviderGroup): string {
  if (group.kind === 'vendor') return `llm-provider-group-${group.vendorKey}`
  if (group.kind === 'other') return 'llm-provider-group-other'
  return `llm-provider-group-namespace-${group.kind}`
}

/**
 * #1829 — the request URL a stored endpoint produces, or `null`.
 *
 * Adopting Open WebUI's derived-endpoint idea: naming the URL the gateway will
 * actually be asked for tells the operator what the connection is *for* without
 * a docs lookup, and it catches a wrong endpoint at read time rather than at
 * send time.
 *
 * `null` for a row with no stored endpoint, and for the `${ENV}` placeholder
 * form, because in both cases the URL cannot be known from the record — and a
 * derived URL that is a guess would be exactly the dishonest status this ticket
 * is closing. The row then says so instead of printing a plausible string.
 */
function derivedRequestUrl(baseUrl: string | undefined): string | null {
  const raw = String(baseUrl ?? '').trim()
  if (!raw) return null
  if (raw.startsWith('${')) return null
  const trimmed = raw.replace(/\/+$/, '')
  return `${trimmed}/chat/completions`
}

export function LlmProfilesPane({
  focusProviderId = null,
}: {
  focusProviderId?: string | null
}) {
  const { success, error: toastError } = useToast()
  const profilesQuery = useQuery({
    queryKey: ['llm-profiles'],
    queryFn: fetchLlmProfiles,
    retry: 1,
  })
  const remote = profilesQuery.data
  const [defaultId, setDefaultId] = useState('')
  const [overrideOn, setOverrideOn] = useState(false)
  const [overridePopupOpen, setOverridePopupOpen] = useState(false)
  // #575: the truth test for the boolean lives in the same data as the popup
  // rows, so the two cannot drift. A kind gains override support by flipping
  // `enabled` here (or, later, by its kind base declaring it) — the popup and
  // the flag update together, with no second list anywhere in the UI.
  const overrideTaskKinds = useMemo(
    () => [
      {
        id: 'api',
        label: 'API agents',
        enabled: true,
        reason: 'Per-task profile overrides (orchestration / auxiliary / delegation)',
        unavailableReason: '',
      },
      {
        id: 'cli',
        label: 'CLI agents',
        enabled: false,
        reason: 'The CLI owns its own model selection for the session',
        unavailableReason: 'Overrides are API-only for now — the CLI owns its own model selection',
      },
      {
        id: 'remote',
        label: 'Remote agents',
        enabled: false,
        reason: 'The remote provider exposes its own model picker',
        unavailableReason: 'Overrides are API-only for now — the remote provider picks its own models',
      },
    ],
    [],
  )
  const [taskMap, setTaskMap] = useState<Partial<Record<LlmTaskClass, string>>>({})
  const [saving, setSaving] = useState(false)
  const [addingProfile, setAddingProfile] = useState(false)
  // #1830 — the row awaiting a delete confirmation, or null. Consent is state,
  // so there is exactly one way to be "about to delete" and every other route
  // into the API has to go through the dialog.
  const [pendingRemove, setPendingRemove] = useState<LlmProfile | null>(null)
  const [removing, setRemoving] = useState(false)
  // #1817 — which row is being checked right now, if any. One record at a time,
  // and this is the *only* per-row state left here: the verdict itself is the
  // server's (`profile.health`, written onto the record by the probe endpoint),
  // so it survives a reload and cannot disagree with what a re-read returns.
  // #1831 — before this, a second `useState` map held the verdict and a reload
  // forgot it, which left "re-check everything" and "assume it still works" as
  // the only two options.
  const [testingRow, setTestingRow] = useState('')
  // #1831 — the instant every "N minutes ago" on this pane is measured against.
  // One value for the whole render, refreshed when the list is refetched, so the
  // stamps on two rows cannot disagree about what time it is — and so a re-render
  // for an unrelated reason does not silently make a verdict look older.
  const [renderedAt, setRenderedAt] = useState(() => Date.now())
  useEffect(() => {
    if (remote) setRenderedAt(Date.now())
  }, [remote])

  // #1829 — the vendor registry, and the one content query over the rows. State
  // rather than a URL parameter: this filter is a convenience over a list that
  // is already on screen, and a deep link to "the provider pane, filtered" would
  // be a second thing to keep working than the pane itself.
  const catalog = useVendorCatalog()
  const [search, setSearch] = useState('')
  const [openCatalogues, setOpenCatalogues] = useState<Record<string, boolean>>({})
  const [resultLimits, setResultLimits] = useState<Record<string, number>>({})
  // #1829 — the row being edited, or null. One record, and it is the *same* form
  // the add path uses, so there is no second create surface and no second write
  // API. Consent is state for remove (#1830); editing is state here for the same
  // reason — exactly one thing can be "open for edit" at a time.
  const [editing, setEditing] = useState<LlmProfile | null>(null)

  const resetAddForm = () => {
    setAddingProfile(false)
    setEditing(null)
  }
  const hydrated = useRef(false)
  // #2194 — what the server last acknowledged, for the same reason
  // `AboutMePane` keeps one: "unsaved" has to mean "differs from what is stored",
  // not "is not at the initial value". The initial value is `''`/`false`/`{}`, and
  // a pane whose stored default is already empty would otherwise warn about
  // nothing the operator typed. `null` is silent, so an unhydrated pane never
  // blocks a section switch.
  const storedRef = useRef<{ defaultId: string; overrideOn: boolean; taskMap: Partial<Record<LlmTaskClass, string>> } | null>(
    null,
  )
  useSettingsUnsavedDraft(
    'llm-profiles',
    storedRef.current !== null &&
      (storedRef.current.defaultId !== defaultId ||
        storedRef.current.overrideOn !== overrideOn ||
        JSON.stringify(storedRef.current.taskMap) !== JSON.stringify(taskMap))
      ? 'The Default profile and the per-task overrides have not been saved.'
      : null,
  )
  const defaultBadge = remote?.provenance?.default_llm_profile
  const defaultForced = Boolean(defaultBadge?.forced)

  useEffect(() => {
    if (!remote || hydrated.current) return
    hydrated.current = true
    setDefaultId(remote.default_llm_profile || '')
    setOverrideOn(Boolean(remote.override_per_task))
    setTaskMap({ ...remote.task_llm_profiles })
    storedRef.current = {
      defaultId: remote.default_llm_profile || '',
      overrideOn: Boolean(remote.override_per_task),
      taskMap: { ...remote.task_llm_profiles },
    }
  }, [remote])

  const profiles = remote?.profiles ?? []
  const compactId = taskMap.compaction || (overrideOn ? taskMap.auxiliary : '') || 'auxiliary'
  const profileFor = (id: string) => (remote?.profiles ?? []).find((profile) => profile.id === id)
  const cacheWarning = declaredCompactionCacheWarning(
    profileFor(defaultId), profileFor(compactId),
  )

  // #1817 — the switched-off half. Listed here and nowhere else: Default, the
  // per-task map and the composer all read `profiles`, which by construction
  // holds only pickable ids. This list exists so "off" is reversible from the
  // same place it was set, and so an operator can see that the record is still
  // there rather than gone.
  const disabledRows = remote?.disabled_profiles ?? []
  // #1745 — the Default and every task-class select are *chat* surfaces, so a
  // System1 gate is never one of their options. It has its own list below.
  const chatRows = chatProfiles(profiles)
  // The selectable API catalogue deduplicates model IDs across backends.
  // The inventory can still show every CLI's own list without changing routing.
  const inventoryRows = [...chatRows]
  const seenCliModels = new Set(chatRows.filter((row) => row.source === 'list_models')
    .map((row) => JSON.stringify([row.owned_by, row.id])))
  const cliNotes = new Map((remote?.cli_model_lists ?? []).map((entry) => [entry.cli, entry.warning]))
  for (const entry of remote?.cli_model_lists ?? []) {
    for (const model of entry.models) {
      const key = JSON.stringify([entry.cli, model])
      if (seenCliModels.has(key)) continue
      seenCliModels.add(key)
      inventoryRows.push({ id: model, object: 'llm_profile', source: 'list_models',
        namespace: 'cli', owned_by: entry.cli, model })
    }
  }
  const system1Rows = categorizerProfiles(profiles)
  const categorizerIds = new Set(system1Rows.map((profile) => profile.id))
  const ids = chatRows.map((profile) => profile.id)
  // #1829 — the query narrows the *rendered* rows only. It never touches `ids`,
  // which feeds the Default and per-task selects: typing in the filter box must
  // not remove a stored binding from a picker, because a filter that changes what
  // a save would write is a filter that can silently rewrite a default.
  const visibleChatRows = filterLlmProfiles(inventoryRows, search, catalog)
  const vendorGroups = groupLlmProfilesByVendor(visibleChatRows, catalog)
  const searching = search.trim().length > 0
  const counts = inventoryRows.reduce((total, row) => {
    total[profileInventoryKind(row)] += 1
    return total
  }, { connection: 0, runtime: 0, remote: 0, model: 0 })
  const updateSearch = (value: string) => { setSearch(value); setResultLimits({}); setOpenCatalogues({}) }
  const openGroup = (key: string, open: boolean) =>
    setOpenCatalogues((previous) => ({ ...previous, [key]: open }))
  const fallback = defaultId || remote?.default_llm_profile || 'default'
  const warnings = uiStatusWarnings(
    [
      ...(remote?.warnings ?? []),
      missingProfileWarning(defaultId, remote, fallback),
      ...((['orchestration', 'auxiliary', 'delegation'] as const).map((cls) =>
        overrideOn ? missingProfileWarning(taskMap[cls], remote, fallback) : null,
      )),
    ].filter((text): text is string => Boolean(text)),
  )

  // A stored default that is a gate would be unroutable; the backend refuses
  // the write, so surface the state rather than silently rendering a pick.
  const defaultIsCategorizer = categorizerIds.has(defaultId)

  const optionIds = Array.from(
    new Set(
      [
        ...ids,
        defaultId,
        ...Object.values(taskMap),
      ].filter((id): id is string => Boolean(id) && !categorizerIds.has(id)),
    ),
  )

  const handleRemove = async (profile: LlmProfile): Promise<ConfirmOutcome | void> => {
    setRemoving(true)
    try {
      await deleteLlmProfile(profile.id)
      setPendingRemove(null)
      hydrated.current = false
      await profilesQuery.refetch()
      success('LLM profile removed', `"${profile.id}" is gone from Settings.`)
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // The backend refused and told us what still points at this profile.
        // Show *its* list, not the copy the row was rendered with: the row's
        // dependents are a snapshot from the last GET and can be stale.
        const body = err.body as { dependents?: LlmProfileDependent[] } | undefined
        const blocked = dependentLines(body?.dependents ?? profile.dependents)
        return blocked.length
          ? { blocked }
          : { error: err.message }
      }
      return { error: err instanceof Error ? err.message : 'Request failed.' }
    } finally {
      setRemoving(false)
    }
  }

  /**
   * #1817 — check one stored connection, by name.
   *
   * It sends the *id*, not an endpoint and a model the client remembered: the
   * server reads its own record, so this button and the add form's Test button
   * run the same probe over the same inputs and cannot disagree about what a
   * connection is. It also cannot echo a secret — the credential travels as an
   * environment variable *name* and the value never leaves the server.
   *
   * #1831 — the server also *stores* what it found, as four non-secret fields on
   * that same record, and this function's whole job is to hand the display back
   * to the server: one `refetch` of the query that already owns the row. It does
   * not interpret the probe response, and it keeps no verdict of its own — a
   * second copy in component state is what made the old pill forget everything on
   * reload while looking authoritative until it did.
   */
  const handleTestRow = async (profile: LlmProfile): Promise<void> => {
    if (testingRow) return
    setTestingRow(profile.id)
    try {
      const result = await testLlmProfile({ profile_id: profile.id })
      if (result.health_persisted === false) {
        // The measurement is real and the config file refused to keep it. Saying
        // nothing would leave the operator looking at a green pill that a reload
        // erases, which is the failure this whole path exists to remove.
        toastError(
          `Checked ${profile.id}, but the verdict was not saved`,
          'It will not survive a reload. Check the server can write its config.',
        )
      }
    } catch (err) {
      // No measurement was made, so there is nothing to store and nothing to
      // show on the row beyond the verdict it already had. Reporting it here is
      // the whole of the failure path: writing an "error" onto the row would put
      // a transport failure in the same place as a provider that answered "no".
      toastError(
        `Could not check ${profile.id}`,
        err instanceof Error ? err.message : 'The request failed.',
      )
    } finally {
      setTestingRow('')
      // The server owns the verdict now, so the cache is invalidated whatever
      // happened above. A failed check leaves the previous answer standing, which
      // is exactly what it should leave.
      await profilesQuery.refetch()
    }
  }

  const handleSave = async (event: FormEvent) => {
    event.preventDefault()
    if (profilesQuery.isError || profiles.length === 0) {
      return
    }
    setSaving(true)
    try {
      const payload: {
        default_llm_profile?: string
        override_per_task: boolean
        task_llm_profiles: Partial<Record<LlmTaskClass, string>>
      } = {
        override_per_task: overrideOn,
        task_llm_profiles: overrideOn
          ? {
              orchestration: taskMap.orchestration || defaultId,
              auxiliary: taskMap.auxiliary || defaultId,
              delegation: taskMap.delegation || defaultId,
              compaction: taskMap.compaction || defaultId,
            }
          : taskMap,
      }
      if (defaultId.trim()) {
        payload.default_llm_profile = defaultId.trim()
      }
      const saved = await patchLlmProfiles(payload)
      setDefaultId(saved.default_llm_profile || defaultId)
      setOverrideOn(Boolean(saved.override_per_task))
      setTaskMap({ ...saved.task_llm_profiles })
      // The server's answer is the new baseline. Without this a successful save
      // leaves the draft registered and the next section switch warns about
      // something already stored.
      storedRef.current = {
        defaultId: saved.default_llm_profile || defaultId,
        overrideOn: Boolean(saved.override_per_task),
        taskMap: { ...saved.task_llm_profiles },
      }
      success(
        'LLM profiles saved',
        'Stored the workspace default and the task-class map. This save does not probe a connection.',
      )
    } catch (err) {
      toastError(
        'Could not save LLM profiles',
        err instanceof Error ? err.message : 'Request failed.',
      )
    } finally {
      setSaving(false)
    }
  }

  function rowProviderKey(profile: LlmProfile) {
    if (profile.source === 'cli') return `cli:${profile.id}`
    if (profile.source === 'remote') return `remote:${profile.owned_by || profile.id}`
    return `llm:${profile.id}`
  }

  function renderProfile(profile: LlmProfile) {
    const providerKey = rowProviderKey(profile)
    const advancedKey = `advanced:${providerKey}`
    const advancedOpen = openCatalogues[advancedKey] ?? focusProviderId === providerKey
    const rowKind = profileInventoryKind(profile)
    return (
      <li
        key={`${profile.source}:${profile.id}`}
        className="min-w-0 rounded-lg border border-base-300 bg-base-200/60 px-3 py-2 [overflow-wrap:anywhere]"
        data-testid="chat-profile-row"
      >
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        {/* #1829 — the id is the row's *identity*, so it stays on the row in
            mono — but it is no longer the only thing there. A reader now sees
            the model id, the endpoint, whether a credential is present and
            what the last check said without opening anything. */}
        <span className="font-mono" data-testid="chat-profile-id">
          {profile.id}
        </span>
        <span
          className="badge badge-ghost badge-sm"
          data-testid="chat-profile-badge"
        >
          {rowKind === 'connection' ? MODEL_TYPE_LABELS.chat : rowKind === 'runtime' ? 'Configured CLI runtime' : 'Remote agent'}
        </span>
        {profile.model ? (
          <span className="text-sm" data-testid="chat-profile-model">
            {profile.model}
          </span>
        ) : null}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-base-content/60">
          <span data-testid="chat-profile-source">{rowKind === 'connection' ? 'Configured API connection' : profile.source}</span>
          {profile.owned_by ? <span data-testid="chat-profile-vendor">{profile.owned_by}</span> : null}
          {/* #1829 — the endpoint, and the request URL it produces. Naming the
              URL the gateway will actually be asked for tells the operator what
              the connection is *for* without a docs lookup. When no endpoint is
              stored, or it is a `${ENV}` placeholder, the URL cannot be derived
              and the row says so rather than printing a plausible guess. */}
          {profile.base_url ? (
            <span data-testid="chat-profile-base-url">{profile.base_url}</span>
          ) : null}
          {derivedRequestUrl(profile.base_url) ? (
            <span data-testid="chat-profile-request-url">
              requests {derivedRequestUrl(profile.base_url)}
            </span>
          ) : (
            <span data-testid="chat-profile-endpoint-unknown" className="italic">
              {rowKind === 'connection' ? 'No endpoint is stored. This view cannot derive a request URL.' : 'Native backend'}
            </span>
          )}
        </div>
        {/* #1828 — credential presence, for a stored profile only. A CLI or
            remote row has no credential of its own, so the backend sends no
            presence fields for one and rendering a badge there would be a
            claim about something this list does not describe. */}
        {rowKind === 'connection' ? (
          <span
            className="ml-2 inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 text-xs text-base-content/70"
            data-testid="chat-profile-credential"
            data-configured={profile.api_key_set ? 'true' : 'false'}
          >
            {/* Glyph *and* word: presence is never colour alone, and never a
                bare icon a screen reader would have to guess at. */}
            <span aria-hidden="true">{profile.api_key_set ? '✓' : '○'}</span>
            <span>{profile.api_key_set ? 'Credential set' : 'No credential'}</span>
            {profile.api_key_env ? (
              <code
                className="min-w-0 rounded bg-base-300 px-1"
                data-testid="chat-profile-key-env"
              >
                {profile.api_key_env}
              </code>
            ) : null}
            {profile.api_key_set_at ? (
              <span className="text-base-content/60">
                {' '}
                · last set {formatSetAt(profile.api_key_set_at)}
              </span>
            ) : null}
          </span>
        ) : null}
        {/* #1830 — Remove appears only where there is a record behind the
            id. The catalog also publishes each profile's model id as its
            own row, and a Remove there could only ever 404. Locked while
            dependents exist, with the same consequence-first tooltip the
            #642 locks use, because the backend is the one that knows. */}
        {/* #1829 — the row's own controls. `Edit` opens the *same*
            `LlmProfileAddForm` and writes through the *same*
            `upsertLlmProfile` call as `Add`: before this a stored profile
            had no edit path at all, so changing an endpoint meant retyping
            the record into a form whose heading said "Add". Rendered only
            where `removable` is true, because that is the backend's own
            statement that a record exists behind this row — the extra
            catalog rows a connection publishes per model id have none, and
            an Edit there could only 404. */}
        {profile.removable ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="ml-2"
            data-testid={`llm-profile-edit-${profile.id}`}
            aria-label={`Edit ${profile.id}`}
            title={`Edit ${profile.id}`}
            onClick={() => {
              setEditing(profile)
              setAddingProfile(true)
            }}
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Edit</span>
          </Button>
        ) : null}
        {profile.removable ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="ml-2"
            data-testid={`llm-profile-remove-${profile.id}`}
            disabled={removing || (profile.dependents?.length ?? 0) > 0}
            aria-disabled={(profile.dependents?.length ?? 0) > 0 ? 'true' : undefined}
            title={
              (profile.dependents?.length ?? 0) > 0
                ? `Still in use by ${dependentLines(profile.dependents).join('; ')}`
                : undefined
            }
            onClick={() => setPendingRemove(profile)}
          >
            Remove
          </Button>
        ) : null}
        {/* #1817 — the connection check, on the row that owns a stored
            record. A row that names no connection has nothing to send: a
            CLI seat or a remote's own model list is probed by its own
            health path, and a Test here would 404 on an id that is not a
            profile. */}
        {rowKind === 'connection' && profile.connection_id ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="ml-2"
            data-testid={`llm-profile-test-${profile.connection_id}`}
            loading={testingRow === profile.connection_id}
            disabled={Boolean(testingRow)}
            onClick={() => void handleTestRow(profile)}
          >
            Test
          </Button>
        ) : null}
        {/* #1831 — the verdict is the server's, so it renders whether or
            not anything is in flight: "not checked yet" and "last check is
            out of date" are the two answers most likely to be misread as
            good news, and both need to be on screen to be readable. */}
        {rowKind === 'connection' ? (
          <ConnectionHealthPill
            profile={profile}
            checking={testingRow === profile.connection_id}
            nowMs={renderedAt}
          />
        ) : null}
        {/* #1829 — rate limits stay behind their own per-row disclosure,
            named with the record so two rows' disclosures are not the same
            accessible name. `open` is still driven by the deep link, because
            a link to "this provider's rate limits" has to keep arriving with
            them expanded. */}
        <details
          className="mt-2"
          data-testid="llm-profile-advanced-disclosure"
          open={advancedOpen}
          onToggle={(event) => {
            const open = event.currentTarget.open
            if (open !== advancedOpen) openGroup(advancedKey, open)
          }}
        >
          <summary
            className="cursor-pointer text-sm font-medium"
            aria-label={`Advanced ${profile.id}`}
          >
            Advanced
          </summary>
          {advancedOpen && <ProviderRateLimitFields
            providerKey={providerKey}
            autoFocus={focusProviderId === providerKey}
          />}
        </details>
      </li>
    )
  }

  function renderRows(key: string, rows: LlmProfile[], catalogue = false) {
    const limit = resultLimits[key] ?? 12
    const visible = rows.slice(0, limit)
    const focused = !catalogue && focusProviderId
      ? rows.find((row) => rowProviderKey(row) === focusProviderId) : undefined
    if (focused && !visible.includes(focused)) visible.push(focused)
    return (
      <>
        <ul className="min-w-0 space-y-1">
          {visible.map((row) => catalogue ? (
            <li key={row.id} className="min-w-0 break-words rounded bg-base-200/60 px-3 py-2 text-sm"
              data-testid="llm-catalogue-model">
              <span className="font-mono">{row.id}</span>
              {row.model && row.model !== row.id && <span className="ml-2 text-xs">{row.model}</span>}
              {row.source === 'list_models' && <span className="ml-2 text-xs text-base-content/70">Discovery entry</span>}
            </li>
          ) : renderProfile(row))}
        </ul>
        {visible.length < rows.length && <button type="button" className="btn btn-ghost btn-sm"
          onClick={() => setResultLimits((previous) => ({ ...previous, [key]: limit + 12 }))}>
          Show more ({rows.length - visible.length} remaining)
        </button>}
      </>
    )
  }

  function renderInventoryGroup(group: LlmProviderGroup) {
    const direct = group.rows.filter((row) => profileInventoryKind(row) !== 'model')
    const catalogues = new Map<string, LlmProfile[]>()
    for (const row of group.rows) {
      if (profileInventoryKind(row) !== 'model') continue
      const owner = row.connection_id || row.owned_by || 'Unattributed'
      const siblings = catalogues.get(owner) ?? []
      siblings.push(row)
      catalogues.set(owner, siblings)
    }
    const catalogueSource = group.kind === 'cli'
      ? remote?.list_models_source === 'req44' ? 'Discovery feed · may include cached results'
        : remote?.list_models_source === 'stub' ? 'Fallback catalogue · availability unverified'
        : 'Discovery freshness unavailable'
      : null
    return (
      <>
        {direct.length > 0 && renderRows(`${groupTestId(group)}:profiles`, direct)}
        {[...catalogues].map(([owner, rows]) => {
          const key = `${groupTestId(group)}:catalogue:${owner}`
          const open = openCatalogues[key] ?? searching
          return (
            <div key={key} className="min-w-0 rounded-lg border border-base-300 p-2">
              <button type="button" aria-expanded={open}
                className="flex min-h-8 w-full items-center gap-2 break-words text-left text-sm font-medium"
                onClick={() => openGroup(key, !open)}>
                <ChevronDown className={`h-4 w-4 shrink-0 ${open ? '' : '-rotate-90'}`} aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  {owner} model catalogue
                  {catalogueSource && <span className="block text-xs font-normal text-base-content/70">{cliNotes.get(owner) ? 'Discovery reported a warning · availability unverified' : catalogueSource}</span>}
                </span>
                <span className="shrink-0 text-xs font-normal">{rows.length} {rows.length === 1 ? 'entry' : 'entries'}</span>
              </button>
              {open && renderRows(key, rows, true)}
            </div>
          )
        })}
      </>
    )
  }

  return (
    <form className="min-w-0 space-y-4 break-words" onSubmit={handleSave}>
      <div>
        <h4 className="text-lg font-semibold">Connections and model catalogues</h4>
      </div>

      {profilesQuery.isPending ? (
        <p className="text-sm text-base-content/60">Loading profiles…</p>
      ) : profilesQuery.isError ? (
        <Alert type="warning" icon={<AlertCircle className="h-5 w-5" />}>
          <span className="text-sm">
            Could not load configured profiles. Chat still uses the server
            default when one is stored.
          </span>
        </Alert>
      ) : profiles.length === 0 && disabledRows.length > 0 ? (
        /* #1817 — "everything is switched off" is not "nothing is configured".
            The two are different facts and the operator's next action differs:
            one needs a new connection, the other needs a toggle. Saying "no
            connected models yet" here would send them to add a duplicate of a
            connection they already have. */
        <Alert type="info" icon={<Server className="h-5 w-5" />}>
          <span className="text-sm">
            Every connection here is switched off, so there is nothing to pick as
            the Default. Switch one back on below, or add a new connection.
          </span>
        </Alert>
      ) : profiles.length === 0 ? (
        /* #1829 — "nothing configured yet" is a state with a *different* next
           action from "your filter matched nothing", and one of the two offers to
           add a connection. Collapsing them (which is what OWUI's single "No
           results found" does) sends an operator with four configured providers
           and a mistyped query to add a fifth. This block is reachable only when
           the server published nothing at all, so the query cannot be the cause. */
        <div
          className="space-y-2 rounded-lg border border-dashed border-base-300 p-3"
          data-testid="llm-profiles-empty"
        >
          <p className="text-sm font-medium">No connected models yet</p>
          <p className="text-xs text-base-content/70">
            A model provider is how OpenRig reaches a model: an endpoint plus the
            name of the environment variable holding its key. Add one and OpenRig
            auto-assigns a default from whatever you connect — a CLI agent or a
            remote agent contributes models here too.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setEditing(null)
              setAddingProfile(true)
            }}
          >
            Add LLM profile
          </Button>
        </div>
      ) : null}

      <details className="space-y-3" data-testid="llm-profile-defaults-disclosure">
        <summary
          className="cursor-pointer text-sm font-medium"
          data-testid="llm-profile-defaults-summary"
        >
          Model defaults and task routing
          <span className="ml-2 text-xs text-base-content/60">
            {defaultIsCategorizer ? (
              `${defaultId} — a gate, not a chat model`
            ) : defaultId
              ? `Default: ${defaultId}${overrideOn ? ' · per-task overrides on' : ''}`
              : 'nothing selected yet — the server default applies'}
          </span>
        </summary>
        <div className="space-y-3">
      <Select
        label="Default"
        name="default-llm-profile"
        value={defaultId}
        onChange={(event) => setDefaultId(event.target.value)}
        size="sm"
        disabled={optionIds.length === 0 || defaultForced}
      >
        {optionIds.length === 0 ? (
          <option value="">No models connected</option>
        ) : null}
        {optionIds.map((id) => (
          <option key={id} value={id}>
            {id}
            {remote?.auto_picks?.default === id && remote.default_is_auto ? ' (auto)' : ''}
          </option>
        ))}
      </Select>
      {remote?.default_is_auto && remote.auto_picks?.default ? (
        <p className="text-xs text-base-content/60">
          Auto-picked Default: <code>{remote.auto_picks.default}</code>. Chat
          uses this until you save another id.
        </p>
      ) : null}
      {defaultIsCategorizer ? (
        <p className="text-xs text-warning" data-testid="default-is-categorizer">
          <code>{defaultId}</code> is a System1 categorizer, so it cannot be the
          chat default. Pick a chat LLM profile above.
        </p>
      ) : null}
      <EnvOverrideBadge badge={defaultBadge} />

      {/* #1829 — one form, one write API, reached from two places. `editing`
          decides whether the form opens on a stored record or a blank one; it does
          not change the endpoint, the payload builder or the validation. That is
          the whole point: before this, a stored profile had no edit path, so the
          only way to change one was to retype it into a form that said "Add" —
          which is how a rotation came to look like a fresh profile. */}
      {addingProfile ? (
        <LlmProfileAddForm
          className={`max-h-[min(70vh,36rem)] space-y-3 overflow-y-auto rounded-box p-4 ${OVERLAY_CHROME_CLASSES}`}
          // #1828 the add form needs the stored rows so its credential field can
          // show presence for the profile a re-save under the same name would
          // overwrite. Without it, a rotation looks like a fresh profile.
          existing={remote}
          editing={editing}
          // #2194 — this is the one host that renders the shared form inside a
          // settings section, so it is the one that names the section. The
          // chat-side agent editor passes nothing and registers no draft.
          unsavedSection="llm-profiles"
          onCancel={resetAddForm}
          onSaved={async () => {
            resetAddForm()
            hydrated.current = false
            await profilesQuery.refetch()
          }}
        />
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            setEditing(null)
            setAddingProfile(true)
          }}
        >
          Add LLM profile
        </Button>
      )}

      <button
        type="button"
        className="btn btn-outline btn-sm"
        data-testid="override-per-task-button"
        aria-haspopup="dialog"
        aria-expanded={overridePopupOpen}
        onClick={() => setOverridePopupOpen((open) => !open)}
      >
        <span className="label-text">Override per task</span>
        <span
          className={`badge badge-sm ${overrideOn ? 'badge-primary' : 'badge-ghost'}`}
          data-testid="override-per-task-state"
        >
          {overrideOn ? 'On' : 'Off'}
        </span>
        <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <p className="text-xs text-base-content/60">
        Set profiles for orchestration, auxiliary, delegation and compaction. The server’s compaction fallback is auxiliary.
      </p>

      {overridePopupOpen ? (
        <div
          role="dialog"
          aria-label="Per-task LLM overrides"
          data-testid="override-per-task-popup"
          className={`max-h-[min(70vh,36rem)] space-y-3 overflow-y-auto rounded-box p-4 ${OVERLAY_CHROME_CLASSES}`}
        >
          <div className="flex items-center justify-between gap-2">
            <h5 className="text-sm font-semibold">What can be overridden per task</h5>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              aria-label="Close overrides popup"
              onClick={() => setOverridePopupOpen(false)}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={overrideOn}
            className="flex items-center gap-3 text-left"
            data-testid="override-per-task-switch"
            onClick={() => setOverrideOn((on) => !on)}
          >
            <input
              type="checkbox"
              className="toggle toggle-primary pointer-events-none"
              checked={overrideOn}
              readOnly
              tabIndex={-1}
              aria-hidden="true"
            />
            <span className="label-text">Override per task</span>
          </button>
          <p className="text-xs text-base-content/60">
            On: each task class below gets its own profile (auto-filled from
            Default until you change it). Turning overrides off keeps the server’s task defaults. The map
            is kept when you switch off, so re-enabling loses nothing.
          </p>
          <ul className="space-y-2">
            {overrideTaskKinds.map((entry) => {
              const enabled = entry.enabled
              return (
                <li key={entry.id} className="flex items-start justify-between gap-3">
                  <span>
                    <span className="text-sm font-medium">{entry.label}</span>
                    <span className="block text-xs text-base-content/60">{entry.reason}</span>
                  </span>
                  {enabled ? (
                    <span className="badge badge-success badge-sm" data-testid={`override-kind-${entry.id}-on`}>Supported</span>
                  ) : (
                    <span
                      className="tooltip tooltip-left"
                      data-tip={entry.unavailableReason}
                      tabIndex={0}
                    >
                      <span
                        className="badge badge-ghost badge-sm opacity-60"
                        data-testid={`override-kind-${entry.id}-off`}
                      >
                        N/A
                      </span>
                    </span>
                  )}
                </li>
              )
            })
            }
          </ul>
          <p className="text-xs text-base-content/60">
            API only, for now. Other kinds light up here by declaring override
            support — nothing in this popup is a hardcoded kind list.
          </p>
        </div>
      ) : null}

      {overrideOn ? (
        <fieldset className="min-w-0 space-y-3">
          <legend className="text-sm font-medium">Task class map</legend>
          {!taskMap.compaction && taskMap.auxiliary && <p className="text-xs text-base-content/70">
            Compaction inherits the auxiliary profile.
          </p>}
          {(['orchestration', 'auxiliary', 'delegation', 'compaction'] as const).map((cls) => (
            <Select
              key={cls}
              label={TASK_CLASS_LABELS[cls]}
              name={`task-llm-${cls}`}
              value={taskMap[cls] || (cls === 'compaction' ? taskMap.auxiliary : '') || defaultId}
              onChange={(event) =>
                setTaskMap((current) => ({ ...current, [cls]: event.target.value }))
              }
              size="sm"
              disabled={optionIds.length === 0}
            >
              {optionIds.map((id) => (
                <option key={`${cls}-${id}`} value={id}>
                  {id}
                </option>
              ))}
            </Select>
          ))}
        </fieldset>
      ) : null}
        </div>
      <p role="status" data-testid="compaction-cache-warning"
        className="rounded-md border border-base-300 p-3 text-sm">
        <strong>Compaction input cache:</strong> {cacheWarning}
        {' '}Compared against the configured Default and compaction selection. Actual cache reuse has not been measured here.
      </p>
      </details>



      <Button
        type="submit"
        variant="primary"
        size="sm"
        disabled={
          saving ||
          profilesQuery.isPending ||
          profilesQuery.isError ||
          profiles.length === 0 ||
          defaultForced
        }
      >
        {saving ? 'Saving…' : 'Save LLM profiles'}
      </Button>

      {system1Rows.length > 0 ? (
        <section
          className="space-y-1"
          data-testid="system1-categorizers"
          aria-label="System1 categorizers"
        >
          <div className="flex items-baseline justify-between gap-2">
            <h5 className="text-sm font-semibold">System1 categorizers</h5>
            <span className="text-xs text-base-content/60">
              {system1Rows.length} gate model{system1Rows.length === 1 ? '' : 's'}
            </span>
          </div>
          <p className="text-xs text-base-content/60">
            System1 gates answer allow / deny for filter-in / filter-out seats.
            They are never offered as a chat model, so they do not appear in
            Default, in the per-task map, or in the composer picker.
          </p>
          <ul className="space-y-1 text-sm">
            {system1Rows.map((profile) => (
              <li
                key={`system1:${profile.id}`}
                className="os-system1-row flex flex-wrap items-center gap-2 rounded-lg border border-base-300 bg-base-200/60 px-3 py-2"
                data-testid="system1-profile-row"
              >
                <span className="font-mono">{profile.id}</span>
                <span
                  className="os-system1-badge badge badge-sm"
                  data-testid="system1-profile-badge"
                >
                  {MODEL_TYPE_LABELS[profileModelType(profile)]}
                </span>
                <span className="text-xs text-base-content/60">
                  {profile.model ? ` · ${profile.model}` : ''}
                  {profile.base_url ? ` · ${profile.base_url}` : ''}
                </span>
                {/* #1830 — a System1 gate is an API provider profile too, so it
                    gets the same consent gate as the chat rows. Leaving the gate
                    list out would have made the permanent-record gap survive
                    exactly where nobody would look for it. */}
                {profile.removable ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="ml-2"
                    data-testid={`llm-profile-remove-${profile.id}`}
                    disabled={removing || (profile.dependents?.length ?? 0) > 0}
                    aria-disabled={(profile.dependents?.length ?? 0) > 0 ? 'true' : undefined}
                    title={
                      (profile.dependents?.length ?? 0) > 0
                        ? `Still in use by ${dependentLines(profile.dependents).join('; ')}`
                        : undefined
                    }
                    onClick={() => setPendingRemove(profile)}
                  >
                    Remove
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* #1829 — the search box and its live count. The count is the part worth
          having: "no results" without a number is indistinguishable from "not
          loaded yet", which is how a slow list gets reloaded instead of read.
          Placeholder is gone while typing, because a placeholder under the
          operator's cursor is text they have to read past. */}
      {inventoryRows.length > 0 ? (
        <div className="flex min-w-0 flex-wrap items-end gap-2">
          <Input
            label="Search connections"
            name="llm-profile-search"
            type="search"
            // Measured in the built stylesheet by `measure:settings`: the DaisyUI
            // small box is 19px tall and even `md` is 21px, both under the 24px
            // this app treats as a usable hit target, at every viewport rather
            // than only on a phone. A search box an operator has to aim at is the
            // opposite of the affordance it is, so the floor is stated here.
            size="md"
            className="min-h-8 min-w-0 flex-1"
            value={search}
            placeholder={search ? undefined : 'Name, model, vendor or endpoint'}
            onChange={(event) => updateSearch(event.target.value)}
            data-testid="llm-profile-search"
          />
          <span
            className="w-full min-w-0 text-xs leading-snug text-base-content/70"
            data-testid="llm-profile-search-count"
            aria-live="polite"
          >
            {searching
              ? `${visibleChatRows.length} of ${inventoryRows.length} entries`
              : [
                `${counts.connection} API connection${counts.connection === 1 ? '' : 's'}`,
                counts.runtime ? `${counts.runtime} configured CLI runtime${counts.runtime === 1 ? '' : 's'}` : '',
                counts.remote ? `${counts.remote} remote agent${counts.remote === 1 ? '' : 's'}` : '',
                counts.model ? `${counts.model} catalogue entr${counts.model === 1 ? 'y' : 'ies'}` : '',
              ].filter(Boolean).join(' · ')}
          </span>
          {searching ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="llm-profile-search-clear"
              onClick={() => updateSearch('')}
            >
              Clear
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* #1829 — the "your filter matched nothing" state. Deliberately a
          different block with different copy and a different action from
          `llm-profiles-empty` above: here the right next move is to widen the
          query, and offering "add a connection" would send an operator with four
          configured providers to create a fifth. */}
      {inventoryRows.length > 0 && visibleChatRows.length === 0 ? (
        <div
          className="space-y-2 rounded-lg border border-dashed border-base-300 p-3"
          data-testid="llm-profiles-no-match"
        >
          <p className="text-sm font-medium">No connection or model matches “{search.trim()}”</p>
          <p className="text-xs text-base-content/70">
            Search matches connection names, model IDs, providers and endpoints.
            Widen the query or clear it to browse all entries.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="llm-profiles-no-match-clear"
            onClick={() => updateSearch('')}
          >
            Clear search
          </Button>
        </div>
      ) : null}

      {visibleChatRows.length > 0 ? (
        /* #1829 — no `os-scrollable-picker-list` cap on this list.
         *
         * That class is `max-height: 18rem; overflow-y: auto`, which is right for a
         * list *beside* other content and wrong for the main content of a pane
         * that already scrolls. `measure:settings` measured the consequence at
         * 320x568: the capped list begins below the fold (its top edge is at
         * y=569 in a 568px viewport), so the operator scrolls the pane to reach a
         * list that then has a second scrollbar of its own — a nested-scroll dead
         * zone where a control cannot be reached by scrolling the thing you are
         * looking at. One scroll container per pane; the list is as tall as its
         * rows need. */
        <ul
          className="space-y-3 text-sm"
          aria-label="Provider connections and model catalogues"
        >
          {vendorGroups.map((group) => (
            <li
              key={groupTestId(group)}
              className="space-y-1"
              data-testid={groupTestId(group)}
              data-group-kind={group.kind}
              aria-label={group.label}
            >
              {/* #1829 — group header: brand mark, vendor label, per-group count.
                  Three typographic levels total (group title → row → hint), and the
                  count is text rather than a colour so it survives a screenshot in
                  greyscale. */}
              <div className="flex items-center justify-between gap-2 border-b border-base-300 pb-1">
                <span className="flex items-center gap-1.5 text-sm font-semibold">
                  {getProviderIcon({
                    seatKind: group.kind === 'cli' ? 'cli' : group.kind === 'remote' ? 'remote' : 'api',
                    providerId: group.vendorKey || group.iconKey,
                    catalog,
                    className: 'h-4 w-4',
                  })}
                  <span data-testid="llm-provider-group-label">{group.kind === 'other' ? 'Other entries' : group.label}</span>
                </span>
                <span
                  className="text-xs text-base-content/60"
                  data-testid="llm-provider-group-count"
                >
                  {group.rows.length} {group.rows.length === 1 ? 'entry' : 'entries'}
                </span>
              </div>
              {renderInventoryGroup(group)}
            </li>
          ))}
        </ul>
      ) : null}

      {/* #1817 — the switched-off connections. Muted, not hidden: "off" is a
          decision the operator took, and a list that silently drops it is a list
          that cannot be un-taken from. Muted rather than disabled, because the
          requirement is that a disabled connection stays *editable* — every
          control here works, and the Test control too, since a connection being
          off is a reason to check it, not a reason to refuse to check it. */}
      {disabledRows.length > 0 ? (
        <section className="space-y-1" data-testid="disabled-connections">
          <div className="flex items-baseline justify-between gap-2">
            <h5 className="text-sm font-semibold">Switched off</h5>
            <span className="text-xs text-base-content/60">
              {disabledRows.length} connection{disabledRows.length === 1 ? '' : 's'}
            </span>
          </div>
          <p className="text-xs text-base-content/60">
            Still stored, still editable, still deletable — and not offered to
            the model catalog. Nothing dispatches to them. If something still
            names one, it is reported below instead of being pointed somewhere
            else.
          </p>
          <ul className="space-y-1 text-sm">
            {disabledRows.map((profile) => (
              <li
                key={`disabled:${profile.id}`}
                className="os-disabled-connection flex flex-wrap items-center gap-2 rounded-lg border border-base-300 bg-base-200/40 px-3 py-2 opacity-70"
                data-testid="disabled-connection-row"
                data-enabled="false"
              >
                <span className="font-mono">{profile.id}</span>
                {/* Glyph *and* word, like credential presence: "off" is never
                    colour or opacity alone. */}
                <span className="badge badge-ghost badge-sm" data-testid="disabled-connection-badge">
                  <span aria-hidden="true">⏸</span> Disabled
                </span>
                <span className="ml-2 text-xs text-base-content/60">
                  {profile.owned_by ? ` · ${profile.owned_by}` : ''}
                  {profile.model ? ` · ${profile.model}` : ''}
                  {profile.base_url ? ` · ${profile.base_url}` : ''}
                  {profile.model_ids?.length
                    ? ` · serves ${profile.model_ids.length} model id${profile.model_ids.length === 1 ? '' : 's'}`
                    : ''}
                </span>
                <span
                  className="ml-2 text-xs text-base-content/70"
                  data-testid="disabled-connection-reason"
                >
                  {unavailableReason(profile)}
                </span>
                {profile.connection_id ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="ml-2"
                    data-testid={`llm-profile-test-${profile.connection_id}`}
                    loading={testingRow === profile.connection_id}
                    disabled={Boolean(testingRow)}
                    onClick={() => void handleTestRow(profile)}
                  >
                    Test
                  </Button>
                ) : null}
                {/* #1831 — a switched-off connection keeps its verdict. "Off" is a
                    configuration decision; it does not make the provider any
                    less reachable, and losing the last known answer because a form
                    was ticked would be a second, quieter lie. */}
                {profile.connection_id === profile.id ? (
                  <ConnectionHealthPill
                    profile={profile}
                    checking={testingRow === profile.connection_id}
                    nowMs={renderedAt}
                  />
                ) : null}
                {profile.removable ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="ml-2"
                    data-testid={`llm-profile-remove-${profile.id}`}
                    disabled={removing || (profile.dependents?.length ?? 0) > 0}
                    aria-disabled={(profile.dependents?.length ?? 0) > 0 ? 'true' : undefined}
                    title={
                      (profile.dependents?.length ?? 0) > 0
                        ? `Still in use by ${dependentLines(profile.dependents).join('; ')}`
                        : undefined
                    }
                    onClick={() => setPendingRemove(profile)}
                  >
                    Remove
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}


      {warnings.length > 0 ? (
        <Alert type="warning" icon={<AlertCircle className="h-5 w-5" />}>
          <ul className="space-y-1 text-sm">
            {warnings.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </Alert>
      ) : null}

      {/* #1830 — the copy names the record, says what is irreversibly lost, and
          says what survives. A stored key is a *pointer* to an environment
          variable, so "your API key stays in your environment" is the truth the
          operator needs: deleting the record does not delete or rotate the
          credential, and no secret value is ever rendered to say so. */}
      <ConfirmDialog
        isOpen={pendingRemove !== null}
        testId="llm-profile-remove-confirm"
        title={
          pendingRemove
            ? `${
                profileModelType(pendingRemove) === 'categorizer'
                  ? 'Remove System1 gate'
                  : 'Remove model provider'
              } "${pendingRemove.id}"?`
            : ''
        }
        confirmLabel="Remove provider"
        onCancel={() => setPendingRemove(null)}
        onConfirm={() => (pendingRemove ? handleRemove(pendingRemove) : undefined)}
        consequence={
          pendingRemove ? (
            <>
              <p>
                Deletes the <strong>{pendingRemove.id}</strong> record
                {pendingRemove.model ? ` (model ${pendingRemove.model})` : ''}
                {pendingRemove.base_url ? ` at ${pendingRemove.base_url}` : ''} from
                swarm_config.json, along with its rate limits.{' '}
                {profileModelType(pendingRemove) === 'categorizer'
                  ? 'Any filter-in / filter-out seat using it as a gate loses its gate.'
                  : 'Any Default or per-task pick that names it stops resolving.'}
              </p>
              <p>
                This cannot be undone from Settings — re-adding it means typing the
                profile again.
              </p>
              <p>
                The API key is <strong>not</strong> deleted or rotated: the profile
                only ever held the name of an environment variable, and that
                variable is still there.
              </p>
            </>
          ) : null
        }
      />
    </form>
  )
}

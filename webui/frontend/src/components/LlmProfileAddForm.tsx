import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Button, Input, Select, Textarea, useToast, LoadingSpinner } from './DaisyUI'
import SecretField from './settings/SecretField'
import { upsertLlmProfile, testLlmProfile, type LlmProfile } from '../lib/api'
import {
  LLM_MODEL_TYPES,
  MODEL_TYPE_DESCRIPTIONS,
  MODEL_TYPE_LABELS,
  SYSTEM1_API_KEY_ENV,
  SYSTEM1_BASE_URL_ENV,
  SYSTEM1_PROVIDER_ID,
  buildLlmProfileUpsert,
  checkBaseUrl,
  checkCredentialEnvName,
  checkModelIdPrefix,
  classifySaveRefusal,
  defaultsForLlmProvider,
  isConnectionEnabled,
  llmProfileProviders,
  missingEndpointNotice,
  normalizeModelType,
  parseModelIdList,
  probeHint,
  probeStateFromResult,
  profileModelType,
  qualifiedCatalogId,
  sharedEndpointNotice,
  type LlmModelType,
  type LlmProbeState,
  type LlmProfilesSettings,
} from '../lib/llmProfiles'
import { useVendorCatalog, vendorEnvHint } from '../lib/providerVendors'
import {
  useSettingsUnsavedDraft,
  type SettingsSection,
} from './settings/unsavedEdits'

/**
 * #2194 — the field set this form was SEEDED with, as one comparable line.
 *
 * The form is mounted twice over its life for a given record: once blank (Add)
 * and once filled from a stored row (Edit). "Is any field non-empty" is
 * therefore the wrong test — an Edit opens with `profileName`, `profileModel`
 * and `prefixId` all populated from the server, so it would warn about a form
 * nobody has typed in. Comparing against the seed is what makes the guard mean
 * "changed since it was opened".
 *
 * The values here MUST be the ones the seeding effect below actually sets, and
 * the temperature/timeout/max-tokens fields are deliberately blank for an Edit:
 * the effect does not seed them, so a stored row opens with them empty and a
 * seed that invented values would report an edit as dirty the moment it opened.
 *
 * **The order must match `unsavedSnapshot` below, field for field.** The two are
 * compared positionally, so swapping two of them does not throw — it silently
 * makes every Edit a permanent draft. The regression is the "an Edit nobody has
 * typed in registers nothing" test, and it exists because this pair was written
 * once with the provider and model-type entries transposed.
 *
 * The snapshot is `JSON.stringify` of the ordered field list, so two different
 * field sets can never collapse into one line — a `"` or a `,` inside a value is
 * escaped rather than acting as a separator.
 */
function llmProfileSeedSnapshot(editing: LlmProfile | null): string {
  const rowIds = editing?.model_ids ?? []
  const prefix = (editing?.prefix ?? '').replace(/\/$/, '')
  return JSON.stringify([
    editing?.id ?? '',
    editing ? profileModelType(editing) : 'chat',
    editing?.owned_by ?? '',
    editing?.model ?? '',
    editing?.base_url ?? '',
    editing?.api_key_env || '',
    '',
    '',
    '',
    editing ? String(isConnectionEnabled(editing)) : 'true',
    rowIds.join('\n'),
    prefix,
  ])
}

/** #1825 / #1818 — Explainer for how API keys / env credentials work here. */
function ApiKeyInfo({ envVar }: { envVar: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-1" data-testid="llm-profile-api-key-info">
      <button
        type="button"
        className="btn btn-ghost btn-xs px-1 gap-1 text-base-content/60"
        data-testid="llm-profile-api-key-info-toggle"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        How API keys work here
      </button>
      {open ? (
        <div
          className="mt-1 rounded-box bg-base-200/60 p-2 text-xs leading-relaxed text-base-content/80"
          data-testid="llm-profile-api-key-info-body"
        >
          <p>
            Authentication reads the host environment variable{' '}
            {envVar ? (
              <code className="rounded bg-base-300 px-1">{envVar}</code>
            ) : (
              'configured for this provider'
            )}
            . OpenRig reads the value from the host environment and never stores plaintext keys or sends them over the wire.
          </p>
        </div>
      ) : null}
    </div>
  )
}


export default function LlmProfileAddForm({
  className = '',
  existing = null,
  editing = null,
  unsavedSection,
  onCancel,
  onSaved,
}: {
  className?: string
  /** #1828 the profiles already stored, so the credential field can show
   *  presence for the row a re-save would overwrite. */
  existing?: LlmProfilesSettings | null
  /** #1829 the stored row being edited, or `null` for a fresh profile.
   *
   *  One form, one write path. This prop decides what the form opens *on*; it
   *  does not introduce a second endpoint, a second payload builder or a second
   *  validation rule. `LlmProfilesPane` passes the row its `Edit` control was
   *  pressed on, so editing is reachable from the list instead of only by
   *  retyping a record into a form headed "Add". */
  editing?: LlmProfile | null
  /** #2194 — the settings section this instance is rendered inside, when it is
   *  one. `LlmProfilesPane` passes `'llm-profiles'`; the chat-side agent editor
   *  passes nothing, and the unsaved-edit guard then registers nothing at all
   *  rather than filing chat form state under a section the sheet is not
   *  showing. The form is SHARED, so this prop is the only thing that tells it
   *  which host it is in. */
  unsavedSection?: SettingsSection
  onCancel: () => void
  onSaved: () => void | Promise<void>
}) {
  const { success, error: toastError } = useToast()
  // #1827 the vendor axis, from the backend catalogue. No list here.
  const catalog = useVendorCatalog()
  const providerOptions = llmProfileProviders(catalog)
  const modelListId = `llm-profile-models-${useId().replace(/:/g, '')}`
  const [profileName, setProfileName] = useState('')
  // #1745 — the model type is the first choice, not a footnote. A System1
  // categorizer is a gate, so picking it flips the provider and the env names.
  const [modelType, setModelType] = useState<LlmModelType>('chat')
  const [pickedProvider, setPickedProvider] = useState('')
  const [profileModel, setProfileModel] = useState('')
  // Base URL and credential env-var are *overrides*, not values: unset means
  // "whatever the catalogue says for this vendor". The catalogue arrives
  // asynchronously, and a `useState` initialiser would have frozen the empty
  // pre-fetch answer for the life of the form — which is how a hardcoded
  // vendor used to end up as a permanent silent default.
  const [baseUrlOverride, setBaseUrlOverride] = useState<string | null>(null)
  const [keyEnvOverride, setKeyEnvOverride] = useState<string | null>(null)
  const profileProvider = pickedProvider || providerOptions[0]?.key || ''
  const providerDefaults = defaultsForLlmProvider(profileProvider, catalog)
  const profileBaseUrl = baseUrlOverride ?? providerDefaults?.baseUrl ?? ''
  const profileKeyEnv = keyEnvOverride ?? providerDefaults?.apiKeyEnv ?? ''
  const [profileTemperature, setProfileTemperature] = useState('')
  const [profileMaxTokens, setProfileMaxTokens] = useState('')
  const [profileTimeout, setProfileTimeout] = useState('')
  // #1817 — the connection fields. `null` for the text ones means "not touched",
  // which is deliberately distinct from `''` ("clear it"): the server reads an
  // omitted key as *keep what is stored* and only an explicit empty value as a
  // deletion, and a form that cannot express the difference would make the
  // Advanced disclosure destructive.
  const [connectionEnabled, setConnectionEnabled] = useState(true)
  const [modelIdList, setModelIdList] = useState('')
  const [prefixId, setPrefixId] = useState('')
  const [addAdvancedOpen, setAddAdvancedOpen] = useState(false)
  // #1817 — has the operator actually *looked at* the connection fields? Opening
  // the disclosure is the consent, and it is what separates "I left these alone"
  // from "I emptied them". Without it, editing a connection's base URL through a
  // form whose Advanced section was closed would silently delete a stored
  // prefix and allowlist — the same data loss #1828 fixed for the credential,
  // one field set over, and with no server rule that can tell the two apart.
  const [connectionFieldsTouched, setConnectionFieldsTouched] = useState(false)
  const [probeState, setProbeState] = useState<LlmProbeState>('idle')
  const [probeLatency, setProbeLatency] = useState<number | null>(null)
  const [probeMessage, setProbeMessage] = useState('')
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [nameError, setNameError] = useState('')
  const [modelError, setModelError] = useState('')
  const [allowlistError, setAllowlistError] = useState('')
  // #1829 — the base-URL and credential-name verdicts, computed on every render
  // rather than only on submit, so the field says what is wrong *while* the
  // operator is typing. The old form refused the save with a toast and an
  // untouched field: the one piece of information the operator needed was in the
  // message and not next to the input it was about.
  const [baseUrlError, setBaseUrlError] = useState('')
  const [keyEnvError, setKeyEnvError] = useState('')
  // #1817 — the model id prefix is the operator's half of connection identity,
  // so its verdict is attached to its own field like the other two.
  const [prefixError, setPrefixError] = useState('')
  // #1817 — a refused save, kept in the form rather than in a toast. The draft
  // survives it (nothing above clears state on failure), so Retry is the whole
  // recovery: change the prefix, press Save again.
  const [saveConflict, setSaveConflict] = useState<{ code: string; message: string } | null>(null)

  // #1817 — the connection rows the shared-endpoint notice compares against.
  // Model rows of one connection are excluded by `sharedEndpointNotice` itself,
  // keyed on `connection_id`, so a prefixed connection serving several models
  // is not reported as a second connection.
  const storedRows = useMemo<LlmProfile[]>(
    () => [...(existing?.profiles ?? []), ...(existing?.disabled_profiles ?? [])],
    [existing],
  )
  const editingId = String(editing?.connection_id || editing?.id || '').trim()

  // #1817 — an in-flight probe must not land on a form the operator has already
  // dismissed. Without this, "Test connection" then "Cancel" races: the response
  // resolves into an unmounted tree and React warns, and on a slow gateway the
  // late verdict reads as if it belonged to the *next* connection the operator
  // opened. One flag, checked both after the await and on unmount.
  const probeRun = useRef(0)
  const mounted = useRef(true)
  useEffect(
    () => () => {
      mounted.current = false
      probeRun.current += 1
    },
    [],
  )

  // #1828 — presence for the profile this save would overwrite. Re-saving an
  // existing name is a rotation, and the credential field has to say so *before*
  // the operator types, not after. Empty name ⇒ no stored row ⇒ the entering
  // face, which is correct for a profile that does not exist yet.
  const existingCredential = profileName.trim()
    ? (existing?.profiles ?? []).find((profile) => profile.id === profileName.trim())
    : undefined
  // #1817 — and the same lookup answers "is this connection currently on", so
  // the toggle shows the stored state instead of a hardcoded default. An absent
  // `enabled` means on, which is what every record written before the field
  // existed means.
  const storedConnectionId = editing
    ? editing.id.trim()
    : existingCredential?.id?.trim() ?? ''
  useEffect(() => {
    // Only the switch pre-syncs. The prefix and the allowlist are text the
    // operator is about to *change*, and typing a name character-by-character
    // would otherwise overwrite what they had already typed with the stored
    // value of a record they had not finished naming. Omission carries those two
    // forward on the server, so leaving them blank is safe.
    if (existingCredential) {
      setConnectionEnabled(isConnectionEnabled(existingCredential))
      if (existingCredential.base_url) {
        setBaseUrlOverride(existingCredential.base_url)
      }
      if (existingCredential.api_key_env) {
        setKeyEnvOverride(existingCredential.api_key_env)
      }
      setConnectionFieldsTouched(true)
      setAddAdvancedOpen(true)
    }
  }, [existingCredential])

  // #1829 — open on the stored record when editing.
  //
  // One `useEffect` keyed on `editing?.id`, so switching between two rows in the
  // same mounted form re-seeds rather than merging: without the key, a second
  // Edit would leave the first row's values in place for whichever fields the
  // new row happens not to publish. Only the *public* record is used, so nothing
  // secret enters the form, and the credential is seeded with the stored
  // variable's **name** only — the value is not in the payload and must not be.
  const editingIdSeed = editing?.id ?? ''
  useEffect(() => {
    if (!editing) return
    setProfileName(editing.id ?? '')
    setPickedProvider(editing.owned_by ?? '')
    setModelType(profileModelType(editing))
    setProfileModel(editing.model ?? '')
    // An explicit override, not "inherit the vendor default": the record has a
    // value and the form must show the record.
    setBaseUrlOverride(editing.base_url ?? null)
    setKeyEnvOverride(editing.api_key_env || null)
    setConnectionEnabled(isConnectionEnabled(editing))
    setModelIdList((editing.model_ids ?? []).join('\n'))
    setPrefixId((editing.prefix ?? '').replace(/\/$/, ''))
    // #1829 — a record that carries an allowlist or a prefix opens its Technical
    // details, because the *model field's own validation* is stated in there.
    //
    // Without this, editing a connection with an allowlist and changing its model
    // to one the allowlist excludes produced a save that silently did nothing:
    // `validate()` refused, and the reason was rendered on a field inside a closed
    // disclosure. A refusal the operator cannot see is the worst outcome this form
    // has — it reads as a broken button. So the disclosure opens when the record
    // has something in it to explain.
    if ((editing.model_ids ?? []).length || editing.prefix || editing.base_url || editing.api_key_env) {
      setConnectionFieldsTouched(true)
      setAddAdvancedOpen(true)
    }
  }, [editingIdSeed])

  // #2194 — every field above is this form's own local state and reaches the
  // server only on submit, so a section switch out of the settings sheet used to
  // discard a typed profile name, a base-URL override or a whole model allowlist
  // without a word. Compared against the seed rather than "is anything filled
  // in", because an Edit opens filled in from the stored record.
  //
  // `connectionFieldsTouched` is deliberately NOT part of the snapshot: it flips
  // true merely by opening the Technical details disclosure, and an operator who
  // opened a panel to look has not made an edit. What that flag gates - an
  // emptied base URL meaning "clear it" rather than "inherit the vendor
  // default" - only takes effect on submit, and re-opening the form shows the
  // stored values again either way, so nothing typed is lost by not counting it.
  const unsavedSnapshot = JSON.stringify([
    profileName,
    modelType,
    pickedProvider,
    profileModel,
    baseUrlOverride ?? '',
    keyEnvOverride ?? '',
    profileTemperature,
    profileMaxTokens,
    profileTimeout,
    String(connectionEnabled),
    modelIdList,
    prefixId,
  ])
  const seedSnapshot = useMemo(() => llmProfileSeedSnapshot(editing), [editing])
  useSettingsUnsavedDraft(
    unsavedSection,
    unsavedSnapshot === seedSnapshot
      ? null
      : editing
        ? 'An LLM profile edit you started here has not been saved.'
        : 'An LLM profile you added here has not been saved.',
  )

  const onModelTypeChange = (next: LlmModelType) => {
    setModelType(next)
    if (next === 'categorizer') {
      setPickedProvider(SYSTEM1_PROVIDER_ID)
      setKeyEnvOverride(SYSTEM1_API_KEY_ENV)
      setBaseUrlOverride((current) =>
        current?.trim().startsWith('${') ? current : `\${${SYSTEM1_BASE_URL_ENV}}`,
      )
      setConnectionFieldsTouched(true)
      setAddAdvancedOpen(true)
      return
    }
    // Leaving the gate type must not leave a System1 vendor behind, nor the
    // placeholder endpoint it implies.
    if (profileProvider === SYSTEM1_PROVIDER_ID) {
      setPickedProvider('')
      setKeyEnvOverride(null)
      setBaseUrlOverride((current) =>
        current === `\${${SYSTEM1_BASE_URL_ENV}}` ? null : current,
      )
    }
  }

  const onProviderChange = (next: string) => {
    const previous = providerDefaults
    setPickedProvider(next)
    // Picking the System1 vendor is a first-class choice, not a custom URL.
    setModelType(normalizeModelType(next === SYSTEM1_PROVIDER_ID ? 'categorizer' : modelType))
    const nextDefaults = defaultsForLlmProvider(next, catalog)
    if (nextDefaults) {
      // A vendor with declared defaults owns both fields again.
      setKeyEnvOverride(null)
      setBaseUrlOverride(null)
      return
    }
    // A vendor with no declared endpoint (Azure, or Anthropic reached through a
    // gateway). Clear a previous vendor's untouched value, but keep anything the
    // operator typed — and clear to empty, never to a hardcoded OpenAI name,
    // which is how an Anthropic profile ended up pointing at OpenAI's key.
    if (!previous) return
    setKeyEnvOverride((current) => {
      const value = current ?? previous.apiKeyEnv
      return value === previous.apiKeyEnv ? vendorEnvHint(catalog, next) : current
    })
    setBaseUrlOverride((current) => {
      const value = current ?? previous.baseUrl
      return value === previous.baseUrl ? '' : current
    })
  }

  /**
   * #1817 — verify against the *stored* record when there is one.
   *
   * Two things were wrong before. It probed only what the form held, so a form
   * that had been left half-filled tested a host nobody would use; and it had no
   * way to name the record at all, so the row's Test control and this button were
   * two code paths that could disagree about the same connection. Naming the
   * stored profile sends the server to read its own record, and the button and
   * the row run identical code against identical inputs.
   */
  const runProbe = async (action: 'test' | 'list_models' = 'test') => {
    const baseUrl = profileBaseUrl.trim()
    const storedId = storedConnectionId
    if (!storedId && !baseUrl) {
      setProbeState('error')
      setProbeMessage(probeHint('invalid'))
      return
    }
    const run = ++probeRun.current
    setProbeState('testing')
    setProbeMessage('')
    try {
      const result = await testLlmProfile(
        storedId
          ? { profile_id: storedId, action }
          : {
              base_url: baseUrl,
              api_key_env: profileKeyEnv.trim() || undefined,
              model: profileModel.trim() || undefined,
              action,
            },
      )
      if (run !== probeRun.current || !mounted.current) return
      const models = result.models ?? []
      if (models.length) setDiscoveredModels(models)
      const next = probeStateFromResult(result)
      setProbeState(next)
      setProbeLatency(typeof result.latency_ms === 'number' ? result.latency_ms : null)
      setProbeMessage(
        next === 'ok'
          ? `Connected · ${result.latency_ms}ms`
          : result.hint || probeHint(result.error_class),
      )
    } catch (err) {
      if (run !== probeRun.current || !mounted.current) return
      setProbeState('error')
      setProbeLatency(null)
      setProbeMessage(err instanceof Error ? err.message : 'Probe failed.')
    }
  }

  /**
 * #1817 — the other connections already on this endpoint.
 *
 * Memoised on the same inputs as the removed duplicate refusal, and read for
 * display only. Nothing in the save gate consults it: `sharedEndpointNotice`
 * types `blocking` as the literal `false` precisely so a future edit cannot
 * quietly turn an advisory back into a veto.
 */
  const sharedEndpoint = useMemo(
    () => sharedEndpointNotice(profileBaseUrl, storedRows, editingId),
    [profileBaseUrl, storedRows, editingId],
  )

  /**
   * #1817 — the model id this record will publish, and the namespace the prefix
   * puts it in. `llm_connection_policy` publishes `<prefix><model>` per
   * connection, so this string is the identity that has to differ between two
   * connections sharing a gateway — which is why the shared-endpoint line above
   * can only advise.
   */
  const publishedCatalogId = qualifiedCatalogId(prefixId, profileModel)

  /**
   * #1818 — an empty endpoint is only fine when something supplies one. The old
   * hint claimed the vendor's documented endpoint unconditionally; the catalogue
   * does not always publish one, so the claim could be false. Advisory, not a
   * refusal: the server accepts the record.
   */
  const missingEndpoint = useMemo(
    () => missingEndpointNotice(profileProvider, catalog, profileBaseUrl),
    [profileProvider, catalog, profileBaseUrl],
  )
  useEffect(() => {
    if (missingEndpoint) {
      setConnectionFieldsTouched(true)
      setAddAdvancedOpen(true)
    }
  }, [missingEndpoint])

  const statusClass =
    probeState === 'ok'
      ? 'text-success'
      : probeState === 'warn'
        ? 'text-warning'
        : probeState === 'error'
          ? 'text-error'
          : 'text-base-content/70'

  /**
   * #1817 — inline validation, in the form, before the request.
   *
   * Three rules, all of them about a record that cannot work as written rather
   * than about a host that is down:
   *  * a name is required (it is the record's identity — there is nothing to save
   *    without one, and a nameless row is uneditable and undeletable afterwards);
   *  * a model is required (same: an id the gateway cannot be asked for);
   *  * an allowlist that excludes the model contradicts the record, and the
   *    server refuses that too — so say it here, where the operator can fix it,
   *    instead of surfacing a 400 with no field attached.
   *
   * What is deliberately NOT here: anything about the *probe*. A failing check
   * must never stop a save. The endpoint is down, the key is rotated, the VPN is
   * off — none of that is a reason to refuse to record the connection the
   * operator needs in order to fix it. So the Save button is disabled by these
   * three rules and by nothing else, and a red probe line sits next to an
   * enabled Save.
   */
  const validate = (): boolean => {
    const name = profileName.trim()
    const model = profileModel.trim()
    const listed = parseModelIdList(modelIdList)
    setNameError(name ? '' : 'A name is required — it is this connection’s identity.')
    setModelError(model ? '' : 'A model id is required.')
    setAllowlistError(
      listed.length && model && !listed.includes(model)
        ? `${model} is not in the allowlist. Add it, or clear the allowlist.`
        : '',
    )
    // #1829 — the two fields that used to fail as a toast and nothing else. Both
    // verdicts are attached to their own field, so the operator reads the reason
    // next to the input it is about rather than in a message that has already
    // scrolled past the form.
    const urlVerdict = checkBaseUrl(profileBaseUrl)
    setBaseUrlError(urlVerdict.ok ? '' : urlVerdict.reason)
    const envVerdict = checkCredentialEnvName(profileKeyEnv)
    setKeyEnvError(envVerdict.ok ? '' : (envVerdict.reason ?? ''))
    // #1817 — the prefix carries a namespace, so its own rule is checked here
    // rather than left to a 400 the operator reads as a broken Save.
    const prefixVerdict = checkModelIdPrefix(prefixId)
    setPrefixError(prefixVerdict.ok ? '' : (prefixVerdict.reason ?? ''))
    // #1825 — invalid/missing configuration in advanced/credential fields must
    // explain how to fix it, so expand the disclosure to surface the error inline.
    if (
      !urlVerdict.ok ||
      !envVerdict.ok ||
      !prefixVerdict.ok ||
      (listed.length && model && !listed.includes(model))
    ) {
      setConnectionFieldsTouched(true)
      setAddAdvancedOpen(true)
    }
    // #1817 — a shared endpoint is **not** part of this gate. Two connections on
    // one gateway is a supported configuration (`llm_connection_policy` refuses
    // a catalog id collision and nothing else), so refusing it here would block
    // a record the server accepts. The notice is computed for display below and
    // never reaches this boolean.
    return Boolean(
      name &&
        model &&
        (!listed.length || listed.includes(model)) &&
        urlVerdict.ok &&
        envVerdict.ok &&
        prefixVerdict.ok,
    )
  }

  // #1817 — the same checks run on every change, so the field turns red while
  // the operator is typing rather than on submit. `validate()` stays the gate;
  // this is the live mirror of it, and it reads the same functions so the two
  // cannot disagree.
  useEffect(() => {
    const urlVerdict = checkBaseUrl(profileBaseUrl)
    setBaseUrlError(urlVerdict.ok ? '' : urlVerdict.reason)
    const envVerdict = checkCredentialEnvName(profileKeyEnv)
    setKeyEnvError(envVerdict.ok ? '' : (envVerdict.reason ?? ''))
    const prefixVerdict = checkModelIdPrefix(prefixId)
    setPrefixError(prefixVerdict.ok ? '' : (prefixVerdict.reason ?? ''))
  }, [profileBaseUrl, profileKeyEnv, prefixId])

  const save = async () => {
    if (saving) return
    if (!validate()) return
    setSaving(true)
    setSaveConflict(null)
    try {
      // #1817 — one write path. This used to go through
      // `PATCH /v1/config/sections/llm/`, the same record with a second set of
      // merge rules, which is how "which endpoint owns this field" became a
      // question with two answers. The named endpoint owns credentials and
      // connection fields; it owns the write.
      await upsertLlmProfile(
        buildLlmProfileUpsert({
          name: profileName.trim(),
          provider: profileProvider,
          model: profileModel,
          modelType,
          apiKeyEnv: profileKeyEnv,
          baseUrl: profileBaseUrl,
          temperature: profileTemperature,
          maxTokens: profileMaxTokens,
          timeoutSec: profileTimeout,
          enabled: connectionEnabled,
          modelIds: connectionFieldsTouched ? modelIdList : undefined,
          prefixId: connectionFieldsTouched ? prefixId : undefined,
        }),
      )
      success(
        modelType === 'categorizer' ? 'System1 categorizer saved' : 'LLM profile saved',
        connectionEnabled
          ? 'Named profile stored in swarm_config.json llm.'
          : 'Stored and switched off — it stays listed and editable, and is not offered to the catalog.',
      )
      await onSaved()
    } catch (err) {
      // #1817 — a refusal is *the server's* answer about the record, and it
      // arrives with a `code` naming which part of it is contradictory. Two
      // things follow, and both were missing:
      //
      //  * It is shown **in the form**, on the field that fixes it, not only in
      //    a toast that scrolls away. `bad_credential_env` belongs on the
      //    credential, `bad_prefix` on the prefix, `model_not_allowed` on the
      //    allowlist, `model_id_collision` on the prefix *and* the disclosure
      //    that contains it.
      //  * The draft is kept, so recovery is edit-and-Save-again rather than
      //    retyping the record. Nothing above this catch clears form state.
      const refusal = classifySaveRefusal(err)
      const message = refusal.message
      if (refusal.kind === 'field' && refusal.code === 'bad_credential_env') {
        setKeyEnvError(message)
      } else if (refusal.kind === 'field' && refusal.code === 'bad_prefix') {
        setPrefixError(message)
        setConnectionFieldsTouched(true)
        setAddAdvancedOpen(true)
      } else if (refusal.kind === 'field' && refusal.code === 'model_not_allowed') {
        setAllowlistError(message)
        setConnectionFieldsTouched(true)
        setAddAdvancedOpen(true)
      }
      if (refusal.kind === 'collision') {
        // The genuine identity collision, and it is a 409: two connections would
        // publish the same `<prefix><model>`. The fix is a namespace change, so
        // the disclosure that holds the prefix opens and the reason is stated
        // there — a refusal whose remedy is hidden reads as a broken button.
        setConnectionFieldsTouched(true)
        setAddAdvancedOpen(true)
        setPrefixError('')
      }
      setSaveConflict({ code: refusal.code, message })
      // Still a toast: a save the operator did not expect to fail must say so
      // once, where they are looking. The inline copy is the durable half.
      toastError('Could not save LLM profile', message)
    } finally {
      if (mounted.current) setSaving(false)
    }
  }

  const cancel = () => {
    // #1817 — cancelling abandons the in-flight probe explicitly rather than
    // waiting for it to fail on an unmounted tree. Same run ticket as the probe,
    // so a late response is dropped instead of being attributed to the next form.
    probeRun.current += 1
    onCancel()
  }

  return (
    <div
      data-testid="llm-profile-add-overlay"
      data-mode={editing ? 'edit' : 'add'}
      className={className}
    >
      {/* #1829 — the heading states which of the two this is, because it is the
          same form for both and "Add" over a stored record is how a rotation
          comes to look like a new profile. */}
      <p className="text-sm font-medium" data-testid="llm-profile-form-heading">
        {editing ? `Edit ${editing.id}` : 'Add LLM profile'}
      </p>
      <p className="text-xs text-base-content/60" data-testid="llm-profile-form-mode-hint">
        {editing
          ? 'Saving writes the same stored record, under the same name. Fields you leave alone keep what they have.'
          : 'A model provider is an endpoint plus the name of the environment variable holding its key.'}
      </p>
      <Select
        label="Model type"
        name="llm-profile-model-type"
        value={modelType}
        onChange={(event) => onModelTypeChange(event.target.value as LlmModelType)}
        size="sm"
      >
        {LLM_MODEL_TYPES.map((id) => (
          <option key={id} value={id}>
            {MODEL_TYPE_LABELS[id]}
          </option>
        ))}
      </Select>
      <p className="text-xs text-base-content/60" data-testid="llm-profile-model-type-hint">
        {MODEL_TYPE_DESCRIPTIONS[modelType]}
      </p>
      <Input
        label="Name"
        name="llm-profile-id"
        value={profileName}
        onChange={(event) => setProfileName(event.target.value)}
        placeholder="local"
        autoComplete="off"
        spellCheck={false}
        error={nameError || undefined}
      />
      <Select
        label="Provider"
        name="llm-profile-provider"
        value={profileProvider}
        onChange={(event) => onProviderChange(event.target.value)}
        size="sm"
      >
        {providerOptions.map((vendor) => (
          <option key={vendor.key} value={vendor.key}>
            {vendor.key === SYSTEM1_PROVIDER_ID
              ? `${vendor.label} (System1)`
              : vendor.label}
          </option>
        ))}
      </Select>
      <Input
        label="Model"
        name="llm-profile-model"
        list={modelListId}
        value={profileModel}
        onChange={(event) => setProfileModel(event.target.value)}
        placeholder="gpt-4o-mini"
        autoComplete="off"
        spellCheck={false}
        error={modelError || undefined}
      />
      <datalist id={modelListId} data-testid="llm-profile-model-options">
        {discoveredModels.map((id) => (
          <option key={id} value={id} />
        ))}
      </datalist>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          loading={probeState === 'testing'}
          disabled={!storedConnectionId && !profileBaseUrl.trim()}
          onClick={() => void runProbe('test')}
        >
          Test connection
        </Button>
        <div
          data-testid="llm-profile-probe-status"
          data-state={probeState}
          className={`flex items-center gap-2 text-sm ${statusClass}`}
          role="status"
        >
          {probeState === 'testing' ? (
            <>
              <LoadingSpinner size="xs" aria-label="Testing connection" />
              <span>Testing…</span>
            </>
          ) : probeState === 'idle' ? null : (
            <span>
              {probeMessage}
              {probeState === 'ok' && probeLatency != null && !probeMessage.includes('ms')
                ? ` · ${probeLatency}ms`
                : ''}
            </span>
          )}
        </div>
      </div>
      {/* #1817 — stated, not implied. A test that fails is the common case while
          an operator is fixing a connection, and a form that looked like it
          required one would push them to save blind instead. The wording is the
          requirement: verification is offered, and it never withholds a save. */}
      <p className="text-xs text-base-content/60" data-testid="llm-profile-verify-note">
        Testing is optional and never blocks saving — a connection that is down
        right now is exactly the one you need to record.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="checkbox"
          id="llm-profile-enabled"
          name="llm-profile-enabled"
          className="checkbox checkbox-sm"
          checked={connectionEnabled}
          onChange={(event) => setConnectionEnabled(event.target.checked)}
        />
        <label htmlFor="llm-profile-enabled" className="text-sm">
          Offer this connection
        </label>
      </div>
      <p className="text-xs text-base-content/60" data-testid="llm-profile-enabled-hint">
        {connectionEnabled
          ? 'Listed to the model catalog and available for new work.'
          : 'Switched off. Still listed and editable here, and still deletable — but not offered to the catalog, and nothing dispatches to it.'}
      </p>
      {/* #1825 / #1829 — "Technical details", and the credential/endpoint move into it.
          The primary path keeps <=4 visible fields before Advanced. */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="text-sm font-medium underline-offset-2 hover:underline"
          aria-expanded={addAdvancedOpen}
          aria-controls="llm-profile-add-advanced"
          data-testid="llm-profile-technical-details-toggle"
          onClick={() => {
            setAddAdvancedOpen((open) => {
              if (!open) setConnectionFieldsTouched(true)
              return !open
            })
          }}
        >
          Technical details
        </button>
        {!addAdvancedOpen && (baseUrlError || keyEnvError || missingEndpoint) ? (
          <span className="text-xs text-warning" data-testid="llm-profile-advanced-warning">
            (Configuration details need attention)
          </span>
        ) : null}
      </div>
      {addAdvancedOpen ? (
        <div id="llm-profile-add-advanced" data-testid="llm-profile-add-advanced" className="space-y-3">
          {/* #1828 — write-only. The value is never entered here and never comes
              back; the field carries presence, the variable's name, and rotation. */}
          <SecretField
            label="API key (from environment)"
            name="llm-profile-key-env"
            testId="llm-profile-credential"
            value={profileKeyEnv}
            onChange={(value) => setKeyEnvOverride(value)}
            // #1827 supplies the per-vendor hint from the backend catalogue, so this
            // hint is a fact rather than a `<VENDOR>_API_KEY` convention that can be
            // wrong.
            envHint={vendorEnvHint(catalog, profileProvider)}
            configured={Boolean(
              (editing?.api_key_env || existingCredential?.api_key_env) ?? '',
            )}
            storedEnvName={editing?.api_key_env ?? existingCredential?.api_key_env ?? ''}
            setAt={editing?.api_key_set_at ?? existingCredential?.api_key_set_at ?? null}
            emptyState="A credential is the name of an environment variable on this host. OpenRig reads the value from the server's environment and never sends it back. Leave this empty to keep any credential the profile already has."
          />
          <ApiKeyInfo envVar={profileKeyEnv} />
          {/* #1829 — the live format hint. `SecretField` renders the field itself and
              belongs to the secrets ticket, so the verdict is a sibling line rather
              than a prop on someone else's component: `role="alert"` so a reader who
              is typing hears it change, and the copy states the rule (a *name*, upper
              case, no key) instead of only refusing the input. The server enforces the
              same rule as `bad_credential_env`, so the two agree. */}
          {keyEnvError ? (
            <p
              className="text-xs text-error"
              data-testid="llm-profile-key-env-error"
              role="alert"
            >
              {keyEnvError}
            </p>
          ) : (
            <p
              className="text-xs text-base-content/60"
              data-testid="llm-profile-key-env-hint"
            >
              A name, not a key: uppercase letters, digits and underscores, for
              example ACME_API_KEY. OpenRig reads the value from the server’s
              environment and never stores or returns it.
            </p>
          )}
          <Input
            label="Base URL"
            name="llm-profile-base"
            value={profileBaseUrl}
            onChange={(event) => setBaseUrlOverride(event.target.value)}
            placeholder="https://api.openai.com/v1"
            autoComplete="off"
            spellCheck={false}
            error={baseUrlError || undefined}
            data-testid="llm-profile-base"
          />
          {/* #1829 — what the endpoint is *for*, stated next to it. The refusal copy
              OWUI ships here is a single non-i18n toast, so the field carried a label
              saying `URL` and a placeholder saying `API Base URL`, with no statement
              of consequence. */}
          <p className="text-xs text-base-content/60" data-testid="llm-profile-base-hint">
            {profileBaseUrl.trim()
              ? `Requests go to ${profileBaseUrl.trim().replace(/\/+$/, '')}/chat/completions.`
              : 'Leave this empty to inherit the endpoint the provider catalogue publishes for this vendor.'}
          </p>
          {/* #1818 — and when the catalogue publishes none, say so instead of
              implying one exists. Nonblocking: the server stores the record, and
              whether a client library supplies its own default is the operator's
              knowledge, not this form's. */}
          {missingEndpoint ? (
            <p
              className="text-xs text-warning"
              data-testid="llm-profile-base-missing"
              role="status"
            >
              {missingEndpoint}
            </p>
          ) : null}
          {/* #1817 — another connection on this endpoint is *information*, not a
              refusal. One gateway routinely fronts a second credential, a second
              model or a staging host, and `llm_connection_policy` refuses only a
              catalog id collision. */}
          {sharedEndpoint ? (
            <p
              className="text-xs text-warning"
              data-testid="llm-profile-base-shared"
              data-connections={sharedEndpoint.connectionIds.join(' ')}
              data-blocking="false"
              role="status"
            >
              {sharedEndpoint.message}
            </p>
          ) : null}
          <Input
            label="Temperature"
            name="llm-profile-temperature"
            value={profileTemperature}
            onChange={(event) => setProfileTemperature(event.target.value)}
            placeholder="0.2"
            autoComplete="off"
            spellCheck={false}
          />
          <Input
            label="Max tokens"
            name="llm-profile-max-tokens"
            value={profileMaxTokens}
            onChange={(event) => setProfileMaxTokens(event.target.value)}
            placeholder="4096"
            autoComplete="off"
            spellCheck={false}
          />
          <Input
            label="Timeout (sec)"
            name="llm-profile-timeout"
            value={profileTimeout}
            onChange={(event) => setProfileTimeout(event.target.value)}
            placeholder="60"
            autoComplete="off"
            spellCheck={false}
          />
          {/* #1817 — the two connection fields that are neither a switch nor a
              credential. Both are labels/selections over upstream ids, so both are
              explained as such: the prefix is a *display* prefix and never travels
              to the provider, and the allowlist is a list of *upstream* ids, not of
              catalog rows. Operators get both wrong otherwise, and the wrong
              version fails in a way that looks like the provider's fault. */}
          <Textarea
            label="Model id prefix"
            name="llm-profile-prefix"
            rows={1}
            value={prefixId}
            onChange={(event) => setPrefixId(event.target.value)}
            placeholder="acme"
            autoComplete="off"
            spellCheck={false}
            data-testid="llm-profile-prefix"
            error={prefixError || undefined}
          />
          {/* #1817 — the rule *and* the id it produces. The prefix is the whole
              of connection identity (`llm_connection_policy` publishes
              `<prefix><model>`), so the operator needs to see both what is legal
              and what this record will actually publish. The live id is derived
              through the same `qualifiedCatalogId` the collision is about, so the
              copy cannot drift from the string the server compares. */}
          {prefixError ? (
            <p className="text-xs text-error" data-testid="llm-profile-prefix-error" role="alert">
              {prefixError}
            </p>
          ) : (
            <p className="text-xs text-base-content/60" data-testid="llm-profile-prefix-hint">
              A display label, not an identity. It prefixes this connection’s rows
              as <code>{publishedCatalogId || 'acme/model'}</code>{' '}
              so two connections behind one gateway stay distinguishable. It is
              never sent to the provider.
            </p>
          )}
          <Textarea
            label="Model id allowlist"
            name="llm-profile-model-ids"
            rows={3}
            value={modelIdList}
            onChange={(event) => setModelIdList(event.target.value)}
            placeholder={'gpt-4o\ngpt-4o-mini'}
            spellCheck={false}
            error={allowlistError || undefined}
            data-testid="llm-profile-model-ids"
          />
          <p className="text-xs text-base-content/60" data-testid="llm-profile-model-ids-hint">
            One upstream model id per line. Empty offers every model this
            connection can serve; a list offers only those, everywhere — the
            catalog and dispatch alike. It must include the model above.
          </p>
        </div>
      ) : null}
      {/* #1817 — the server's refusal, kept where the operator can act on it.
          A 409 names the sibling connection and the id both records would
          publish; the remedy is a namespace change, so the disclosure holding the
          prefix is already open by the time this renders. The draft is intact, so
          the only two moves are edit-and-save or cancel — and the copy says so
          rather than leaving a dead Save to be pressed again. */}
      {saveConflict ? (
        <div
          className="rounded-md border border-error/40 bg-error/5 p-3 text-sm"
          data-testid="llm-profile-save-conflict"
          data-code={saveConflict.code || 'unknown'}
          role="alert"
        >
          <p className="font-medium">The server refused this profile. Nothing was saved.</p>
          <p className="text-xs" data-testid="llm-profile-save-conflict-message">
            {saveConflict.message}
          </p>
          <p className="text-xs text-base-content/70">
            Your draft is still here. Change the field the reason names and save
            again, or cancel to discard it.
          </p>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          loading={saving}
          // Only the record's own coherence gates the save. `probeState` is
          // deliberately absent: see `validate`. A shared endpoint is absent for
          // the same reason: it is not this record's incoherence.
          onClick={() => void save()}
        >
          Save profile
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={cancel}>
          Cancel
        </Button>
      </div>
    </div>
  )
}

/**
 * The standalone agent configuration sidepane — the edit host for the agent
 * form.
 *
 * This file is CHROME. The fields, their order, the Advanced disclosure and
 * the validation all live in `AgentIdentityForm`, which `AddAgentWizard`
 * hosts in its popup; this host docks the same body on the right and patches
 * the seat it was handed. That split is the point of #2096: the pane's field
 * order encodes a user-first hierarchy, and a duplicated form would be a
 * second place that hierarchy could be wrong — invisibly, until someone
 * created an agent one way and edited it the other.
 *
 * What stays here, and why:
 *  - the header, which carries the seat's FACE beside its name so the panel is
 *    self-identifying the moment it opens (#2094). `AgentAvatar` takes the
 *    agentId directly and resolves the same face the rail row and the chat
 *    header show, so this cannot drift from them.
 *  - submit semantics: a patch of one existing seat, through the canonical
 *    `saveAgentEdit` path, so the rail, navbar and editors all observe one
 *    source of truth through `AGENT_EDITS_CHANGED_EVENT`.
 *
 * Two settings here do NOT wait for Save, and both are values every seat that
 * renders the agent already reads, so keeping either chooser on this surface is
 * what makes "one answer per agent" true — a chooser anywhere else would be a
 * second answer to the same question:
 *
 *  - the avatar, stored against the agent id alone (`avatarThemeByAgent`);
 *  - effort (REQ-866), a live routing binding written through the same change a
 *    sibling model variant emits, so the routing chip cannot report a different
 *    effort than the one this pane shows.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiPatch, fetchLlmProfiles, fetchSkills } from '../lib/api'
import type { AgentRole, LlmProfile, SkillRecord } from '../lib/api'
import { loadAgentEdit, saveAgentEdit } from '../lib/agentEdits'
import { sanitizeSpecialty } from '../lib/agentSpecialty'
import { fetchAgentSettings, type AgentSettings } from '../lib/agentSettings'
import type { EffortToken } from '../lib/routingPath'
import { Modal } from './DaisyUI'
import AgentAvatar from './AgentAvatar'
import { SANDBOX_INHERIT } from './SandboxChooser'
import AgentIdentityForm, {
  ALL_AGENT_IDENTITY_OPTIONS,
  emptyAgentIdentityValues,
  validateAgentIdentity,
  type AgentIdentityOptions,
  type AgentIdentityValues,
} from './AgentIdentityForm'

export interface AgentConfigSidepaneProps {
  agentId: string
  agentName: string
  agentKind?: string | null
  instructions?: string | null
  provider?: string | null
  model?: string | null
  /** Folder picker applies to local-bound seats only. */
  workspaceEditable?: boolean
  /**
   * The effort in force for this seat, resolved by the owner from the model ids
   * the seat exposes.
   */
  effort?: EffortToken | null
  /**
   * Every effort discovered for this seat's model family, low → high. Empty (or
   * absent) means the seat has no effort dimension, and the control must not
   * appear rather than appear dead.
   */
  effortOptions?: readonly EffortToken[]
  /**
   * Applies the pick. Effort is a live routing binding, not staged config, so
   * this fires on change rather than on Save — and it is the SAME routing
   * binding a sibling model variant writes, so this pane keeps no copy.
   */
  onEffortChange?: (effort: EffortToken) => void
  onClose: () => void
  onOpenAdvancedSettings?: () => void
}

export function AgentConfigSidepane({
  agentId,
  agentName,
  agentKind = null,
  instructions = null,
  provider = null,
  model = null,
  workspaceEditable = false,
  effort = null,
  effortOptions,
  onEffortChange,
  onClose,
  onOpenAdvancedSettings,
}: AgentConfigSidepaneProps) {
  const isApi = (agentKind ?? 'api') === 'api'
  const isRemote = agentKind === 'remote'

  const [values, setValues] = useState<AgentIdentityValues>(() => ({
    ...emptyAgentIdentityValues(),
    name: agentName,
    instructions: instructions || '',
  }))
  const [initialSpecialty, setInitialSpecialty] = useState('')
  const [initialInstructions, setInitialInstructions] = useState(instructions || '')
  const [initialSandbox, setInitialSandbox] = useState(values.sandbox)
  const [profiles, setProfiles] = useState<LlmProfile[]>([])
  const [skillCatalog, setSkillCatalog] = useState<SkillRecord[]>([])
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Which fields this seat has. A CLI or remote seat has no system instruction
  // and no sandbox opt-in, so the body does not render them — decided here,
  // once, and passed in, rather than the body growing a per-kind branch.
  const options = useMemo<AgentIdentityOptions>(
    () => ({
      ...ALL_AGENT_IDENTITY_OPTIONS,
      instruction: isApi,
      sandbox: isApi,
      workspace: workspaceEditable,
      skills: !isRemote,
      effort: !isRemote,
      // A patch may leave a seat's display name empty; only a create mints one.
      nameRequired: false,
    }),
    [isApi, isRemote, workspaceEditable],
  )

  const validation = useMemo(() => validateAgentIdentity(values, options), [values, options])

  // Hydrate from the canonical edit record whenever the seat changes.
  useEffect(() => {
    const edit = loadAgentEdit(agentId)
    setValues({
      ...emptyAgentIdentityValues(),
      specialty: '',
      name: edit.name || agentName,
      role: (edit.role as AgentRole) || 'default',
      folder: edit.folder || '',
      skills: [...(edit.skills ?? [])],
      profileOverride: edit.profileOverride || edit.llmOverride || '',
      instructions: instructions || '',
      sandbox: emptyAgentIdentityValues().sandbox,
    })
    setInitialSpecialty('')
    setInitialInstructions(instructions || '')
    setInitialSandbox(emptyAgentIdentityValues().sandbox)
    setError(null)
    setSaved(false)

    // The specialty is durable per-agent settings rather than a local edit, so
    // it is read from the store the same way the routing reader will read it —
    // sanitised, so the field shows the string a routing prompt would see.
    let cancelled = false
    void fetchAgentSettings(agentId)
      .then((settings: AgentSettings) => {
        if (cancelled) return
        const specialty = sanitizeSpecialty(settings.specialty)
        setInitialSpecialty(specialty)
        setValues((current) => ({ ...current, specialty }))
      })
      .catch(() => {
        /* An agent with no stored specialty is normal; the field stays empty. */
      })
    return () => {
      cancelled = true
    }
  }, [agentId, agentName, provider, model, instructions])

  // Catalog fetches run only while the pane is mounted (it mounts on open).
  useEffect(() => {
    let cancelled = false
    void fetchLlmProfiles()
      .then((data) => {
        if (!cancelled) setProfiles(Array.isArray(data?.profiles) ? data.profiles : [])
      })
      .catch(() => {
        if (!cancelled) setProfiles([])
      })
    if (!isRemote) {
      void fetchSkills()
        .then((data) => {
          if (!cancelled) setSkillCatalog(Array.isArray(data?.data) ? data.data : [])
        })
        .catch(() => {
          if (!cancelled) setSkillCatalog([])
        })
    }
    return () => {
      cancelled = true
    }
  }, [isRemote])

  const reset = useCallback(() => {
    const edit = loadAgentEdit(agentId)
    setValues({
      ...emptyAgentIdentityValues(),
      specialty: initialSpecialty,
      name: edit.name || agentName,
      role: (edit.role as AgentRole) || 'default',
      folder: edit.folder || '',
      skills: [...(edit.skills ?? [])],
      profileOverride: edit.profileOverride || edit.llmOverride || '',
      instructions: instructions || '',
      sandbox: initialSandbox,
    })
    setError(null)
  }, [agentId, agentName, initialSpecialty, initialSandbox, instructions])

  const save = async () => {
    if (!agentId || saving) return
    // The shared validator, not a copy of its rules. A pane that re-derived
    // them could disagree with the form it is wrapping.
    const problems = validateAgentIdentity(values, options)
    if (problems.name || problems.workspace) {
      setError(problems.workspace ?? problems.name ?? null)
      return
    }
    setSaving(true)
    setError(null)
    setSaved(false)
    // The one save that may NOT be swallowed. The instruction and the sandbox
    // are best-effort below because their local edit record is already saved;
    // the specialty has no local mirror at all, so a failure here means the line
    // the operator wrote is simply not there — and reporting "Saved" next to
    // that is the exact failure this field was added to avoid.
    let specialtyFailed = false
    try {
      saveAgentEdit(agentId, {
        name: values.name,
        role: values.role,
        roleOverridden: true,
        folder: values.folder,
        skills: values.skills,
        profileOverride: values.profileOverride,
      })
      if (values.specialty !== initialSpecialty) {
        try {
          await apiPatch(`/v1/agents/${encodeURIComponent(agentId)}/settings/`, {
            specialty: values.specialty,
          })
          setInitialSpecialty(values.specialty)
        } catch (err) {
          specialtyFailed = true
          setError(err instanceof Error ? err.message : 'Could not save the specialty.')
        }
      }
      if (isApi) {
        const body: Record<string, unknown> = {}
        if (values.instructions !== initialInstructions) {
          body.instructions = values.instructions
        }
        if (values.sandbox !== initialSandbox) {
          body.sandbox =
            values.sandbox === SANDBOX_INHERIT
              ? { provider: 'none', _clear: true }
              : { provider: values.sandbox }
        }
        if (Object.keys(body).length > 0) {
          try {
            await apiPatch(`/v1/blueprints/custom/${encodeURIComponent(agentId)}/`, body)
            if (body.instructions !== undefined) setInitialInstructions(values.instructions)
            if (body.sandbox !== undefined) setInitialSandbox(values.sandbox)
          } catch {
            /* instruction / sandbox persistence is best-effort; local edits already saved */
          }
        }
      }
      // No "Saved" beside a failed specialty write: the button would be
      // claiming a durability the field does not have.
      if (!specialtyFailed) {
        setSaved(true)
        window.setTimeout(() => setSaved(false), 2000)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      isOpen
      onClose={onClose}
      placement="end"
      size="sheet"
      className="flex min-h-0 max-w-sm flex-col"
      aria-label="Agent configuration"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="agent-config-sidepane">
        <header className="flex items-center gap-3">
          <AgentAvatar agentId={agentId} alt="" size="md" className="shrink-0" />
          <div className="min-w-0 flex-1">
            <h2
              className="truncate text-base font-semibold"
              data-testid="agent-config-name-heading"
            >
              {values.name || agentName}
            </h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
              {agentKind ? (
                <span className="badge badge-sm badge-ghost" data-testid="agent-config-kind">
                  {agentKind}
                </span>
              ) : null}
              {isApi && (provider || model) ? (
                <span
                  className="badge badge-sm badge-ghost font-mono"
                  data-testid="agent-config-identity-provider"
                >
                  {[provider, model].filter(Boolean).join(' / ')}
                </span>
              ) : null}
            </div>
          </div>
        </header>

        <AgentIdentityForm
          values={values}
          onChange={setValues}
          options={options}
          agentId={agentId}
          nameField={{ label: 'Agent name', testId: 'agent-config-name-input' }}
          effort={effort}
          effortOptions={effortOptions}
          onEffortChange={onEffortChange}
          profiles={profiles}
          skillCatalog={skillCatalog}
          currentInference={{ provider, model }}
          errors={validation}
        />

        {error ? (
          <p className="text-sm text-error" role="alert">
            {error}
          </p>
        ) : null}

        {onOpenAdvancedSettings ? (
          <button type="button" className="btn btn-ghost min-h-11 self-start" onClick={onOpenAdvancedSettings}>
            Advanced settings
          </button>
        ) : null}

        <div className="mt-auto flex items-center gap-2">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            data-testid="agent-config-save"
            disabled={saving || Boolean(validation.name || validation.workspace)}
            onClick={() => void save()}
          >
            {saving ? 'Saving…' : saved ? 'Saved' : 'Save changes'}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            data-testid="agent-config-reset"
            onClick={reset}
          >
            Reset
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            data-testid="agent-config-cancel"
            onClick={onClose}
          >
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  )
}

export default AgentConfigSidepane
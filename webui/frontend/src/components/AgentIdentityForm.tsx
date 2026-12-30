/**
 * #2096 — the agent form body, shared by the editor and the add flow.
 *
 * One implementation of the fields, their order, the Advanced disclosure and
 * the validation. `AgentConfigSidepane` hosts it in a right-docked sheet and
 * patches the seat it was given; `AddAgentWizard` hosts the same body in its
 * popup and mints a seat on submit. The hosts differ in chrome and in what
 * happens on submit, and in nothing else — which is the point, because the
 * field ORDER below is load-bearing (it encodes the user-first hierarchy) and a
 * second copy of this form is a second place that hierarchy can be wrong.
 *
 * The order, and why it is this order
 * -----------------------------------
 * 1. **Specialty.** The first thing an operator ever types about an agent, and
 *    the only field whose content is chosen for routing to read. It used to sit
 *    fourth from the bottom, under a textarea of prose.
 * 2. Name, then face — what identifies a seat, contiguous (#2094).
 * 3. **Advanced**, collapsed: provider/model and the system instruction. Both
 *    were reachable before, so nothing is lost — they are behind one
 *    disclosure, and the disclosure is a native `<details>`, so it is in the
 *    tab order and opens on Enter or Space without a single handler.
 *    Inside it, provider/model comes FIRST: it is the field an operator
 *    actually sets, and putting the five-row textarea above it would make the
 *    thing nobody configures the thing that draws attention on open.
 * 4. Role, effort, working folder, skills, sandbox. None of these moved into
 *    Advanced, and none of them moved position relative to each other.
 *
 * Capabilities, not forks
 * -----------------------
 * A host declares which fields its seat has (`AgentIdentityOptions`) and the
 * body renders the rest. Where a host does not take a field it says why at the
 * call site, rather than the body growing a "compact" mode — a mode would be a
 * second form wearing one component's name. `validateAgentIdentity` is
 * exported from here for exactly the same reason: both hosts run the same
 * function, so a created agent is held to the rules an edited one is.
 */
import { useMemo, useState } from 'react'
import type { AgentRole, LlmProfile, SkillRecord } from '../lib/api'
import {
  SPECIALTY_HINT,
  SPECIALTY_LABEL,
  SPECIALTY_MAX,
  SPECIALTY_PLACEHOLDER,
  sanitizeSpecialty,
} from '../lib/agentSpecialty'
import { FOLDER_FORMAT_ERROR, isValidFolderPath } from '../lib/agentFolder'
import { isEffortToken, type EffortToken } from '../lib/routingPath'
import AgentAvatarThemePicker from './AgentAvatarThemePicker'
import SandboxChooser, { SANDBOX_INHERIT } from './SandboxChooser'

/** Every field the body knows how to render, in the order it renders them. */
export const AGENT_IDENTITY_FIELD_ORDER = [
  'specialty',
  'name',
  'avatar',
  'inference',
  'advanced',
  'role',
  'effort',
  'workspace',
  'skills',
  'sandbox',
] as const
export type AgentIdentityField = (typeof AGENT_IDENTITY_FIELD_ORDER)[number]

/** What the two fields inside Advanced are called, in the order they appear. */
export const AGENT_ADVANCED_FIELD_ORDER = ['instruction'] as const

export interface AgentIdentityValues {
  /** #2096 — the one line that says what this agent is for. */
  specialty: string
  name: string
  role: AgentRole
  folder: string
  skills: string[]
  /** Inference profile id; empty means "use the default inference". */
  profileOverride: string
  instructions: string
  /** `SANDBOX_INHERIT` is a token, not a provider id — see `SandboxChooser`. */
  sandbox: string
}

export interface AgentIdentityOptions {
  /** The display name. Off for a remote seat, which is named by the
   * implementation it connects to rather than by the operator. */
  name: boolean
  /** An avatar is stored against an agent id, so it needs one to exist. */
  avatar: boolean
  role: boolean
  /**
   * Effort is a live binding on an existing seat's discovered model family, so
   * a host that has no family to bind does not render it.
   */
  effort: boolean
  /**
   * The inference binding. Off for seats whose namespace isolation forbids the
   * picker here — see `AddAgentWizard`, where an existing test asserts no kind
   * tab may leak a model selector.
   */
  inference: boolean
  /** The system prompt, for seats that have one. */
  instruction: boolean
  /** The bound working folder. */
  workspace: boolean
  /** Attached SKILL.md names. */
  skills: boolean
  /** Per-agent sandbox opt-in. */
  sandbox: boolean
  /**
   * A create mints a seat and cannot mint one with no name. A patch can: a
   * seat whose display name was cleared falls back to its id, which is a
   * legitimate state to be in. So this is a property of the OPERATION, not of
   * the seat — which is why it is declared rather than inferred from the kind.
   */
  nameRequired: boolean
}

export const ALL_AGENT_IDENTITY_OPTIONS: AgentIdentityOptions = {
  name: true,
  avatar: true,
  role: true,
  effort: true,
  inference: true,
  instruction: true,
  workspace: true,
  skills: true,
  sandbox: true,
  nameRequired: false,
}

export interface AgentIdentityErrors {
  name?: string
  workspace?: string
}

export function emptyAgentIdentityValues(): AgentIdentityValues {
  return {
    specialty: '',
    name: '',
    role: 'default',
    folder: '',
    skills: [],
    profileOverride: '',
    instructions: '',
    sandbox: SANDBOX_INHERIT,
  }
}

/**
 * The validation, in one place, for both hosts.
 *
 * The specialty is deliberately absent: it is optional, it is sanitised rather
 * than rejected (an over-long line is clipped, never refused — refusing would
 * teach operators the field is mandatory), and there is nothing an operator
 * can do about a rule they cannot see. Everything this returns is something
 * they can fix by changing what they typed.
 */
export function validateAgentIdentity(
  values: AgentIdentityValues,
  options: AgentIdentityOptions,
): AgentIdentityErrors {
  const errors: AgentIdentityErrors = {}
  // `options.name &&` first, deliberately: a host that declares "this seat has
  // no name field" and also "a name is required" has asked for a rule about a
  // field it does not render, and honouring the second half would make an
  // unanswerable form — the one case where a shared validator is worse than
  // two copies, because a copy would at least have been able to see it.
  if (options.name && options.nameRequired && !values.name.trim()) {
    errors.name = 'A name is required.'
  }
  if (options.workspace && values.folder.trim() && !isValidFolderPath(values.folder)) {
    errors.workspace = FOLDER_FORMAT_ERROR
  }
  return errors
}

/**
 * The role list. Kept here rather than in the host because a role is a field
 * of this form, and two lists would be two places for the set to differ.
 */
export const ROLE_OPTIONS: ReadonlyArray<{ value: AgentRole; label: string }> = [
  { value: 'default', label: 'Worker (default)' },
  { value: 'support', label: 'support' },
  { value: 'gate', label: 'gate' },
  { value: 'skeptic', label: 'skeptic' },
  { value: 'chief_of_staff', label: 'cos' },
  { value: 'engineer', label: 'engineer' },
  { value: 'suggestions', label: 'suggestions' },
  { value: 'advisor', label: 'advisor' },
]

function profileLabel(profile: LlmProfile): string {
  const name = profile.name || profile.id
  return profile.model ? `${name} · ${profile.model}` : name
}

/** Host-supplied chrome for the one row whose wording differs per seat kind. */
export interface AgentNameFieldChrome {
  label: string
  placeholder?: string
  testId: string
}

export interface AgentIdentityFormProps {
  values: AgentIdentityValues
  onChange: (next: AgentIdentityValues) => void
  options: AgentIdentityOptions
  nameField: AgentNameFieldChrome
  /** The seat's id. Required only when `options.avatar` is on. */
  agentId?: string | null
  /** In force for this seat, resolved by the owner from its model ids. */
  effort?: EffortToken | null
  /** Every effort discovered for this seat's model family, low → high. */
  effortOptions?: readonly EffortToken[]
  /**
   * Applies the pick. Effort is a live routing binding, not staged config, so
   * this fires on change rather than on Save — and it is the SAME binding a
   * sibling model variant writes, so this form keeps no copy of it.
   */
  onEffortChange?: (effort: EffortToken) => void
  /** Inference profiles for the provider/model picker. */
  profiles?: LlmProfile[]
  /** Skill names for the attachments list. Empty means "none available". */
  skillCatalog?: SkillRecord[]
  /** The seat's current provider/model, for the picker's "Currently:" line. */
  currentInference?: { provider?: string | null; model?: string | null } | null
  /**
   * Errors from `validateAgentIdentity`, so a host renders them in its own
   * place. Passed in rather than recomputed here because the host has to
   * disable its own submit button with the same answer — one rule, two reads.
   */
  errors?: AgentIdentityErrors
  /** Heading above everything that is not identity or Advanced. */
  moreHeading?: string
  /**
   * Put the caret in the first field on mount. It belongs to the BODY rather
   * than to a host, because the first field is a decision this file makes and
   * a host cannot reach it without a ref through the boundary.
   */
  autoFocusFirstField?: boolean
  'data-testid'?: string
}

export function AgentIdentityForm({
  values,
  onChange,
  options,
  nameField,
  agentId = null,
  effort = null,
  effortOptions,
  onEffortChange,
  profiles = [],
  skillCatalog = [],
  currentInference = null,
  errors = {},
  moreHeading = 'Everything else',
  autoFocusFirstField = false,
  'data-testid': testId = 'agent-identity-form',
}: AgentIdentityFormProps) {
  const [advancedOpen, setAdvancedOpen] = useState(false)

  // Only discovered efforts are offered, so the control cannot name a level
  // this seat does not have. An out-of-list remembered effort falls back to the
  // first discovered one rather than rendering a select with no matching option.
  const effortVariants = useMemo(
    () => (effortOptions ?? []).filter((option) => isEffortToken(option)),
    [effortOptions],
  )
  const effortValue =
    effort && effortVariants.includes(effort) ? effort : (effortVariants[0] ?? '')

  const patch = (next: Partial<AgentIdentityValues>) => onChange({ ...values, ...next })

  const toggleSkill = (skillName: string) => {
    patch({
      skills: values.skills.includes(skillName)
        ? values.skills.filter((name) => name !== skillName)
        : [...values.skills, skillName],
    })
  }

  const inferenceOptions = useMemo(
    () =>
      profiles.filter(
        (profile) =>
          profile.id !== undefined && profile.id !== null && String(profile.id).length > 0,
      ),
    [profiles],
  )

  const currentInferenceText = [currentInference?.provider, currentInference?.model]
    .filter(Boolean)
    .join('/')
  // A disclosure with nothing in it is worse than no disclosure: it advertises
  // settings that do not exist. Decided once, here, so both hosts agree.

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid={testId}>
      {/* SPECIALTY, FIRST. The one line a routed group chat reads to decide which
          member answers, so it is identity and not configuration — which is why
          it is above the name rather than below the persona. It used to sit
          fourth from the bottom. Sanitised on the way in rather than on the way
          out, so the operator sees the string that will be stored: the store
          collapses whitespace too, and a field that looked like one line and
          saved as two would be a lie about what routing reads. */}
      <div data-agent-field="specialty">
        <label className="form-control block">
          <span className="mb-1 block text-sm font-medium">{SPECIALTY_LABEL}</span>
          <input
            type="text"
            className="input input-sm input-bordered w-full"
            aria-label={SPECIALTY_LABEL}
            data-testid="agent-identity-specialty"
            placeholder={SPECIALTY_PLACEHOLDER}
            maxLength={SPECIALTY_MAX}
            autoFocus={autoFocusFirstField}
            value={values.specialty}
            onChange={(event) => patch({ specialty: sanitizeSpecialty(event.target.value) })}
            onFocus={(event) => event.stopPropagation()}
            onPaste={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                // A one-line field: Enter must not insert a second line, and on
                // a form it should submit rather than do nothing.
                event.preventDefault()
              }
            }}
          />
          <p className="mt-1 text-[11px] text-base-content/50">{SPECIALTY_HINT}</p>
        </label>
      </div>

      {options.name ? (
        <div data-agent-field="name">
          <label className="form-control block">
            <span className="mb-1 block text-sm font-medium">
              {nameField.label}
              {options.nameRequired ? <span className="text-error"> *</span> : null}
            </span>
            <input
              type="text"
              className="input input-sm input-bordered w-full"
              aria-label={nameField.label}
              data-testid={nameField.testId}
              placeholder={nameField.placeholder}
              value={values.name}
              required={options.nameRequired}
              onChange={(event) => patch({ name: event.target.value })}
              onFocus={(event) => event.stopPropagation()}
              onPaste={(event) => event.stopPropagation()}
            />
            {errors.name ? (
              <p className="mt-1 text-xs text-error" role="alert">
                {errors.name}
              </p>
            ) : null}
          </label>
        </div>
      ) : null}

      {/* One avatar per agent, chosen here. The choice is stored against the
          agent id alone, so the rail tile, the rail row, the chat header and
          the Add Bot menu all render the same face without each of them offering
          a selector of its own. Choosing here writes immediately — it is not
          part of "Save changes", which would leave the operator unsure whether a
          face was kept. */}
      {options.avatar && agentId ? (
        <fieldset className="form-control" data-agent-field="avatar" data-testid="agent-identity-avatar">
          <legend className="mb-1 text-sm font-medium">Avatar</legend>
          <AgentAvatarThemePicker agentId={agentId} />
          <p className="mt-1 text-[11px] text-base-content/50">
            One face for this agent, everywhere it appears.
          </p>
        </fieldset>
      ) : null}

      {options.inference ? (
        <div data-agent-field="inference" data-advanced-field="inference">
          <label className="form-control block">
            <span className="mb-1 block text-sm font-medium">Provider / model</span>
            <select
              className="select select-sm select-bordered w-full"
              aria-label="Provider and model"
              data-testid="agent-identity-inference"
              value={values.profileOverride}
              onChange={(event) => patch({ profileOverride: event.target.value })}
            >
              <option value="">Use default inference</option>
              {inferenceOptions.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profileLabel(profile)}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-base-content/60">
              Provider and model follow the selected inference profile.
              {currentInferenceText ? ` Currently: ${currentInferenceText}.` : ''}
            </p>
          </label>
        </div>
      ) : null}

      {options.instruction ? (
        <details
          className="os-agent-identity-advanced collapse collapse-arrow rounded-box border border-base-300"
          data-agent-field="advanced"
          data-testid="agent-identity-advanced"
          open={advancedOpen}
          onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
        >
          <summary className="collapse-title text-sm font-semibold">Advanced</summary>
          <div className="collapse-content flex flex-col gap-3">
            {options.instruction ? (
              <div data-advanced-field="instruction">
                <label className="form-control block">
                  <span className="mb-1 block text-sm font-medium">System instruction</span>
                  <textarea
                    className="textarea textarea-bordered w-full text-sm"
                    rows={5}
                    aria-label="System instruction"
                    data-testid="agent-identity-instructions"
                    value={values.instructions}
                    onChange={(event) => patch({ instructions: event.target.value })}
                    onFocus={(event) => event.stopPropagation()}
                    onPaste={(event) => event.stopPropagation()}
                  />
                  <p className="mt-1 text-[11px] text-base-content/50">
                    How this agent behaves. Routing falls back to this when there is no line above.
                  </p>
                </label>
              </div>
            ) : null}
          </div>
        </details>
      ) : null}

      <h3 className="mt-1 text-xs font-semibold uppercase tracking-wide text-base-content/60">
        {moreHeading}
      </h3>

      {options.role ? (
        <div data-agent-field="role">
          <label className="form-control block">
            <span className="mb-1 block text-sm font-medium">Role</span>
            <select
              className="select select-sm select-bordered w-full"
              aria-label="Role"
              data-testid="agent-identity-role"
              value={values.role}
              onChange={(event) => patch({ role: event.target.value as AgentRole })}
            >
              {ROLE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : null}

      {options.effort && effortVariants.length > 0 ? (
        /* Effort's home is this pane, not the composer: the composer control is
           provider-only, so this is the only place an operator can set the
           effort dimension. Labelled with visible text (never colour alone), and
           applied through the routing binding the routing chip reads, so the two
           surfaces cannot report different efforts. A native select keeps it in
           the tab order and inherits the seat's theme tokens. */
        <div data-agent-field="effort">
          <label className="form-control block" data-testid="agent-identity-effort-field">
            <span className="mb-1 block text-sm font-medium">Effort</span>
            <select
              className="select select-sm select-bordered w-full"
              aria-label="Effort"
              data-testid="agent-identity-effort"
              value={effortValue}
              disabled={!onEffortChange}
              onChange={(event) => {
                const next = event.target.value
                if (isEffortToken(next)) onEffortChange?.(next)
              }}
            >
              {effortVariants.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
            <span className="mt-1 block text-[11px] text-base-content/50">
              {onEffortChange
                ? 'Same base model, new effort. Applies as soon as you pick one.'
                : 'This seat reports these efforts but has no effort binding to apply them.'}
            </span>
          </label>
        </div>
      ) : null}

      {options.workspace ? (
        <div data-agent-field="workspace">
          <label className="form-control block">
            <span className="mb-1 block text-sm font-medium">Working folder</span>
            <input
              type="text"
              className="input input-sm input-bordered w-full"
              aria-label="Working folder"
              data-testid="agent-identity-workspace"
              placeholder="/path/to/project"
              value={values.folder}
              onChange={(event) => patch({ folder: event.target.value })}
              onFocus={(event) => event.stopPropagation()}
              onPaste={(event) => event.stopPropagation()}
            />
            {errors.workspace ? (
              <p className="mt-1 text-xs text-error" role="alert">
                {errors.workspace}
              </p>
            ) : null}
          </label>
        </div>
      ) : null}

      {options.skills ? (
        <fieldset
          className="form-control"
          data-agent-field="skills"
          data-testid="agent-identity-skills"
        >
          <legend className="mb-1 text-sm font-medium">Skills</legend>
          {skillCatalog.length === 0 ? (
            <p className="text-xs text-base-content/60">No skills available.</p>
          ) : (
            <div className="max-h-40 space-y-1 overflow-auto rounded-box border border-base-300 p-2">
              {skillCatalog.map((skill) => (
                <label key={skill.name} className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="checkbox checkbox-sm"
                    checked={values.skills.includes(skill.name)}
                    onChange={() => toggleSkill(skill.name)}
                  />
                  <span className="truncate">{skill.name}</span>
                </label>
              ))}
            </div>
          )}
        </fieldset>
      ) : null}

      {options.sandbox ? (
        /* A chooser over the CONFIGURED sandbox set, not a `<select>` of
           provider ids. It reads the same query the Sandboxes settings pane
           does, keeps "inherit Settings" available as its own intent, and
           routes into Settings instead of gesturing at it. Deliberately last: a
           seat left at inherit is the state most operators are in, and it
           should not be the thing that draws attention. */
        <div data-agent-field="sandbox">
          <SandboxChooser value={values.sandbox} onSelect={(next) => patch({ sandbox: next })} />
        </div>
      ) : null}
    </div>
  )
}

export default AgentIdentityForm
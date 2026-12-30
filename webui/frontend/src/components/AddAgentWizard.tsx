import { useState, useId, useMemo, useEffect } from 'react'
import { Terminal, Bot, Globe, Layers, Plus, ExternalLink, Edit3, X } from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Modal, Button, Alert } from './DaisyUI'
import {
  createCustomBlueprint,
  updateCustomBlueprint,
  createRemote,
  fetchBlueprints,
  fetchCliAgents,
  fetchCompanies,
  fetchCustomBlueprints,
  fetchRemotes,
} from '../lib/api'
import type { Company } from '../lib/api/types'
import { emptyArray } from '../lib/stableEmpty'
import { requireCompanyIdForCreate } from '../lib/companyAttach'
import { OPENMOUSBOT_LABEL } from '../lib/remotesCatalog'
import { loadAgentEdit, saveAgentEdit } from '../lib/agentEdits'
import { FOLDER_FORMAT_ERROR, isValidFolderPath } from '../lib/agentFolder'
import {
  GITHUB_REPO_FORMAT_ERROR,
  emptyWorkspaceFields,
  isValidGithubRepo,
  loadAgentWorkspace,
  type AgentWorkspaceFields,
} from '../lib/agentWorkspace'
import { saveAgentSettings } from '../lib/agentSettings'
import { sanitizeSpecialty } from '../lib/agentSpecialty'
import AgentIdentityForm, {
  emptyAgentIdentityValues,
  validateAgentIdentity,
  type AgentIdentityOptions,
  type AgentIdentityValues,
} from './AgentIdentityForm'
import AgentWorkspaceBinding from './AgentWorkspaceBinding'
import { RemoteSelect } from './RemoteSelect'
import { addAgentRemoteImpls, configuredRemotes, isOrcaKind, isSendEligible } from '../lib/remotes'
import { remotesListForSelect, saveAgentRemoteBinding } from '../lib/agentRemote'
import {
  agentCliProvider,
  filterByOrigin,
  filterCliAgents,
  filterRemotesByImpl,
  groupByOrigin,
  groupCliAgents,
  groupRemotesByImpl,
  toggleGroupFilter,
} from '../lib/addAgentGroups'
import {
  isRemoteCapableCli,
  normalizeRemoteEndpoint,
  remoteCapability,
  type CliRemoteEndpoint,
} from '../lib/cliRemote'
import { discoveredCliNames } from '../lib/cliAgents'
import { BLUEPRINTS_STALE_TIME_MS } from '../lib/blueprintsCatalog'
import { openSettingsSheet } from './settings/kernel'

export type AgentKind = 'cli' | 'api' | 'remote' | 'blueprint'

export interface AddAgentWizardProps {
  isOpen: boolean
  onClose: () => void
  onCreated?: (agent: { id: string; name: string; kind: AgentKind }) => void
  onSelectAgent?: (agentId: string) => void
}

export { isValidFolderPath } from '../lib/agentFolder'

export interface ManageAgentItem {
  id: string
  name: string
  command?: string
  folder?: string
  githubRepo?: string
  description?: string
  prompt?: string
  isCustom: boolean
  /** CLI provider id used for Add-agent group rows (#68). */
  provider?: string
  remote?: CliRemoteEndpoint | null
}

/**
 * REQ-184 / REQ-109 / REQ-164 / REQ-165 / REQ-167 / REQ-166: Add agent popup wizard.
 *
 * - Tabs: CLI | API | Blueprint | Remote. Remote lists impls (Hermes /
 *   OpenMousBot / Rakazo / Herdr / nested swarm) — not a parallel Herdr kind (REQ-203).
 * - Under each tab: provider/origin/impl groups with counts; click filters
 *   the existing list (clearable). Create/edit fields stay on the same view.
 * - Esc / backdrop / close cancels without creating.
 * - Completing create bumps to top of unpinned and navigates.
 */
export default function AddAgentWizard({
  isOpen,
  onClose,
  onCreated,
  onSelectAgent,
}: AddAgentWizardProps) {
  const queryClient = useQueryClient()
  const titleId = useId()
  const [selectedKind, setSelectedKind] = useState<AgentKind>('cli')
  const [mode, setMode] = useState<'create' | 'edit'>('create')
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null)
  const [editingAgentName, setEditingAgentName] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // CLI fields
  const [cliCommand, setCliCommand] = useState('')
  const [cliFolder, setCliFolder] = useState('')
  const [cliGithubRepo, setCliGithubRepo] = useState('')
  const [cliWorkspacesEnabled, setCliWorkspacesEnabled] = useState(false)
  const [cliRemoteBox, setCliRemoteBox] = useState('')
  const [cliRemoteHost, setCliRemoteHost] = useState('')
  const [cliRemotePort, setCliRemotePort] = useState('')
  const [cliRemoteUsername, setCliRemoteUsername] = useState('')
  const [cliRemoteAuthEnv, setCliRemoteAuthEnv] = useState('')
  const [folderError, setFolderError] = useState<string | null>(null)
  const [repoError, setRepoError] = useState<string | null>(null)

  // #2096 — THE IDENTITY DRAFT. One draft for the name, the specialty and the
  // system instruction across every kind, because those three fields now come
  // from `AgentIdentityForm` and the wizard no longer has a per-kind copy of
  // any of them. Three `*Description` states and three `*Prompt` states used to
  // live here; a fourth kind would have needed a fifth and a sixth, and the
  // order the operator met them in would have differed per tab.
  const [identity, setIdentity] = useState<AgentIdentityValues>(emptyAgentIdentityValues)

  // The name and the system instruction are in `identity` above, not here —
  // they are the shared body's fields, so a tab that does not render one still
  // carries it. That is what makes switching tabs non-destructive.


  // Blueprint fields (first-class kind; same shape as API)

  // Remote fields
  const [remoteKind, setRemoteKind] = useState('omb')
  const [remoteBaseUrl, setRemoteBaseUrl] = useState('')
  const [remoteApiKey, setRemoteApiKey] = useState('')
  const [pickedRemoteId, setPickedRemoteId] = useState('')
  const [groupFilter, setGroupFilter] = useState<string | null>(null)
  const [companyId, setCompanyId] = useState('')

  // Queries for existing agents
  const blueprintsQuery = useQuery({
    queryKey: ['blueprints'],
    queryFn: fetchBlueprints,
    staleTime: BLUEPRINTS_STALE_TIME_MS,
    enabled: isOpen,
    retry: 1,
  })

  const customBlueprintsQuery = useQuery({
    queryKey: ['custom-blueprints'],
    queryFn: fetchCustomBlueprints,
    enabled: isOpen,
    retry: 1,
  })

  const cliQuery = useQuery({
    queryKey: ['cli-agents'],
    queryFn: fetchCliAgents,
    enabled: isOpen,
    retry: 1,
  })

  const companiesQuery = useQuery({
    queryKey: ['companies'],
    queryFn: fetchCompanies,
    enabled: isOpen,
    retry: 1,
  })
  // `?? []` would allocate a fresh array every render while the query is empty,
  // and the effect below lists it in its dep list — so it would re-run every
  // render. See `lib/stableEmpty`.
  const companies = useMemo(
    () => companiesQuery.data?.data ?? emptyArray<Company>(),
    [companiesQuery.data],
  )

  const remotesQuery = useQuery({
    queryKey: ['remotes-list'],
    queryFn: fetchRemotes,
    enabled: isOpen,
    retry: 1,
  })
  const remotesCatalog = remotesListForSelect(remotesQuery.data)
  const configuredRemoteRows = configuredRemotes(remotesCatalog).filter((remote) => isSendEligible(remote))
  const remoteImpls = addAgentRemoteImpls(remotesQuery.data)
  const orcaSetup = selectedKind === 'remote' && isOrcaKind(remoteKind)
  const orcaRemotes = configuredRemotes(remotesCatalog).filter(
    (remote) => isOrcaKind(remote.kind || remote.id),
  )
  const orcaRemoteId = orcaRemotes.find((remote) => remote.assigned_chats?.length)?.id ?? orcaRemotes[0]?.id
  const cliRemoteCatalog = cliQuery.data?.remote
  const cliRemoteBoxes = cliQuery.data?.remote_boxes ?? []
  const cliRemoteCapable = isRemoteCapableCli(cliCommand, cliRemoteCatalog)
  const cliRemoteHow = remoteCapability(cliCommand, cliRemoteCatalog)
  // Detected CLI binaries (name -> absolute path) seed the command field so a
  // known install (e.g. opencode) can be picked with its path shown; the
  // free-text input stays as the override channel.
  const detectedClis = useMemo(
    () => discoveredCliNames(cliQuery.data),
    [cliQuery.data],
  )
  const detectedCliPaths = cliQuery.data?.paths ?? {}
  const detectedPathForCommand = detectedCliPaths[cliCommand.trim()] || ''

  useEffect(() => {
    if (companyId) return
    if (companies.length === 1) setCompanyId(companies[0].id)
  }, [companies, companyId])

  // #2096 — WHICH FIELDS A MINTED SEAT HAS. Declared once, here, and passed
  // into the shared body; the body has no per-kind branch of its own. Every
  // `false` below is a statement, not an omission:
  //
  //  - `avatar`, `role`, `skills`: all three are stored against an agent id
  //    that `createCustomBlueprint` has not returned yet. The body renders
  //    them for the edit host because a seat being patched already has one.
  //  - `effort`: a live binding on a discovered model family. There is no
  //    family to discover on a seat that does not exist.
  //  - `inference`: namespace isolation (#1352). The inference namespace is
  //    not this surface's to offer, and an existing test asserts no kind tab
  //    leaks a model or provider selector into the wizard.
  //  - `sandbox`: containment is chosen on a seat that runs. A minted seat
  //    starts on the installation default and the edit pane changes it.
  //  - `workspace`: the CLI tab binds its folder at mint time through
  //    `AgentWorkspaceBinding`, which also carries the repo and the worktree
  //    toggle — create-time concerns this field has no room for. The field
  //    itself is the same one the edit host renders.
  //  - `name`: a remote seat is named by the implementation it connects to.
  //
  // `instruction` is the one field that varies by kind, and it varies for a
  // real reason: a CLI seat has no system prompt, and an API or blueprint seat
  // does.
  const identityOptions = useMemo<AgentIdentityOptions>(
    () => ({
      name: selectedKind !== 'remote',
      avatar: false,
      role: false,
      effort: false,
      inference: false,
      instruction: selectedKind === 'api' || selectedKind === 'blueprint',
      workspace: false,
      skills: false,
      sandbox: false,
      nameRequired: mode === 'create',
    }),
    [selectedKind, mode],
  )

  // #2096 — host chrome, not a field definition: the wording and the testid of
  // the ONE name row differ per seat kind, so the body takes them as arguments
  // rather than growing a per-kind branch of its own.
  const identityNameField = useMemo(
    () =>
      selectedKind === 'blueprint'
        ? {
            label: 'Blueprint Name',
            placeholder: 'e.g. Release Captain',
            testId: 'input-blueprint-name',
          }
        : selectedKind === 'api'
          ? {
              label: 'Agent Name',
              placeholder: 'e.g. Research Analyst',
              testId: 'input-api-name',
            }
          : { label: 'Agent Name', placeholder: 'e.g. Claude Code CLI', testId: 'input-cli-name' },
    [selectedKind],
  )

  const focusIdentityFirstField = () => {
    // #2096 — the shared body owns its fields, so the wizard cannot hold a ref
    // to "the first input" any more; it asks for the one that is first by
    // design. Both call sites below used to fire on a ref that pointed at
    // whichever name input the tab happened to render — and on the remote tab
    // at the base-URL field, which is not an identity field at all.
    const first = document.querySelector<HTMLInputElement>('[data-testid="agent-identity-specialty"]')
    if (!first) return
    // `preventScroll`, then reveal it here rather than leaving it to the UA.
    // `focus()` scrolls the focused element into view, but how far is the UA's
    // choice, and inside the `wizard` dialog's own scroll region it stops short
    // at enlarged text in a short window — enough to show the top of the input
    // and leave the rest of it below the fold.
    //
    // `block: 'center'`, and not the 'nearest' that sounds right: 'nearest'
    // lands the field's bottom exactly ON the region's bottom edge, and the
    // validation line under the Company select appears a frame later when that
    // field's query settles, pushing the bottom of this input back under the
    // fold. Centred, the same line costs nothing — there is measured slack of
    // more than a hundred pixels in every case this is checked at.
    //
    // `behavior: 'instant'` is stated rather than left to `auto` because `auto`
    // defers to a `scroll-behavior: smooth` on any ancestor: this reveal must
    // not be able to animate, so `prefers-reduced-motion` needs no branch.
    first.focus({ preventScroll: true })
    first.scrollIntoView({ block: 'center', behavior: 'instant' })
  }

  const resetFormFields = () => {
    setError(null)
    setFolderError(null)
    setRepoError(null)
    setSubmitting(false)
    setIdentity(emptyAgentIdentityValues())
    setCliCommand('')
    setCliFolder('')
    setCliGithubRepo('')
    setCliWorkspacesEnabled(false)
    setCliRemoteBox('')
    setCliRemoteHost('')
    setCliRemotePort('')
    setCliRemoteUsername('')
    setCliRemoteAuthEnv('')
    setRemoteKind('omb')
    setRemoteBaseUrl('')
    setRemoteApiKey('')
    setPickedRemoteId('')
    setEditingAgentId(null)
    setEditingAgentName('')
    setGroupFilter(null)
  }

  const handleClose = () => {
    resetFormFields()
    setSelectedKind('cli')
    setMode('create')
    onClose()
  }

  const handleSelectKind = (kind: AgentKind) => {
    setSelectedKind(kind)
    setError(null)
    setFolderError(null)
    setRepoError(null)
    setGroupFilter(null)
    if (mode === 'edit') {
      resetFormFields()
      setMode('create')
    }
  }

  // Aggregate CLI agents
  const cliAgents = useMemo<ManageAgentItem[]>(() => {
    const list: ManageAgentItem[] = []
    const seen = new Set<string>()

    const customList = customBlueprintsQuery.data?.data ?? []
    for (const item of customList) {
      if (item.category === 'cli' || item.tags?.includes('cli')) {
        const edits = loadAgentEdit(item.id)
        const name = edits.name || item.name || item.id
        const commandMatch = item.code?.match(/# Command:\s*(.*)/)
        const folderMatch = item.code?.match(/# Folder:\s*(.*)/)
        const command =
          edits.command ||
          item.command ||
          (commandMatch ? commandMatch[1].trim() : '') ||
          item.description ||
          ''
        const folder = edits.folder || (folderMatch ? folderMatch[1].trim() : '')
        seen.add(item.id)
        list.push({
          id: item.id,
          name,
          command,
          folder,
          githubRepo: edits.githubRepo || '',
          description: item.description,
          isCustom: true,
          provider: agentCliProvider({ command }),
          remote:
            normalizeRemoteEndpoint(item.remote as Partial<CliRemoteEndpoint>) ||
            normalizeRemoteEndpoint(edits.remote) ||
            null,
        })
      }
    }

    const rail = cliQuery.data?.rail ?? []
    for (const item of rail) {
      if (seen.has(item.id)) continue
      const edits = loadAgentEdit(item.id)
      const name = edits.name || item.name || item.id
      const command = edits.command || item.cli || ''
      const folder = edits.folder || ''
      seen.add(item.id)
      list.push({
        id: item.id,
        name,
        command: command || (item.installed ? 'installed' : 'not on PATH'),
        folder,
        githubRepo: edits.githubRepo || '',
        description: item.description,
        isCustom: false,
        provider: agentCliProvider({ provider: item.cli, command }),
      })
    }

    const catalog = blueprintsQuery.data?.data ?? []
    for (const item of catalog) {
      if (seen.has(item.id)) continue
      if (item.category === 'cli' || item.tags?.includes('cli')) {
        const edits = loadAgentEdit(item.id)
        const name = edits.name || item.name || item.id
        const command = edits.command || item.description || ''
        const folder = edits.folder || ''
        seen.add(item.id)
        list.push({
          id: item.id,
          name,
          command,
          folder,
          githubRepo: edits.githubRepo || '',
          description: item.description,
          isCustom: false,
          provider: agentCliProvider({ command }),
        })
      }
    }

    return list
  }, [customBlueprintsQuery.data, cliQuery.data, blueprintsQuery.data])

  // Aggregate API agents
  const apiAgents = useMemo<ManageAgentItem[]>(() => {
    const list: ManageAgentItem[] = []
    const seen = new Set<string>()

    const customList = customBlueprintsQuery.data?.data ?? []
    for (const item of customList) {
      if (item.category === 'cli' || item.tags?.includes('cli')) continue
      if (item.category === 'blueprint' || item.tags?.includes('blueprint')) continue
      const edits = loadAgentEdit(item.id)
      const name = edits.name || item.name || item.id
      seen.add(item.id)
      list.push({
        id: item.id,
        name,
        description: item.description || '',
        prompt: item.code || '',
        isCustom: true,
      })
    }

    const catalog = blueprintsQuery.data?.data ?? []
    for (const item of catalog) {
      if (seen.has(item.id)) continue
      if (item.category === 'cli' || item.tags?.includes('cli')) continue
      if (item.category === 'blueprint' || item.tags?.includes('blueprint')) continue
      const edits = loadAgentEdit(item.id)
      const name = edits.name || item.name || item.id
      seen.add(item.id)
      list.push({
        id: item.id,
        name,
        description: item.description || '',
        isCustom: false,
      })
    }

    return list
  }, [customBlueprintsQuery.data, blueprintsQuery.data])

  const handleStartAddNew = () => {
    resetFormFields()
    setMode('create')
    setTimeout(focusIdentityFirstField, 0)
  }

  // Aggregate blueprint agents (first-class kind)
  const blueprintAgents = useMemo<ManageAgentItem[]>(() => {
    const list: ManageAgentItem[] = []
    const seen = new Set<string>()

    const customList = customBlueprintsQuery.data?.data ?? []
    for (const item of customList) {
      if (item.category === 'blueprint' || item.tags?.includes('blueprint')) {
        const edits = loadAgentEdit(item.id)
        const name = edits.name || item.name || item.id
        seen.add(item.id)
        list.push({
          id: item.id,
          name,
          description: item.description || '',
          prompt: item.code || '',
          isCustom: true,
        })
      }
    }

    const catalog = blueprintsQuery.data?.data ?? []
    for (const item of catalog) {
      if (seen.has(item.id)) continue
      if (item.category === 'blueprint' || item.tags?.includes('blueprint')) {
        const edits = loadAgentEdit(item.id)
        const name = edits.name || item.name || item.id
        seen.add(item.id)
        list.push({
          id: item.id,
          name,
          description: item.description || '',
          isCustom: false,
        })
      }
    }

    return list
  }, [customBlueprintsQuery.data, blueprintsQuery.data])

  const handleStartEdit = (agent: ManageAgentItem) => {
    setError(null)
    setFolderError(null)
    setRepoError(null)
    setEditingAgentId(agent.id)
    setEditingAgentName(agent.name)
    setMode('edit')
    // #2096 — the one identity draft, hydrated from the row this tab edits.
    // The blueprint's one-line description IS the seat's specialty (the wizard
    // wrote both from the same sentence at create time), so this is one read
    // rather than two sources to reconcile.
    setIdentity((current) => ({
      ...current,
      name: agent.name,
      specialty: sanitizeSpecialty(agent.description),
    }))
    if (selectedKind === 'cli') {
      const stored = loadAgentWorkspace(agent.id)
      setCliCommand(agent.command || '')
      setCliFolder(agent.folder || stored.folder)
      setCliGithubRepo(agent.githubRepo || stored.githubRepo)
      setCliWorkspacesEnabled(stored.workspacesEnabled)
      const remote = agent.remote || loadAgentEdit(agent.id).remote
      setCliRemoteBox(remote?.box || '')
      setCliRemoteHost(remote?.host || '')
      setCliRemotePort(remote?.port ? String(remote.port) : '')
      setCliRemoteUsername(remote?.username || '')
      setCliRemoteAuthEnv(remote?.password_env || '')
    } else if (selectedKind === 'api' || selectedKind === 'blueprint') {
      setIdentity((current) => ({ ...current, instructions: agent.prompt || '' }))
    }
    setTimeout(focusIdentityFirstField, 0)
  }

  const handleCancelEdit = () => {
    resetFormFields()
    setMode('create')
  }

  const handleOpenAgent = (agentId: string) => {
    if (onSelectAgent) {
      onSelectAgent(agentId)
    } else if (typeof window !== 'undefined') {
      window.location.href = `/chat?blueprint=${encodeURIComponent(agentId)}`
    }
    handleClose()
  }

  const handleConnectRemote = (remoteId: string, remoteName: string) => {
    saveAgentRemoteBinding(remoteId, {
      id: remoteId,
      kind: remoteId,
    })
    onCreated?.({
      id: remoteId,
      name: remoteName,
      kind: 'remote',
    })
    handleClose()
  }

  const handleCancelForm = () => {
    resetFormFields()
    setMode('create')
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    if (orcaSetup) {
      handleClose()
      openSettingsSheet({ section: 'remotes', remoteId: orcaRemoteId, addRemote: !orcaRemoteId })
      return
    }
    // #2096 — the shared validator, run on the shared draft, so a seat minted
    // here is held to exactly the rules the edit pane holds a patched seat to.
    // The name is the only rule that bites at mint time, and it bites because
    // `nameRequired` is true for a create and false for a patch.
    const identityProblems = validateAgentIdentity(identity, identityOptions)
    if (identityProblems.name) {
      setError(identityProblems.name)
      return
    }
    const specialty = sanitizeSpecialty(identity.specialty)

    if (selectedKind === 'cli' && cliFolder.trim() && !isValidFolderPath(cliFolder)) {
      setFolderError(FOLDER_FORMAT_ERROR)
      return
    }
    if (selectedKind === 'cli' && cliGithubRepo.trim() && !isValidGithubRepo(cliGithubRepo)) {
      setRepoError(GITHUB_REPO_FORMAT_ERROR)
      return
    }

    setSubmitting(true)

    try {
      const creatingNewBot =
        mode === 'create' &&
        !(
          selectedKind === 'remote' &&
          !remoteBaseUrl.trim() &&
          Boolean(pickedRemoteId) &&
          remoteKind !== 'herdr'
        )
      const companyRows =
        companies.length > 0 ? companies : (await fetchCompanies()).data || []
      const attachedCompanyId = creatingNewBot
        ? requireCompanyIdForCreate(companyRows, companyId)
        : ''

      if (selectedKind === 'cli') {
        const name = identity.name.trim()
        const command = cliCommand.trim()
        const folder = cliFolder.trim()
        const githubRepo = cliGithubRepo.trim()
        const description = specialty
        if (!name) throw new Error('Agent name is required')
        if (!command) throw new Error('CLI command or binary is required')
        const remote = cliRemoteCapable
          ? normalizeRemoteEndpoint({
              host: cliRemoteHost.trim(),
              port: cliRemotePort ? Number(cliRemotePort) : undefined,
              username: cliRemoteUsername.trim(),
              password_env: cliRemoteAuthEnv.trim(),
              box: cliRemoteBox.trim(),
            })
          : null
        if (cliRemoteHost.trim() && !remote) {
          throw new Error('Remote host/port is invalid')
        }

        const folderComment = folder ? `# Folder: ${folder}
` : ''
        const code = `# CLI agent: ${name}
# Command: ${command}
${folderComment}`

        if (mode === 'create') {
          const created = await createCustomBlueprint({
            name,
            description: description || `CLI: ${command}`,
            category: 'cli',
            code,
            tags: ['cli'],
            kind: 'cli',
            command,
            rail: true,
            source: 'add-agent',
            company_id: attachedCompanyId,
            ...(remote ? { remote } : {}),
          })

          saveAgentEdit(created.id, {
            name,
            command,
            folder,
            githubRepo,
            workspacesEnabled: false,
            ...(remote ? { remote } : { remote: undefined }),
          })
          await saveAgentSettings(created.id, { folder, specialty })

          await queryClient.invalidateQueries({ queryKey: ['blueprints'] })
          await queryClient.invalidateQueries({ queryKey: ['custom-blueprints'] })
          await queryClient.invalidateQueries({ queryKey: ['cli-agents'] })
          onCreated?.({ id: created.id, name: created.name, kind: 'cli' })
          handleClose()
        } else if (mode === 'edit' && editingAgentId) {
          saveAgentEdit(editingAgentId, {
            name,
            command,
            folder,
            githubRepo,
            workspacesEnabled: false,
            ...(remote ? { remote } : { remote: undefined }),
          })
          await saveAgentSettings(editingAgentId, { folder, specialty })

          try {
            await updateCustomBlueprint(editingAgentId, {
              name,
              description: description || `CLI: ${command}`,
              code,
              kind: 'cli',
              command,
              rail: true,
              ...(remote ? { remote } : {}),
            })
          } catch {
            // Local edits already saved via saveAgentEdit
          }

          await queryClient.invalidateQueries({ queryKey: ['blueprints'] })
          await queryClient.invalidateQueries({ queryKey: ['custom-blueprints'] })
          await queryClient.invalidateQueries({ queryKey: ['cli-agents'] })
          resetFormFields()
          setMode('create')
        }
      } else if (selectedKind === 'api' || selectedKind === 'blueprint') {
        const isBp = selectedKind === 'blueprint'
        const name = identity.name.trim()
        // One sentence, two destinations: the seat's specialty is the signal routing
        // reads, and the blueprint record needs a one-line summary for the manage
        // list. They are written from the same text at mint time, so a seat never
        // has two answers to "what is this agent for".
        const description = specialty
        const prompt = identity.instructions.trim()
        if (!name) throw new Error('Agent name is required')

        if (mode === 'create') {
          const created = await createCustomBlueprint({
            name,
            description,
            category: isBp ? 'blueprint' : 'ai_assistants',
            code: prompt || `# ${isBp ? 'Blueprint' : 'API Assistant'}: ${name}
`,
            tags: [isBp ? 'blueprint' : 'api'],
            kind: isBp ? 'blueprint' : 'api',
            rail: true,
            source: 'add-agent',
            company_id: attachedCompanyId,
          })

          saveAgentEdit(created.id, { name })
          // #2096 — the seat exists now, so the line the operator typed first
          // can finally be written to the store a routing prompt reads. Before
          // this there was no id to write it against, which is why the field
          // could not be part of the seat at all.
          await saveAgentSettings(created.id, { specialty })

          await queryClient.invalidateQueries({ queryKey: ['blueprints'] })
          await queryClient.invalidateQueries({ queryKey: ['custom-blueprints'] })
          onCreated?.({ id: created.id, name: created.name, kind: isBp ? 'blueprint' : 'api' })
          handleClose()
        } else if (mode === 'edit' && editingAgentId) {
          saveAgentEdit(editingAgentId, { name })

          try {
            await updateCustomBlueprint(editingAgentId, {
              name,
              description,
              code: prompt || `# ${isBp ? 'Blueprint' : 'API Assistant'}: ${name}
`,
              kind: isBp ? 'blueprint' : 'api',
              rail: true,
            })
          } catch {
            // Local edits already saved via saveAgentEdit
          }

          await queryClient.invalidateQueries({ queryKey: ['blueprints'] })
          await queryClient.invalidateQueries({ queryKey: ['custom-blueprints'] })
          resetFormFields()
          setMode('create')
        }
      } else if (selectedKind === 'remote') {
        const baseUrl = remoteBaseUrl.trim()
        if (baseUrl) {
          const implId = remoteKind === 'generic' ? 'hermes' : remoteKind
          const created = await createRemote({
            kind: implId,
            source: 'add-agent',
            company_id: attachedCompanyId,
            ...(implId === 'herdr' && !baseUrl ? { herdr_mode: 'local' } : { base_url: baseUrl }),
            ...(remoteApiKey.trim() ? { api_key: remoteApiKey.trim() } : {}),
          })

          saveAgentRemoteBinding(created.id, {
            id: created.id,
            kind: created.kind || created.id,
          })
          await queryClient.invalidateQueries({ queryKey: ['configured-remotes'] })
          await queryClient.invalidateQueries({ queryKey: ['remotes-list'] })
          await queryClient.invalidateQueries({ queryKey: ['remotes-list'] })
          const implLabel =
            remoteImpls.find((row) => row.id === implId)?.label || created.id
          onCreated?.({
            id: created.id,
            name: implLabel,
            kind: 'remote',
          })
          handleClose()
        } else if (pickedRemoteId) {
          const picked = configuredRemoteRows.find((row) => row.id === pickedRemoteId)
          if (!picked) throw new Error('Select a configured remote')
          saveAgentRemoteBinding(picked.id, {
            id: picked.id,
            kind: picked.kind || picked.id,
          })
          onCreated?.({
            id: picked.id,
            name: picked.label || picked.title || picked.id,
            kind: 'remote',
          })
          handleClose()
        } else if (remoteKind === 'herdr') {
          const created = await createRemote({
            kind: 'herdr',
            herdr_mode: 'local',
            source: 'add-agent',
            company_id: attachedCompanyId,
            ...(remoteApiKey.trim() ? { api_key: remoteApiKey.trim() } : {}),
          })
          saveAgentRemoteBinding(created.id, {
            id: created.id,
            kind: created.kind || created.id,
          })
          await queryClient.invalidateQueries({ queryKey: ['configured-remotes'] })
          await queryClient.invalidateQueries({ queryKey: ['remotes-list'] })
          await queryClient.invalidateQueries({ queryKey: ['remotes-list'] })
          onCreated?.({
            id: created.id,
            name: remoteImpls.find((row) => row.id === 'herdr')?.label || 'Herdr',
            kind: 'remote',
          })
          handleClose()
        } else if (configuredRemoteRows.length > 0) {
          throw new Error('Select a configured remote')
        } else {
          throw new Error('Base URL is required')
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save agent')
    } finally {
      setSubmitting(false)
    }
  }

  const currentAgents =
    selectedKind === 'cli' ? cliAgents : selectedKind === 'blueprint' ? blueprintAgents : apiAgents

  const groups = useMemo(() => {
    if (selectedKind === 'cli') return groupCliAgents(cliAgents, cliQuery.data)
    if (selectedKind === 'api') return groupByOrigin(apiAgents)
    if (selectedKind === 'blueprint') return groupByOrigin(blueprintAgents)
    return groupRemotesByImpl(configuredRemoteRows, remoteImpls)
  }, [
    selectedKind,
    cliAgents,
    cliQuery.data,
    apiAgents,
    blueprintAgents,
    configuredRemoteRows,
    remoteImpls,
  ])

  const visibleAgents = useMemo(() => {
    if (selectedKind === 'cli') return filterCliAgents(cliAgents, groupFilter)
    if (selectedKind === 'api') return filterByOrigin(apiAgents, groupFilter)
    if (selectedKind === 'blueprint') return filterByOrigin(blueprintAgents, groupFilter)
    return currentAgents
  }, [selectedKind, cliAgents, apiAgents, blueprintAgents, currentAgents, groupFilter])

  const visibleRemotes = useMemo(
    () => filterRemotesByImpl(configuredRemoteRows, groupFilter),
    [configuredRemoteRows, groupFilter],
  )

  const kindLabel =
    selectedKind === 'cli'
      ? 'CLI'
      : selectedKind === 'api'
        ? 'API'
        : selectedKind === 'blueprint'
          ? 'Blueprint'
          : 'Remote'

  const showEmptyState =
    selectedKind === 'remote'
      ? configuredRemoteRows.length === 0 && groups.length === 0
      : currentAgents.length === 0 && groups.length === 0

  const handleSelectGroup = (id: string) => {
    setGroupFilter((current) => toggleGroupFilter(current, id))
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      size="wizard"
      placement="middle"
      aria-label="Add agent wizard"
    >
      {/* #798: the modal box is pinned to a fixed viewport box; only this
          inner content area scrolls, so switching agent kinds never moves the
          outer dialog or its buttons. */}
      <div className="flex flex-col h-full min-h-0 space-y-4" data-testid="add-agent-wizard">
        <div className="overflow-y-auto pr-1 min-h-0 flex-1">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-base-300 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Plus className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h3 id={titleId} className="text-base font-semibold">
                Add Agent
              </h3>
              <p className="text-xs text-base-content/60">
                Browse existing agents or configure a new one
              </p>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-xs btn-circle text-base-content/60 hover:text-base-content"
            aria-label="Close"
            onClick={handleClose}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Tabs */}
        <div
          role="tablist"
          className="tabs tabs-boxed bg-base-200/70 p-1 rounded-xl"
          aria-label="Agent kinds"
        >
          <button
            type="button"
            role="tab"
            aria-selected={selectedKind === 'cli'}
            className={`tab gap-2 flex-1 font-semibold text-xs sm:text-sm transition ${
              selectedKind === 'cli' ? 'tab-active' : ''
            }`}
            onClick={() => handleSelectKind('cli')}
            data-testid="kind-option-cli"
          >
            <Terminal className="h-4 w-4" aria-hidden="true" />
            <span>CLI</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={selectedKind === 'api'}
            className={`tab gap-2 flex-1 font-semibold text-xs sm:text-sm transition ${
              selectedKind === 'api' ? 'tab-active' : ''
            }`}
            onClick={() => handleSelectKind('api')}
            data-testid="kind-option-api"
          >
            <Bot className="h-4 w-4" aria-hidden="true" />
            <span>API</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={selectedKind === 'blueprint'}
            className={`tab gap-2 flex-1 font-semibold text-xs sm:text-sm transition ${
              selectedKind === 'blueprint' ? 'tab-active' : ''
            }`}
            onClick={() => handleSelectKind('blueprint')}
            data-testid="kind-option-blueprint"
          >
            <Layers className="h-4 w-4" aria-hidden="true" />
            <span>Blueprint</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={selectedKind === 'remote'}
            className={`tab gap-2 flex-1 font-semibold text-xs sm:text-sm transition ${
              selectedKind === 'remote' ? 'tab-active' : ''
            }`}
            onClick={() => handleSelectKind('remote')}
            data-testid="kind-option-remote"
          >
            <Globe className="h-4 w-4" aria-hidden="true" />
            <span>Remote</span>
          </button>
        </div>

        {error ? (
          <Alert type="error" className="py-2 text-xs">
            {error}
          </Alert>
        ) : null}

        {/* Tab content: 1. Existing List (Manage) */}
        <hr className="border-base-300" data-testid="manage-surface-divider" />
        <div className="space-y-3" data-testid="manage-agent-surface">
          {groups.length > 0 ? (
            <div className="space-y-1.5" data-testid="manage-agent-groups">
              <div className="flex items-center justify-between text-xs font-semibold text-base-content/70">
                <span>
                  {selectedKind === 'cli'
                    ? 'CLI providers'
                    : selectedKind === 'remote'
                      ? 'Remote implementations'
                      : `${kindLabel} groups`}
                </span>
                {groupFilter ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setGroupFilter(null)}
                    data-testid="clear-group-filter"
                  >
                    Clear filter
                  </Button>
                ) : null}
              </div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {groups.map((group) => {
                  const pressed = groupFilter === group.id
                  return (
                    <button
                      key={group.id}
                      type="button"
                      aria-pressed={pressed}
                      className={`flex items-center justify-between rounded-lg border px-2.5 py-2 text-left text-xs transition ${
                        pressed
                          ? 'border-primary bg-primary/10 font-semibold'
                          : 'border-base-300 bg-base-100 hover:bg-base-200/40'
                      }`}
                      onClick={() => handleSelectGroup(group.id)}
                      data-testid={`agent-group-${group.id}`}
                    >
                      <span className="truncate">{group.label}</span>
                      <span
                        className="ml-2 tabular-nums text-base-content/60"
                        data-testid={`agent-group-count-${group.id}`}
                      >
                        {group.count}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}

          {showEmptyState ? (
            <div
              className="rounded-xl border border-dashed border-base-300 py-6 text-center"
              data-testid="empty-manage-state"
            >
              <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-full bg-base-200 text-base-content/50">
                {selectedKind === 'cli' ? (
                  <Terminal className="h-4.5 w-4.5" />
                ) : selectedKind === 'blueprint' ? (
                  <Layers className="h-4.5 w-4.5" />
                ) : selectedKind === 'remote' ? (
                  <Globe className="h-4.5 w-4.5" />
                ) : (
                  <Bot className="h-4.5 w-4.5" />
                )}
              </div>
              <p className="mt-2 text-sm font-medium">
                {selectedKind === 'cli'
                  ? 'No CLI agents yet'
                  : selectedKind === 'blueprint'
                    ? 'No Blueprint agents yet'
                    : selectedKind === 'remote'
                      ? 'No remotes configured yet'
                      : 'No API agents yet'}
              </p>
              <p className="mt-1 text-xs text-base-content/60">
                {selectedKind === 'remote'
                  ? `Connect Hermes, ${OPENMOUSBOT_LABEL}, Rakazo, Herdr, or nested open-swarm — implementations of Remote, not extra kinds.`
                  : `Get started by creating your first ${kindLabel} agent below.`}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="mt-2"
                onClick={handleStartAddNew}
                data-testid="empty-add-btn"
              >
                Add {kindLabel} Agent
              </Button>
            </div>
          ) : selectedKind === 'remote' && configuredRemoteRows.length === 0 ? (
            <p className="text-xs text-base-content/60" data-testid="group-filter-empty">
              No remotes configured yet.
            </p>
          ) : selectedKind === 'remote' ? (
            <div className="space-y-2.5" data-testid="manage-agent-list">
              <div className="flex items-center justify-between text-xs font-semibold text-base-content/70">
                <span>Configured Remotes ({visibleRemotes.length})</span>
              </div>
              <RemoteSelect
                remotes={remotesCatalog}
                value={pickedRemoteId}
                onChange={setPickedRemoteId}
                label="Remote"
                sendableOnly
              />
              <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1">
                {visibleRemotes.map((row) => (
                  <div
                    key={row.id}
                    className="flex items-center justify-between rounded-lg border border-base-300 bg-base-100 p-2.5 hover:bg-base-200/40"
                    data-testid={`agent-row-${row.id}`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-purple-500/10 text-purple-500">
                        <Globe className="h-3.5 w-3.5" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-semibold truncate leading-tight">
                          {row.label || row.title || row.id}
                        </p>
                        <p className="text-[11px] text-base-content/60 truncate font-mono mt-0.5">
                          {row.base_url || row.id}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0 ml-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() =>
                          handleConnectRemote(row.id, row.label || row.title || row.id)
                        }
                        data-testid={`open-agent-${row.id}`}
                        aria-label={`Open ${row.label || row.title || row.id}`}
                      >
                        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                        Connect
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : visibleAgents.length === 0 ? (
            <p className="text-xs text-base-content/60" data-testid="group-filter-empty">
              {groupFilter
                ? `No ${kindLabel} agents in this group.`
                : `No ${kindLabel} agents yet.`}
            </p>
          ) : (
            <div className="space-y-2" data-testid="manage-agent-list">
              <div className="flex items-center justify-between text-xs font-semibold text-base-content/70">
                <span>
                  Existing {kindLabel} Agents ({visibleAgents.length})
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={handleStartAddNew}
                  data-testid="add-new-agent-btn"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  New agent
                </Button>
              </div>
              <div className="max-h-40 overflow-y-auto space-y-1.5 pr-1">
                {visibleAgents.map((agent) => (
                  <div
                    key={agent.id}
                    className="flex items-center justify-between rounded-lg border border-base-300 bg-base-100 p-2.5 hover:bg-base-200/40"
                    data-testid={`agent-row-${agent.id}`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div
                        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                          selectedKind === 'cli'
                            ? 'bg-emerald-500/10 text-emerald-500'
                            : selectedKind === 'blueprint'
                              ? 'bg-violet-500/10 text-violet-500'
                              : 'bg-sky-500/10 text-sky-500'
                        }`}
                      >
                        {selectedKind === 'cli' ? (
                          <Terminal className="h-3.5 w-3.5" />
                        ) : selectedKind === 'blueprint' ? (
                          <Layers className="h-3.5 w-3.5" />
                        ) : (
                          <Bot className="h-3.5 w-3.5" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-semibold truncate leading-tight">{agent.name}</p>
                        <p className="text-[11px] text-base-content/60 truncate font-mono mt-0.5">
                          {selectedKind === 'cli'
                            ? agent.command || 'CLI'
                            : selectedKind === 'blueprint'
                              ? agent.description || 'Blueprint'
                              : agent.description || 'API Assistant'}
                          {agent.folder ? ` · ${agent.folder}` : ''}
                          {agent.githubRepo ? ` · ${agent.githubRepo}` : ''}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0 ml-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => handleStartEdit(agent)}
                        data-testid={`edit-agent-${agent.id}`}
                        aria-label={`Edit ${agent.name}`}
                      >
                        <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
                        Edit
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => handleOpenAgent(agent.id)}
                        data-testid={`open-agent-${agent.id}`}
                        aria-label={`Open ${agent.name}`}
                      >
                        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                        Open
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Tab content: 2. Create / Edit Section */}
        <div className="border-t border-base-300 pt-3.5">
          <form onSubmit={handleSubmit} className="space-y-3.5" data-testid="add-agent-form">
            {!orcaSetup && (
              <div className="space-y-1" data-testid="company-attach-field">
                <label className="block text-xs font-medium text-base-content/80" htmlFor="add-agent-company">
                  Company <span className="text-error">*</span>
                </label>
                <select
                  id="add-agent-company"
                  className="select select-sm select-bordered w-full"
                  value={companyId}
                  onChange={(e) => setCompanyId(e.target.value)}
                  aria-label="Company"
                  data-testid="select-company"
                >
                  <option value="">
                    {companies.length === 0 ? 'Create a Company first…' : 'Select a Company…'}
                  </option>
                  {companies.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name || row.slug}
                    </option>
                  ))}
                </select>
                {mode === 'create' && companiesQuery.isFetched && companies.length === 0 ? (
                  <p className="text-[11px] text-error" data-testid="company-required-hint">
                    Company is required when creating a new bot.
                  </p>
                ) : null}
              </div>
            )}
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-bold uppercase tracking-wider text-base-content/70">
                {orcaSetup ? 'Orca connection' : mode === 'edit'
                  ? `Edit ${
                      selectedKind === 'cli' ? 'CLI' : selectedKind === 'blueprint' ? 'Blueprint' : 'API'
                    } Agent: ${editingAgentName}`
                  : `Add New ${
                      selectedKind === 'cli'
                        ? 'CLI'
                        : selectedKind === 'api'
                          ? 'API'
                          : selectedKind === 'blueprint'
                            ? 'Blueprint'
                            : 'Remote'
                    } Agent`}
              </h4>
              {mode === 'edit' ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={handleCancelEdit}
                  data-testid="cancel-edit-btn"
                >
                  Cancel edit
                </Button>
              ) : null}
            </div>

            {/* #2096 — THE SHARED BODY. `AgentConfigSidepane` renders this
                exact component in its right-docked sheet; what differs between
                the two hosts is the chrome around it and what submit does, not
                the fields, their order, the disclosure or the validation. What
                is left in the per-kind blocks below is what identity is NOT:
                the fields that describe how a seat is MINTED — which binary,
                which remote, which company — which the edit pane has no
                counterpart for, because a seat being patched already has all
                of it. */}
            {!orcaSetup && (
              <AgentIdentityForm
                values={identity}
                onChange={setIdentity}
                options={identityOptions}
                nameField={identityNameField}
                errors={validateAgentIdentity(identity, identityOptions)}
                autoFocusFirstField
                moreHeading="Seat"
                data-testid="add-agent-identity"
              />
            )}

            {selectedKind === 'cli' ? (
              <>
                <div className="space-y-1">
                  <label className="block text-xs font-medium text-base-content/80">
                    Command or Executable <span className="text-error">*</span>
                  </label>
                  {detectedClis.length > 0 ? (
                    <select
                      className="select select-sm select-bordered w-full font-mono text-xs"
                      value={detectedClis.includes(cliCommand.trim()) ? cliCommand.trim() : ''}
                      onChange={(e) => {
                        if (e.target.value) setCliCommand(e.target.value)
                      }}
                      aria-label="Detected CLI"
                      data-testid="select-cli-command"
                    >
                      <option value="">Select a detected CLI…</option>
                      {detectedClis.map((name) => (
                        <option key={name} value={name}>
                          {detectedCliPaths[name] ? `${name} — ${detectedCliPaths[name]}` : name}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  <input
                    type="text"
                    className="input input-sm input-bordered w-full font-mono text-xs"
                    placeholder="e.g. claude, bash, python"
                    value={cliCommand}
                    onChange={(e) => setCliCommand(e.target.value)}
                    required
                    aria-label="CLI command"
                    data-testid="input-cli-command"
                  />
                  {detectedPathForCommand ? (
                    <p
                      className="text-[11px] font-mono text-base-content/60"
                      data-testid="cli-detected-path"
                    >
                      Detected at {detectedPathForCommand}
                    </p>
                  ) : null}
                </div>
                <AgentWorkspaceBinding
                  kind="cli"
                  value={{
                    folder: cliFolder,
                    githubRepo: cliGithubRepo,
                    workspacesEnabled: cliWorkspacesEnabled,
                  }}
                  folderError={folderError}
                  repoError={repoError}
                  onChange={(next: AgentWorkspaceFields) => {
                    setCliFolder(next.folder)
                    setCliGithubRepo(next.githubRepo)
                    setCliWorkspacesEnabled(false)
                    if (next.folder && !isValidFolderPath(next.folder)) {
                      setFolderError(FOLDER_FORMAT_ERROR)
                    } else {
                      setFolderError(null)
                    }
                    if (next.githubRepo && !isValidGithubRepo(next.githubRepo)) {
                      setRepoError(GITHUB_REPO_FORMAT_ERROR)
                    } else {
                      setRepoError(null)
                    }
                  }}
                />
                {cliRemoteCapable ? (
                  <fieldset
                    className="space-y-2 rounded-box border border-base-300 p-3"
                    data-testid="cli-remote-connection"
                  >
                    <legend className="px-1 text-sm font-semibold">
                      Remote connection (optional)
                    </legend>
                    <p className="text-xs text-base-content/70">
                      {cliCommand.trim() || 'This CLI'} supports headless{' '}
                      <span className="font-mono">{cliRemoteHow}</span> mode.
                      Leave blank to run locally. Auth is an env-var name — never
                      a password.
                    </p>
                    {cliRemoteBoxes.length > 0 ? (
                      <div className="space-y-1">
                        <label className="block text-xs font-medium text-base-content/80">
                          Fleet box
                        </label>
                        <select
                          className="select select-sm select-bordered w-full"
                          value={cliRemoteBox}
                          onChange={(e) => {
                            const id = e.target.value
                            setCliRemoteBox(id)
                            const box = cliRemoteBoxes.find((row) => (row.id || row.box) === id)
                            if (box?.host) {
                              setCliRemoteHost(box.host)
                              setCliRemotePort(box.port ? String(box.port) : '')
                              setCliRemoteUsername(box.username || '')
                              setCliRemoteAuthEnv(box.password_env || '')
                            }
                          }}
                          aria-label="CLI remote box"
                          data-testid="select-cli-remote-box"
                        >
                          <option value="">Custom host…</option>
                          {cliRemoteBoxes.map((box) => (
                            <option key={box.id || box.host} value={box.id || box.box || ''}>
                              {box.id || box.box} ({box.host}:{box.port})
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : null}
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      <div className="space-y-1 sm:col-span-2">
                        <label className="block text-xs font-medium text-base-content/80">
                          Host
                        </label>
                        <input
                          type="text"
                          className="input input-sm input-bordered w-full font-mono text-xs"
                          placeholder="dev-box.lan"
                          value={cliRemoteHost}
                          onChange={(e) => setCliRemoteHost(e.target.value)}
                          aria-label="CLI remote host"
                          data-testid="input-cli-remote-host"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="block text-xs font-medium text-base-content/80">
                          Port
                        </label>
                        <input
                          type="number"
                          className="input input-sm input-bordered w-full font-mono text-xs"
                          placeholder="4096"
                          min={1}
                          max={65535}
                          value={cliRemotePort}
                          onChange={(e) => setCliRemotePort(e.target.value)}
                          aria-label="CLI remote port"
                          data-testid="input-cli-remote-port"
                        />
                      </div>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label className="block text-xs font-medium text-base-content/80">
                          Username (optional)
                        </label>
                        <input
                          type="text"
                          className="input input-sm input-bordered w-full font-mono text-xs"
                          value={cliRemoteUsername}
                          onChange={(e) => setCliRemoteUsername(e.target.value)}
                          aria-label="CLI remote username"
                          data-testid="input-cli-remote-username"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="block text-xs font-medium text-base-content/80">
                          Auth env (optional)
                        </label>
                        <input
                          type="text"
                          className="input input-sm input-bordered w-full font-mono text-xs"
                          placeholder="OPENCODE_SERVER_PASSWORD"
                          value={cliRemoteAuthEnv}
                          onChange={(e) => setCliRemoteAuthEnv(e.target.value)}
                          aria-label="CLI remote auth env"
                          data-testid="input-cli-remote-auth-env"
                        />
                      </div>
                    </div>
                  </fieldset>
                ) : null}
              </>
            ) : null}

            {selectedKind === 'api' ? (
              <>
                <AgentWorkspaceBinding
                  kind="api"
                  value={emptyWorkspaceFields()}
                  onChange={() => undefined}
                />
              </>
            ) : null}

            {selectedKind === 'blueprint' ? (
              <>
                <AgentWorkspaceBinding
                  kind="blueprint"
                  value={emptyWorkspaceFields()}
                  onChange={() => undefined}
                />
              </>
            ) : null}

            {selectedKind === 'remote' ? (
              <>
                <div className="space-y-1">
                  <label className="block text-xs font-medium text-base-content/80">
                    Remote Type <span className="text-error">*</span>
                  </label>
                  <select
                    className="select select-sm select-bordered w-full"
                    value={remoteKind}
                    onChange={(e) => setRemoteKind(e.target.value)}
                    aria-label="Remote type"
                    data-testid="select-remote-kind"
                  >
                    {remoteImpls.map((impl) => (
                      <option key={impl.id} value={impl.id}>
                        {impl.label}
                      </option>
                    ))}
                    <option value="orca">Orca</option>
                  </select>
                </div>
                {orcaSetup ? (
                  <p className="text-sm text-base-content/70">
                    Connect the local Orca runtime in Remote settings to check inventory and open chats assigned to your account.
                  </p>
                ) : (
                  <>
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-base-content/80">
                        Base URL {remoteKind === 'herdr' ? '(optional — local Herdr)' : <span className="text-error">*</span>}
                      </label>
                      <input
                        type="url"
                        className="input input-sm input-bordered w-full font-mono text-xs"
                        placeholder="http://localhost:8000"
                        value={remoteBaseUrl}
                        onChange={(e) => setRemoteBaseUrl(e.target.value)}
                        aria-label="Base URL"
                        data-testid="input-remote-url"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-base-content/80">
                        API Key / Token (optional)
                      </label>
                      <input
                        type="password"
                        className="input input-sm input-bordered w-full text-xs"
                        placeholder="Optional authorization token"
                        value={remoteApiKey}
                        onChange={(e) => setRemoteApiKey(e.target.value)}
                        aria-label="API Key"
                        data-testid="input-remote-key"
                      />
                    </div>
                    <AgentWorkspaceBinding
                      kind="remote"
                      value={emptyWorkspaceFields()}
                      onChange={() => undefined}
                    />
                  </>
                )}
              </>
            ) : null}

            <div className="flex items-center justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleCancelForm}
                disabled={submitting}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={submitting}
                disabled={Boolean(
                  orcaSetup ? remotesQuery.isPending : folderError ||
                    repoError ||
                    (mode === 'create' &&
                      companiesQuery.isFetched &&
                      companies.length === 0),
                )}
                data-testid="submit-create-agent"
              >
                {orcaSetup ? 'Open Remote settings' : mode === 'edit'
                  ? 'Save Changes'
                  : selectedKind === 'remote' && configuredRemoteRows.length > 0 && !remoteBaseUrl
                  ? 'Connect Selected'
                  : 'Create Agent'}
              </Button>
            </div>
          </form>
        </div>
        </div>
      </div>
    </Modal>
  )
}

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, Pencil, Plus, Server } from 'lucide-react'
import { Alert, Button, Input, Select, useToast } from './DaisyUI'
import { fetchConfigSection, patchConfigSection } from '../lib/api'
import { ConfirmDialog, type ConfirmOutcome } from './settings/ConfirmDialog'
import { useSettingsUnsavedDraft } from './settings/unsavedEdits'

import { openSettingsSheet } from './settings/kernel'
import { serversFromApi } from '../lib/mcpServers'

type Spec = Record<string, unknown>
type Transport = 'stdio' | 'streamable-http' | 'sse'
const labels = { stdio: 'Local stdio', 'streamable-http': 'Streamable HTTP', sse: 'HTTP/SSE' }
function transportOf(spec: Spec): Transport | null {
  const type = String(spec.type || spec.transport || '').toLowerCase()
  if (spec.url && !spec.command) {
    if (['streamable-http', 'streamable_http', 'streamablehttp', 'http'].includes(type)) return 'streamable-http'
    return !type || type === 'sse' ? 'sse' : null
  }
  return spec.command && !spec.url && (!type || type === 'stdio') ? 'stdio' : null
}
function validEndpoint(value: string) {
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !!url.hostname &&
      !url.username && !url.password && !url.search && !url.hash
  } catch { return false }
}
function credentialRefs(map: unknown): Record<string, string> | null {
  if (map === undefined) return {}
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null
  const entries = Object.entries(map)
  const values = entries.filter(([key]) => !entries.some(([other]) => key === other + '_env' || key === other + '_set'))
  if (values.some(([, value]) => typeof value !== 'string' || !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value))) return null
  return Object.fromEntries(values)
}

function mcpEnabled(spec: Spec): boolean {
  return spec.enabled !== false && !(typeof spec.enabled === 'string' && spec.enabled.trim().toLowerCase() === 'false')
}

function canEdit(spec: Spec) {
  // A redacted or more advanced connection cannot safely be round-tripped.
  return credentialRefs(spec.env) !== null && credentialRefs(spec.headers) !== null && spec.source !== 'openapi' &&
    (!spec.url || validEndpoint(String(spec.url))) &&
    Object.keys(spec).every(key => [
      'label','kind','source','type','transport','command','args','cwd','url',
      'enabled','disabled','provides','discovered_tools','note',
    ].includes(key))
}

export default function McpServersPane() {
  const { success, error: toastError } = useToast()
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: ['settings-mcp-servers'],
    queryFn: () => fetchConfigSection('mcpServers'),
    retry: 1,
  })
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState('')
  const [transport, setTransport] = useState<Transport>('stdio')
  const [endpoint, setEndpoint] = useState('')
  const [header, setHeader] = useState('Authorization')
  const [enabled, setEnabled] = useState(false)
  const [error, setError] = useState('')
  const [name, setName] = useState('')
  const [command, setCommand] = useState('')
  const [argsText, setArgsText] = useState('')
  const [envName, setEnvName] = useState('')
  // #1830 — the server awaiting a delete confirmation, or null.
  const formRef = useRef<HTMLFormElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (adding) formRef.current?.querySelector<HTMLInputElement>(editing ? '[name=mcp-command], [name=mcp-endpoint]' : '[name=mcp-name]')?.focus()
  }, [adding, editing])

  const [pendingRemove, setPendingRemove] = useState<string | null>(null)

  // #2194 — the add form is this pane's own local state, so it is what a section
  // switch used to discard silently. Register it while it holds anything, and
  // the sheet warns before leaving; the fields themselves are already cleared on
  // submit, so a saved form un-registers on its own.
  useSettingsUnsavedDraft(
    'mcp',
    adding && (name.trim() || command.trim() || argsText.trim() || envName.trim() || endpoint.trim())
      ? 'An MCP server you added here has not been saved.'
      : null,
  )

  const data = (query.data?.data || {}) as Record<string, Spec>
  const names = Object.keys(data)

  function closeForm() {
    setAdding(false)
    setEditing('')
    setName('')
    setCommand('')
    setArgsText('')
    setEnvName('')
    setTransport('stdio')
    setEndpoint('')
    setHeader('Authorization')
    setEnabled(false)
    setError('')
    requestAnimationFrame(() => {
      if (opener.current?.isConnected) opener.current.focus()
      else document.querySelector<HTMLElement>('[data-mcp-add]')?.focus()
    })
  }

  function edit(id: string, type: Transport) {
    const entry = data[id]
    setEditing(id)
    setName(id)
    setTransport(type)
    setCommand(String(entry.command || ''))
    setArgsText(Array.isArray(entry.args) ? entry.args.join('\n') : '')
    setEndpoint(String(entry.url || ''))
    setEnabled(mcpEnabled(entry))
    setAdding(true)
  }

  const addMutation = useMutation({
    mutationFn: (entry: Spec) => patchConfigSection('mcpServers', { upsert: { [name.trim()]: entry } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['settings-mcp-servers'] })
      closeForm()
      void queryClient.invalidateQueries({ queryKey: ['mcp-plugins'] })
      void queryClient.invalidateQueries({ queryKey: ['mcp-plugins-catalog'] })
      success('MCP server saved', 'Stored in swarm_config.json mcpServers.')
    },
    onError: () => setError('Could not save the MCP connection.'),
  })

  const removeMutation = useMutation({
    mutationFn: (serverName: string) => patchConfigSection('mcpServers', { delete: [serverName] }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['settings-mcp-servers'] })
      void queryClient.invalidateQueries({ queryKey: ['mcp-plugins'] })
      void queryClient.invalidateQueries({ queryKey: ['mcp-plugins-catalog'] })
      success('MCP server removed', 'Dropped from swarm_config.json.')
    },
    onError: (err: Error) => {
      toastError('Could not remove MCP server', err.message)
    },
  })

  const handleAdd = (event: FormEvent) => {
    event.preventDefault()
    setError('')
    const id = name.trim()
    if (!editing && (!/^[a-z][a-z0-9_-]*$/i.test(id) || names.includes(id) || id.toLowerCase() === 'desktop-pool'))
      return setError('Enter a new server name using letters, numbers, hyphens or underscores.')
    if (envName.trim() && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName.trim()))
      return setError('Enter an environment variable name.')
    if (transport === 'stdio' && !command.trim()) return setError('Enter a command.')
    if (transport !== 'stdio' && !validEndpoint(endpoint.trim()))
      return setError('Enter an HTTP(S) endpoint without credentials, query or fragment.')
    if (transport !== 'stdio' && envName.trim() && !/^[A-Za-z0-9-]+$/.test(header.trim()))
      return setError('Enter a valid header name.')
    const prior = editing ? data[editing] : {}
    if (!prior || !canEdit(prior)) return setError('This connection cannot be edited in Settings.')
    const reference = '$' + '{' + envName.trim() + '}'
    const entry = { ...prior, enabled }
    const previousArgs = Array.isArray(prior.args) ? prior.args : []
    const args = argsText === previousArgs.join('\n') ? previousArgs : argsText.split('\n').filter(Boolean)
    const changed = transport === 'stdio'
      ? command.trim() !== prior.command || JSON.stringify(args) !== JSON.stringify(prior.args ?? [])
      : endpoint.trim() !== prior.url
    if (changed || envName.trim()) {
      delete (entry as Spec).discovered_tools
      delete (entry as Spec).provides
      if (editing) entry.enabled = false
    }
    const credentials = credentialRefs(transport === 'stdio' ? prior.env : prior.headers) ?? {}
    if (editing && changed && Object.keys(credentials).length)
      return setError('Change this authenticated connection in host configuration.')
    const refs = envName.trim() ? { ...credentials, [transport === 'stdio' ? envName.trim() : header.trim()]: reference } : credentials
    if (transport === 'stdio') {
      addMutation.mutate({ ...entry, command: command.trim(), args, ...(Object.keys(refs).length ? { env: refs } : {}) })
    } else {
      addMutation.mutate({ ...entry, kind: 'remote', type: transport, url: endpoint.trim(), ...(Object.keys(refs).length ? { headers: refs } : {}) })
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <h4 className="text-lg font-semibold">MCP servers</h4>
        <p className="mt-1 text-sm text-base-content/70">
          Non-secret MCP topology in <code>mcpServers</code>. Auth env values are{' '}
          <code>${'{VAR}'}</code> only — never paste a token.
        </p>
      </div>

      <Button type="button" variant="ghost" size="sm" disabled={query.isFetching}
        onClick={() => void query.refetch()}>Reload saved data</Button>

      {query.isPending ? (
        <p className="text-sm text-base-content/60">Loading MCP servers…</p>
      ) : query.isError ? (
        <Alert type="warning" icon={<AlertCircle className="h-5 w-5" />}>
          <span className="text-sm">Could not load mcpServers from config.</span>
        </Alert>
      ) : names.length === 0 && !adding ? (
        <Alert type="info" icon={<Server className="h-5 w-5" />}>
          <span className="text-sm">No MCP servers in swarm_config yet.</span>
        </Alert>
      ) : (
        <ul className="space-y-2" aria-label="Configured MCP servers">
          {names.map((serverName) => {
            const spec = data[serverName] || {}
            const pool = serverName.toLowerCase() === 'desktop-pool' || spec.preset === 'desktop-pool'
            const transport = transportOf(spec)
            const cached = Array.isArray(spec.discovered_tools)
            const row = serversFromApi({ servers: [{ ...spec, id: serverName }] })[0]
            const tools = [...new Set(cached ? row?.tools.map(tool => tool.name) : row?.provides)]
            const inactive = !mcpEnabled(spec)
            const editable = !pool && transport && canEdit(spec)
            return (
              <li key={serverName} className="space-y-2 rounded-lg border border-base-300 bg-base-200/60 p-3">
                <p className="break-all font-medium">{serverName}</p>
                <p className="text-sm text-base-content/80">
                  {pool ? 'Desktop Pool integration' : transport ? labels[transport] : 'Transport unavailable'}
                  {' · '}{inactive ? 'Disabled' : transport || pool ? 'Configured' : 'Configuration unavailable'}
                </p>
                <p className="text-xs text-base-content/80">
                  {cached ? 'Cached discovery · ' + tools.length + (tools.length === 1 ? ' tool' : ' tools')
                    : tools.length ? 'Declared capabilities · ' + tools.length : 'Tool discovery unavailable'}
                  {' · Live status unknown'}
                </p>
                {tools.length > 0 && <details className="text-sm">
                  <summary className="cursor-pointer">View {cached ? 'cached tools' : 'declared capabilities'}</summary>
                  <ul className="mt-1 space-y-1">{tools.map(tool => <li className="break-all" key={tool}>{tool}</li>)}</ul>
                </details>}
                <div className="flex flex-wrap gap-2">
                  {pool ? <Button type="button" variant="ghost" size="sm"
                    onClick={() => openSettingsSheet({ section: 'desktop-pool' })}>Desktop Pool settings</Button>
                    : editable ? <Button type="button" variant="ghost" size="sm"
                      aria-label={'Edit ' + serverName} disabled={adding} onClick={event => { opener.current = event.currentTarget; edit(serverName, transport) }}>
                      <Pencil size={15} aria-hidden="true" /> Edit
                    </Button> : <span className="self-center text-xs">Managed in host configuration</span>}
                  {editable && <Button type="button" variant="ghost" size="sm"
                    onClick={() => setPendingRemove(serverName)} disabled={removeMutation.isPending || adding}>Remove</Button>}
                </div>
              </li>
            )
          })}
        </ul>
      )}

      {adding ? (
        <form ref={formRef} aria-label={editing ? 'Edit ' + editing : 'Add MCP server'}
          className="space-y-3 rounded-box border border-base-300 p-3" onSubmit={handleAdd}>
          <Input label="Name" name="mcp-name" value={name} onChange={event => setName(event.target.value)}
            readOnly={Boolean(editing)} required autoComplete="off" spellCheck={false} />
          <Select label="Transport" name="mcp-transport" value={transport} disabled={Boolean(editing)}
            onChange={event => setTransport(event.target.value as Transport)}>
            {Object.entries(labels).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
          </Select>
          {transport === 'stdio' ? <>
            <Input label="Command" name="mcp-command" value={command} required
              onChange={event => setCommand(event.target.value)} autoComplete="off" spellCheck={false} />
            <label className="flex flex-col gap-1 text-sm" htmlFor="mcp-args">
              Arguments (one per line)
              <textarea id="mcp-args" className="textarea textarea-bordered w-full"
                value={argsText} onChange={event => setArgsText(event.target.value)} spellCheck={false} />
            </label>
          </> : <>
            <Input label="MCP endpoint URL" name="mcp-endpoint" type="url" value={endpoint} required
              onChange={event => setEndpoint(event.target.value)} autoComplete="off" spellCheck={false} />
            <Input label="Auth header name (optional)" name="mcp-header" value={header}
              onChange={event => setHeader(event.target.value)} autoComplete="off" spellCheck={false} />
          </>}
          <Input label="Secret env name (optional)" name="mcp-env" value={envName}
            onChange={event => setEnvName(event.target.value)} autoComplete="off" spellCheck={false} />
          <p className="text-xs text-base-content/80">Use an environment variable name for credentials.</p>
          {editing && <p className="text-xs text-base-content/80">Changing connection details saves this server disabled.</p>}
          <label className="flex min-h-10 items-center gap-2 text-sm">
            <input type="checkbox" className="checkbox checkbox-sm" checked={enabled}
              onChange={event => setEnabled(event.target.checked)} /> Enable for use
          </label>
          {error && <p role="alert" className="text-sm text-error">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" size="sm" disabled={!query.isSuccess || !name.trim() || addMutation.isPending}>
              Save MCP server
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={closeForm}>Cancel</Button>
          </div>
        </form>
      ) : (
        <Button data-mcp-add type="button" variant="outline" size="sm" onClick={event => { opener.current = event.currentTarget; setAdding(true) }}>
          <Plus className="h-4 w-4" aria-hidden="true" /> Add MCP server
        </Button>
      )}

      {/* #1830 — an MCP server entry is the whole record: its command, its args
          and the tool list every agent saw from it. What survives is the env
          variable name it referenced, which is never the value. */}
      <ConfirmDialog
        isOpen={pendingRemove !== null}
        testId="mcp-remove-confirm"
        title={pendingRemove ? `Remove MCP server "${pendingRemove}"?` : ''}
        confirmLabel="Remove server"
        onCancel={() => setPendingRemove(null)}
        onConfirm={async (): Promise<ConfirmOutcome | void> => {
          if (!pendingRemove) return
          try {
            await removeMutation.mutateAsync(pendingRemove)
            setPendingRemove(null)
          } catch (err) {
            return { error: err instanceof Error ? err.message : 'Request failed.' }
          }
        }}
        consequence={
          pendingRemove ? (
            <>
              <p>
                Deletes the <strong>{pendingRemove}</strong> entry from
                swarm_config.json — its command and arguments with it. Every agent
                loses the tools it contributed, and anything configured to call it
                fails. This cannot be undone from Settings without typing the command
                again.
              </p>
              <p>
                Any auth variable it referenced stays in your environment; only the
                reference is removed.
              </p>
            </>
          ) : null
        }
      />
    </div>
  )
}

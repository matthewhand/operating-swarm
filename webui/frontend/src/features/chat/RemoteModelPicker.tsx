import { useQuery } from '@tanstack/react-query'
import { isOpaqueLabel } from '../../lib/selectedSessionLabel'
import { useState } from 'react'
import { ModelSelect } from './ModelSelect'
import { operateRemote } from '../../lib/api'
import type { RemoteModelSnapshot } from '../../lib/chatQueue'

export function supportsRemoteModels(kind: string) {
  return kind === 'hermes' || kind === 'openwebui'
}

function remembered(key: string) {
  try { return key ? sessionStorage.getItem(key) ?? '' : '' } catch { return '' }
}

/** Never put a model in the session URL. A queue row owns the choice at enqueue time. */
export function useRemoteModel(remote: string, kind: string, session: string) {
  const enabled = Boolean(remote && supportsRemoteModels(kind))
  const query = useQuery({
    queryKey: ['remote-models', remote, kind],
    enabled: enabled && Boolean(session),
    retry: false,
    gcTime: 0,
    queryFn: async () => {
      const result = await operateRemote(remote, { op: 'models' }, { timeoutMs: 15000 })
      const data = result.data as { scope?: string; models?: string[]; required?: boolean } | undefined
      const valid = result.remote === remote && Boolean(data?.scope) && Array.isArray(data?.models) &&
        data.models.every(id => typeof id === 'string' && id.trim() !== '')
      if (!valid || !data || (!result.ok && (data.models!.length || typeof data.required !== 'boolean'))) {
        throw new Error('Cannot load models for this connection.')
      }
      return { scope: data.scope!, models: data.models!, required: data.required === true, ok: result.ok }
    },
  })
  const models = query.data?.models ?? []
  const scope = enabled && session && query.data
    ? JSON.stringify([query.data.scope, remote, kind, session])
    : ''
  const key = scope ? 'swarm:model:' + scope : ''
  const [selection, setSelection] = useState({ key: '', id: '' })
  const id = selection.key === key ? selection.id : remembered(key)
  const stale = Boolean(id && !models.includes(id))
  const available = Boolean(scope && query.data?.ok && !query.isError && !query.isFetching)
  const required = query.data?.required ?? false
  const defaultPermitted = Boolean(scope && query.data?.required === false && !query.isFetching)
  const snapshot = available && !stale && (!required || id) || defaultPermitted && !id
    ? { scope, id } : undefined
  function choose(value: string) {
    if (value ? (!available || !models.includes(value)) : !defaultPermitted) return
    setSelection({ key, id: value })
    try { sessionStorage.setItem(key, value) } catch { /* Keep the current in-memory choice. */ }
  }
  function holds(saved?: RemoteModelSnapshot) {
    if (!saved) return enabled
    if (saved.scope !== scope) return true
    if (!saved.id) return !defaultPermitted
    return !available || !models.includes(saved.id)
  }
  return { enabled, session, models, id, stale, snapshot, holds, choose, available, required, defaultPermitted,
    loading: query.isFetching, refresh: () => void query.refetch() }
}

export function RemoteModelPicker({
  state,
  variant = 'composer',
}: {
  state: ReturnType<typeof useRemoteModel>
  variant?: 'bar' | 'composer'
}) {
  if (!state.enabled) return null
  const isComposer = variant === 'composer'
  // There is no decision to present when an optional native gateway has
  // only its default alias, or has confirmed the catalog unavailable.
  if (!state.id && !state.required && state.defaultPermitted &&
      (!state.available || state.models.length <= 1)) return null
  if (isComposer && (!state.available || !state.id || state.stale || isOpaqueLabel(state.id))) return null
  return (
    <div
      className={
        isComposer
          ? 'inline-flex min-w-0 max-w-full items-center gap-1 text-xs'
          : 'flex shrink-0 items-center gap-2 px-3 py-1 text-xs'
      }
      data-testid={isComposer ? 'remote-model-chip' : 'remote-model-bar'}
    >
      <label className={isComposer ? 'inline-flex min-w-0 items-center gap-1.5' : 'flex min-w-0 flex-1 items-center gap-2'}>
        <span className="shrink-0 opacity-70">{isComposer ? 'Model ·' : 'Model'}</span>
        {isComposer ? <ModelSelect aria-label="Remote model" label={state.id}
          disabled={!state.available} value={state.id} onChange={e => state.choose(e.target.value)}>
          {state.models.filter(id => !isOpaqueLabel(id)).map(id => <option key={id} value={id}>{id}</option>)}
        </ModelSelect> : <select
          aria-label="Remote model"
          title={isComposer ? state.id : "Session-scoped model"}
          className={
            isComposer
              ? 'select select-ghost select-xs min-w-0 max-w-44 rounded bg-transparent px-1 font-medium'
              : 'min-h-9 min-w-0 max-w-full flex-1 rounded border bg-transparent px-2'
          }
          disabled={!state.available}
          value={state.id}
          onChange={(e) => state.choose(e.target.value)}
        >
          {!isComposer && <option value="">{!state.session ? 'Select a session first' : state.available
            ? 'Choose model' : state.loading ? 'Loading models…' : 'Models unavailable'}</option>}
          {state.stale && <option value={state.id} disabled>Unavailable</option>}
          {state.models.filter(id => !isOpaqueLabel(id)).map((id) => <option key={id} value={id}>{id}</option>)}
        </select>}
      </label>
      {state.id && !state.required && (isComposer || state.stale) && <button type="button" aria-label="Clear model override"
        title="Clear model override" className="btn btn-ghost btn-xs" onClick={() => state.choose('')}>×</button>}
      {!isComposer && state.session && (
        <button
          type="button"
          className={isComposer ? 'btn btn-ghost btn-xs px-1.5' : 'min-h-9 px-2'}
          disabled={state.loading}
          onClick={state.refresh}
          aria-label="Refresh remote models"
        >
          Refresh
        </button>
      )}
    </div>
  )
}

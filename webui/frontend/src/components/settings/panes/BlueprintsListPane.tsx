import { useId, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { fetchCustomBlueprints, type Blueprint, type ListResponse } from '../../../lib/api'
import { apiGet } from '../../../lib/api/client'
import { assignableBlueprints, normalizeAgentRole, roleBadgeLabel, roleCssClass } from '../../../lib/agentRoles'
import { catalogLabel } from '../../../lib/supportAgent'
import { BLUEPRINTS_STALE_TIME_MS } from '../../../lib/blueprintsCatalog'
import { customToCatalogBlueprint, EMPTY_BLUEPRINTS } from '../shared'
import { BlueprintEditorPane } from './BlueprintEditorPane'
import { LibraryScopeBar } from '../../LibraryScopeBar'
import type { SettingsSurface } from '../surfaceMode'

const SOURCES: Record<string, string> = {
  bundled: 'Bundled', user: 'Local source', custom: 'Custom', marketplace: 'Marketplace',
}

function workflowText(mode?: string | null) {
  if (mode === 'handoff') return 'The recipe declares handoffs between agents.'
  if (mode === 'as_tool') return 'The recipe declares agents that can be called as tools.'
  return 'Workflow is unavailable for this recipe.'
}

export function BlueprintsListPane({ selectedId, onSelect, surface }: {
  selectedId: string
  onSelect: (id: string) => void
  surface?: SettingsSurface
}) {
  const headingId = useId()
  const detailHeading = useRef<HTMLHeadingElement>(null)
  const [search, setSearch] = useState('')
  const [openedSource, setOpenedSource] = useState(false)
  const blueprintsQuery = useQuery({
    queryKey: ['blueprints', 'recipe-identity'],
    queryFn: () => apiGet<ListResponse<Blueprint>>('/v1/blueprints/?recipe_identity=1'),
    staleTime: BLUEPRINTS_STALE_TIME_MS,
    retry: 1,
  })
  const customQuery = useQuery({
    queryKey: ['blueprints-custom'],
    queryFn: fetchCustomBlueprints,
    retry: 1,
  })
  const byId = new Map(assignableBlueprints(blueprintsQuery.data?.data ?? EMPTY_BLUEPRINTS)
    .map(item => [item.id, item]))
  for (const raw of customQuery.data?.data ?? []) {
    const row = customToCatalogBlueprint(raw)
    if (assignableBlueprints([row]).length && !byId.has(row.id)) {
      byId.set(row.id, { ...row, recipe_origin: raw.code?.trim() ? 'custom' : null })
    }
  }
  const groups = new Map<string, { item: Blueprint; aliases: Blueprint[] }>()
  for (const item of byId.values()) {
    const canonical = item.recipe_origin === 'bundled' && item.recipe_id
    const key = canonical ? `bundled:${canonical}` : `seat:${item.id}`
    const group = groups.get(key)
    if (!group) groups.set(key, { item, aliases: [item] })
    else {
      group.aliases.push(item)
      if (item.id === canonical) group.item = item
    }
  }
  const selected = byId.get(selectedId)
  const needle = search.trim().toLocaleLowerCase()
  const results = [...groups.values()].filter(({ aliases }) => aliases.some(item => [
    item.id, item.name, item.description, SOURCES[item.recipe_origin || ''],
  ].some(value => value?.toLocaleLowerCase().includes(needle))))
    .sort((a, b) => catalogLabel(a.item).localeCompare(catalogLabel(b.item)))
  function select(id: string) {
    onSelect(id)
    requestAnimationFrame(() => detailHeading.current?.focus())
  }

  return (
    <section aria-labelledby={headingId} className="min-w-0 space-y-3">
      <h4 id={headingId} className="text-lg font-semibold">Blueprints</h4>
      <LibraryScopeBar surface="library" itemKey={selected?.id} itemTitle={selected && catalogLabel(selected)} />
      {selectedId && (
        <section aria-label="Blueprint details" className="min-w-0 space-y-2 rounded-box border border-base-300 p-3">
          <h5 ref={detailHeading} tabIndex={-1} className="break-words font-semibold">
            {selected ? catalogLabel(selected) : selectedId}
          </h5>
          {selected?.description && <p className="break-words text-sm">{selected.description}</p>}
          <p className="text-sm">{workflowText(selected?.workflow)}</p>
          {selected?.agents?.length ? (
            <ul aria-label="Declared participants" className="flex flex-wrap gap-2 text-sm">
              {selected.agents.map((agent, index) => (
                <li key={JSON.stringify([agent.name, index])} className="max-w-full break-words rounded bg-base-200 px-2 py-1">
                  {agent.name}{roleBadgeLabel(agent.role) && ` · ${roleBadgeLabel(agent.role)}`}
                </li>
              ))}
            </ul>
          ) : null}
          {selected?.recipe_origin === null ? (
            <p className="text-sm">Python source is unavailable for this entry.</p>
          ) : (
            <details className="min-w-0">
              <summary className="min-h-11 cursor-pointer py-3 font-medium" onClick={() => setOpenedSource(true)}>
                Advanced · Python source
              </summary>
              {openedSource && <BlueprintEditorPane blueprintId={selectedId} surface={surface} />}
            </details>
          )}
        </section>
      )}
      <label className="block min-w-0 text-sm">
        Search blueprints
        <input type="search" className="input input-bordered mt-1 w-full" value={search}
          onChange={event => setSearch(event.target.value)} />
      </label>
      {(blueprintsQuery.isError || customQuery.isError) && (
        <p role="status" className="text-sm">Some blueprint sources could not be loaded.</p>
      )}
      {blueprintsQuery.isPending && results.length === 0 ? (
        <p role="status" className="text-sm">Loading blueprints…</p>
      ) : results.length === 0 ? (
        <p className="text-sm">{needle ? 'No blueprints match this search.' : 'No blueprints in the catalog.'}</p>
      ) : (
        <ul aria-label="Blueprint catalog" className="max-h-72 min-w-0 divide-y divide-base-300 overflow-y-auto rounded-box border border-base-300">
          {results.map(({ item, aliases }) => {
            const role = normalizeAgentRole(item.role)
            const badge = roleBadgeLabel(role)
            return (
              <li key={item.id} className="min-w-0">
                <button type="button" data-role={badge ? role : undefined} aria-pressed={aliases.some(alias => alias.id === selectedId)}
                  className="grid min-h-11 w-full min-w-0 gap-0.5 px-3 py-2 text-start hover:bg-base-200 aria-pressed:bg-base-200"
                  onClick={() => select(item.id)}>
                  <span className="flex min-w-0 flex-wrap items-baseline gap-2">
                    <strong className="break-words text-sm">{catalogLabel(item)}</strong>
                    {badge && <span className={`os-agent-role-badge ${roleCssClass(role)}`} aria-hidden="true">{badge}</span>}
                  </span>
                  <span className="break-words text-xs text-base-content/70">
                    {SOURCES[item.recipe_origin || ''] || 'Source unavailable'} · {item.id}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

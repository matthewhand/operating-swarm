import { useCallback, useMemo, useState, type DragEvent as ReactDragEvent } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { fetchBlueprints } from '../lib/api'
import { BLUEPRINTS_STALE_TIME_MS } from '../lib/blueprintsCatalog'
import type { Blueprint } from '../lib/api/types'
import { emptyArray } from '../lib/stableEmpty'
import { agentMarkIndex } from '../lib/hiddenAgents'
import {
  endAgentDrag,
  loadPinnedAgents,
  parseAgentDragPayload,
  peekAgentDrag,
  pinAgent,
  unpinAgent,
  type PinnedAgent,
} from '../lib/pinnedAgents'
import { chatHrefForRowId } from '../lib/agentNotifications'
import { isHerdrAgent, herdrChatHref } from '../lib/railHotkeys'

function pinHref(id: string): string {
  // #543: a herdr pin opens that agent's chat, like every other kind.
  if (isHerdrAgent({ id })) return herdrChatHref(id)
  return chatHrefForRowId(id)
}

export default function AgentPinGrid() {
  const { pathname } = useLocation()
  const [searchParams] = useSearchParams()
  const selectedId = pathname.startsWith('/chat') ? (searchParams.get('blueprint') ?? '') : ''

  const [pins, setPins] = useState<PinnedAgent[]>(() => loadPinnedAgents())
  const [over, setOver] = useState(false)

  const blueprintsQuery = useQuery({
    queryKey: ['blueprints'],
    queryFn: fetchBlueprints,
    staleTime: BLUEPRINTS_STALE_TIME_MS,
    retry: 1,
  })
  // `?? []` would allocate a fresh array every render while the query is empty,
  // and `labelFor` below lists it in its dep list — so the callback would be
  // rebuilt on every render and every memoized consumer of it with it.
  const agents = useMemo(
    () => blueprintsQuery.data?.data ?? emptyArray<Blueprint>(),
    [blueprintsQuery.data],
  )

  const labelFor = useCallback(
    (pin: PinnedAgent) => {
      const live = agents.find((agent) => agent.id === pin.id)
      return live?.name || pin.name || pin.id
    },
    [agents],
  )

  const acceptDrag = (event: ReactDragEvent) => {
    const types = event.dataTransfer?.types
    if (!peekAgentDrag() && !(types && types.length)) return false
    event.preventDefault()
    try {
      event.dataTransfer.dropEffect = 'copy'
    } catch {
      /* jsdom DataTransfer may be incomplete */
    }
    return true
  }

  const onDragOver = (event: ReactDragEvent) => {
    if (acceptDrag(event)) setOver(true)
  }

  const onDragLeave = (event: ReactDragEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node)) {
      setOver(false)
    }
  }

  const onDrop = (event: ReactDragEvent) => {
    event.preventDefault()
    setOver(false)
    const agent = parseAgentDragPayload(event.dataTransfer)
    endAgentDrag()
    if (!agent) return
    setPins((current) => pinAgent(agent, current))
  }

  const removePin = (id: string) => {
    setPins((current) => unpinAgent(id, current))
  }

  return (
    <section
      className={`os-agent-pin-grid grid grid-cols-[repeat(auto-fill,5.25rem)] justify-center gap-2 ${over ? 'is-over' : ''} ${pins.length === 0 ? 'is-empty' : ''}`}
      aria-label="Pinned agents"
      data-testid="agent-pin-grid"
      onDragEnter={onDragOver}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {pins.map((pin) => {
        const name = labelFor(pin)
        const active = selectedId === pin.id
        return (
          <div key={pin.id} className={`os-agent-tile ${active ? 'is-active' : ''}`}>
            <Link
              to={pinHref(pin.id)}
              className="os-agent-tile__link"
              aria-current={active ? 'page' : undefined}
            >
              <span
                className="os-agent-dot"
                data-mark={String(agentMarkIndex(pin.id))}
                aria-hidden="true"
              />
              <span className="os-agent-tile__name">{name}</span>
            </Link>
            <button
              type="button"
              className="os-agent-tile__remove"
              aria-label={`Remove ${name}`}
              onClick={() => removePin(pin.id)}
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>
        )
      })}
    </section>
  )
}

import type { GroupingRoster } from '../../../lib/groupingTaxonomy'

export function GroupingWiring({ roster }: { roster: GroupingRoster }) {
  if (!roster.edges.length) return null
  const names = new Map(roster.members.map(member => [member.id, member.name]))
  const links = new Map<string, { from: string; to: string; channels: string[] }>()
  for (const edge of roster.edges) {
    const key = JSON.stringify([edge.from, edge.to])
    const label = edge.channel === 'handoff' ? 'Handoff' : 'As tool'
    const prior = links.get(key)
    if (prior) prior.channels.push(label)
    else links.set(key, { from: edge.from, to: edge.to, channels: [label] })
  }
  return (
    <section aria-label="Configured wiring" className="os-grouping-wiring">
      <h5>Configured wiring</h5>
      <ul>
        {[...links].map(([key, link]) => (
          <li key={key}>
            <span>{names.get(link.from) || link.from} → {names.get(link.to) || link.to}</span>
            <small>{link.channels.join(' · ')}</small>
          </li>
        ))}
      </ul>
    </section>
  )
}

import { roleBadgeLabel } from '../../../lib/agentRoles'
import { RELATION_DISPLAY, sequentialOrder, type GroupingRoster } from '../../../lib/groupingTaxonomy'
import { GroupingWiring } from './GroupingWiring'

export function SequentialGroupingView({ roster }: { roster: GroupingRoster }) {
  const relation = RELATION_DISPLAY.sequential
  const steps = sequentialOrder(roster)
  const unavailable = roster.members.filter(member => member.runnable === false)
  return (
    <section
      className="os-grouping-entry"
      data-relation="sequential"
      data-testid={`grouping-roster-${roster.id}`}
      aria-labelledby={`grouping-heading-roster-${roster.id}`}
    >
      <header className="os-grouping-entry__head">
        <h4 id={`grouping-heading-roster-${roster.id}`} className="os-grouping-entry__title">
          {roster.name || roster.id || 'Untitled group'}
        </h4>
        <p className="os-grouping-entry__relation" data-testid="grouping-relation">
          {relation.name} · {relation.short}
        </p>
      </header>
      <p className="os-grouping-entry__summary">Each available member receives the earlier replies in roster order.</p>
      {roster.decision && <p className="os-grouping-entry__summary">{roster.decision}</p>}
      {roster.unconfigured && (
        <p className="os-grouping-entry__unconfigured" role="status" data-testid="grouping-unconfigured">
          No runnable members.
        </p>
      )}
      {roster.problems.length > 0 && (
        <p className="os-grouping-entry__problems" role="status" data-testid="grouping-problems">
          Unrecognized roster data: {roster.problems.join('; ')}
        </p>
      )}
      <ol className="os-grouping-chain" aria-label={`Relay order for ${roster.name || 'this group'}`}>
        {steps.map((member, index) => (
          <li key={member.id} className="os-grouping-chain__step" data-member-id={member.id} data-step={index + 1}>
            <span className="os-grouping-chain__ordinal" aria-hidden="true">{index + 1}</span>
            <span className="os-grouping-member__name">{member.name}</span>
            <span className="os-grouping-member__kind">
              {member.kind}{member.role !== 'default' && ` · ${roleBadgeLabel(member.role) || member.role.replaceAll('_', ' ')}`}
            </span>
          </li>
        ))}
      </ol>
      {unavailable.length > 0 && (
        <p className="os-grouping-entry__summary">
          No relay route for {unavailable.map(member => member.name).join(', ')}.
        </p>
      )}
      <GroupingWiring roster={roster} />
    </section>
  )
}

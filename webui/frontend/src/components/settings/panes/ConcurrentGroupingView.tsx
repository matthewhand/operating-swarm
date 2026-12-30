/**
 * Concurrent group view — the simultaneity relation.
 *
 * A concurrent group fans its members out at once (`asyncio.gather` of one
 * task per member) and records the combined result as a single assistant turn,
 * so every member's answer lands in **one transcript, at the same time**. That
 * is the thing to draw, and it is genuinely different from both siblings here:
 *
 * * no arrows — simultaneity is not a relation *between* members;
 * * no order control — nothing reads the order, so offering one would promise a
 *   scheduling change the backend does not make;
 * * one transcript, stated in words, because "all at once" is the whole
 *   distinguishing property and a grid of avatars does not say it.
 */
import type { GroupingRoster } from '../../../lib/groupingTaxonomy'
import { RELATION_DISPLAY } from '../../../lib/groupingTaxonomy'
import { GroupingWiring } from './GroupingWiring'

export function ConcurrentGroupingView({ roster }: { roster: GroupingRoster }) {
  const relation = RELATION_DISPLAY.concurrent
  return (
    <section
      className="os-grouping-entry"
      data-relation="concurrent"
      data-testid={`grouping-roster-${roster.id}`}
      aria-labelledby={`grouping-heading-roster-${roster.id}`}
    >
      <header className="os-grouping-entry__head">
        <h4 id={`grouping-heading-roster-${roster.id}`} className="os-grouping-entry__title">
          {roster.name || roster.id || 'Untitled group'}
        </h4>
        <p className="os-grouping-entry__relation" data-testid="grouping-relation">
          {relation.name} — {relation.short}
        </p>
      </header>

      {roster.decision && <p className="os-grouping-entry__summary">{roster.decision}</p>}
      {(!roster.decision || roster.decision === 'Decision routing off.') && <p className="os-grouping-entry__transcript" data-testid="grouping-transcript">
        One transcript. Available members can answer at the same time.
      </p>}
      {roster.unconfigured ? (
        <p className="os-grouping-entry__unconfigured" role="status" data-testid="grouping-unconfigured">
          Not configured yet{roster.unconfiguredReason ? ` — ${roster.unconfiguredReason}` : ''}
        </p>
      ) : null}
      {roster.problems.length > 0 ? (
        <p className="os-grouping-entry__problems" role="status" data-testid="grouping-problems">
          Unrecognized roster data: {roster.problems.join('; ')}
        </p>
      ) : null}
      <ul
        className="os-grouping-members os-grouping-members--simultaneous"
        aria-label={`Members of ${roster.name || 'this group'}`}
      >
        {roster.members.map((member) => (
          <li key={member.id} className="os-grouping-member" data-member-id={member.id}>
            <span className="os-grouping-member__name">{member.name}</span>
            <span className="os-grouping-member__kind">{member.kind}{member.runnable === false && ' · No dispatch route'}</span>
          </li>
        ))}
      </ul>
      <GroupingWiring roster={roster} />
    </section>
  )
}

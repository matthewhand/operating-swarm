/**
 * Section view — the `none` relation, drawn as grouping.
 *
 * No arrows and no order, and that absence is the point: a Section is a
 * container of siblings with nothing between them, so drawing a direction or a
 * number here would invent a relationship the store does not have. This
 * component therefore offers no reorder control at all — see
 * `relationHasOrder`, which is the single place that decision is written down.
 */
import type { GroupingSection } from '../../../lib/groupingTaxonomy'
import { RELATION_DISPLAY } from '../../../lib/groupingTaxonomy'

export function SectionGroupingView({ section }: { section: GroupingSection }) {
  const relation = RELATION_DISPLAY.none
  return (
    <section
      className="os-grouping-entry"
      data-relation="none"
      data-testid={`grouping-section-${section.id}`}
      aria-labelledby={`grouping-heading-section-${section.id}`}
    >
      <header className="os-grouping-entry__head">
        <h4 id={`grouping-heading-section-${section.id}`} className="os-grouping-entry__title">
          {section.name || 'Untitled section'}
        </h4>
        {/* The relation is named in text, so it survives with no colour, no
            icon, and a screen reader. */}
        <p className="os-grouping-entry__relation" data-testid="grouping-relation">
          {relation.name} — {relation.short}
        </p>
      </header>
      <p className="os-grouping-entry__summary">{relation.summary}</p>
      {section.problems.length > 0 ? (
        <p className="os-grouping-entry__problems" role="status" data-testid="grouping-problems">
          This section has fields this view does not understand: {section.problems.join('; ')}
        </p>
      ) : null}
      {section.members.length === 0 ? (
        <p className="os-grouping-entry__empty">No seats in this section yet.</p>
      ) : (
        <ul className="os-grouping-members" aria-label={`Seats in ${section.name || 'this section'}`}>
          {section.members.map((member) => (
            <li key={member.id} className="os-grouping-member" data-member-id={member.id}>
              <span className="os-grouping-member__name">{member.name}</span>
              <span className="os-grouping-member__kind">{member.kind}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

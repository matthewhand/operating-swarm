/**
 * Grouping taxonomy pane — the settings entry that shows what a group *is*.
 *
 * **One pane, three regions, no type switch.** The obvious alternative is three
 * settings panes, one per grouping, which is honest about the count but hides
 * the only thing worth seeing: the three differ by the relation between
 * members, and the way to show a difference is to put the things side by side.
 * A type switch is worse — it says the three are variations of one thing you
 * can flip between, which is precisely the confusion this pane removes, and it
 * would be a lie about the data, because the relation comes from the stored
 * `sequential` flag rather than from a choice the operator makes here.
 *
 * So the pane is one list of the operator's real groups, each rendered by the
 * view for the relation it actually has:
 *
 * * a **Section** — grouping, no arrows, no order, nothing to configure beyond
 *   membership (which the rail already owns, so this pane only shows it);
 * * a **concurrent group** — simultaneity, one transcript, no order control;
 * * a **sequential group** — a chain, direction and order.
 *
 * Nothing is renamed and nothing is migrated. Sections and rosters already exist
 * under today's names and keep them: a roster with no `sequential` flag is
 * reported as concurrent because that is genuinely what it does — `execute_roster`
 * gathers its members — so an existing group is described accurately rather than
 * reclassified.
 */
import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { fetchBlueprints, fetchCliAgents, fetchRemotes, fetchTeamRosters, type TeamRosterRecord } from '../../../lib/api'
import {
  isUnassignedSection,
  loadRailSections,
  sectionMemberIds,
  type RailSectionsState,
} from '../../../lib/railSections'
import { remoteDisplayName, remoteHideId } from '../../../lib/remotesCatalog'
import { teamHideId } from '../../../lib/teamRosters'
import { configuredRemotes } from '../../../lib/remotes'
import { editedAgentLabel } from '../../../lib/agentEdits'
import { BLUEPRINTS_STALE_TIME_MS } from '../../../lib/blueprintsCatalog'
import './groupingTaxonomy.css'
import {
  type GroupingEntry,
  type GroupingRoster,
  parseRosterForGrouping,
  parseSectionForGrouping,
} from '../../../lib/groupingTaxonomy'
import { ConcurrentGroupingView } from './ConcurrentGroupingView'
import { SectionGroupingView } from './SectionGroupingView'
import { SequentialGroupingView } from './SequentialGroupingView'

export interface GroupingTaxonomyPaneProps {
  /**
   * The Section store, read from `railSections` when not supplied. The rail owns
   * Section membership and writes it there, so this pane reads that one store
   * rather than keeping a second copy that could drift — the Sections shown here
   * are the Sections the operator already has, under their existing names.
   */
  railSections?: RailSectionsState
}

/** Pick the view for a group from the relation its data declares. */
function GroupingEntryView({ entry }: { entry: GroupingEntry }) {
  if (entry.kind === 'section') return <SectionGroupingView section={entry} />
  if (entry.relation === 'sequential') return <SequentialGroupingView roster={entry} />
  return <ConcurrentGroupingView roster={entry} />
}

export function GroupingTaxonomyPane({ railSections }: GroupingTaxonomyPaneProps) {
  const rostersQuery = useQuery({ queryKey: ['team-rosters', 'grouping-raw'], queryFn: fetchTeamRosters, retry: 1 })

  const blueprints = useQuery({ queryKey: ['blueprints'], queryFn: fetchBlueprints, staleTime: BLUEPRINTS_STALE_TIME_MS })
  const clis = useQuery({ queryKey: ['cli-agents'], queryFn: fetchCliAgents, staleTime: 60_000 })
  const remotes = useQuery({ queryKey: ['remotes-list'], queryFn: fetchRemotes, staleTime: 60_000 })

  // Re-read on mount and whenever the pane is re-entered: `railSections` is a
  // localStorage-backed snapshot, so a value captured once would go stale behind
  // a rail the operator has since edited.
  const [sectionState, setSectionState] = useState<RailSectionsState>(() =>
    railSections ?? loadRailSections(),
  )
  useEffect(() => {
    if (railSections) {
      setSectionState(railSections)
      return
    }
    setSectionState(loadRailSections())
  }, [railSections])

  const rosterRows: TeamRosterRecord[] = useMemo(
    () => (Array.isArray(rostersQuery.data?.data) ? (rostersQuery.data?.data as TeamRosterRecord[]) : []),
    [rostersQuery.data],
  )

  const sectionSeats = useMemo(() => {
    const byId: Record<string, { name: string; kind?: string }> = Object.create(null)
    for (const seat of blueprints.data?.data ?? []) {
      if (!seat.rail && !seat.kind) continue
      byId[seat.id] = { name: editedAgentLabel(seat), kind: seat.kind || (seat.rail ? 'api' : undefined) }
    }
    for (const seat of clis.data?.rail ?? []) {
      byId[seat.id] = { name: editedAgentLabel(seat), kind: seat.kind }
    }
    for (const id of clis.data?.configured ?? []) {
      if (!byId[id]) byId[id] = { name: id, kind: 'cli' }
    }
    for (const seat of configuredRemotes(remotes.data)) {
      byId[remoteHideId(seat.id)] = { name: remoteDisplayName(seat), kind: 'remote' }
    }
    for (const row of rosterRows) {
      byId[teamHideId(row.id)] = { name: row.name, kind: 'team' }
    }
    return byId
  }, [blueprints.data, clis.data, remotes.data, rosterRows])

  const sectionEntries = useMemo(
    () =>
      sectionState.sections
        // The implicit Unassigned bucket is where seats with no Section live, not
        // a Section an operator created, so it is not one of the three groupings.
        .filter((section) => !isUnassignedSection(section.id))
        .map((section) =>
          parseSectionForGrouping({
            id: section.id,
            name: section.name,
            members: sectionMemberIds(sectionState, section.id),
          }, sectionSeats),
        ),
    [sectionSeats, sectionState],
  )

  const rosterEntries = useMemo(
    () => rosterRows.map((row) => parseRosterForGrouping(row) as GroupingRoster),
    [rosterRows],
  )

  const unconfiguredCount = rosterEntries.filter((row) => row.unconfigured).length

  return (
    <div className="space-y-4" data-testid="grouping-taxonomy-pane">
      <div>
        <h4 className="text-lg font-semibold">Grouping</h4>
        <p className="mt-1 text-sm text-base-content/70">
          Groups differ by how their members relate, not by how they look. A{' '}
          <strong>Section</strong> only groups seats. A <strong>concurrent group</strong> has
          everyone answer at once into one transcript. A <strong>sequential group</strong> is a
          chain: one member hands off to the next, in order.
        </p>
      </div>

      <section aria-labelledby="grouping-sections-heading" className="space-y-2">
        <h5 id="grouping-sections-heading" className="text-base font-semibold">
          Sections
        </h5>
        <p className="text-sm text-base-content/70">
          Where a seat sits. Sections hold no edges, so they have no order — add and remove
          members from the agent rail.
        </p>
        {sectionEntries.length === 0 ? (
          <p className="text-sm text-base-content/60">No sections yet.</p>
        ) : (
          sectionEntries.map((entry) => <GroupingEntryView key={`section-${entry.id}`} entry={entry} />)
        )}
      </section>

      <section aria-labelledby="grouping-rosters-heading" className="space-y-2">
        <h5 id="grouping-rosters-heading" className="text-base font-semibold">
          Groups
        </h5>
        <p className="text-sm text-base-content/70">
          Groups with members. Each one is drawn for the relation it actually has — the
          difference between answering together and handing off is the difference between a
          single transcript and a chain.
        </p>
        {rostersQuery.isError ? (
          <p className="text-sm text-error" role="status">
            Groups could not be loaded.
          </p>
        ) : null}
        {rostersQuery.isLoading ? (
          <p className="text-sm text-base-content/60">Loading groups…</p>
        ) : null}
        {!rostersQuery.isLoading && rosterEntries.length === 0 ? (
          <p className="text-sm text-base-content/60">No groups registered yet.</p>
        ) : null}
        {rosterEntries.map((entry) => (
          <GroupingEntryView key={`roster-${entry.id}`} entry={entry} />
        ))}
      </section>

      {unconfiguredCount > 0 ? (
        <p className="text-sm text-base-content/70" role="status" data-testid="grouping-unconfigured-count">
          {unconfiguredCount} {unconfiguredCount === 1 ? 'group is' : 'groups are'} not configured
          yet. Check which members have a dispatch route.
        </p>
      ) : null}
    </div>
  )
}

export default GroupingTaxonomyPane

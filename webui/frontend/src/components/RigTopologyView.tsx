/**
 * #1222 — read view of a rig's topology: members (with role) as nodes and the
 * workflow wires the roster already declares as edges.
 *
 * Truthful by construction: it renders a `RigTopology` produced by
 * `buildRigTopology(roster)` from the same members/tools the composer edits —
 * never a hand-maintained diagram. OpenRig edge names map 1:1
 * (handoff → delegates_to, as_tool → collaborates_with).
 *
 * **The drawing is chosen by the relation, not by what looks tidy.**
 * `buildRigTopology` derives the relation from the stored `sequential` flag —
 * the same flag `execute_roster` reads — and this view has two shapes:
 *
 * * **`sequential` is a chain.** The declared edges are the relay, so they are
 *   drawn as arrows, each node carries its run position, and the order is
 *   called out as load-bearing. `relation_has_edges` in
 *   `src/swarm/core/grouping.py` is `True` for this relation and only this one.
 * * **`concurrent` has no arrows.** `execute_roster` gathers one task per
 *   member and records the combined result as a single assistant turn; nothing
 *   reads a direction between them, so an arrow here would assert a relay that
 *   never happens. Members sit side by side in one simultaneous row.
 *
 * The `handoff` / `as_tool` slots are still real on a concurrent roster — they
 * are what the lead is *granted* — so they are not thrown away. They are drawn
 * as grants on the lead and labelled as such, which is what they are. What is
 * dropped is the claim that they order the run.
 */

import { RIG_EDGE_LABEL, type RigEdgeKind } from '../lib/rigLabels'
import { RELATION_DISPLAY, relationHasEdges } from '../lib/groupingTaxonomy'
import type { RigEdge, RigNode, RigTopology } from '../lib/rigTopology'
import './groupingRelationSurfaces.css'

export interface RigTopologyViewProps {
  topology: RigTopology
  className?: string
}

const NODE_W = 176
const NODE_H = 48
const COL_GAP = 104
const ROW = 66
const PAD = 20
/**
 * How many member boxes sit side by side before the row wraps. A concurrent
 * group is drawn as one simultaneous row, and a row wide enough to run off the
 * pane would make "all at once" something the operator has to scroll to verify.
 */
const SIMULTANEOUS_PER_ROW = 3
const SIMULTANEOUS_GAP = 24

const EDGE_STYLE: Record<RigEdgeKind, { stroke: string; dash?: string; marker: string }> = {
  delegates_to: { stroke: 'var(--color-primary, #6366f1)', marker: 'rig-arrow-delegates' },
  collaborates_with: {
    stroke: 'var(--color-secondary, #14b8a6)',
    dash: '6 4',
    marker: 'rig-arrow-collaborates',
  },
  can_observe: { stroke: 'var(--color-base-content, #888)', dash: '2 4', marker: 'rig-arrow-observe' },
}

interface Positioned extends RigNode {
  x: number
  y: number
}

/** The relay layout: the lead at the left, every other member in a column. */
function chainLayout(topology: RigTopology): {
  width: number
  height: number
  nodes: Positioned[]
} {
  const lead = topology.nodes.find((node) => node.id === topology.leadId) ?? null
  const others = topology.nodes.filter((node) => node.id !== topology.leadId)
  const col0 = PAD
  const col1 = PAD + NODE_W + COL_GAP
  const rows = Math.max(others.length, 1)
  const height = PAD * 2 + rows * ROW
  const width = col1 + NODE_W + PAD
  const leadY = PAD + ((others.length - 1) / 2) * ROW
  const nodes: Positioned[] = topology.nodes.map((node) => {
    if (lead && node.id === lead.id) return { ...node, x: col0, y: Math.max(leadY, PAD) }
    const index = others.findIndex((row) => row.id === node.id)
    return { ...node, x: col1, y: PAD + Math.max(index, 0) * ROW }
  })
  return { width, height, nodes }
}

/**
 * The simultaneity layout: every member on the same rank, wrapping left to
 * right. Nothing is placed "after" anything, which is the whole claim — the
 * absence of an offset between two boxes is what says they answer together.
 */
function simultaneousLayout(topology: RigTopology): {
  width: number
  height: number
  nodes: Positioned[]
} {
  const perRow = Math.max(1, Math.min(SIMULTANEOUS_PER_ROW, topology.nodes.length))
  const rows = Math.ceil(topology.nodes.length / perRow)
  const width = PAD * 2 + perRow * NODE_W + (perRow - 1) * SIMULTANEOUS_GAP
  const height = PAD * 2 + rows * ROW
  const nodes: Positioned[] = topology.nodes.map((node, index) => ({
    ...node,
    x: PAD + (index % perRow) * (NODE_W + SIMULTANEOUS_GAP),
    y: PAD + Math.floor(index / perRow) * ROW,
  }))
  return { width, height, nodes }
}

function edgePath(source: Positioned, target: Positioned): string {
  const startX = source.x + NODE_W
  const startY = source.y + NODE_H / 2
  const endX = target.x
  const endY = target.y + NODE_H / 2
  const span = Math.abs(endX - startX)
  const bow = Math.max(40, span / 2)
  return `M ${startX} ${startY} C ${startX + bow} ${startY}, ${endX - bow} ${endY}, ${endX} ${endY}`
}

function nodeTone(node: RigNode): string {
  if (node.lead) return 'fill-amber-100/70 stroke-amber-400/70 dark:fill-amber-500/15'
  if (node.pod) return 'fill-sky-100/70 stroke-sky-400/70 dark:fill-sky-500/15'
  return 'fill-base-100 stroke-base-300'
}

/**
 * The run position a sequential node holds, or `''` for a relation with no
 * order. The number is load-bearing only where `execute_roster` reads member
 * order, so a concurrent roster must not be numbered: a numeral next to a
 * member is a claim that the member runs at that point.
 */
function runPosition(topology: RigTopology, node: RigNode): string {
  if (!relationHasEdges(topology.relation)) return ''
  const step = topology.order.get(node.id)
  return step === undefined ? '' : String(step)
}

export default function RigTopologyView({ topology, className }: RigTopologyViewProps) {
  if (topology.nodes.length === 0) {
    return (
      <div
        className={`rounded-xl border border-dashed border-base-content/25 bg-base-200/50 px-4 py-10 text-center text-sm text-base-content/50 ${className ?? ''}`}
        data-testid="rig-topology-empty"
      >
        Add agents to the rig to see its topology.
      </div>
    )
  }

  const relation = RELATION_DISPLAY[topology.relation]
  const drawsEdges = relationHasEdges(topology.relation)
  const { width, height, nodes } = drawsEdges
    ? chainLayout(topology)
    : simultaneousLayout(topology)
  const positioned = new Map(nodes.map((node) => [node.id, node]))
  const usedKinds = Array.from(new Set(topology.edges.map((edge) => edge.kind)))
  // The legend reports every declared wire whatever the relation; the `<defs>`
  // only carry the arrowheads this drawing draws.
  const drawnKinds = drawsEdges ? usedKinds : []

  return (
    <div
      className={className}
      data-testid="rig-topology"
      data-relation={topology.relation}
      data-relation-has-edges={drawsEdges ? 'true' : 'false'}
    >
      {/* The relation is named in text on the diagram itself, so a screenshot
          of this pane cannot be mistaken for a box of members. */}
      <p className="os-rig-relation" data-testid="rig-relation">
        <span className="os-rig-relation__name">{relation.name}</span>
        <span className="os-rig-relation__short">{relation.short}</span>
      </p>
      {topology.unconfiguredReason ? (
        <p
          className="os-rig-unconfigured"
          role="status"
          data-testid="rig-topology-unconfigured"
        >
          Not configured yet — {topology.unconfiguredReason}
        </p>
      ) : null}

      {/* Narrow viewports scroll the diagram instead of shrinking it: the SVG
          text scales with the viewBox, so a squeezed `w-full` dropped labels
          below readable size. `minWidth` pins the natural geometry and the
          wrapper picks up the overflow. */}
      <div className="overflow-x-auto" data-testid="rig-topology-scroll">
        <svg
          role="img"
          aria-label={`${topology.name || topology.id} — ${relation.name}: ${relation.summary}`}
          viewBox={`0 0 ${width} ${height}`}
          className="w-full"
          style={{ minWidth: width }}
          data-testid="rig-topology-svg"
        >
        {/* Only the arrowheads this drawing actually uses. Rendering the whole
            `EDGE_STYLE` table put three arrowhead markers in a concurrent
            diagram that draws no arrow at all — invisible, but dead markup that
            tells anything inspecting the SVG that this view has arrows in it.
            The measured gate caught it (`markerCount`); this is the fix. */}
        {drawnKinds.length > 0 ? (
          <defs>
            {drawnKinds.map((kind) => (
              <marker
                key={kind}
                id={EDGE_STYLE[kind].marker}
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 0 L 10 5 L 0 10 z" fill={EDGE_STYLE[kind].stroke} />
              </marker>
            ))}
          </defs>
        ) : null}

        {/* Edges are drawn only where the relation has them. A concurrent group
            has no direction between members, so this list is empty by
            construction rather than by a filter over a shared list. */}
        {(drawsEdges ? topology.edges : []).map((edge: RigEdge) => {
          const source = positioned.get(edge.from)
          const target = positioned.get(edge.to)
          if (!source || !target) return null
          const style = EDGE_STYLE[edge.kind]
          return (
            <path
              key={`${edge.from}-${edge.to}-${edge.kind}`}
              d={edgePath(source, target)}
              fill="none"
              stroke={style.stroke}
              strokeWidth={1.75}
              strokeDasharray={style.dash}
              markerEnd={`url(#${style.marker})`}
              data-testid="rig-edge"
              data-edge-kind={edge.kind}
              data-edge-channel={edge.channel}
              data-from={edge.from}
              data-to={edge.to}
            />
          )
        })}

        {nodes.map((node) => {
          const step = runPosition(topology, node)
          return (
          <g
            key={node.id}
            data-testid="rig-node"
            data-node-id={node.id}
            data-node-kind={node.kind}
            data-node-role={node.role}
            data-lead={node.lead ? 'true' : 'false'}
            data-pod={node.pod ? 'true' : 'false'}
            data-run-step={step}
          >
            <rect
              x={node.x}
              y={node.y}
              width={NODE_W}
              height={NODE_H}
              rx={10}
              className={nodeTone(node)}
              strokeWidth={1.5}
            />
            <text
              x={node.x + 12}
              y={node.y + 20}
              className="fill-base-content text-[12px] font-semibold"
            >
              {node.lead ? `👑 ${node.name}` : node.name}
            </text>
            <text
              x={node.x + 12}
              y={node.y + 36}
              className="fill-base-content/60 text-[10px]"
            >
              {step ? `step ${step} · ` : ''}
              {`${node.kind} · ${node.role}${node.pod ? ' · pod' : ''}`}
            </text>
          </g>
          )
        })}
        </svg>
      </div>

      {/* What the arrows mean differs by relation, so the legend says which. */}
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-base-content/60">
        <span data-testid="rig-topology-relation-summary">{relation.summary}</span>
        {usedKinds.length === 0 ? (
          <span data-testid="rig-topology-no-edges">
            {drawsEdges
              ? 'No workflow wires yet — a sequential group needs at least one handoff or as-tool slot.'
              : 'No workflow wires yet — add handoff or as-tool slots to give the lead a tool.'}
          </span>
        ) : (
          usedKinds.map((kind) => (
            <span key={kind} className="inline-flex items-center gap-1.5">
              <svg width="22" height="8" aria-hidden="true">
                <line
                  x1="1"
                  y1="4"
                  x2="21"
                  y2="4"
                  stroke={EDGE_STYLE[kind].stroke}
                  strokeWidth={2}
                  strokeDasharray={EDGE_STYLE[kind].dash}
                />
              </svg>
              {RIG_EDGE_LABEL[kind]}
            </span>
          ))
        )}
      </div>

      {/* A concurrent roster keeps its declared wires — they are what the lead
          is granted — but they are reported as grants, not as run direction,
          because `execute_roster` never reads them as scheduling. */}
      {!drawsEdges && topology.edges.length > 0 ? (
        <div className="os-rig-grants" data-testid="rig-grants">
          <p className="os-rig-grants__caption">
            The lead is given these tools. They do not order the run — every member
            still answers at once.
          </p>
          <ul className="os-rig-grants__list">
            {topology.edges.map((edge) => (
              <li
                key={`${edge.from}-${edge.to}-${edge.kind}`}
                className="os-rig-grant"
                data-grant-channel={edge.channel}
                data-testid="rig-grant"
              >
                <span className="os-rig-grant__channel">{RIG_EDGE_LABEL[edge.kind]}</span>
                <span className="os-rig-grant__target">
                  {edge.channel === 'handoff' ? `${edge.from} hands off to ${edge.to}` : `${edge.to}`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <ul className="sr-only" aria-label="Rig workflow edges" data-testid="rig-edge-list">
        {topology.edges.map((edge) => (
          <li key={`${edge.from}-${edge.to}-${edge.kind}`}>
            {`${edge.from} ${RIG_EDGE_LABEL[edge.kind]} ${edge.to}`}
          </li>
        ))}
      </ul>
    </div>
  )
}
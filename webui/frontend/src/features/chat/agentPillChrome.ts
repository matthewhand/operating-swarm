/**
 * Which chrome the floating agent pill may offer, and where each control goes.
 *
 * The pill used to answer "is there an edit control?" and "is there a folder
 * control?" inline, each from a different prop, so the two drifted apart and
 * each covered only the seat shapes its author was looking at. This module is
 * the one place both questions are answered, from the seat's own facts:
 *
 *   EDIT    An agent is not permanently tied to a provider, so the pencil
 *           belongs to every seat with an agent-config surface — API-managed,
 *           CLI, or a remote bridge. It is withheld only where there is nothing
 *           to edit: a team routes to the team editor instead, and a seat with
 *           no resolved agent is the documented inert placeholder.
 *
 *   FOLDER  A working folder is a local-filesystem fact. A remote bridge owns a
 *           different filesystem and a team owns no single folder, so neither
 *           offers the picker. What remains is gated on the seat's own
 *           capability (does the editor this button opens have a folder control
 *           at all), on whether a folder is already bound (the label column
 *           states it then, so an icon beside it would double up), and on the
 *           seat's role (a role's folder is part of the role definition, not a
 *           per-session pointer).
 *
 * Pure, so the decision is testable without a renderer and cannot be reached
 * for geometry it does not own — the reveal lives in the stylesheet.
 */

export type PillEditTargetKind = 'team' | 'agent'

export interface PillChromeInput {
  /** A roster seat: its own editor, and no single agent beneath it. */
  teamSeat: boolean
  /** An external bridge seat: a different filesystem, its own agent config. */
  remoteSeat: boolean
  /** The seat's resolved agent id. Empty means there is nothing to edit. */
  agentId: string
  /** The seat's human name, for the editor's own heading. */
  agentName: string
  /** Whether the editor this button opens has a working-folder control. */
  folderControlSeat: boolean
  /** Whether the seat carries a role, whose folder the role definition owns. */
  seatHasRole: boolean
  /** Whether a working folder is already bound and shown as a label. */
  folderBound: boolean
}

export interface PillEditTarget {
  target: PillEditTargetKind
  /** The id the editor opens. The team branch leaves it empty; it routes elsewhere. */
  agentId: string
  agentName: string
  /** Accessible name AND tooltip, so the two cannot name one control two ways. */
  label: string
  tip: string
}

export interface PillChrome {
  edit: PillEditTarget | null
  folder: boolean
}

export function resolveAgentPillChrome(input: PillChromeInput): PillChrome {
  const agentId = input.agentId.trim()
  const agentName = input.agentName.trim()

  const edit: PillEditTarget | null = input.teamSeat
    ? { target: 'team', agentId: '', agentName, label: 'Edit team', tip: 'Edit team' }
    : agentId
      ? { target: 'agent', agentId, agentName, label: 'Edit agent', tip: 'Edit agent' }
      : null

  const folder =
    !input.teamSeat &&
    !input.remoteSeat &&
    input.folderControlSeat &&
    !input.seatHasRole &&
    !input.folderBound

  return { edit, folder }
}

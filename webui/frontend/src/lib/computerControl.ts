/**
 * Control sources for the computer pane's viewport.
 *
 * The pane offers a short, honest list of sources and exactly one of them is
 * the live viewport. A source that cannot render anything says so in words —
 * it never paints something that looks like a feed. Selection is shared
 * between the surfaces that name the same axis (the computer pane and the
 * computer-control overlay) so the two can never disagree about what the
 * operator is looking at.
 */
import { useSyncExternalStore } from 'react'
import { DESKTOP_POOL_SOURCE_LABEL } from './desktopPool'

export const SOURCE_DESKTOP_POOL = 'desktop-pool'

export type ComputerControlSourceId = typeof SOURCE_DESKTOP_POOL

export interface ComputerControlSource {
  id: ComputerControlSourceId
  label: string
  hint: string
}

export const COMPUTER_CONTROL_SOURCES: readonly ComputerControlSource[] = [
  {
    id: SOURCE_DESKTOP_POOL,
    label: DESKTOP_POOL_SOURCE_LABEL,
    hint: 'Shared VNC, RDP, or ADB desktop frames proxied from the desktop-pool hub.',
  },
]

export const DEFAULT_COMPUTER_CONTROL_SOURCE: ComputerControlSourceId = SOURCE_DESKTOP_POOL

export const COMPUTER_CONTROL_SOURCE_EVENT = 'swarm:computer-control-source'

let current: ComputerControlSourceId = DEFAULT_COMPUTER_CONTROL_SOURCE
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
  try {
    window.dispatchEvent(new CustomEvent(COMPUTER_CONTROL_SOURCE_EVENT, { detail: { source: current } }))
  } catch {
    /* jsdom / SSR */
  }
}

export function computerControlSource(): ComputerControlSourceId {
  return current
}

export function isComputerControlSourceId(value: unknown): value is ComputerControlSourceId {
  return COMPUTER_CONTROL_SOURCES.some((source) => source.id === value)
}

export function selectComputerControlSource(id: ComputerControlSourceId): void {
  if (!isComputerControlSourceId(id) || id === current) return
  current = id
  emit()
}

/** Test seam: drop the selection and its subscribers between cases. */
export function resetComputerControlSourceForTests(): void {
  current = DEFAULT_COMPUTER_CONTROL_SOURCE
  listeners.clear()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useComputerControlSource(): ComputerControlSourceId {
  return useSyncExternalStore(subscribe, computerControlSource, computerControlSource)
}

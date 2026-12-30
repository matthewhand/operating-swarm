/**
 * #1902 — the rail's chat rows, live.
 *
 * `railChatRows.ts` is a `localStorage` store that announces itself with
 * `RAIL_CHAT_ROWS_EVENT`. The transcript needs to know how many chats a seat has
 * so it can number this one; reading the store on every render would be a
 * per-row `JSON.parse` of the whole rail, and reading it once at mount would go
 * stale the moment a second chat is started — which is the exact moment the
 * number matters.
 *
 * So: one subscription, one array, re-read on the store's own event. Same
 * pattern `AgentSidebar` uses for the scale-out cache, for the same reason.
 */
import { useEffect, useState } from 'react'
import {
  RAIL_CHAT_ROWS_EVENT,
  loadRailChatRows,
  type RailChatRow,
} from '../../lib/railChatRows'

export function useSeatChatRows(): readonly RailChatRow[] {
  const [rows, setRows] = useState<readonly RailChatRow[]>(() => loadRailChatRows())
  useEffect(() => {
    const refresh = () => setRows(loadRailChatRows())
    // A row written before this mounted is already in the initial read; this
    // covers every write after it.
    window.addEventListener(RAIL_CHAT_ROWS_EVENT, refresh)
    return () => {
      window.removeEventListener(RAIL_CHAT_ROWS_EVENT, refresh)
    }
  }, [])
  return rows
}

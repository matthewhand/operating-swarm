/** Unresolved submissions are tab-local and bound to the owner, room, target and request. */
export type RoomTurnIntent = { requestId: string; agentId: string; draft: string; revised?: boolean }
export type RoomTurnScope = { owner: string; roomId: string }

const prefix = ({ owner, roomId }: RoomTurnScope) =>
  `os.roomTurn.v2:${encodeURIComponent(owner)}:${encodeURIComponent(roomId)}:`
const keyFor = (scope: RoomTurnScope, intent: RoomTurnIntent) =>
  prefix(scope) + encodeURIComponent(intent.agentId) + ':' + intent.requestId

function parseIntent(raw: string | null): RoomTurnIntent | null {
  if (!raw) return null
  const item = JSON.parse(raw)
  return item && typeof item.agentId === 'string' && typeof item.draft === 'string'
    && typeof item.requestId === 'string' && /^[0-9a-f-]{36}$/i.test(item.requestId) ? item : null
}

export function readRoomTurnIntents(scope: RoomTurnScope): RoomTurnIntent[] {
  const store = window.sessionStorage
  const legacy = `os.roomTurn.${scope.roomId}`
  const old = parseIntent(store.getItem(legacy))
  if (old) {
    const migrated = { ...old, revised: true }
    if (!store.getItem(keyFor(scope, old))) writeRoomTurnIntent(scope, migrated)
    store.removeItem(legacy)
  }
  return Object.keys(store).filter(key => key.startsWith(prefix(scope))).flatMap(key => {
    const item = parseIntent(store.getItem(key))
    return item && key === keyFor(scope, item) ? [item] : []
  })
}

export function writeRoomTurnIntent(scope: RoomTurnScope, intent: RoomTurnIntent) {
  window.sessionStorage.setItem(keyFor(scope, intent), JSON.stringify(intent))
}

export function removeRoomTurnIntent(scope: RoomTurnScope, intent: RoomTurnIntent) {
  window.sessionStorage.removeItem(keyFor(scope, intent))
}

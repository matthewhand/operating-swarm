import { beforeEach, describe, expect, it } from 'vitest'
import { readRoomTurnIntents, removeRoomTurnIntent, writeRoomTurnIntent } from './roomTurnIntent'

const scope = { owner: 'owner:one', roomId: 'room:one' }
const first = { requestId: '123e4567-e89b-42d3-a456-426614174000', agentId: 'agent:a', draft: 'Original A' }
const second = { requestId: '123e4567-e89b-42d3-a456-426614174001', agentId: 'agent:b', draft: 'Original B' }

describe('room turn intent storage', () => {
  beforeEach(() => window.sessionStorage.clear())

  it('keeps distinct sends and removes only the matched account, room and target', () => {
    const otherOwner = { ...scope, owner: 'owner:two' }
    const otherRoom = { ...scope, roomId: 'room:two' }
    writeRoomTurnIntent(scope, first)
    writeRoomTurnIntent(scope, second)
    writeRoomTurnIntent(otherOwner, first)
    writeRoomTurnIntent(otherRoom, first)
    expect(readRoomTurnIntents(scope)).toEqual([first, second])
    removeRoomTurnIntent(scope, first)
    expect(readRoomTurnIntents(scope)).toEqual([second])
    expect(readRoomTurnIntents(otherOwner)).toEqual([first])
    expect(readRoomTurnIntents(otherRoom)).toEqual([first])
  })

  it('migrates a prior tab intent without clearing a potentially revised draft', () => {
    window.sessionStorage.setItem(`os.roomTurn.${scope.roomId}`, JSON.stringify(first))
    expect(readRoomTurnIntents(scope)).toEqual([{ ...first, revised: true }])
    expect(window.sessionStorage.getItem(`os.roomTurn.${scope.roomId}`)).toBeNull()
  })
})

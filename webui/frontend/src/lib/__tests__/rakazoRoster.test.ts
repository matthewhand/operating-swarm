import { expect, it } from 'vitest'
import { remoteAgentsFromOperate } from '../remoteSessions'

it('shows the bots inside a Rakazo RPC result only for that adapter', () => {
  const reply = { json: [{ id: 'bot-1', name: 'Helper' }, { id: 'bot-1' }] }
  expect(remoteAgentsFromOperate(reply, 'rakazo')).toEqual([{ id: 'bot-1', label: 'Helper' }])
  expect(remoteAgentsFromOperate(reply, 'other')).toEqual([])
})

import { describe, expect, it } from 'vitest'
import type { LlmProfile } from '../api/types'
import { chatModelChoices } from '../chatModelChoices'
import { clearQueuedSends, enqueueQueuedSend, loadQueuedSends, saveQueuedSends } from '../chatQueue'

const row = (id: string, model: string, extra: Partial<LlmProfile> = {}): LlmProfile => ({
  id, model, connection_id: id, object: 'llm_profile', source: 'test', namespace: 'api',
  owned_by: 'test', model_type: 'chat', enabled: true, base_url: 'https://gateway.invalid', ...extra,
})
const primary = row('realprof', 'alpha')
describe('chat route identity', () => {
  it('uses real model labels while preserving their dispatch keys and avatar constraints', () => {
    const rows = [primary, row('testprof','beta'), row('other','gamma')]
    expect(chatModelChoices(rows,'realprof',['realprof','testprof'])).toEqual([
      {id:'realprof',label:'alpha'}, {id:'testprof',label:'beta'},
    ])
    expect(chatModelChoices(rows,'unknown')).toEqual([])
    expect(chatModelChoices(rows,'realprof',['other'])).toEqual([])
  })
  it('never guesses between connections, unrelated gateways or incompatible rows', () => {
    const rows = [primary, row('alias','alpha'), row('b','beta'), row('c','beta'),
      row('off','off',{enabled:false}), row('hidden','hidden',{hidden:true}),
      row('outside','delta',{base_url:'https://another.invalid'}),
      row('shadow','epsilon',{connection_id:'realprof'}), row('cli','zeta',{namespace:'cli'}),
      row('bad','eta',{model_ids:['different']}), row('gate','theta',{model_type:'categorizer'})]
    expect(chatModelChoices(rows,'realprof')).toEqual([{id:'realprof', label:'alpha'}])
    expect(chatModelChoices([...rows,primary],'realprof')).toEqual([])
  })
  it('keeps the original model binding when the queue is restored', () => {
    const key = 'route-test'
    const route = JSON.stringify(['seat', 'realprof', 'alpha'])
    try {
      saveQueuedSends(key, enqueueQueuedSend([], 'hello', 1, [], undefined, undefined, undefined, route))
      expect(loadQueuedSends(key)[0].apiRoute).toBe(route)
    } finally { clearQueuedSends(key) }
  })
})

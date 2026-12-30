import { describe, expect, it } from 'vitest'
import { hermesProfileConnection, projectHermesConnections, preferredHermesProfile } from '../remotes'
const row=(id:string,base_url:string,kind='hermes')=>({id,base_url,kind,title:id})
const rows=[
 row('hermes-worker','http://127.0.0.1:18642/p/worker'),
 row('hermes-operatingswarm','http://127.0.0.1:18642/p/operatingswarm'),
 row('nemohermes','http://127.0.0.1:8642'),
 row('hermes','http://192.0.2.36:18642'),
 row('hermes-orchestrator','http://127.0.0.1:18642/p/orchestrator'),
 row('other','http://127.0.0.1:18642/p/other','omb'),
 row('bad','http://127.0.0.1:18642/p/other/path'),
]
describe('Hermes server connection projection',()=>{
 it('uses one stable connection and exact member IDs, leaving distinct origin and non-profile paths separate',()=>{
  const connection=hermesProfileConnection(rows,'hermes-worker')!
  expect(connection.anchor).toBe('hermes-operatingswarm')
  expect(connection.options.map(x=>x.id)).toEqual(['hermes-operatingswarm','hermes-orchestrator','hermes-worker'])
  expect(hermesProfileConnection(rows,'nemohermes')).toBeUndefined()
  expect(hermesProfileConnection(rows,'other')).toBeUndefined()
  expect(projectHermesConnections(rows).map(x=>x.id)).toEqual(['hermes-operatingswarm','nemohermes','hermes','other','bad'])
  expect(hermesProfileConnection([...rows].reverse(),'hermes-orchestrator')?.anchor).toBe(connection.anchor)
 })
 it.each([
   'http://127.0.0.1:18642/p/%77orker',
   'http://127.0.0.1:18642/p/alpha/../worker',
   'http://127.0.0.1:18642/p/..',
   'http://@127.0.0.1:18642/p/worker',
 ])('keeps noncanonical profile URL %s separate', url => {
   const candidates = [row('primary', 'http://127.0.0.1:18642/p/primary'), row('other', url)]
   expect(hermesProfileConnection(candidates, 'primary')).toBeUndefined()
 })
 it('uses exact current member or validated remembered member, never another server',()=>{
  const connection=hermesProfileConnection(rows,'hermes-worker')!
  expect(preferredHermesProfile(connection,'hermes-worker','hermes-orchestrator')).toBe('hermes-worker')
  expect(preferredHermesProfile(connection,'','hermes-worker')).toBe('hermes-worker')
  expect(preferredHermesProfile(connection,'','nemohermes')).toBe('hermes-operatingswarm')
 })
})

import {describe,it,expect} from 'vitest'
import {herdrTreeRows,herdrSelectedTab,herdrTabKey,readHerdrMachine,rememberHerdrMachine} from '../herdrNative'
describe('native Herdr identities',()=>{
 it('rejects cross-provider, cross-machine, stale tab and restores exact scoped selection',()=>{
  const data={machine_id:'machine-a',machines:[{id:'machine-a',label:'Same'},{id:'machine-b',label:'Same'}],workspaces:[{id:'w1B',label:'Workspace',tabs:[{id:'w1B:tF',workspace_id:'w1B',label:'Tab',panes:[]}]}]}
  const result={ok:true,remote:'herdr-a',data}
  expect(herdrTreeRows('herdr-b',result,'machine-a')).toBeNull()
  expect(herdrTreeRows('herdr-a',result,'machine-b')).toBeNull()
  const t=herdrTreeRows('herdr-a',result,'machine-a')!
  expect(herdrSelectedTab(t,'w3:p2')).toBeNull()
  expect(herdrSelectedTab(t,herdrTabKey('machine-b','w1B','w1B:tF'))).toBeNull()
  expect(herdrSelectedTab(t,herdrTabKey('machine-a','w2','w1B:tF'))).toBeNull()
  expect(herdrSelectedTab(t,herdrTabKey('machine-a','w1B','w1B:tF'))?.id).toBe('w1B:tF')
  rememberHerdrMachine('owner-1','herdr-a','machine-b')
  expect(readHerdrMachine('owner-1','herdr-a')).toBe('machine-b')
  expect(readHerdrMachine('owner-2','herdr-a')).toBe('local')
  expect(readHerdrMachine('owner-1','herdr-b')).toBe('local')
 })
})

import { herdrBinding, rememberHerdrBinding, readHerdrBinding, herdrTerminalData } from '../herdrNative'
it('binds the exact terminal, scoped to owner and remote, and rejects reused pane or foreign response',()=>{
 const tab={id:'t1',workspace_id:'w1',label:'Tab',panes:[{pane_id:'p1',terminal_id:'term-a',state:'idle',agent:true,label:'Terminal'}]}
 const id=herdrBinding('machine-a',tab,tab.panes[0])
 rememberHerdrBinding('owner-a','herdr-a',id)
 expect(readHerdrBinding('owner-a','herdr-a','machine-a',tab)).toEqual(id)
 expect(readHerdrBinding('owner-b','herdr-a','machine-a',tab)).toBeNull()
 expect(readHerdrBinding('owner-a','herdr-b','machine-a',tab)).toBeNull()
 const reused={...tab,panes:[{...tab.panes[0],terminal_id:'term-b'}]}
 expect(readHerdrBinding('owner-a','herdr-a','machine-a',reused)).toEqual(id)
 const data={kind:'terminal',text:'abc',pane:tab.panes[0],identity:{remote_id:'herdr-a',...id}}
 expect(herdrTerminalData('herdr-a',id,{ok:true,remote:'herdr-a',op:'herdr-native-read',data})?.text).toBe('abc')
 expect(herdrTerminalData('herdr-a',id,{ok:true,remote:'herdr-b',op:'herdr-native-read',data})).toBeNull()
 expect(herdrTerminalData('herdr-a',id,{ok:true,remote:'herdr-a',op:'herdr-native-read',data:{...data,identity:{...data.identity,workspace_id:'w2'}}})).toBeNull()
 expect(herdrTerminalData('herdr-a',id,{ok:true,remote:'herdr-a',op:'herdr-native-read',data:{...data,pane:reused.panes[0]}})).toBeNull()
})

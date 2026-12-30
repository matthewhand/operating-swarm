import { beforeEach, describe, expect, it } from 'vitest'
import { resolveNativeBotPreference, recordNativeBotChoice, readNativeBotPreference,
  preferredNativeBot } from '../nativeBotPreference'
const owner = 'a'.repeat(48), remote = 'west'
const options = [{id:'one',label:'One'},{id:'two',label:'Two'},{id:'three',label:'Three'}]
describe('native remote preference reconciliation',()=>{
  beforeEach(()=>localStorage.clear())
  it('prefers server on a new device and caches the exact identity',()=>{
    expect(resolveNativeBotPreference(owner,remote,{id:'two',revision:1})).toEqual({id:'two',revision:1,pending:false})
    expect(preferredNativeBot(owner,remote,options)).toBe('two')
  })
  it('keeps an explicit offline selection only when no newer server choice exists',()=>{
    resolveNativeBotPreference(owner,remote,{id:'one',revision:1})
    recordNativeBotChoice(owner,remote,'two',options)
    expect(preferredNativeBot(owner,remote,options)).toBe('two')
    expect(resolveNativeBotPreference(owner,remote,{id:'one',revision:1})).toEqual({id:'two',revision:1,pending:true})
    expect(resolveNativeBotPreference(owner,remote,{id:'three',revision:2})).toEqual({id:'three',revision:2,pending:false})
  })
  it('retains an explicit offline choice if the restored backend has an older revision',()=>{
    resolveNativeBotPreference(owner,remote,{id:'one',revision:5})
    recordNativeBotChoice(owner,remote,'two',options)
    expect(resolveNativeBotPreference(owner,remote,{id:'three',revision:4})).toEqual({id:'two',revision:4,pending:true})
  })
  it('never routes to a disappeared bot or a different owner or remote',()=>{
    resolveNativeBotPreference(owner,remote,{id:'two',revision:1})
    expect(preferredNativeBot(owner,remote,[options[0]])).toBe('one')
    expect(preferredNativeBot('other',remote,options)).toBe('one')
    expect(preferredNativeBot(owner,'east',options)).toBe('one')
    expect(preferredNativeBot(null,remote,options)).toBe('one')
  })
  it('does not overwrite an authoritative server choice from a never-synced cache',()=>{
    recordNativeBotChoice(owner,remote,'two',options)
    expect(readNativeBotPreference(owner,remote)?.revision).toBeNull()
    expect(resolveNativeBotPreference(owner,remote,{id:'three',revision:4})).toEqual({id:'three',revision:4,pending:false})
  })
  it('imports an explicit unsynced choice when server truly has no choice',()=>{
    recordNativeBotChoice(owner,remote,'two',options)
    expect(resolveNativeBotPreference(owner,remote,{id:'',revision:0})).toEqual({id:'two',revision:0,pending:true})
  })
})

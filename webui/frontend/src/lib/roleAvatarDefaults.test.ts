import {beforeEach,describe,expect,it} from 'vitest'
import {loadEnabledAvatarThemes} from './avatarTheme'
import {ROLE_AVATAR_DEFAULTS,loadRoleAvatarPolicy,markAgentAvatarChoice,resolveRoleAvatarTheme,roleTheme,setRoleDefaultsEnabled,saveRoleAvatarDefault} from './roleAvatarDefaults'
describe('role avatar defaults',()=>{
  beforeEach(()=>localStorage.clear())
  it('has unique silhouettes including distinct retired chief, with support absorbed to primary',()=>{
    expect(new Set(Object.values(ROLE_AVATAR_DEFAULTS)).size).toBe(Object.keys(ROLE_AVATAR_DEFAULTS).length)
    expect(roleTheme('support')).toBe(roleTheme('primary'))
    expect(roleTheme('chief_of_staff')).not.toBe(roleTheme('primary'))
  })
  it('retains all legacy choices, applies map to newly created agents and allows explicit reset',()=>{
    setRoleDefaultsEnabled(true,{legacy:'bee'})
    const enabled=loadEnabledAvatarThemes()
    const resolve=(id:string)=>resolveRoleAvatarTheme(id,'primary','bee',enabled,'blobs',loadRoleAvatarPolicy())
    expect(resolve('legacy')).toBe('bee')
    expect(resolve('new')).toBe('robot3d')
    markAgentAvatarChoice('new',true)
    expect(resolve('new')).toBe('bee')
    markAgentAvatarChoice('legacy',false)
    expect(resolve('legacy')).toBe('robot3d')
    expect(resolveRoleAvatarTheme('legacy','primary','bee',['bee'],'bee',loadRoleAvatarPolicy())).toBe('bee')
    setRoleDefaultsEnabled(false,{legacy:'bee'})
    expect(resolve('legacy')).toBe('bee')
  })
  it('preserves map modifications and never rewrites the protected identity set',()=>{
    setRoleDefaultsEnabled(true,{existing:'bee'})
    saveRoleAvatarDefault('gate','orb')
    expect(roleTheme('gate')).toBe('orb')
    expect(roleTheme('primary')).toBe('robot3d')
    expect(loadRoleAvatarPolicy().protectedIds).toEqual(['existing'])
  })
})

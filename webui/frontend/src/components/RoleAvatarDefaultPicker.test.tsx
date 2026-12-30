import {act,fireEvent,render,screen} from '@testing-library/react'
import {beforeEach,afterEach,describe,expect,it,vi} from 'vitest'
import {Robot3DAvatar} from './Robot3DAvatar'
import AgentAvatar from './AgentAvatar'
import RoleAvatarDefaultPicker from './RoleAvatarDefaultPicker'
import {setRoleDefaultsEnabled,markAgentAvatarChoice} from '../lib/roleAvatarDefaults'
import {useAgentStore} from '../lib/agent-store'
describe('role avatar rendered defaults',()=>{
 beforeEach(()=>{localStorage.clear();useAgentStore.setState({avatarThemeByAgent:{}})})
 afterEach(()=>vi.unstubAllGlobals())
 it('renders distinct original assets and preserves legacy face until expressly reset',()=>{
   useAgentStore.setState({avatarThemeByAgent:{old:'bee'}})
   setRoleDefaultsEnabled(true,{old:'bee'})
   const view=render(<><AgentAvatar agentId="old" role="primary"/><AgentAvatar agentId="new" role="primary"/><AgentAvatar agentId="worker" role="engineer"/></>)
   expect(view.container.querySelector('[data-avatar-theme="bee"]')).toBeTruthy()
   expect(view.container.querySelector('[data-avatar-theme="robot3d"]')).toBeTruthy()
   expect(view.container.querySelector('[data-avatar-theme="torque"]')).toBeTruthy()
   act(()=>markAgentAvatarChoice('old',false))
   expect(view.container.querySelector('[data-avatar-theme="bee"]')).toBeFalsy()
 })
 it('role-specific picker selects an installed original asset and visibly changes mapped role',()=>{
   setRoleDefaultsEnabled(true,{})
   const view=render(<><RoleAvatarDefaultPicker role="gate" label="Gate"/><AgentAvatar role="gate" agentId="gate-seat"/></>)
   expect(view.container.querySelector('[data-avatar-theme="cube"]')).toBeTruthy()
   fireEvent.change(screen.getByRole('combobox',{name:'Default avatar for Gate'}),{target:{value:'chassis'}})
   expect(view.container.querySelector('[data-avatar-theme="chassis"]')).toBeTruthy()
 })
 it('reduced motion disables real fallback SVG animations, including waiting and working',()=>{
   localStorage.setItem('os.avatarMotion','system')
   vi.stubGlobal('matchMedia',vi.fn(()=>({matches:true,addEventListener:vi.fn(),removeEventListener:vi.fn()})))
   const view=render(<><Robot3DAvatar status="working" gl/><Robot3DAvatar status="waiting" gl/></>)
   expect(view.container.querySelectorAll('[data-robot3d-mode="fallback"][data-robot3d-motion="disabled"]')).toHaveLength(2)
   expect(view.container.querySelectorAll('animate,animateTransform')).toHaveLength(0)
 })
})

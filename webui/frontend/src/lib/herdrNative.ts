export type HerdrPane = { pane_id:string; terminal_id:string; state:string; agent:boolean; label:string }
export type HerdrTab = { id:string; workspace_id:string; label:string; panes:HerdrPane[] }
export type HerdrTree = { machines:{id:string;label:string}[]; machine_id:string; unavailable?:string; workspaces:{id:string;label:string;tabs:HerdrTab[]}[] }
export function herdrTabKey(machine:string,workspace:string,tab:string) {return JSON.stringify(['herdr-tab',machine,workspace,tab])}
export function herdrTreeRows(remote:string,result:unknown,machine:string):HerdrTree|null {
  const r=result as {ok?:boolean,remote?:string,data?:HerdrTree}
  const d=r?.data
  return r?.ok===true && r.remote===remote && d?.machine_id===machine &&
    Array.isArray(d.machines) && (d.machines.some(m=>m.id===machine)||Boolean(d.unavailable)) && Array.isArray(d.workspaces) ? d:null
}
export function herdrSelectedTab(tree:HerdrTree|null,key:string) {
  if(!tree)return null
  for(const workspace of tree.workspaces)for(const tab of workspace.tabs)if(herdrTabKey(tree.machine_id,workspace.id,tab.id)===key)return tab
  return null
}
export function herdrRememberKey(owner:string,remote:string) {return JSON.stringify(['os-herdr-machine-v1',owner,remote])}
export function readHerdrMachine(owner:string,remote:string) {
  if(!owner||!remote)return 'local'
  try {return localStorage.getItem(herdrRememberKey(owner,remote))||'local'} catch{return 'local'}
}
export function rememberHerdrMachine(owner:string,remote:string,machine:string) {
  if(!owner||!remote)return
  try {localStorage.setItem(herdrRememberKey(owner,remote),machine)}catch{}
}

export function rememberHerdrTabTitle(owner:string,remote:string,machine:string,workspace:string,tab:string,title:string){
  if(!owner||!remote||!machine||!workspace||!tab||!title.trim())return
  try{localStorage.setItem(JSON.stringify(['os-herdr-title-v1',owner,remote,machine,workspace,tab]),title.trim().slice(0,160))}catch{}
}

export type HerdrBinding={machine_id:string;workspace_id:string;tab_id:string;pane_id:string;terminal_id:string}
export function herdrBinding(machine:string,tab:HerdrTab,pane:HerdrPane):HerdrBinding{
  return {machine_id:machine,workspace_id:tab.workspace_id,tab_id:tab.id,pane_id:pane.pane_id,terminal_id:pane.terminal_id}
}
function terminalStorageKey(owner:string,remote:string,machine:string,tab:HerdrTab){
  return JSON.stringify(['os-herdr-terminal-v1',owner,remote,machine,tab.workspace_id,tab.id])
}
export function rememberHerdrBinding(owner:string,remote:string,id:HerdrBinding){
  if(!owner||!remote)return
  try{localStorage.setItem(JSON.stringify(['os-herdr-terminal-v1',owner,remote,id.machine_id,id.workspace_id,id.tab_id]),JSON.stringify(id))}catch{}
}
export function readHerdrBinding(owner:string,remote:string,machine:string,tab:HerdrTab):HerdrBinding|null{
  if(!owner||!remote)return null
  try {
    const v=JSON.parse(localStorage.getItem(terminalStorageKey(owner,remote,machine,tab))||'null') as HerdrBinding|null
    return v?.machine_id===machine&&v.workspace_id===tab.workspace_id&&v.tab_id===tab.id&&typeof v.pane_id==='string'&&v.pane_id&&typeof v.terminal_id==='string'&&v.terminal_id?v:null
  }catch{return null}
}
export function herdrTerminalData(remote:string,id:HerdrBinding,result:unknown){
  const r=result as {ok?:boolean;remote?:string;op?:string;data?:{kind?:string;text?:string;pane?:HerdrPane;identity?:HerdrBinding&{remote_id:string}}}
  const d=r?.data, bound=d?.identity
  return r?.ok===true&&r.remote===remote&&r.op==='herdr-native-read'&&d?.kind==='terminal'&&typeof d.text==='string'
    &&bound?.remote_id===remote&&Object.entries(id).every(([key,value])=>bound[key as keyof HerdrBinding]===value)
    &&d.pane?.pane_id===id.pane_id&&d.pane.terminal_id===id.terminal_id?{text:d.text,pane:d.pane}:null
}

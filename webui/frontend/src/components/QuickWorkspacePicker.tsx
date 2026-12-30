import { useEffect, useRef, useState } from 'react'
import DirectoryPickerModal from './DirectoryPickerModal'
import { readQuickWorkspace, type QuickWorkspace } from '../lib/cliSessions'

export default function QuickWorkspacePicker({
  anchor, agentId, cli, conversation, selected, recent, selectedHost, onSelect, onClose,
}: {
  anchor: HTMLElement
  agentId: string
  cli: string
  conversation: string
  selected: string
  recent: readonly string[]
  selectedHost?: string
  onSelect: (path: string, host: string) => void
  onClose: () => void
}) {
  const [context, setContext] = useState<QuickWorkspace>()
  const [error, setError] = useState('')
  const [manual, setManual] = useState('')
  const [browsing, setBrowsing] = useState(false)
  const [pending, setPending] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  const request = useRef(0)
  const rect = anchor.getBoundingClientRect()
  const top = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 200))

  useEffect(() => {
    const id = ++request.current
    void readQuickWorkspace(agentId, cli, conversation).then((result) => {
      if (id === request.current) setContext(result)
    }, () => {
      if (id === request.current) setError('Working folders are unavailable.')
    })
    panel.current?.focus()
    return () => { request.current += 1 }
  }, [agentId, cli, conversation])

  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Node && !panel.current?.contains(target) && !anchor.contains(target)) onClose()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    if (browsing) return
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', escape)
    }
  }, [anchor, browsing, onClose])

  async function select(path: string) {
    if (pending || !context?.host) return
    const id = ++request.current
    setPending(true)
    setError('')
    try {
      const result = await readQuickWorkspace(agentId, cli, conversation, path, context.host)
      if (id !== request.current) return
      if (!result.available || !result.path) throw new Error('Working folder unavailable.')
      onSelect(result.path, context.host)
      onClose()
    } catch (failure) {
      if (id === request.current) setError(failure instanceof Error ? failure.message : 'Working folder unavailable.')
    } finally {
      if (id === request.current) setPending(false)
    }
  }

  const current = context?.current
  const sameHost = Boolean(context?.host && context.host === selectedHost)
  const choice = sameHost ? selected : ""
  const effectiveFolder = sameHost ? choice || context?.default?.path : current?.path || context?.default?.path
  if (browsing && context?.available) return <DirectoryPickerModal open host={context.host}
    initialPath={effectiveFolder} onClose={() => setBrowsing(false)}
    onSelect={path => { setBrowsing(false); void select(path) }} />
  return (
    <div ref={panel} role="dialog" aria-label="Working folder" tabIndex={-1}
      className="fixed z-[100] rounded-box border border-base-300 bg-base-100 p-3 text-sm shadow-lg"
      style={{
        top,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - 348)),
        width: 'min(340px, calc(100vw - 16px))',
        maxHeight: window.innerHeight - top - 8,
        overflowY: 'auto',
      }}>
      {context?.available ? <>
        <p>Execution host · {context.host_label}</p>
        <p className="break-all">This session · {current?.path || (current?.state === 'unavailable' ? 'Folder unavailable' : 'Folder unknown')}</p>
        <p className="break-all">History and new sessions · {effectiveFolder || 'Agent default'}</p>
        {(choice || !sameHost && current?.path) && <button className="btn btn-ghost btn-sm" onClick={() => { onSelect('', context.host || ''); onClose() }}>Use agent default</button>}
        {sameHost && recent.length > 0 && <ul aria-label="Recent folders">
          {recent.map(path => <li key={path}><button type="button" disabled={pending}
            className="w-full break-all p-2 text-left hover:bg-base-200" onClick={() => void select(path)}>{path}</button></li>)}
        </ul>}
        <button className="btn btn-ghost btn-sm" disabled={pending} onClick={() => setBrowsing(true)}>Browse…</button>
        <form className="mt-2 flex gap-2" onSubmit={event => { event.preventDefault(); void select(manual) }}>
          <input className="input input-sm min-w-0 flex-1" aria-label="Absolute folder path"
            placeholder="/path/to/folder" value={manual} onChange={event => setManual(event.target.value)} />
          <button className="btn btn-sm" disabled={pending || !manual.trim()}>Use folder</button>
        </form>

      </> : !error && <p role="status">{context ? 'Folder selection is unavailable for this execution route.' : 'Loading working folder…'}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  )
}

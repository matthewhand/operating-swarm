import { useRef, useState } from 'react'
import OpenMousBotThreads from '../../components/OpenMousBotThreads'
import OrcaChat from '../../components/OrcaChat'
import { isOpenMousBotKind } from '../../lib/remoteKinds'

interface Props {
  remote: string
  kind: string
  chats?: string[]
  bots: readonly { id: string; name: string }[]
  selected: string
}

/** Assigned chats and native threads keep their own receipts and activation controls. */
export function NativeChat({ remote, kind, bots, chats, selected }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [choice, setChoice] = useState(selected)
  const [locked, setLocked] = useState(false)
  const orca = kind === 'orca'
  if (!remote || (!orca && !isOpenMousBotKind(kind))) return null
  const title = orca ? 'Assigned Orca chats' : 'OpenMausBot threads'
  const bot = bots.find(b => b.id === choice)
  return <div className="flex shrink-0 items-center justify-center px-2">
    <button type="button" aria-haspopup="dialog" className="btn btn-sm" onClick={() => dialog.current?.showModal()}>
      {title}
    </button>
    <dialog ref={dialog} aria-label={title} className="modal">
      <section className="modal-box flex flex-col gap-2 overflow-hidden" style={{ maxHeight: '94dvh', padding: '1rem' }}>
        <header className="flex shrink-0 items-center justify-between gap-2 bg-base-100">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button type="button" className="btn btn-sm" onClick={() => dialog.current?.close()}>Close</button>
        </header>
        <div className="min-h-0 overflow-y-auto px-1 py-1">
          {orca ? chats?.length
            ? <OrcaChat remoteId={remote} chats={chats} />
            : <p>No local chats assigned to your account on this connection.</p>
            : <>
              <label className="block">Agent
                <select className="select w-full" disabled={locked} value={bot?.id ?? ''} onChange={e => setChoice(e.target.value)}>
                  <option value="">Choose a bot</option>
                  {bots.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </label>
              {bot && <OpenMousBotThreads key={bot.id} remoteId={remote} botId={bot.id} onLockChange={setLocked} />}
            </>}
        </div>
      </section>
    </dialog>
  </div>
}

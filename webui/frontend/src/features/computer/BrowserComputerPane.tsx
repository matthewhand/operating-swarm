import { useEffect, useRef, useState } from 'react'
import {
  BROWSER_COMPUTER_IDLE_SECONDS, BROWSER_COMPUTER_RAM_MIB, runBrowserComputerSmoke,
  leaveDisconnectedBrowserComputer, startBrowserComputer, stopBrowserComputer, useBrowserComputer,
} from './browserComputer'

export function BrowserComputerPane({ agentId, agentName, canStart }: {
  agentId: string; agentName: string; canStart: boolean
}) {
  const share = useBrowserComputer(agentId)
  const [confirm, setConfirm] = useState(false)
  const canvas = useRef<HTMLCanvasElement>(null)
  const frame = share?.frame
  useEffect(() => {
    if (!frame || !canvas.current) return
    const target = canvas.current
    target.width = frame.width
    target.height = frame.height
    const image = new ImageData(new Uint8ClampedArray(frame.data), frame.width, frame.height)
    target.getContext('2d')?.putImageData(image, 0, 0)
  }, [frame])

  const attached = share?.phase === 'shared'
  const starting = share?.phase === 'starting'
  return (
    <section aria-label="Browser computer" className="space-y-3 rounded-box border border-base-300 p-3">
      {(share || confirm) && <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-semibold">Browser computer</h4>
        <span role="status" data-testid="browser-computer-status" data-startup-ms={share?.startupMs}>
          {starting ? 'Starting' : attached ? 'Shared with ' + agentName : share ? 'Disconnected' : null}
        </span>
      </div>}
      {starting || attached ? (
        <>
          {!canStart && <p role="status">This agent’s current blueprint cannot use this guest for new chat turns.</p>}
          <div className="flex flex-wrap gap-2">
            <button className="btn min-h-11" type="button" onClick={() => stopBrowserComputer(agentId)}>
              Stop sharing
            </button>
            {attached && <button className="btn min-h-11" type="button" disabled={share.running}
              onClick={() => runBrowserComputerSmoke(agentId)}>
              {share.running ? 'Running…' : 'Run smoke command'}
            </button>}
          </div>
          {frame && <canvas ref={canvas} role="img" aria-label="Linux guest display"
            className="w-full rounded-box border border-base-300" />}
          {share.terminal && <pre aria-label="Guest terminal" className="max-h-48 overflow-auto whitespace-pre-wrap rounded-box bg-base-300 p-3 text-sm">
            {share.terminal}
          </pre>}
        </>
      ) : confirm && canStart ? (
        <>
          <p>Share a disposable Linux guest with <strong>{agentName}</strong>.</p>
          <dl className="grid grid-cols-2 gap-1 text-sm">
            <dt>Guest RAM limit</dt><dd>{BROWSER_COMPUTER_RAM_MIB} MiB</dd>
            <dt>Idle timeout</dt><dd>{BROWSER_COMPUTER_IDLE_SECONDS / 60} minutes</dd>
          </dl>
          <p className="text-sm text-base-content/70">
            This uses your device’s CPU and RAM. The agent can run the approved fixture command.
            Guest files are discarded when sharing ends.
          </p>
          <div className="flex flex-wrap gap-2">
            <button className="btn btn-primary min-h-11" type="button" onClick={() => {
              setConfirm(false)
              startBrowserComputer(agentId)
            }}>Start sharing</button>
            <button className="btn min-h-11" type="button" onClick={() => setConfirm(false)}>Cancel</button>
          </div>
        </>
      ) : (
        <div className="flex flex-wrap gap-2">
          {canStart && <button className="btn min-h-11" type="button" onClick={() => setConfirm(true)}>
            Share browser computer
          </button>}
          {share?.phase === 'disconnected' && <button className="btn min-h-11" type="button"
            onClick={() => leaveDisconnectedBrowserComputer(agentId)}>
            Show other screen sources
          </button>}
        </div>
      )}
    </section>
  )
}

/**
 * Computer / browser control pane.
 *
 * Browser-on-this-machine is the chosen default. Sandbox / Docker and SaaS
 * rows are visible, greyed TODO — not wired and not pretended to work.
 *
 * The desktop-pool row is the non-browser source that is real: the computer
 * pane (the computer icon) shows the desktop-pool screen as its only viewport.
 */
import { useState } from 'react'
import { DESKTOP_POOL_SOURCE_LABEL } from '../../lib/desktopPool'
import { SOURCE_DESKTOP_POOL, useComputerControlSource } from '../../lib/computerControl'

export type ComputerControlMode = 'browser-local' | 'sandbox-docker' | 'saas' | 'desktop-pool'

const MODES: {
  id: ComputerControlMode
  label: string
  hint: string
  enabled: boolean
}[] = [
  {
    id: 'browser-local',
    label: 'Browser (this machine)',
    hint: 'Default. Playwright drives Chrome on this host.',
    enabled: true,
  },
  {
    id: 'sandbox-docker',
    label: 'Sandbox / Docker',
    hint: 'TODO — isolated browser later. Not wired.',
    enabled: false,
  },
  {
    id: 'saas',
    label: 'SaaS',
    hint: 'TODO — remote hosted browser later. Not wired.',
    enabled: false,
  },
  {
    id: 'desktop-pool',
    label: DESKTOP_POOL_SOURCE_LABEL,
    hint: 'Live screenshot frames and lease holder from the desktop-pool hub.',
    enabled: true,
  },
]

export default function ComputerControlPane() {
  const [selected, setSelected] = useState<ComputerControlMode>('browser-local')
  const screenSource = useComputerControlSource()

  const choose = (mode: ComputerControlMode) => {
    setSelected(mode)
  }

  return (
    <div className="space-y-4">
      <div>
        <h4 className="text-lg font-semibold">Computer control</h4>
        <p className="mt-1 text-sm text-base-content/70">
          Agents drive a bare-metal browser on this machine, or shared
          VNC/RDP/ADB desktops through the desktop-pool hub.
        </p>
      </div>
      <fieldset>
        <legend className="sr-only">Computer control mode</legend>
        <ul className="space-y-2">
          {MODES.map((mode) => (
            <li key={mode.id}>
              <label
                className={`flex cursor-pointer items-start gap-3 rounded-lg border border-base-300 px-3 py-2 ${
                  mode.enabled ? 'bg-base-200/60' : 'cursor-not-allowed opacity-45'
                }`}
              >
                <input
                  type="radio"
                  name="computer-control-mode"
                  value={mode.id}
                  checked={selected === mode.id}
                  disabled={!mode.enabled}
                  aria-label={mode.label}
                  data-testid={`computer-control-mode-${mode.id}`}
                  className="radio radio-sm mt-1"
                  onChange={() => choose(mode.id)}
                />
                <span>
                  <span className="block text-sm font-medium">{mode.label}</span>
                  <span className="block text-xs text-base-content/60">{mode.hint}</span>
                  {mode.id === 'desktop-pool' && screenSource === SOURCE_DESKTOP_POOL ? (
                    <span className="block text-xs text-base-content/60" data-testid="computer-control-desktop-pool-active">
                      The computer pane is showing the desktop-pool screen.
                    </span>
                  ) : null}
                </span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
    </div>
  )
}

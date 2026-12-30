import { useId } from 'react'
import { OPEN_CALENDAR_EVENT, OPEN_PLUGINS_EVENT } from '../../../lib/chromeOverlay'
import { OPEN_TEAM_COMPOSER_EVENT } from '../../teamComposerKernel'
import type { SettingsSection } from '../kernel'

const WORKSPACE_ACTIONS = [
  { label: 'Plugins', event: OPEN_PLUGINS_EVENT },
  { label: 'Routines', event: OPEN_CALENDAR_EVENT },
  { label: 'Groups', event: OPEN_TEAM_COMPOSER_EVENT },
] as const

const CONNECTION_SECTIONS = [
  { label: 'Hostname override', section: 'hostname' },
  { label: 'Remote endpoints', section: 'remotes' },
  { label: 'Connection overview', section: 'providers' },
] as const

const itemClass = 'btn btn-ghost h-auto min-h-11 w-full justify-start text-left'

export default function WorkspaceControlsPane({
  onLeaveSettings,
  onSelectSection,
}: {
  onLeaveSettings: () => void
  onSelectSection: (section: SettingsSection) => void
}) {
  const rootId = useId()

  return (
    <div className="space-y-5">
      <section aria-labelledby={rootId + '-automation'}>
        <h4 id={rootId + '-automation'} className="text-sm font-semibold">Tools and automation</h4>
        {WORKSPACE_ACTIONS.map(({ label, event }) => {
          return (
            <button
              key={label}
              type="button"
              className={itemClass}
              aria-haspopup="dialog"
              onClick={() => {
                // The existing full workflow owns its dialog and focus trap.
                // Close the settings sheet rather than stacking two overlays.
                onLeaveSettings()
                window.dispatchEvent(new CustomEvent(event,{detail:{scope:'global'}}))
              }}
            >
              {label}
            </button>
          )
        })}
      </section>
      <section aria-labelledby={rootId + '-connections'}>
        <h4 id={rootId + '-connections'} className="text-sm font-semibold">Host and connections</h4>
        {CONNECTION_SECTIONS.map(({ label, section }) => (
          <button
            key={section}
            type="button"
            className={itemClass}
            onClick={() => onSelectSection(section)}
          >
            {label}
          </button>
        ))}
      </section>
    </div>
  )
}

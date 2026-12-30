/**
 * #527 & Persona Avatar Accessories:
 * One avatar-theme and accessory picker per declared openai-agents persona.
 *
 * Scoped to `agentId → persona` in:
 * - `swarm_persona_avatar_themes` for avatar theme
 * - `swarm_persona_avatar_accessories` for accessories (hat, glasses, monocle)
 *
 * Keeps seat/model/provider identity and permissions unchanged.
 */
import { useState } from 'react'
import { useAgentStore } from '../lib/agent-store'
import { useAvatarTheme, useEnabledAvatarThemes } from '../lib/useAvatarTheme'
import {
  AVATAR_THEME_FAMILIES,
  resolveAvatarTheme,
  type AvatarThemeFamily,
} from '../lib/avatarTheme'
import {
  clearPersonaAvatarTheme,
  personaAvatarThemes,
  setPersonaAvatarTheme,
  personaAvatarAccessories,
  setPersonaAvatarAccessories,
  type PersonaAccessories,
  type PersonaHat,
  PERSONA_HAT_LABELS,
} from '../lib/personaAvatars'
import AgentAvatar from './AgentAvatar'

export interface PersonaAvatarThemePickerProps {
  agentId: string
  persona: string
}

export default function PersonaAvatarThemePicker({
  agentId,
  persona,
}: PersonaAvatarThemePickerProps) {
  const enabled = useEnabledAvatarThemes()
  const global = useAvatarTheme()
  const perAgent = useAgentStore((s) => s.avatarThemeByAgent[agentId])
  const seatTheme = resolveAvatarTheme(perAgent, enabled, global)
  const assigned = personaAvatarThemes(agentId)[persona]

  const [accessories, setAccessoriesState] = useState<PersonaAccessories>(
    () => personaAvatarAccessories(agentId)[persona] ?? {},
  )

  const families = AVATAR_THEME_FAMILIES.filter((family) =>
    family.avatars.some((avatar) => enabled.includes(avatar.id)),
  )

  const updateAccessories = (patch: Partial<PersonaAccessories>) => {
    const next: PersonaAccessories = {
      ...accessories,
      ...patch,
    }
    setAccessoriesState(next)
    setPersonaAvatarAccessories(agentId, persona, next)
  }

  const hatOptions: Array<{ id: PersonaHat | ''; label: string }> = [
    { id: '', label: 'No hat' },
    { id: 'top_hat', label: PERSONA_HAT_LABELS.top_hat },
    { id: 'baseball_cap', label: PERSONA_HAT_LABELS.baseball_cap },
    { id: 'sunhat', label: PERSONA_HAT_LABELS.sunhat },
  ]

  return (
    <div
      className="flex flex-col gap-2 rounded-box border border-base-300 bg-base-100/60 p-3"
      data-testid={`persona-avatar-picker-${persona}`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <AgentAvatar
            agentId={agentId}
            theme={assigned || seatTheme}
            accessories={accessories}
            size="sm"
            alt={persona}
          />
          <span className="font-semibold text-sm">{persona}</span>
        </div>
      </div>

      {/* Main theme picker (kept as the sole combobox in this picker for #527) */}
      <label className="flex flex-col gap-1 text-xs">
        <span className="text-base-content/70 font-medium">Avatar Theme</span>
        <select
          className="select select-bordered select-sm w-full"
          value={assigned ?? ''}
          aria-label={`Avatar for ${persona}`}
          onChange={(event) => {
            const next = event.target.value as AvatarThemeFamily | ''
            if (!next) {
              clearPersonaAvatarTheme(agentId, persona)
              return
            }
            const firstEnabled = AVATAR_THEME_FAMILIES.find((f) => f.id === next)
              ?.avatars.map((a) => a.id)
              .find((id) => enabled.includes(id))
            if (firstEnabled) setPersonaAvatarTheme(agentId, persona, firstEnabled)
          }}
        >
          <option value="">Default (seat theme: {seatTheme})</option>
          {families.map((family) => (
            <option key={family.id} value={family.id}>
              {family.label}
            </option>
          ))}
        </select>
      </label>

      {/* Accessories Section */}
      <div className="flex flex-col gap-2 pt-2 border-t border-base-200">
        <div className="flex flex-col gap-1 text-xs">
          <span className="text-base-content/70 font-medium">Hat Accessory</span>
          <div
            className="flex flex-wrap gap-1"
            role="radiogroup"
            aria-label={`Hat for ${persona}`}
            data-testid={`persona-hat-picker-${persona}`}
          >
            {hatOptions.map((opt) => {
              const selected = (accessories.hat || '') === opt.id
              return (
                <button
                  key={opt.id || 'none'}
                  type="button"
                  className={`btn btn-xs ${selected ? 'btn-primary' : 'btn-ghost border-base-300'}`}
                  aria-pressed={selected}
                  aria-label={opt.label}
                  onClick={() => updateAccessories({ hat: opt.id ? opt.id : null })}
                  data-testid={`hat-option-${opt.id || 'none'}`}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
        </div>

        {/* Eyewear toggles (independently combinable) */}
        <div className="flex flex-wrap items-center gap-4 text-xs pt-1">
          <span className="text-base-content/70 font-medium">Eyewear:</span>
          <label
            className="inline-flex items-center gap-1.5 cursor-pointer"
            data-testid={`persona-glasses-toggle-${persona}`}
          >
            <input
              type="checkbox"
              className="checkbox checkbox-xs checkbox-primary"
              checked={Boolean(accessories.glasses)}
              aria-label={`Glasses for ${persona}`}
              onChange={(e) => updateAccessories({ glasses: e.target.checked })}
            />
            <span>Glasses</span>
          </label>

          <label
            className="inline-flex items-center gap-1.5 cursor-pointer"
            data-testid={`persona-monocle-toggle-${persona}`}
          >
            <input
              type="checkbox"
              className="checkbox checkbox-xs checkbox-primary"
              checked={Boolean(accessories.monocle)}
              aria-label={`Monocle for ${persona}`}
              onChange={(e) => updateAccessories({ monocle: e.target.checked })}
            />
            <span>Monocle</span>
          </label>
        </div>
      </div>
    </div>
  )
}

import { Select } from './DaisyUI'
import { cronTimezone, listTimeZones, type CronTrigger } from '../lib/routines'

export interface RoutineTimezoneFieldProps {
  trigger: CronTrigger
  onChange: (timezone: string) => void
}

export function RoutineTimezoneField({ trigger, onChange }: RoutineTimezoneFieldProps) {
  const current = cronTimezone(trigger)
  const zones = listTimeZones()
  const options = zones.includes(current) ? zones : [current, ...zones]
  return (
    <Select
      label="Timezone"
      size="sm"
      value={current}
      data-testid="routine-timezone-picker"
      onChange={(event) => onChange(event.target.value)}
    >
      {options.map((zone) => (
        <option key={zone} value={zone}>
          {zone}
        </option>
      ))}
    </Select>
  )
}

import { describe, expect, it } from 'vitest'
import {
  SUPPORT_JOURNEY_FIXTURE,
  SUPPORT_JOURNEY_KICKSTART,
  isSupportJourneyConsumer,
  supportJourneyKickstart,
} from '../supportJourney'

describe('supportJourney (REQ-137)', () => {
  it('locks first-run kickstart phrases', () => {
    const chips = supportJourneyKickstart()
    expect(chips).toEqual([...SUPPORT_JOURNEY_KICKSTART])
    const joined = chips.join(' ').toLowerCase()
    expect(joined).toContain('create a team')
    expect(joined).toContain('ba → engineer → tester')
    // The starters teach the taxonomy; the setup shortcuts were demoted, not
    // removed — they still live in Settings → Remotes and on a CLI seat, and
    // their typed-text routing is pinned by the backend tests.
    expect(chips).toContain('How do I use rigs and roles?')
    expect(chips).toContain('How do I connect my various harnesses?')
    expect(chips).not.toContain('Add a remote')
    expect(chips).not.toContain('Wire a CLI')
    expect(SUPPORT_JOURNEY_FIXTURE).toBe('ONBOARD_JOURNEY_CLI_API_REMOTE')
  })

  it('keeps every starter chip short enough to send as the message', () => {
    for (const chip of supportJourneyKickstart()) {
      expect(chip.length).toBeGreaterThan(0)
      expect(chip.length).toBeLessThanOrEqual(60)
    }
  })

  it('recognises Support consumers only', () => {
    expect(isSupportJourneyConsumer('support')).toBe(true)
    expect(isSupportJourneyConsumer('starter-support')).toBe(true)
    expect(isSupportJourneyConsumer('codey')).toBe(false)
    expect(isSupportJourneyConsumer('')).toBe(false)
  })
})

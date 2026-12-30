/** Pinned channels share the one capped GroupAvatar, not a second stack implementation. */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('pinned channel composite', () => {
  const tsx = readFileSync(join(process.cwd(), 'src/components/sidebar/RailSections.tsx'), 'utf8')

  it('uses the shared group avatar with the full member list and the channel marker', () => {
    expect(tsx).toContain('GroupAvatar members={pinTeamPlan.faces}')
    expect(tsx).toContain('memberTotal - GROUP_AVATAR_MAX_FACES')
    expect(tsx).toContain('os-team-face__channel-hash')
  })

  it('does not reintroduce the old graduated or duplicate remainder implementation', () => {
    expect(tsx).not.toContain('pin-team-avatar-stack')
    expect(tsx).not.toContain('pin-team-remainder')
    expect(tsx).not.toMatch(/pinTeamStackFaces\.map/)
  })
})

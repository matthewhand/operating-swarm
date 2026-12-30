import { describe, expect, it } from 'vitest'
import { buildSupportBriefing, inferenceConfigured, supportQuickstarts } from '../support-briefing'
import { SUPPORT_JOURNEY_KICKSTART } from '../supportJourney'
import type { Agent } from '../../types/agent'

const agents: Agent[] = [
  {
    agent_id: 'starter-support',
    name: 'Support',
    specialty: '',
    color: '#f5c542',
    icon: '🛟',
    type: 'specialist',
    role: 'support',
    kind: 'api',
    agent_type: 'api',
  },
  {
    agent_id: 'starter-cli',
    name: 'CLI agent',
    specialty: '',
    color: '#22c55e',
    icon: '⌨️',
    type: 'specialist',
    kind: 'cli',
    agent_type: 'cli',
  },
]

describe('support briefing', () => {
  it('lists non-support agents and flags missing inference', () => {
    expect(inferenceConfigured({ llmProfiles: [], defaultLlm: '', clis: [] })).toBe(false)
    const text = buildSupportBriefing({
      agents,
      llmProfiles: [],
      defaultLlm: '',
      clis: [],
    })
    expect(text).toContain('CLI agent')
    expect(text).not.toMatch(/^- \*\*Support\*\*/m)
    expect(text).toContain('No inference configured')
    expect(text).toContain('/chat?settings=llm-profiles')
    expect(text).toContain('/chat?settings=true')
    expect(text).not.toContain('](/settings/)')
    expect(supportQuickstarts(false).map((p) => p.label)).toContain('Configure inference')
    expect(supportQuickstarts(true).map((p) => p.label)).toContain('Create a team')
    expect(supportQuickstarts(true).map((p) => p.label)).toContain(
      'Create a BA → Engineer → Tester workflow',
    )
    expect(supportQuickstarts(true).map((p) => p.label)).toContain('How do I use rigs and roles?')
    expect(supportQuickstarts(true).map((p) => p.label)).toContain(
      'How do I connect my various harnesses?',
    )
    expect(text).toContain('create a team')
    expect(text).toContain('rigs and roles')
    expect(text).toContain('harnesses')
  })

  it('renders one prompt per starter label, and none for a demoted setup action', () => {
    const pills = supportQuickstarts(true)
    // The labels are the chip owner; a pill may not invent a label of its own.
    expect(pills.map((p) => p.label)).toEqual([...SUPPORT_JOURNEY_KICKSTART])
    for (const pill of pills) {
      // A chip whose label lost its prompt entry arrives here as `undefined`.
      // Name the chip instead of throwing on `.length` three lines later.
      expect(typeof pill.prompt, `starter "${pill.label}" has no prompt`).toBe('string')
      expect(pill.prompt.length).toBeGreaterThan(0)
      expect(pill.label).toBeTruthy()
    }
    // Keys are positional badges, and stay unique and ordered.
    expect(pills.map((p) => p.key)).toEqual(['A', 'B', 'C', 'D'])
    expect(supportQuickstarts(false).map((p) => p.key)).toEqual(['A', 'B', 'C', 'D', 'E'])
    // Each teaching prompt teaches ITS OWN concept. Without this, pointing one
    // chip's prompt at another chip's label still collects, still passes the
    // "prompt is non-empty" check, and silently ships the wrong question.
    expect(pills[2].prompt).toMatch(/rigs and roles/i)
    expect(pills[3].prompt).toMatch(/harnesses/i)
    // Demoted, not removed: the teaching prompts must not smuggle the old
    // setup shortcuts back in as the first thing to do.
    const joined = pills.map((p) => `${p.label} ${p.prompt}`).join(' ').toLowerCase()
    expect(joined).not.toContain('add a remote')
    expect(joined).not.toContain('wire a cli')
  })
})

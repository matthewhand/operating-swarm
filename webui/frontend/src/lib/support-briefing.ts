import type { Agent } from '../types/agent'
import type { CliCatalogEntry, LlmProfileEntry } from './agent-api'
import { agentTypeOf } from './agent-types'
import { isSupportAgent } from './starter-agents'
import { SUPPORT_JOURNEY_KICKSTART } from './supportJourney'

export function inferenceConfigured(opts: {
  llmProfiles: LlmProfileEntry[]
  defaultLlm: string
  clis: CliCatalogEntry[]
}): boolean {
  if (opts.llmProfiles.some((p) => p.name || p.model)) return true
  if (opts.clis.some((c) => c.installed)) return true
  return Boolean((opts.defaultLlm || '').trim()) && opts.llmProfiles.length > 0
}

/**
 * One prompt per chip LABEL, not per index. `SUPPORT_JOURNEY_KICKSTART` owns the
 * chips; keying the prompts on the label means a chip that is renamed, reordered
 * or added cannot silently end up wearing another chip's prompt.
 */
const SUPPORT_JOURNEY_PROMPTS: Record<string, string> = {
  [SUPPORT_JOURNEY_KICKSTART[0]]:
    'Create a team: walk me through a local roster of personas, optional Chief of Staff, then Save as team. Chat stays the main view.',
  [SUPPORT_JOURNEY_KICKSTART[1]]:
    'Create a BA → Engineer → Tester workflow. Build the team for me — I will not write Python. Hide the code unless I ask to view / edit it.',
  [SUPPORT_JOURNEY_KICKSTART[2]]:
    'How do I use rigs and roles? Start from the ideas, not the setup: what a rig is (a Section or a team roster), what a role is (durable purpose I address as role@rig), and how a group chat relates. Change nothing yet.',
  [SUPPORT_JOURNEY_KICKSTART[3]]:
    'How do I connect my various harnesses? Compare the four seat kinds — api, cli, remote, team — and where each session actually lives. Change nothing yet.',
}

/** Chip letters, matching the badge the Agent Router paints on each pill. */
const QUICKSTART_KEYS = ['A', 'B', 'C', 'D', 'E'] as const

export function supportQuickstarts(inferenceOk: boolean): { key: string; label: string; prompt: string }[] {
  const journey = SUPPORT_JOURNEY_KICKSTART.map((label, i) => ({
    key: QUICKSTART_KEYS[i] ?? String(i),
    label,
    prompt: SUPPORT_JOURNEY_PROMPTS[label],
  }))
  if (inferenceOk) {
    return journey
  }
  return [
    ...journey,
    {
      key: QUICKSTART_KEYS[journey.length] ?? String(journey.length),
      label: 'Configure inference',
      prompt:
        'Inference is not configured. How do I set LiteLLM or install grok/agy from the Settings overlay — no invented host or secrets?',
    },
  ]
}

export function buildSupportBriefing(opts: {
  agents: Agent[]
  llmProfiles: LlmProfileEntry[]
  defaultLlm: string
  clis: CliCatalogEntry[]
}): string {
  const inferenceOk = inferenceConfigured(opts)
  const roster = opts.agents.filter((a) => !isSupportAgent(a))
  const lines = roster.map((a) => {
    const name = a.customName || a.name
    const type = agentTypeOf(a)
    return `- **${name}** (\`${a.agent_id}\`, ${type})`
  })
  const installed = opts.clis.filter((c) => c.installed).map((c) => c.name)
  const profiles = opts.llmProfiles.map((p) => p.model || p.name).filter(Boolean)
  const inferenceLines = inferenceOk
    ? [
        opts.defaultLlm ? `- Default LiteLLM: **${opts.defaultLlm}**` : '',
        profiles.length ? `- Profiles: ${profiles.join(', ')}` : '',
        installed.length ? `- Host CLIs: ${installed.join(', ')}` : '',
      ].filter(Boolean)
    : [
        '- **No inference configured yet.**',
        '- Open [Settings](/chat?settings=llm-profiles) and set LiteLLM (`http://198.51.100.30:8000`, model `auxiliary`, provider `litellm`).',
        '- Or install **grok** / **agy** and pick them on the CLI agent.',
      ]

  return [
    'I am **Support**. I onboard your Operating Swarm journey: ask me in NL to create a team or workflow (you do not write Python), explain how rigs and roles fit together and how the four harnesses (api / cli / remote / team) differ, and bridge CLI ↔ API ↔ remotes in one pane. Remotes and host CLIs are set up in Settings → Remotes and on a CLI seat.',
    '',
    '### Agents on this desk',
    lines.length ? lines.join('\n') : '- (catalog hidden — CLI, API, and Remote starters are in the sidebar)',
    '',
    '### Inference',
    ...inferenceLines,
    '',
    '### Next',
    `Start with **${SUPPORT_JOURNEY_KICKSTART[0]}** or **${SUPPORT_JOURNEY_KICKSTART[1]}**, or ask **${SUPPORT_JOURNEY_KICKSTART[2]}** / **${SUPPORT_JOURNEY_KICKSTART[3]}** before you configure anything. Under the hood a team is an \`ApiKindBase\` Python class — code stays hidden unless you **View code**.`,
    '',
    'Shortcuts: [Teams](/teams/launch/) · [Blueprint creator](/blueprint-library/creator/) · [Settings](/chat?settings=true)',
  ].join('\n')
}

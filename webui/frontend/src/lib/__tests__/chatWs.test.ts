import { describe, it, expect } from 'vitest'
import * as chatWs from '../chatWs'
import {
  buildChatWsUrl,
  buildChatWsFrame,
  buildQuestionAnswerFrame,
  buildToolDecisionFrame,
  buildCancelTurnFrame,
  cliAgentChatParams,
  mergeChatSendParams,
  parseChatWsMessage,
  summarizeUnknownWsFrame,
} from '../chatWs'

describe('buildChatWsUrl', () => {
  it('builds a ws:// URL on the current host for the conversation', () => {
    // jsdom serves http://localhost -> ws scheme.
    const url = buildChatWsUrl('conv1')
    expect(url).toMatch(/^ws:\/\/[^/]+\/ws\/ai-demo\/conv1\/$/)
  })
  it('appends the blueprint query param when given', () => {
    expect(buildChatWsUrl('conv1', 'bp-7')).toMatch(/\/ws\/ai-demo\/conv1\/\?blueprint=bp-7$/)
  })

  it('URL-encodes both the conversation id and blueprint id', () => {
    const url = buildChatWsUrl('a/b c', 'x&y')
    expect(url).toContain('/ws/ai-demo/a%2Fb%20c/')
    expect(url).toContain('blueprint=x%26y')
  })
})

describe('buildCancelTurnFrame (ADR-017 PR-2)', () => {
  it('carries both agent and turn_id when the stop names a specific turn', () => {
    expect(buildCancelTurnFrame('jeeves', 'turn-1')).toBe(
      '{"type":"cancel_turn","agent":"jeeves","turn_id":"turn-1"}',
    )
  })

  it('carries agent only when no turn identity is known', () => {
    expect(buildCancelTurnFrame('jeeves')).toBe('{"type":"cancel_turn","agent":"jeeves"}')
  })

  it('stays bare when neither is known (#198 legacy frame)', () => {
    expect(buildCancelTurnFrame()).toBe('{"type":"cancel_turn"}')
  })
})

describe('turn bookends (ADR-017 PR-2)', () => {
  it('parses turn_started into its event', () => {
    const event = parseChatWsMessage(
      '{"type":"turn_started","turn_id":"t1","agent_id":"jeeves"}',
    )
    expect(event).toEqual({ kind: 'turn_started', turnId: 't1', agentId: 'jeeves' })
  })

  it('parses turn_finished into its event', () => {
    const event = parseChatWsMessage(
      '{"type":"turn_finished","turn_id":"t1","agent_id":"jeeves"}',
    )
    expect(event).toEqual({ kind: 'turn_finished', turnId: 't1', agentId: 'jeeves' })
  })

  it('drops bookends missing their turn identity', () => {
    expect(parseChatWsMessage('{"type":"turn_started","agent_id":"jeeves"}').kind).toBe('unknown')
    expect(parseChatWsMessage('{"type":"turn_finished"}').kind).toBe('unknown')
  })
})

describe('reaction frames (#1411 / #2276)', () => {
  it('exports client reaction frame builder and persister', () => {
    expect(chatWs.buildChatWsReactionFrame(0, '👍')).toBe('{"reaction":{"index":0,"emoji":"👍"}}')
    expect(chatWs.canPersistReactionFrame(1)).toBe(true)
    expect(chatWs.canPersistReactionFrame(0)).toBe(false)
  })


  it('parses a server reaction event', () => {
    const event = parseChatWsMessage(
      JSON.stringify({
        type: 'reaction',
        index: 0,
        emoji: '👀',
        actor: 'agent:jeeves',
        reactions: [{ emoji: '👀', count: 1, agentReacted: true }],
      }),
    )
    expect(event).toEqual({
      kind: 'reaction',
      index: 0,
      emoji: '👀',
      actor: 'agent:jeeves',
      reactions: [
        { emoji: '👀', count: 1, userReacted: false, agentReacted: true, viewerReacted: false },
      ],
    })
  })
})

describe('reaction-only turn frames (#1411)', () => {
it('parses a reaction-only turn with no text', () => {
    const event = parseChatWsMessage(
      JSON.stringify({
        type: 'reaction_turn',
        id: 'message-response-abc',
        emoji: '👍',
        reaction_only: true,
        reactions: [{ emoji: '👍', count: 1, agentReacted: true }],
      }),
    )
    expect(event).toMatchObject({
      kind: 'reaction_turn',
      id: 'message-response-abc',
      emoji: '👍',
    })
    if (event.kind !== 'reaction_turn') throw new Error('expected reaction_turn')
    expect(event.reactions[0]?.emoji).toBe('👍')
  })

  it('rejects a reaction-only frame without an id', () => {
    expect(parseChatWsMessage(JSON.stringify({ type: 'reaction_turn', emoji: '👍' })).kind).toBe(
      'unknown',
    )
  })

})

describe('buildChatWsFrame', () => {
  it('emits a bare message frame', () => {
    expect(buildChatWsFrame('hello')).toBe('{"message":"hello"}')
  })

  it('includes the blueprint field when selected', () => {
    expect(buildChatWsFrame('hi', 'bp-2')).toBe('{"message":"hi","blueprint":"bp-2"}')
  })

  it('includes attachment ids on send (REQ-811)', () => {
    expect(
      JSON.parse(buildChatWsFrame('what is this', 'api_agent', { model: 'auxiliary' }, ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'])),
    ).toEqual({
      message: 'what is this',
      blueprint: 'api_agent',
      params: { model: 'auxiliary' },
      attachments: ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'],
    })
    expect(JSON.parse(buildChatWsFrame('hi', 'api_agent', undefined, [])).attachments).toBeUndefined()
  })

  it('omits blueprint when empty/undefined', () => {
    expect(buildChatWsFrame('hi', '')).toBe('{"message":"hi"}')
    expect(buildChatWsFrame('hi', undefined)).toBe('{"message":"hi"}')
  })

  it('includes Support skill extras in params', () => {
    expect(
      JSON.parse(
        buildChatWsFrame('hi', 'support', { skill: 'support-session-ownership' }),
      ),
    ).toEqual({
      message: 'hi',
      blueprint: 'support',
      params: { skill: 'support-session-ownership' },
    })
  })

  it('forwards attached skills on API / Blueprint turns', () => {
    expect(
      JSON.parse(
        buildChatWsFrame('hi', 'chatbot', {
          skills: ['conventional-commit', 'writing-changelog'],
        }),
      ),
    ).toEqual({
      message: 'hi',
      blueprint: 'chatbot',
      params: { skills: ['conventional-commit', 'writing-changelog'] },
    })
  })

  it('includes team send-to-all / member params on the send path', () => {
    expect(
      JSON.parse(buildChatWsFrame('hi', undefined, { team: 'demo-team', target: 'all' })),
    ).toEqual({ message: 'hi', params: { team: 'demo-team', target: 'all' } })
    expect(
      JSON.parse(buildChatWsFrame('hi', undefined, { team: 'demo-team', target: 'codey' })),
    ).toEqual({ message: 'hi', params: { team: 'demo-team', target: 'codey' } })
  })

  it('builds a tool_decision frame for Safety Allow / Deny', () => {
    expect(JSON.parse(buildToolDecisionFrame('ap1', 'always'))).toEqual({
      type: 'tool_decision',
      id: 'ap1',
      decision: 'always',
    })
  })

  it('builds a question_answer frame for ask_user', () => {
    expect(JSON.parse(buildQuestionAnswerFrame('q-1', 'staging'))).toEqual({
      type: 'question_answer',
      id: 'q-1',
      answer: 'staging',
    })
  })

  it('round-trips back to the original message via JSON.parse', () => {
    expect(JSON.parse(buildChatWsFrame('quote " and \\ slash')).message).toBe(
      'quote " and \\ slash',
    )
  })

  it('cli_agent dropdown frame is strict: cli + failover false', () => {
    expect(
      JSON.parse(buildChatWsFrame('hi', 'cli_agent', cliAgentChatParams('pi'))),
    ).toEqual({
      message: 'hi',
      blueprint: 'cli_agent',
      params: { cli: 'pi', failover: false },
    })
    expect(
      JSON.parse(
        buildChatWsFrame('hi', 'cli_agent', cliAgentChatParams('pi', 'pi-v1')),
      ),
    ).toEqual({
      message: 'hi',
      blueprint: 'cli_agent',
      params: { cli: 'pi', failover: false, model: 'pi-v1' },
    })
  })

  it('dropdown cli wins over inference-seat cli in the shipped merge', () => {
    const params = mergeChatSendParams(
      { cli: 'codex', inference_list: ['cli:codex'] },
      { skills: ['writing'] },
      cliAgentChatParams('pi'),
    )
    expect(params).toEqual({
      cli: 'pi',
      failover: false,
      inference_list: ['cli:codex'],
      skills: ['writing'],
    })
    expect(
      JSON.parse(buildChatWsFrame('hi', 'cli_agent', params)),
    ).toMatchObject({
      params: { cli: 'pi', failover: false },
    })
  })
})

describe('parseChatWsMessage', () => {
  it('parses a user echo append', () => {
    const raw =
      '<div id="message-list" hx-swap-oob="beforeend"><div class="user-message foo"> hi there </div></div>'
    expect(parseChatWsMessage(raw)).toEqual({ kind: 'user_echo', text: 'hi there' })
  })

  it('parses a bubble-less status line', () => {
    const raw =
      '<div id="message-list" hx-swap-oob="beforeend"><div class="chat-status-line os-chat-status">Started a new grok session.</div></div>'
    expect(parseChatWsMessage(raw)).toEqual({
      kind: 'status',
      text: 'Started a new grok session.',
      rateLimit: undefined,
    })
  })

  it('parses a rate-limit countdown status line', () => {
    const raw =
      '<div id="message-list" hx-swap-oob="beforeend"><div class="chat-status-line os-chat-status os-chat-status--rate-limit" data-rate-limit="1" data-provider="cli:stub" data-rule="messages_per_minute" data-remaining="7" data-wait-until="1700000007000" data-field-id="rate-limits-cli-stub">Waiting for stub — messages per minute — 7s</div></div>'
    const event = parseChatWsMessage(raw)
    expect(event.kind).toBe('status')
    if (event.kind !== 'status') return
    expect(event.text).toMatch(/Waiting for stub/)
    expect(event.rateLimit?.provider).toBe('cli:stub')
    expect(event.rateLimit?.reason).toBe('messages_per_minute')
    expect(event.rateLimit?.settings?.section).toBe('cli-agents')
  })

  it('parses an assistant-start append', () => {
    const raw =
      '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-abc123" class="assistant-message"></div></div>'
    expect(parseChatWsMessage(raw)).toEqual({
      kind: 'assistant_start',
      id: 'message-response-abc123',
    })
  })

  it('parses a streaming chunk targeted at an assistant container', () => {
    const raw = '<div hx-swap-oob="beforeend:#message-response-abc123">partial</div>'
    expect(parseChatWsMessage(raw)).toEqual({
      kind: 'assistant_chunk',
      id: 'message-response-abc123',
      text: 'partial',
    })
  })

  it('parses the final assistant replacement', () => {
    const raw =
      '<div id="message-response-abc123" hx-swap-oob="true" class="assistant-message"> full answer </div>'
    expect(parseChatWsMessage(raw)).toEqual({
      kind: 'assistant_final',
      id: 'message-response-abc123',
      text: 'full answer',
    })
  })

  it('parses the final assistant replacement wrapped in a JSON text object (#1285)', () => {
    const raw = JSON.stringify({
      text: '<div id="message-response-abc123" hx-swap-oob="true" class="assistant-message"> full answer </div>',
    })
    expect(parseChatWsMessage(raw)).toEqual({
      kind: 'assistant_final',
      id: 'message-response-abc123',
      text: 'full answer',
    })
  })

  it('parses an assistant-start append wrapped in a JSON text object (#1285)', () => {
    const raw = JSON.stringify({
      text: '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-abc123" class="assistant-message"></div></div>',
    })
    expect(parseChatWsMessage(raw)).toEqual({
      kind: 'assistant_start',
      id: 'message-response-abc123',
    })
  })

  it('parses pending and completed inter-bot hop frames', () => {
    const pending =
      '<div id="message-list" hx-swap-oob="beforeend"><div id="hop-1" class="os-interbot-hop" data-agent-id="hass" data-agent-name="HASS" data-pending="true"></div></div>'
    expect(parseChatWsMessage(pending)).toEqual({
      kind: 'interbot_hop',
      id: 'hop-1',
      agentId: 'hass',
      name: 'HASS',
      pending: true,
    })
    const done =
      '<div id="hop-1" class="os-interbot-hop" hx-swap-oob="true" data-agent-id="hass" data-agent-name="HASS" data-pending="false"></div>'
    expect(parseChatWsMessage(done)).toEqual({
      kind: 'interbot_hop',
      id: 'hop-1',
      agentId: 'hass',
      name: 'HASS',
      pending: false,
    })
  })

  it('falls back to unknown for empty or unrecognized frames', () => {
    expect(parseChatWsMessage('')).toEqual({ kind: 'unknown', raw: '' })
    expect(summarizeUnknownWsFrame('secret user prompt')).toBe(
      `kind=unknown; bytes=${new TextEncoder().encode('secret user prompt').length}`,
    )
    expect(summarizeUnknownWsFrame('secret user prompt')).not.toContain('secret')
    expect(summarizeUnknownWsFrame('{"type":"mystery","text":"do not leak"}')).toBe(
      `kind=unknown; bytes=${new TextEncoder().encode('{"type":"mystery","text":"do not leak"}').length}; keys=type,text`,
    )
    expect(summarizeUnknownWsFrame('{"type":"mystery","text":"do not leak"}')).not.toContain('do not leak')
    const weird = '<div id="something-else" hx-swap-oob="beforeend"><span>x</span></div>'
    expect(parseChatWsMessage(weird)).toEqual({ kind: 'unknown', raw: weird })
  })

  it('parses spa_hello and ignores an empty version', () => {
    expect(
      parseChatWsMessage(JSON.stringify({ type: 'spa_hello', spa_version: '0.5.4' })),
    ).toEqual({ kind: 'spa_hello', spaVersion: '0.5.4' })
    expect(
      parseChatWsMessage(JSON.stringify({ type: 'spa_hello', spa_version: '  ' })),
    ).toEqual({
      kind: 'unknown',
      raw: JSON.stringify({ type: 'spa_hello', spa_version: '  ' }),
    })
  })

  it('parses a subagent_lifecycle harness frame (#2559)', () => {
    expect(
      parseChatWsMessage(
        JSON.stringify({
          type: 'subagent_lifecycle',
          phase: 'started',
          names: ['Research', 'Critique', 'Summary'],
          ids: ['a', 'b', 'c'],
        }),
      ),
    ).toEqual({
      kind: 'subagent_lifecycle',
      event: {
        type: 'subagent_lifecycle',
        phase: 'started',
        names: ['Research', 'Critique', 'Summary'],
        ids: ['a', 'b', 'c'],
        text: 'Research, Critique and Summary started working',
        parentId: undefined,
        toolSummary: undefined,
      },
    })
  })

  it('parses JSON tool_status and tool_approval frames', () => {
    expect(
      parseChatWsMessage(
        JSON.stringify({ type: 'tool_status', id: 't1', name: 'write_file', status: 'running' }),
      ),
    ).toEqual({ kind: 'tool_status', id: 't1', name: 'write_file', status: 'running' })
    expect(
      parseChatWsMessage(
        JSON.stringify({ type: 'tool_approval', id: 't2', name: 'wipe', agent_id: 'codey' }),
      ),
    ).toEqual({ kind: 'tool_approval', id: 't2', name: 'wipe', agentId: 'codey' })
  })

  it('parses a context_usage frame (#215)', () => {
    expect(
      parseChatWsMessage(
        JSON.stringify({
          type: 'context_usage',
          conversation_id: 'c1',
          agent_id: 'jeeves',
          tokens: 12300,
          window: null,
          pct: null,
          estimate: true,
          last_output: 320,
          breakdown: { messages: 8000, summaries: 2000, system: 1500, tools: 800 },
        }),
      ),
    ).toEqual({
      kind: 'context_usage',
      usage: {
        type: 'context_usage',
        conversation_id: 'c1',
        agent_id: 'jeeves',
        tokens: 12300,
        window: null,
        pct: null,
        estimate: true,
        last_output: 320,
        breakdown: { messages: 8000, summaries: 2000, system: 1500, tools: 800 },
      },
    })
  })

  it('parses a user_question frame (issue #221)', () => {
    expect(
      parseChatWsMessage(
        JSON.stringify({
          type: 'user_question',
          id: 'deploy-profile',
          ask: 'Which profile should I deploy?',
          choices: ['staging', 'canary', 'prod'],
          other: 'Custom profile',
          agent_id: 'chatbot',
        }),
      ),
    ).toEqual({
      kind: 'user_question',
      agentId: 'chatbot',
      question: {
        id: 'deploy-profile',
        ask: 'Which profile should I deploy?',
        choices: ['staging', 'canary', 'prod'],
        other: 'Custom profile',
      },
    })
  })

  it('parses a suggestions frame (REQ-85)', () => {
    // The fixture is a contract-valid frame: #1742 moved the boundary to
    // exactly 3 or 4 chips in BOTH owners (src/swarm/core/suggestions.py and
    // lib/suggestions.ts), so a two-chip frame is no longer a frame this rig
    // emits. The wrong-count case is asserted below rather than dropped.
    expect(
      parseChatWsMessage(
        JSON.stringify({
          type: 'suggestions',
          suggestions: ['Ask about setup', 'Try a demo', 'Read the runbook'],
        }),
      ),
    ).toEqual({
      kind: 'suggestions',
      suggestions: ['Ask about setup', 'Try a demo', 'Read the runbook'],
    })
    // Two chips is below the floor, five is above the ceiling: both are an
    // honest omission at the transport boundary, never a truncated or padded
    // chip row.
    expect(
      parseChatWsMessage(
        JSON.stringify({ type: 'suggestions', suggestions: ['Ask about setup', 'Try a demo'] }),
      ),
    ).toEqual({ kind: 'suggestions', suggestions: [] })
    expect(
      parseChatWsMessage(
        JSON.stringify({
          type: 'suggestions',
          suggestions: ['a', 'b', 'c', 'd', 'e'],
        }),
      ),
    ).toEqual({ kind: 'suggestions', suggestions: ['a', 'b', 'c', 'd'] })
    expect(parseChatWsMessage(JSON.stringify({ type: 'suggestions', suggestions: [] }))).toEqual({
      kind: 'suggestions',
      suggestions: [],
    })
  })

  it('parses a structured pr_opened frame (REQ-71)', () => {
    const url = 'https://github.com/matthewhand/open-swarm/pull/416'
    expect(
      parseChatWsMessage(
        JSON.stringify({
          type: 'pr_opened',
          url,
          number: 416,
          title: 'REQ-71',
          opener: { agent_id: 'codey', name: 'Codey' },
        }),
      ),
    ).toEqual({
      kind: 'pr_opened',
      event: {
        type: 'pr_opened',
        url,
        number: 416,
        title: 'REQ-71',
        opener: { agentId: 'codey', name: 'Codey' },
      },
    })
  })

  it('parses a structured teammate_task frame (REQ-84)', () => {
    expect(
      parseChatWsMessage(
        JSON.stringify({
          type: 'teammate_task',
          team_id: 'harness-team',
          worker_id: 'hermes',
          title: 'list sessions',
          status: 'Done',
        }),
      ),
    ).toEqual({
      kind: 'teammate_task',
      event: {
        type: 'teammate_task',
        teamId: 'harness-team',
        workerId: 'hermes',
        workerKind: 'hermes',
        openInLabel: 'Open in Hermes',
        title: 'list sessions',
        status: 'Done',
      },
    })
  })
})


it('retains an explicit final-frame event timestamp rather than inventing one', () => {
  const eventAt = '2026-12-28T21:00:00Z'
  const raw = '<div id="message-response-abc" hx-swap-oob="true" data-timestamp="' + eventAt + '">done</div>'
  expect(parseChatWsMessage(raw)).toMatchObject({ kind: 'assistant_final', eventAt, text: 'done' })
})

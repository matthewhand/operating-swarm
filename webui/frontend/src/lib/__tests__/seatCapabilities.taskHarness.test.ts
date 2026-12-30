import { describe, expect, it } from 'vitest'

import { navbarSeatCapabilities } from '../seatCapabilities'

/**
 * A task harness (Paperclip) declares `capabilities.tasks` and declares
 * `capabilities.sessions` false. Two things have to stay true:
 *
 *  1. the Sessions control is disabled — a Paperclip task id is not a
 *     resumable transcript, so offering one would be a dead control; and
 *  2. the *reason* says "tasks, not chats" rather than "stateless", because a
 *     task harness is not stateless. Its tasks have ids and statuses; it simply
 *     has no chat history to return to. The old wording is a different claim
 *     about a different property.
 */
describe('navbar picker capabilities for a task-only remote', () => {
  it('disables Sessions with a task-specific reason, not a stateless one', () => {
    const caps = navbarSeatCapabilities({
      kind: 'remote',
      remoteSessions: false,
      remoteTasks: true,
      providerName: 'Paperclip',
    })
    expect(caps.sessions.enabled).toBe(false)
    expect(caps.sessions.reason).toContain('delegates tasks, not chats')
    expect(caps.sessions.reason).not.toContain('stateless')
  })

  it('still offers Agent selection, which is where Paperclip workers belong', () => {
    const caps = navbarSeatCapabilities({
      kind: 'remote',
      remoteSessions: false,
      remoteTasks: true,
      providerName: 'Paperclip',
    })
    expect(caps.agents.enabled).toBe(true)
  })

  it('leaves a genuinely stateless remote its own reason', () => {
    const caps = navbarSeatCapabilities({
      kind: 'remote',
      remoteSessions: false,
      providerName: 'Rakazo',
    })
    expect(caps.sessions.enabled).toBe(false)
    expect(caps.sessions.reason).toContain('stateless')
  })

  it('a declared session axis still outranks the task wording', () => {
    const caps = navbarSeatCapabilities({
      kind: 'remote',
      remoteSessions: false,
      remoteTasks: true,
      declared: { sessions: { enabled: true, reason: 'declared upstream' } },
      providerName: 'Paperclip',
    })
    expect(caps.sessions).toEqual({ enabled: true, reason: 'declared upstream' })
  })

  it('does not leak the task reason onto a session-capable remote', () => {
    const caps = navbarSeatCapabilities({
      kind: 'remote',
      remoteSessions: true,
      remoteTasks: true,
      providerName: 'Paperclip',
    })
    expect(caps.sessions.enabled).toBe(true)
    expect(caps.sessions.reason).toBe('')
  })
})
/**
 * The browser twin of `swarm.core.chat_transcript` must agree with it on what a
 * CLI session notice *is*.
 *
 * These two halves have drifted, and the drift cost a sentence the operator was
 * owed. The Python matchers recognise five lines — a bare new session, a resume,
 * a turn that recovered because its stored session had gone, a turn that
 * refused to replay a session whose workspace had been deleted, and a turn that
 * deliberately started a separate session because the thread's own native
 * session was held by a live process — and all five producers append an
 * `on <label>` suffix for a remote seat. The twin carried
 * only `^(Started a new|Resumed) \S+ session\.?$`, so the remote, recovered and
 * workspace-gone lines were unrecognised here. `insertCliSessionNotice` places a
 * notice as session chrome, immediately before the reply it explains, only when
 * the line is recognised; unrecognised, it lands as an ordinary status row after
 * the reply and the reason the seat stopped resuming is gone.
 *
 * **The expectations are recorded from the Python matcher, not transcribed from
 * its grammar.** `tests/fixtures/cli_session_notice_parity.json` is written and
 * verified by `tests/core/test_cli_session_notice_parity.py`, which asks
 * `is_cli_session_notice()` itself and fails if the record drifts from the code.
 * This file consumes that record, so the two halves cannot disagree quietly: the
 * Python side notices a backend change, this side notices a change here, and
 * neither has to be trusted to describe the grammar correctly.
 *
 * Nothing here matches against the pattern's *text*. Every assertion executes
 * the predicate, so tightening the pattern and rewriting the comment above it
 * cannot make a wrong matcher look right.
 *
 * The corpus is read from disk, so coverage is whatever the fixture holds
 * rather than a list someone remembered to keep current, and the two explicit
 * direction tests below exist so a corpus that had drifted to all-positives
 * would still be caught: a regex that matched everything containing
 * `was gone` would promote unrelated assistant prose into a fake turn, which is
 * worse than the divergence it was supposed to fix.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isCliSessionNoticeText, isNewCliSessionNoticeText } from '../chatTranscript'

const FIXTURE = join(process.cwd(), '../../tests/fixtures/cli_session_notice_parity.json')

interface NoticeRecord {
  text: string
  is_cli_session_notice: boolean
  is_new_cli_session_notice: boolean
}

const record = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  cli: string
  lines: NoticeRecord[]
}

/** Every line a real turn writes, with the label a remote seat contributes. */
const HOST = 'remote'
const RECOVERED = `The previous ${record.cli} session was gone; started a new ${record.cli} session.`
const WORKSPACE_GONE =
  `The previous ${record.cli} session's workspace is gone; started a new ${record.cli} session.`
const FORKED =
  `The live ${record.cli} session on this thread is busy; started a separate ${record.cli} session.`

describe('CLI session notice parity with the backend matcher', () => {
  it('matches every verdict the backend recorded', () => {
    expect(record.lines.length).toBeGreaterThan(0)
    for (const line of record.lines) {
      expect(
        { text: line.text, got: isCliSessionNoticeText(line.text) },
        `isCliSessionNoticeText disagreed on ${JSON.stringify(line.text)}`,
      ).toEqual({ text: line.text, got: line.is_cli_session_notice })
      expect(
        { text: line.text, got: isNewCliSessionNoticeText(line.text) },
        `isNewCliSessionNoticeText disagreed on ${JSON.stringify(line.text)}`,
      ).toEqual({ text: line.text, got: line.is_new_cli_session_notice })
    }
  })

  it('still pins both directions', () => {
    // A corpus of positives only would let a match-everything regex pass.
    expect(record.lines.some((line) => line.is_cli_session_notice)).toBe(true)
    expect(record.lines.some((line) => !line.is_cli_session_notice)).toBe(true)
    expect(record.lines.some((line) => line.is_new_cli_session_notice)).toBe(true)
    expect(record.lines.some((line) => !line.is_new_cli_session_notice)).toBe(true)
  })

  it('recognises the lines a real turn writes', () => {
    for (const line of [
      `Started a new ${record.cli} session.`,
      `Started a new ${record.cli} session on ${HOST}.`,
      `Resumed ${record.cli} session.`,
      `Resumed ${record.cli} session on ${HOST}.`,
      RECOVERED,
      `${RECOVERED.slice(0, -1)} on ${HOST}.`,
      WORKSPACE_GONE,
      `${WORKSPACE_GONE.slice(0, -1)} on ${HOST}.`,
      FORKED,
      `${FORKED.slice(0, -1)} on ${HOST}.`,
    ]) {
      expect(isCliSessionNoticeText(line), `missed a real notice: ${line}`).toBe(true)
    }
    // A lost session is a fresh one, whichever sentence says so.
    expect(isNewCliSessionNoticeText(RECOVERED)).toBe(true)
    expect(isNewCliSessionNoticeText(WORKSPACE_GONE)).toBe(true)
    // A deliberate fork is also a fresh session: nothing was resumed, so the
    // transcript must not read the line as a continuation of the held thread.
    expect(isNewCliSessionNoticeText(FORKED)).toBe(true)
    // A resume is chrome but not a fresh session.
    expect(isNewCliSessionNoticeText(`Resumed ${record.cli} session.`)).toBe(false)
  })

  it('does not recognise prose that merely reads like a notice', () => {
    for (const line of [
      'The repo I was reading was gone, so I regenerated the index.',
      'The previous build cache was gone; started a new build.',
      'The previous echo session was gone',
      `I checked and ${RECOVERED.slice(0, -1).replace('The previous', 'the previous')}.`,
      `${RECOVERED} Also, the sandbox was reset.`,
      `The previous ${record.cli} session workspace was gone; started a new ${record.cli} session.`,
      `The previous ${record.cli} session's workspace is missing; started a new ${record.cli} session.`,
      `Started a new ${record.cli} session for the second time.`,
      `Resumed the previous ${record.cli} session.`,
      `Started a new ${record.cli} session (echo → omp). No prior context to carry from echo.`,
    ]) {
      expect(isCliSessionNoticeText(line), `promoted prose into a turn: ${line}`).toBe(false)
      expect(isNewCliSessionNoticeText(line), `called prose a fresh session: ${line}`).toBe(false)
    }
  })
})
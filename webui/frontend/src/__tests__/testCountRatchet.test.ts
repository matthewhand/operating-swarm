/**
 * The collected-test ratchet must fail on the runs that measured nothing.
 *
 * Why this file exists
 * --------------------
 * `webui/frontend/test-count-ratchet-baseline.txt` pins how many tests vitest
 * collects, and the gate that reads it is
 * `webui/frontend/scripts/test-count-ratchet.mjs`. A guard nobody has watched
 * decide anything is a comment with an exit code, so the decisions are driven
 * here directly: too few tests, no tests at all, a baseline that cannot be read,
 * a baseline that would disarm the gate, and a re-pin from a run that was never
 * whole-suite.
 *
 * What is deliberately *not* asserted is anything about the suite's own
 * contents. The claim that matters is that the number came from the runner and
 * not from the sources, and only a real run can show that — which is what the
 * last test does, by spawning one.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  VERDICT_PREFIX,
  countCollected,
  createTestCountRatchet,
  type CollectedTestModule,
  type TestCountRatchet,
} from '../../scripts/test-count-ratchet.mjs'

const frontendDir = path.resolve(__dirname, '../..')
/** A tiny existing suite, used to show the real runner really does report. */
const FIXTURE = 'src/lib/__tests__/swipeHint.test.ts'

/** A whole-suite run, as vitest resolves it for `vitest run` with no filters. */
const WHOLE_SUITE_CONFIG = { watch: false, shard: false, changed: false, related: false }

/** A collected module holding `count` test cases, shaped as vitest shapes one. */
function moduleOf(count: number): CollectedTestModule {
  return { children: { allTests: () => Array.from({ length: count }, () => ({})) } }
}

/** Everything a reviewer of the CI log would see, plus the exit code it left. */
function report(
  testModules: CollectedTestModule[],
  options: { baseline: string; argv?: string[] },
): { output: string; exitCode: number | string | null | undefined } {
  const lines: string[] = []
  const originalLog = console.log.bind(console)
  const originalError = console.error.bind(console)
  console.log = (...args: unknown[]) => lines.push(args.join(' '))
  console.error = (...args: unknown[]) => lines.push(args.join(' '))
  const originalArgv = process.argv
  if (options.argv) process.argv = [...originalArgv.slice(0, 2), ...options.argv]
  process.exitCode = 0
  const reporter: TestCountRatchet = createTestCountRatchet(options.baseline)
  reporter.onInit({ config: WHOLE_SUITE_CONFIG })
  try {
    reporter.onTestRunEnd(testModules, [], 'passed')
  } finally {
    console.log = originalLog
    console.error = originalError
    process.argv = originalArgv
  }
  return { output: lines.join('\n'), exitCode: process.exitCode }
}

/** A baseline file holding `value`, in a directory of its own so it cannot collide. */
function baselineFile(value: string): string {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'test-count-ratchet-')), 'baseline.txt')
  writeFileSync(file, value, 'utf8')
  return file
}

describe('countCollected', () => {
  it('counts every test case across every collected module', () => {
    expect(countCollected([moduleOf(3), moduleOf(0), moduleOf(11)])).toBe(14)
  })

  it('counts nothing when vitest collected no modules', () => {
    expect(countCollected([])).toBe(0)
  })
})

describe('the ratchet verdict', () => {
  let previousExitCode: typeof process.exitCode

  beforeEach(() => {
    previousExitCode = process.exitCode
    delete process.env.TEST_COUNT_RATCHET
  })

  afterEach(() => {
    // Left set, a deliberately failing verdict would take the whole suite down
    // with it, and this file's failures would stop being about this file.
    process.exitCode = previousExitCode
    delete process.env.TEST_COUNT_RATCHET
  })

  it('fails when vitest collected fewer tests than the baseline', () => {
    const { output, exitCode } = report([moduleOf(8), moduleOf(2)], { baseline: baselineFile('12\n') })

    expect(exitCode).toBe(1)
    expect(output).toContain(`${VERDICT_PREFIX} FAIL`)
    expect(output).toContain('10 test(s) collected, baseline 12')
    // Actionable means actionable: the message has to name the way out, or it
    // gets re-baselined the first time it is inconvenient.
    expect(output).toContain('npm run test:ratchet:update')
  })

  it('passes at the baseline and above it', () => {
    const at = report([moduleOf(12)], { baseline: baselineFile('12\n') })
    expect(at.exitCode).toBe(0)
    expect(at.output).toContain('at baseline 12')

    const above = report([moduleOf(13)], { baseline: baselineFile('12\n') })
    expect(above.exitCode).toBe(0)
    expect(above.output).toContain('above baseline 12')
  })

  it('skips a narrowed run without comparing it, and says so', () => {
    const { output, exitCode } = report([moduleOf(1)], {
      baseline: baselineFile('12\n'),
      argv: ['run', FIXTURE],
    })

    expect(exitCode).toBe(0)
    expect(output).toContain(`${VERDICT_PREFIX} SKIP`)
    expect(output).toContain(FIXTURE)
  })

  it('fails a run that collected no tests, rather than passing it', () => {
    // A file that imports cleanly and declares nothing is a vitest success. A
    // ratchet that compared it to a baseline would call it a pass.
    const { output, exitCode } = report([moduleOf(0)], { baseline: baselineFile('12\n') })

    expect(exitCode).toBe(1)
    expect(output).toContain(`${VERDICT_PREFIX} FAIL`)
    expect(output).toContain('collected 0 test(s) from 1 file(s)')
  })

  it('fails a run that collected no modules at all', () => {
    const { output, exitCode } = report([], { baseline: baselineFile('12\n') })

    expect(exitCode).toBe(1)
    expect(output).toContain('collected 0 test(s) from 0 file(s)')
  })

  it('fails when the baseline cannot be read, instead of assuming zero', () => {
    const missing = path.join(frontendDir, 'test-count-ratchet-baseline-does-not-exist.txt')
    const { output, exitCode } = report([moduleOf(12)], { baseline: missing })

    expect(exitCode).toBe(1)
    expect(output).toContain('cannot read baseline')
  })

  it('refuses a baseline of zero, which would disarm the gate', () => {
    const { output, exitCode } = report([moduleOf(12)], { baseline: baselineFile('0\n') })

    expect(exitCode).toBe(1)
    expect(output).toContain('not a positive whole number of tests')
  })

  it('refuses to re-pin from a narrowed run', () => {
    const baseline = baselineFile('12\n')
    process.env.TEST_COUNT_RATCHET = 'update'
    const { output, exitCode } = report([moduleOf(1)], { baseline, argv: ['run', FIXTURE] })

    expect(exitCode).toBe(1)
    expect(output).toContain('refusing to re-pin from a narrowed run')
    expect(readFileSync(baseline, 'utf8')).toBe('12\n')
  })
})

describe('the reporter is wired into the real runner', () => {
  it('prints a verdict from an actual vitest run', () => {
    // The strongest assertion available for the wiring: a text check on
    // vite.config.ts would pass on a commented-out block, whereas this can only
    // pass if the config really did load this reporter into a live runner. It is
    // a filtered run, so the verdict is SKIP — the point is that it is there.
    const bin = path.join(frontendDir, 'node_modules', 'vitest', 'vitest.mjs')
    const run = spawnSync(process.execPath, [bin, 'run', FIXTURE], {
      cwd: frontendDir,
      encoding: 'utf8',
      timeout: 180_000,
    })
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`

    expect(output).toContain(VERDICT_PREFIX)
    // Should the fixture ever stop existing, the nested run collects nothing and
    // reports nothing, and this message would otherwise be a mystery.
    expect(output).toContain(FIXTURE)
  }, 180_000)
})
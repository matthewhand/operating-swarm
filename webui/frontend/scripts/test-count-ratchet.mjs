// Collected-test count ratchet.
//
// The failure this exists to name
// -------------------------------
// `npm test` reports green when it collects fewer tests than it used to. The
// shape is mundane and each variant is a real way to get there: `node_modules`
// missing a declared devDependency, so five files failed to import and vitest
// never collected their 73 tests; a `test.include` glob that stops matching a
// directory; an `exclude` that swallows one. Nothing in the exit code says so —
// "every collected test passed" is a true sentence about a suite that is no
// longer the suite. The Python side already has ratchets for this class of
// problem (`scripts/coverage_ratchet.py`, `tests/unit/test_gate_measures_this_tree.py`);
// this is the vitest one, and it mirrors `tsc-ratchet.mjs` in shape: a committed
// baseline file, a number that may only improve, `--update` to move it.
//
// What is measured, and why it is not a grep
// ------------------------------------------
// The count is the number of test cases vitest actually collected in the run
// that reports it, read off the collected modules in a reporter hook. Counting
// `it(`/`test(` in the tree is a proxy that breaks on the first table-driven
// suite, and this repo has those, so the proxy would be wrong the day it landed
// and wrong quietly after that.
//
// Why a reporter and not a `pretest` hook
// ---------------------------------------
// A `pretest` hook is skipped by `npx vitest`, which is how tests are actually
// run here. Registering the reporter in `vite.config.ts` puts it on the path of
// every invocation from this directory: `npm test`, `npx vitest run`, and
// `npx vitest` in watch mode. It fails in-process via `process.exitCode = 1`,
// which vitest sets before reporters run and never lowers.
//
// What it does not catch
// ----------------------
// * A `--reporter=<name>` on the command line REPLACES the config's reporter
//   list (vitest's `resolveConfig` rebuilds `resolved.reporters` from the CLI
//   value). `npx vitest run --reporter=dot` therefore prints no count at all.
//   The wrapper below is the npm `test` entry point and fails when vitest prints
//   no verdict, which is what covers that case for the gate.
// * A narrowed run cannot be compared against a whole-suite baseline, so it
//   reports SKIP rather than PASS: watch mode, `--changed`, `--related`,
//   `--shard`, and file filters on the command line. SKIP is always printed and
//   carries the measured count, so a narrowed run is never a silent green.
// * It counts tests, not assertions, and it cannot distinguish a deleted test
//   from a deleted `describe` that emptied a file. Both arrive as a drop, which
//   is the failure mode it exists for.
//
// Fails closed
// ------------
// The lesson `scripts/coverage_ratchet.py` records: the `tsc-ratchet` it was
// modelled on counted only `error TS####` lines, so a toolchain that never ran
// produced zero diagnostics and a green `PASS`. So this follows the coverage
// ratchet, not the older tsc script — an unreadable baseline raises instead of
// defaulting to 0, and a run that collected no tests at all fails naming the
// cause. "A run that printed no summary did not pass" is not merely asserted
// here; the wrapper below enforces it.
//
// Run:  npm test                      # the suite, then this gate
//       npm run test:ratchet:update   # run, then deliberately re-pin
import { spawn } from 'node:child_process'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const frontendDir = join(here, '..')
const baselinePath = join(frontendDir, 'test-count-ratchet-baseline.txt')

/** Every verdict this ratchet prints starts with this; the wrapper greps for it. */
export const VERDICT_PREFIX = 'test-count-ratchet:'

/** Vitest subcommands occupy the first positional argv slot and are not filters. */
const SUBCOMMANDS = new Set(['run', 'watch', 'dev', 'related', 'bench', 'list'])

/** `--update` arrives as an env var so vitest never sees it as an unknown flag. */
const UPDATE_ENV = 'TEST_COUNT_RATCHET'

/**
 * Why this run cannot be compared against a whole-suite baseline, or null.
 *
 * Deliberately blunt about command-line positionals: anything that is not a flag
 * and not a vitest subcommand is treated as a file filter, which SKIPs. So
 * reading an option's value as a filter (`-t "some name"`) SKIPs too. Both
 * mistakes run in the safe direction — a narrowed run is not enforced, and a
 * narrowed run is never failed against a baseline it was never going to meet.
 * Gate 2 (`npm test`) passes no positionals, so it is always enforced.
 */
function narrowingReason(config) {
  if (config.watch) return 'watch mode reruns collect a subset of the suite'
  if (config.shard) return `sharded run (${JSON.stringify(config.shard)})`
  if (config.changed) return 'restricted to changed files'
  if (config.related) return 'restricted to files related to a source change'
  const positionals = process.argv
    .slice(2)
    .filter((arg) => !arg.startsWith('-') && !SUBCOMMANDS.has(arg))
  if (positionals.length) return `filtered to ${positionals.join(', ')}`
  return null
}

/** Every test case vitest collected, across every module it collected. */
export function countCollected(testModules) {
  let tests = 0
  for (const module of testModules) {
    for (const _test of module.children.allTests()) tests += 1
  }
  return tests
}

export function readBaseline(path = baselinePath) {
  // Raises rather than defaulting. `tsc-ratchet.mjs` returns 0 for an unreadable
  // baseline, so deleting the baseline file turns its gate into "0 errors is
  // fine" — the bug `scripts/coverage_ratchet.py` documents.
  let raw
  try {
    raw = readFileSync(path, 'utf8').trim()
  } catch (err) {
    throw new Error(
      `cannot read baseline ${path}: ${err.message}. ` +
        'Create it with: npm run test:ratchet:update',
    )
  }
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(
      `baseline ${path} is "${raw}", which is not a positive whole number of tests. ` +
        'A baseline of 0 would disable this gate, so it is refused rather than accepted.',
    )
  }
  return parsed
}

/**
 * The vitest reporter. Registered in `vite.config.ts` so no invocation can skip
 * it, and handed the run it is reporting on, so the count is the real one.
 *
 * `baseline` is overridable only so the tests can pin a number of their own; the
 * config registers this with no argument and therefore reads the committed file.
 */
export function createTestCountRatchet(baseline = baselinePath) {
  return {
    config: null,
    onInit(vitest) {
      this.config = vitest.config
    },
    onTestRunEnd(testModules, _unhandledErrors, reason) {
      const count = countCollected(testModules)
      const files = testModules.length

      if (files === 0 || count === 0) {
        console.error(
          `${VERDICT_PREFIX} FAIL — vitest collected ${count} test(s) from ${files} file(s). ` +
            'A run that collected nothing measured nothing, so it cannot pass a baseline: ' +
            'check that test.include still matches this suite, that node_modules has every ' +
            'devDependency in package.json, and that no test file is failing to import.',
        )
        process.exitCode = 1
        return
      }

      let previous = null
      try {
        previous = readBaseline(baseline)
      } catch (err) {
        if (process.env[UPDATE_ENV] !== 'update') {
          console.error(`${VERDICT_PREFIX} FAIL — ${err.message}`)
          process.exitCode = 1
          return
        }
      }

      const narrowed = reason === 'interrupted'
        ? 'the run was interrupted'
        : narrowingReason(this.config)

      if (process.env[UPDATE_ENV] === 'update') {
        // A narrowed run is refused, not written. Pinning the count of one file
        // would make every future whole-suite run look like a catastrophic
        // regression, and pinning it low would quietly disarm the gate.
        if (narrowed) {
          console.error(
            `${VERDICT_PREFIX} FAIL — refusing to re-pin from a narrowed run: ${narrowed}. ` +
              `It collected ${count} test(s) from ${files} file(s). Re-run without the filter.`,
          )
          process.exitCode = 1
          return
        }
        writeFileSync(baseline, `${count}\n`, 'utf8')
        console.log(
          `${VERDICT_PREFIX} baseline ${previous === null ? 'created' : `${previous} ->`} ${count} ` +
            `test(s) from ${files} file(s). Commit it with the change that caused it, and say in ` +
            'the commit body why the count moved.',
        )
        return
      }

      if (narrowed) {
        console.log(
          `${VERDICT_PREFIX} SKIP — ${count} test(s) from ${files} file(s), baseline ${previous} ` +
            `(${narrowed}). Not compared; a narrowed run is not a whole-suite measurement.`,
        )
        return
      }

      if (count < previous) {
        console.error(
          `${VERDICT_PREFIX} FAIL — ${count} test(s) collected, baseline ${previous}. ` +
            `${previous - count} test(s) are missing: vitest collected fewer tests than the ` +
            'checked-in baseline, which is what a silently absent suite looks like.',
        )
        console.error(
          'Work out which before touching the baseline. The usual causes are a devDependency ' +
            'missing from node_modules, a test.include or test.exclude that no longer covers the ' +
            'file, and an import that throws at collection time. Compare the file count in the ' +
            'run summary against the baseline too: five files fewer is five files that did not ' +
            'run at all.\n' +
            'If the removal was deliberate — tests deleted or merged on purpose — raise the ' +
            'baseline in the same commit and say so in the commit body:\n' +
            '  npm run test:ratchet:update',
        )
        process.exitCode = 1
        return
      }

      if (count > previous) {
        console.log(
          `${VERDICT_PREFIX} PASS — ${count} test(s) from ${files} file(s), above baseline ${previous}. ` +
            'Raise it with "npm run test:ratchet:update" so the new tests are protected too.',
        )
        return
      }

      console.log(`${VERDICT_PREFIX} PASS — ${count} test(s) from ${files} file(s), at baseline ${previous}.`)
    },
  }
}

/**
 * The npm `test` entry point: run the real suite, then require that the real
 * suite reported.
 *
 * The reporter sets the exit code. This checks that the reporter *ran*. Without
 * that second check the gate is satisfiable by a vitest that never loaded the
 * config — an absent run reading as a pass, one level up from the bug this file
 * exists to catch.
 *
 * Output is streamed rather than buffered: the suite prints around two megabytes
 * and takes over a minute, so a buffering parent would either cap the buffer
 * (which kills the child mid-run) or leave the terminal silent until the end.
 */
function main(argv) {
  const update = argv.includes('--update')
  const passthrough = argv.filter((arg) => arg !== '--update' && arg !== '--')
  const child = spawn('npx', ['vitest', 'run', ...passthrough], {
    cwd: frontendDir,
    shell: process.platform === 'win32',
    stdio: ['inherit', 'pipe', 'pipe'],
    env: update ? { ...process.env, [UPDATE_ENV]: 'update' } : process.env,
  })

  // A verdict arrives on stdout when it passes and on stderr when it fails, and
  // "did the run report?" is not a question about which of the two it chose. The
  // carry holds the trailing partial line across chunks, so a verdict split by a
  // pipe buffer is still seen as a verdict and not as two non-verdicts.
  let reported = false
  let carry = ''
  const watch = (chunk, sink) => {
    sink.write(chunk)
    const lines = (carry + chunk.toString('utf8')).split('\n')
    carry = lines.pop() ?? ''
    if (lines.some((line) => line.startsWith(VERDICT_PREFIX))) reported = true
  }
  child.stdout.on('data', (chunk) => watch(chunk, process.stdout))
  child.stderr.on('data', (chunk) => watch(chunk, process.stderr))

  const noVerdict = (how) => {
    // The leading newline keeps this off the tail of whatever vitest left
    // unterminated on stderr; concatenated onto it, it reads as vitest's output.
    console.error(
      `\n${VERDICT_PREFIX} FAIL — vitest ${how} and printed no "${VERDICT_PREFIX}" verdict. Nothing ` +
        'was measured, so nothing passed: either the run did not start, or it ran without the ' +
        'reporter. A --reporter flag on the command line replaces the config reporter list, this ' +
        'one included.',
    )
    process.exit(1)
  }

  child.on('error', (err) => {
    console.error(`\n${VERDICT_PREFIX} FAIL — could not start vitest: ${err.message}`)
    process.exit(1)
  })
  child.on('close', (code, signal) => {
    if (!reported) noVerdict(signal ? `died on ${signal}` : `exited with status ${code}`)
    // A signal death has no status; that is a failure, not a pass.
    process.exit(signal || code === null ? 1 : code)
  })
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
if (invokedDirectly) main(process.argv.slice(2))
// Did a measured-layout gate actually MEASURE?
//
// Why this file exists
// --------------------
// `measure-ci.mjs` runs each `scripts/measure-*.mjs` harness and reports one
// number: how many gates failed. That number was correct, and it was still
// able to say something false.
//
// A harness can leave in three different ways:
//
//   1. it measured, every claim held, and it exited 0;
//   2. it measured, a claim regressed, and it exited 1 having said which;
//   3. it never got as far as measuring — it threw, timed out waiting for a
//      probe element it could not find, could not launch Chromium, or could
//      not read the stylesheet it claims to measure.
//
// (3) exits 1 too. Node exits 1 on an uncaught exception, and a harness that
// sets `process.exitCode = 1` also exits 1. The exit status cannot tell them
// apart, so a runner that reads only the status folds (2) and (3) together and
// prints one sentence covering both:
//
//     measure:ci: FAIL crash exited 1
//     measure:ci: FAIL measured-fail exited 1
//     measure:ci: FAIL — 2/3 measured-layout gate(s) failed: crash, measured-fail
//
// Read that line and both gates measured layout. One of them did not print a
// single measurement; it threw on its first line. The sentence asserts a
// layout finding for a gate that produced no evidence at all, and it counts
// toward a total, which is how a crash gets reported as a layout regression
// and how a run that measured one thing reports that three things were
// measured and failed.
//
// That is the absence-is-green problem pointed the other way: not a gate that
// passes without measuring, but a gate that FAILS without measuring, and is
// filed under a heading ("measured-layout gate(s) failed") that asserts the
// opposite of what happened. `measure-ci.mjs`'s own header already commits to
// the right doctrine — "Every gate below must fail CLOSED … a measurement gate
// that silently measures nothing is the exact failure mode #1730 is about" —
// and this module is how the runner keeps that promise for the case the header
// does not name.
//
// The distinction, stated as a contract
// -------------------------------------
// A harness reports its verdict by printing the word `PASS` or `FAIL` (as a
// standalone token) somewhere in its output. That is the convention every
// harness in `GATES` already follows, though not uniformly in position:
// `measure-chat-chrome.mjs` prints a bare `\nFAIL`, `measure-rail-chrome.mjs`
// prints `FAIL (2): …`, and `measure-agents-page-avatar-1858.mjs` prefixes both
// with its own name. So the marker is searched for anywhere in the output
// rather than required to open a line.
//
// No marker at all means the harness never announced a verdict, and that is
// treated as a FAILURE regardless of the exit status — including exit 0. A
// harness that prints nothing and exits 0 has measured nothing and passed,
// which is strictly worse than one that crashes, because nothing about it
// looks wrong.
//
// A crash is detected from Node's own uncaught-exception signature rather than
// inferred from the status, so that "threw" and "reported a failure" stay
// distinguishable even though both are status 1.
import { fileURLToPath } from 'node:url'

/** The harness ran, measured, and every claim held. */
export const GATE_PASS = 'pass'
/** The harness ran, measured, and at least one claim regressed. */
export const GATE_FAIL = 'fail'
/** The harness produced no measurement. Evidence is absent, not negative. */
export const GATE_NO_MEASUREMENT = 'no-measurement'

/** `PASS` / `FAIL` as standalone tokens, anywhere in the output. */
const VERDICT = /\b(PASS|FAIL)\b/

/**
 * Node's uncaught-exception signature. `run_main` has printed this shape since
 * v12 and it is what distinguishes "the harness threw" from "the harness set
 * exitCode", which `status` alone cannot.
 */
const UNCAUGHT = /triggerUncaughtException|ERR_UNHANDLED_(?:ERROR|REJECTION)|ERR_INVALID_ARG_TYPE/

/**
 * A stack frame pointing into the harness itself. Belt to the uncaught
 * signature's braces: a harness that dies inside a `try` it never entered
 * still leaves the path of one of its own scripts on stderr.
 */
const HARNESS_FRAME = /\n\s+at [^\n]*[/\\]measure-[^\n]*\.mjs:\d+:\d+/

/**
 * The verdict word a harness printed, or `null` when it printed none.
 * `FAIL` wins over `PASS` when both appear: a harness that lists a failure and
 * then prints a banner containing "PASS" is reporting the failure.
 */
export function readVerdict(stdout = '', stderr = '') {
  const text = `${stdout}\n${stderr}`
  if (/\bFAIL\b/.test(text)) return GATE_FAIL
  if (/\bPASS\b/.test(text)) return GATE_PASS
  return null
}

/** Did the child die by throwing rather than by setting an exit code? */
export function threw(stdout = '', stderr = '') {
  return UNCAUGHT.test(stderr) || HARNESS_FRAME.test(`${stdout}\n${stderr}`)
}

/**
 * Classify one harness run.
 *
 * @param {object} run the `spawnSync` result, plus `error` for a child that
 *   could not be started at all.
 * @returns {{outcome: string, reason: string}}
 */
export function classifyGate(run = {}) {
  const stdout = typeof run.stdout === 'string' ? run.stdout : ''
  const stderr = typeof run.stderr === 'string' ? run.stderr : ''

  if (run.error) {
    return { outcome: GATE_NO_MEASUREMENT, reason: `could not run: ${run.error.message}` }
  }
  if (run.signal) {
    return { outcome: GATE_NO_MEASUREMENT, reason: `killed by ${run.signal} before it reported a verdict` }
  }
  if (threw(stdout, stderr)) {
    return { outcome: GATE_NO_MEASUREMENT, reason: `threw after exiting ${run.status ?? 'unknown'}; it measured nothing` }
  }

  const verdict = readVerdict(stdout, stderr)
  if (verdict === null) {
    // Fail closed, and say so. An exit code is not a measurement.
    return {
      outcome: GATE_NO_MEASUREMENT,
      reason:
        run.status === 0 || run.status === undefined
          ? 'exited 0 without reporting a verdict — it measured nothing and passed'
          : `exited ${run.status} without reporting a verdict — it measured nothing`,
    }
  }

  // A verdict and a non-zero status disagree only when the harness said PASS
  // and then failed. Fail closed on the disagreement rather than trusting the
  // word: the word is printed before the teardown that can still throw.
  const nonZero = (run.status ?? 1) !== 0
  if (verdict === GATE_FAIL || nonZero) {
    return {
      outcome: GATE_FAIL,
      reason:
        verdict === GATE_PASS
          ? `printed PASS but exited ${run.status ?? 'unknown'} — the disagreement is a failure`
          : 'measured, and reported a claim that regressed',
    }
  }
  return { outcome: GATE_PASS, reason: 'measured, and every claim held' }
}

export const OUTCOMES = Object.freeze({
  pass: GATE_PASS,
  fail: GATE_FAIL,
  [GATE_NO_MEASUREMENT]: GATE_NO_MEASUREMENT,
})

// `import.meta.url` guard: importing this file must not run anything, so the
// only way to execute it is for a caller to ask.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // A tiny driver so the classifier can be exercised from a shell (and from
  // pytest) without a bundler. Reads a JSON array of synthetic runs on argv[2].
  const cases = JSON.parse(process.argv[2] ?? '[]')
  for (const c of cases) {
    const { outcome, reason } = classifyGate(c)
    console.log(`${c.label ?? ''}\t${outcome}\t${reason}`)
  }
}
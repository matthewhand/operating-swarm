// The measured-layout gates, as one CI entry point (#1730 claim C).
//
// Why this file exists: `scripts/measure-*.mjs` are real-renderer geometry
// gates. jsdom has no layout engine, so several shipping-visible defects (a
// pill's label top-aligned in its badge, a chrome band with no
// `backdrop-filter`, tiles that wobble sideways as the rail widens) cannot be
// pinned by a vitest DOM assertion at all. Until now none of them was runnable
// by name from `package.json` and none ran in CI, so the acceptance criteria
// they encode were checked by hand, on one machine, by whoever remembered.
//
// `npm run measure:ci` runs the subset that is self-sufficient -- each harness
// either reads the stylesheet directly or builds and serves its own probe, so
// nothing but `npm ci` and a Playwright browser is required.
//
// The ones that are NOT here are not forgotten: `./measureGates.mjs` holds a
// `MANUAL` list beside `GATES`, one reason per entry, and
// `tests/unit/test_measure_gate_registry.py` fails if a `measure-*.mjs` on disk
// is in neither list. Three of them need a *running application* — a Django
// server, an authenticated session, seeded agent state — because they assert on
// the rendered app rather than on a harness page; the fourth reports geometry
// without asserting it. The registry lives in its own module so it can be read
// by importing it: an entry parked in a comment here parsed to nothing, ran
// nothing, and still satisfied every test that grepped this file for its name.
//
// Every gate below must fail CLOSED. A harness that cannot launch, cannot read
// the stylesheet it claims to measure, or cannot find the bundle is a FAILURE,
// never a skip: a measurement gate that silently measures nothing is the exact
// failure mode #1730 is about. Each one already exits non-zero on that path
// (`chromiumBinary.mjs` throws, `readFileSync`/`readdirSync` throw), so this
// runner's job is only to not paper over a non-zero exit.
//
// Failing closed is not the same as MEASURING, and this runner keeps the two
// apart in its own reporting. A harness that threw also exits non-zero, and
// for the same reason: nothing was measured. Filing it in the same sentence as
// a harness that measured geometry and found a violation claims a layout
// finding on the strength of a run that produced no evidence — and it counts,
// so a run that measured one thing reports that several were measured and all
// of them failed. `classifyGate` (`./measureGateOutcome.mjs`) decides which of
// the two happened from the child's own verdict and Node's uncaught-exception
// signature, because the exit status is 1 either way, and the summary below
// states both counts separately and never folds one into the other.
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classifyGate, GATE_FAIL, GATE_NO_MEASUREMENT } from './measureGateOutcome.mjs'
import { GATES } from './measureGates.mjs'

const frontendDir = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * The built stylesheet, which some of the gates below read instead of
 * `src/index.css` — deliberately, because measuring the bytes the browser
 * actually serves is the whole point of those.
 *
 * This is a PREFLIGHT, not a repair. The alternative is that
 * `readdirSync('dist/assets')` throws inside `rail-chrome`, which is honest but
 * anonymous: nine gates' worth of output, then a `ENOENT`, with nothing tying
 * it to the command that was not run. Checking here also means the answer is
 * the same whether `dist` is absent or merely stale-looking, because a stale
 * build is not detectable from the filesystem and remains the caller's to own.
 */
function preflightBuiltCss() {
  const assets = join(frontendDir, 'dist', 'assets')
  let sheets = []
  try {
    sheets = readdirSync(assets).filter((f) => f.endsWith('.css'))
  } catch {
    sheets = []
  }
  if (sheets.length) return null
  return (
    `measure:ci: FAIL — no built stylesheet at dist/assets/*.css, so the gates that read the\n` +
    `shipped bundle cannot measure anything. Run \`npm run build\` first:\n\n` +
    `    cd webui/frontend && npm run build && npm run measure:ci\n`
  )
}

const missingBuild = preflightBuiltCss()
if (missingBuild) {
  console.error(missingBuild)
  process.exit(1)
}

const failed = []
const unmeasured = []

for (const gate of GATES) {
  console.log(`\n${'='.repeat(72)}\nmeasure:ci -- ${gate.name}\n${'='.repeat(72)}`)
  const result = spawnSync(process.execPath, [join(frontendDir, 'scripts', gate.script)], {
    cwd: frontendDir,
    // Piped rather than inherited, because deciding "did this gate MEASURE or
    // did it merely die" needs its output — and it is that question the exit
    // status cannot answer. The child's own bytes are still written through
    // unchanged; they are just written after it exits instead of during, which
    // is why stdout and stderr arrive in that order rather than interleaved.
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    // chat-chrome compiles a probe with Vite and drives a browser; the others
    // are a few seconds. 10 minutes is a hang guard, not a budget.
    timeout: 10 * 60 * 1000,
  })
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)

  const { outcome, reason } = classifyGate(result)
  if (outcome === GATE_NO_MEASUREMENT) {
    // NOT a layout regression, and not counted as one. Reported separately so
    // that a run which measured nothing is never read as a run which measured
    // something and found it broken.
    console.error(`measure:ci: NO MEASUREMENT ${gate.name} — ${reason}`)
    unmeasured.push(`${gate.name} (${reason})`)
  } else if (outcome === GATE_FAIL) {
    console.error(`measure:ci: FAIL ${gate.name} — ${reason}`)
    failed.push(gate.name)
  }
  // GATE_PASS needs no line: the harness already printed why.
}

if (failed.length || unmeasured.length) {
  if (failed.length) {
    console.error(
      `\nmeasure:ci: FAIL — ${failed.length}/${GATES.length} measured-layout gate(s) measured and failed: ${failed.join(', ')}`,
    )
  }
  if (unmeasured.length) {
    console.error(
      `\nmeasure:ci: NO MEASUREMENT — ${unmeasured.length}/${GATES.length} gate(s) produced no result at all: ` +
        `${unmeasured.join('; ')}`,
    )
    // Said plainly, because the number above is the one that is easy to read as
    // a pass rate: a gate that did not measure is neither a pass nor a layout
    // regression, and the run's coverage is smaller than its gate count.
    console.error(
      'measure:ci: those gates are absent from this result, not green. ' +
        'A crashed or silent harness is not evidence about layout in either direction.',
    )
  }
  process.exit(1)
}

console.log(`\nmeasure:ci: PASS — ${GATES.length}/${GATES.length} measured-layout gates green`)

#!/usr/bin/env node
/**
 * Write the #2174 gate's probe page to a directory, without running it.
 *
 * `measure-chat-structured-bubbles-2174.mjs` keeps its probe inline, as every other
 * gate in this directory does. Reading that inline template back out is a real
 * hazard, and this lane paid for it twice:
 *
 *   - a regex for the closing backtick stops twenty lines in, because the probe's
 *     own body is full of lines that start with `const `;
 *   - copying the raw text hands the bundler a literal `${EMPTY_LABEL}`, so the page
 *     under diagnosis is not the page under test.
 *
 * So the template is sliced VERBATIM — escapes intact, first unescaped backtick ends
 * it — and evaluated with the gate's own four interpolated values bound. The bytes
 * written here are the bytes the gate writes.
 *
 * Shared by `debug-chat-structured-probe.mjs` and the jsdom triage runner, so the
 * three tools cannot diagnose three different pages.
 *
 *   node scripts/emitChatStructuredProbe.mjs <out-dir>
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** The values the gate interpolates, spelled exactly as the gate spells them. */
export const PROBE_SCOPE = {
  EMPTY_LABEL: '(empty response)',
  QUESTION: {
    id: 'q1',
    ask: 'Which profile?',
    choices: ['staging', 'canary', 'prod', 'eu', 'us'],
    other: 'Other',
  },
  CONTAINER: 'message-response-turn1',
  THREAD_KEY: 'codey',
}

/**
 * Every value the gate interpolates into its probe, by name.
 *
 * This duplicates the gate's own constants, which is a hazard of its own: a name
 * the gate interpolates and this scope does not bind throws a ReferenceError that
 * reads like a broken probe, and a name this scope binds that the gate stopped
 * interpolating is a stale copy that can quietly disagree with the gate. So the
 * names are checked against the gate's literal on every read rather than trusted.
 */
export function interpolatedNames(literal) {
  const names = []
  for (const match of literal.matchAll(/\$\{JSON\.stringify\(([A-Za-z_][A-Za-z0-9_]*)\)\}/g)) {
    if (!names.includes(match[1])) names.push(match[1])
  }
  return names
}

/** Slice `const <name> = ` … ` ` out of `text` verbatim and evaluate it. */
export function readGateTemplate(text, name) {
  const marker = 'const ' + name + ' = '
  const start = text.indexOf(marker)
  if (start === -1) throw new Error('no ' + marker + ' declaration found')
  const open = text.indexOf('`', start + marker.length)
  if (open === -1) throw new Error(name + ' has no opening backtick')
  let i = open + 1
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === '`') break
    i += 1
  }
  if (i >= text.length) throw new Error(name + ' has no closing backtick')
  const literal = text.slice(open, i + 1)
  const unbound = interpolatedNames(literal).filter((key) => !(key in PROBE_SCOPE))
  if (unbound.length) {
    throw new Error(
      `${name} interpolates ${unbound.join(', ')}, which PROBE_SCOPE does not bind — ` +
        `add it, or the page under diagnosis is not the page under test`,
    )
  }
  // eslint-disable-next-line no-new-func
  const factory = new Function(...Object.keys(PROBE_SCOPE), 'return ' + literal)
  return factory(...Object.values(PROBE_SCOPE))
}

/** The gate's probe source and HTML, or a thrown error. Never a partial answer. */
export function readProbe() {
  const gate = readFileSync(join(HERE, 'measure-chat-structured-bubbles-2174.mjs'), 'utf8')
  const probeJs = readGateTemplate(gate, 'PROBE_JS')
  const probeHtml = readGateTemplate(gate, 'PROBE_HTML')
  // The gate's own interpolations are all `${JSON.stringify(...)}`. A raw `${` is
  // NOT evidence of a failure: the probe legitimately contains nested template
  // literals of its own (`formatGapLabel` is one), and those must survive intact.
  if (/\$\{JSON\.stringify\(/.test(probeJs) || /\$\{JSON\.stringify\(/.test(probeHtml)) {
    throw new Error('the extracted probe still contains an unevaluated gate interpolation')
  }
  return { probeJs, probeHtml }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const outDir = process.argv[2]
  if (!outDir) {
    console.error('usage: emitChatStructuredProbe.mjs <out-dir>')
    process.exit(2)
  }
  const { probeJs, probeHtml } = readProbe()
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'probe.js'), probeJs)
  writeFileSync(join(outDir, 'index.html'), probeHtml)
  console.log('PROBE_JS ' + probeJs.length + ' bytes, PROBE_HTML ' + probeHtml.length + ' bytes -> ' + outDir)
}

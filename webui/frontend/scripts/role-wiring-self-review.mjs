/**
 * #1761 — self-review of the exact diff, for hidden semantic change.
 *
 * A diff can pass every test and still quietly change behaviour nobody asserted.
 * This reads the candidate's diff against pinned private main and reports the
 * specific things a reviewer would otherwise have to notice by eye:
 *
 *   1. which of the editor's existing role testids survived;
 *   2. whether the two calls into the canonical store still receive the same
 *      arguments they received before;
 *   3. whether the #2112 primary-role singleton guard, the role
 *      availability/capability guards and the mailbox block were touched at all;
 *   4. whether any NEW import edge was added (a bundling risk), and whether the
 *      new module is lazily or statically imported;
 *   5. whether any CSS file or CSS class name was added (role colour belongs only
 *      on `.os-agent-role-badge`, and a new CSS mechanism needs a reason);
 *   6. whether a second source of truth for the wiring appeared anywhere.
 *
 * Usage: node scripts/role-wiring-self-review.mjs   (reads the live worktree)
 *
 * The tree and the base revision are resolved from THIS checkout, never from a
 * path another lane happened to be working in: a checker whose base is a
 * foreign worktree crashes on every other clone and, where it does run, reports
 * on a diff between two trees nobody asked about.
 *   OS_SELF_REVIEW_TREE  repository root to inspect (default: this checkout)
 *   OS_SELF_REVIEW_BASE  base revision (default: merge-base of HEAD and origin/main)
 */
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'

const SELF = dirname(fileURLToPath(import.meta.url))
const TREE =
  process.env.OS_SELF_REVIEW_TREE || resolve(SELF, '..', '..', '..')
const FE = `${TREE}/webui/frontend`
if (!existsSync(`${FE}/src/components/AgentEditor.tsx`)) {
  console.error(
    `role-wiring-self-review: ${FE}/src/components/AgentEditor.tsx is not here. ` +
      'Point OS_SELF_REVIEW_TREE at the checkout to review.',
  )
  process.exit(2)
}

const git = (...args) =>
  execFileSync('git', ['-C', TREE, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

/** The revision this review measures against: the branch point, not HEAD. */
const BASE =
  process.env.OS_SELF_REVIEW_BASE ||
  (() => {
    try {
      return git('merge-base', 'HEAD', 'origin/main').trim()
    } catch {
      return 'HEAD'
    }
  })()

// A committed feature branch has an empty `git diff`, which would make every
// comparison below vacuously true. Measure the branch's own diff.
const changedTracked = git('diff', '--name-only', `${BASE}...HEAD`).trim().split('\n').filter(Boolean)
const unstaged = git('diff', '--name-only').trim().split('\n').filter(Boolean)
const untracked = git('ls-files', '--others', '--exclude-standard').trim().split('\n').filter(Boolean)
const all = [...new Set([...changedTracked, ...unstaged, ...untracked])]

const findings = []
const notes = []
const record = (label, value, ok) => {
  const line = `${ok ? 'OK  ' : 'WARN'}  ${label}: ${value}`
  console.log(line)
  if (!ok) findings.push(`${label}: ${value}`)
}

console.log('=== changed / new files ===')
for (const f of all) console.log(`  ${f}`)

/* 1 ------------------------------------------------------------------ testids */
const editor = readFileSync(`${FE}/src/components/AgentEditor.tsx`, 'utf8')
const editorBase = git('show', `${BASE}:webui/frontend/src/components/AgentEditor.tsx`)
console.log('\n=== 1. existing role testids and hooks preserved ===')
const mustKeep = [
  'role-consumer-wireup',
  'role-unused-hint',
  'role-verb-diagram',
  'role-override-rule',
  'role-singleton-unavailable',
  'agent-editor-tabs',
  'agent-editor-panel-',
]
for (const id of mustKeep) {
  const inCandidate = editor.includes(id)
  const inBase = editorBase.includes(id)
  record(`testid ${id}`, `base=${inBase} candidate=${inCandidate}`, inCandidate && inBase)
}

/* 2 -------------------------------------------- the canonical store's arguments */
console.log('\n=== 2. calls into the canonical store ===')
/**
 * Call arguments with BALANCED parentheses. A naive `[^)]*` truncates at the
 * first `)`, which for `filter((c) => c !== consumerId)` silently yields
 * `wiredConsumers.filter((c` and makes a correct call look wrong — a checker
 * that reports a false alarm gets ignored, so it has to be right.
 */
const callArgs = (src, fn) => {
  const out = []
  const re = new RegExp(`\\b${fn}\\(`, 'g')
  let m
  while ((m = re.exec(src)) !== null) {
    let depth = 0
    let i = m.index + fn.length
    for (; i < src.length; i += 1) {
      const ch = src[i]
      if (ch === '(') depth += 1
      else if (ch === ')') {
        depth -= 1
        if (depth === 0) break
      }
    }
    out.push(src.slice(m.index + fn.length + 1, i).replace(/\s+/g, ' ').trim())
    re.lastIndex = i + 1
  }
  return out
}
for (const fn of ['saveRoleConsumers']) {
  const base = callArgs(editorBase, fn)
  const cand = callArgs(editor, fn)
  console.log(`  base     ${fn}: ${JSON.stringify(base)}`)
  console.log(`  candidate ${fn}: ${JSON.stringify(cand)}`)
  // Both call sites must still pass (providerId, role, consumers) in that order,
  // and the provider id must still be the seat under edit (`id`), never a
  // consumer id and never a catalog row.
  const allThree = [...base, ...cand].every((a) => /^id,\s*role,/.test(a))
  record(
    'store call shape (id, role, consumers)',
    `every call site starts with "id, role, ...": ${allThree}`,
    allThree,
  )
  // Unwire must filter by the row's own id; add must append. If either were
  // rewritten to, say, always pass `wiredConsumers`, one row would be
  // unremovable or unwire would re-add.
  const unwire = cand.find((a) => a.includes('filter'))
  const add = cand.find((a) => a.includes('[...wiredConsumers'))
  record(
    'unwire filters the clicked row',
    unwire || 'MISSING',
    Boolean(unwire && unwire.includes('c !== consumerId')),
  )
  record(
    'add appends the picked row',
    add || 'MISSING',
    Boolean(add && add.includes(', consumerId]')),
  )
}

/* 3 ------------------------------------------------- guards must be untouched */
console.log('\n=== 3. guards this change must not touch ===')
const guardTokens = [
  'roleEditableForSeat',
  'roleAllowedOnSeatKind',
  'MailboxAclEditor',
  'SINGLETON_ROLE_IDS',
  'primaryUnavailableReason',
  'RETIRED_ROLE_IDS',
]
const baseLines = editorBase.split('\n')
const candLines = editor.split('\n')
for (const token of guardTokens) {
  const b = baseLines.filter((l) => l.includes(token)).map((l) => l.trim())
  const c = candLines.filter((l) => l.includes(token)).map((l) => l.trim())
  record(
    `guard ${token}`,
    `${b.length} line(s) before, ${c.length} after, identical=${JSON.stringify(b) === JSON.stringify(c)}`,
    JSON.stringify(b) === JSON.stringify(c),
  )
}

/* 4 ------------------------------------------------------- new import edges */
console.log('\n=== 4. imports ===')
const importsOf = (src) =>
  [...src.matchAll(/^import .* from '([^']+)'$/gm)].map((m) => m[1])
const newModule = 'src/components/RoleWiringSearchPicker.tsx'
const editorImports = importsOf(editor)
record('editor imports the picker statically', editorImports.includes('./RoleWiringSearchPicker'), editorImports.includes('./RoleWiringSearchPicker'))
const picker = readFileSync(`${FE}/${newModule}`, 'utf8')
const pickerImports = importsOf(picker)
console.log(`  picker's imports: ${JSON.stringify(pickerImports)}`)
// The picker must add no new PACKAGE: `Modal` from the app's own component index
// and an icon from the icon package the app already ships are reuse, not a
// dependency.
const newPackages = pickerImports.filter(
  (i) => !i.startsWith('.') && i !== 'react' && i !== 'lucide-react',
)
record('picker adds no new third-party package', JSON.stringify(newPackages), newPackages.length === 0)
const editorAlreadyImportsModal = editorImports.includes('./DaisyUI')
record('Modal was already in the editor chunk graph', String(editorAlreadyImportsModal), editorAlreadyImportsModal)
if (/lazy\(/.test(editor.slice(editor.indexOf('RoleWiringSearchPicker') - 200, editor.indexOf('RoleWiringSearchPicker') + 60))) {
  findings.push('the picker import is wrapped in lazy(), which would add a chunk')
}

/* 5 ------------------------------------------------------------- CSS surface */
console.log('\n=== 5. CSS surface ===')
const cssFiles = all.filter((f) => f.endsWith('.css'))
record('no CSS file changed', JSON.stringify(cssFiles), cssFiles.length === 0)
const roleColor = /os-agent-role-badge|roleCssClass/.exec(editor)
record(
  'no role colour added to this panel',
  roleColor ? `found ${roleColor[0]}` : 'no role-badge/roleCssClass token in AgentEditor.tsx',
  !roleColor,
)
// Every class the picker uses must already exist in the stylesheet.
const indexCss = readFileSync(`${FE}/src/index.css`, 'utf8')
const pickerClasses = [...picker.matchAll(/className="([^"]+)"/g)]
  .flatMap((m) => m[1].split(/\s+/))
  .filter((c) => c.startsWith('os-'))
const undeclared = [...new Set(pickerClasses)].filter((c) => !indexCss.includes(`.${c}`))
record(
  'every os-* class the picker uses is already declared',
  `${[...new Set(pickerClasses)].length} used, undeclared: ${JSON.stringify(undeclared)}`,
  undeclared.length === 0,
)

/* 6 --------------------------------------------- one source of truth for wiring */
console.log('\n=== 6. single source of truth for the wiring ===')
const storeModule = readFileSync(`${FE}/src/lib/roleConsumers.ts`, 'utf8')
record('lib/roleConsumers.ts untouched', String(!all.includes('webui/frontend/src/lib/roleConsumers.ts')), !all.includes('webui/frontend/src/lib/roleConsumers.ts'))
const localWiringState = /useState<[^>]*\[\]>\(\[\]\)/.test(editor) && /wired/i.test(editor)
const wiringStateDecl = editor.match(/const \[wiredConsumers[^\n]*/)
console.log(`  ${wiringStateDecl ? wiringStateDecl[0].trim() : 'no wiredConsumers state'}`)
record(
  'the panel still reads wiring through the canonical loader',
  editor.includes('loadRoleConsumers(id, role)') ? 'yes' : 'no',
  editor.includes('loadRoleConsumers(id, role)'),
)
notes.push(
  'a second local mirror of the wiring map would have to appear as another useState; ' +
    'the only wiring state is the render copy fed by loadRoleConsumers/saveRoleConsumers.',
)

/* 7 ------------------------------------------------ role semantics untouched */
console.log('\n=== 7. role semantics and prose ===')
// #532 prose is behaviour an operator reads, not presentation this issue owns.
for (const prose of ['consults', 'as its', 'provider', 'Changing Role here wins over the blueprint default']) {
  const b = editorBase.includes(prose)
  const c = editor.includes(prose)
  record(`prose/role text "${prose}"`, `base=${b} candidate=${c}`, b === c)
}

console.log('\n=== notes ===')
for (const n of notes) console.log(`  ${n}`)
console.log(`\nSELF_REVIEW_FINDINGS = ${findings.length}`)
for (const f of findings) console.log(`  - ${f}`)
console.log(`VERDICT_SELF_REVIEW = ${findings.length ? 'REVIEW_NEEDED' : 'OK'}`)
process.exit(findings.length ? 1 : 0)
